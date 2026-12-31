// src/loop.ts — `runToolLoop`: ask, run the tools the answer names, ask again.
//
// Every turn is streamed. A whole answer has 120 seconds to arrive and a long
// one at high effort takes more; a stream is bounded only until its first byte.
//
// Nothing here throws for a turn that went wrong: `ending` says how the loop
// ended, and only `finished` is an answer to keep. A turn cut off at
// `max_tokens` reads like a short answer, so a caller that tests for an error
// and not for the ending would keep half of one.

import { assemble, streamMessage, type Stream } from './index.ts'
import type { AnthropicFailure } from './errors.ts'
import { billedPasses, costOfResponse, priceOf } from './prices.ts'
import type { MessagesRequest, MessagesResponse, StopReason, StreamEvent, ToolResultBlock, ToolUseBlock, Usage } from './types.ts'

export type ToolTable = Record<string, (input: Record<string, unknown>) => Promise<unknown> | unknown>

export type LoopEnding =
  | 'finished'     // the model was done: the one ending whose work is kept
  | 'cut_off'      // `max_tokens` or the context window ended the answer part way
  | 'refused'      // the safeguards declined; `message.stop_details` says why
  | 'stopped'      // the caller's signal
  | 'over_budget'  // `maxCostUsd` was spent and the model was not done
  | 'turn_limit'   // `maxTurns` was spent and the model was not done
  | 'failed'       // `error` says why

export interface ToolLoopOptions {
  /** Requests at most; default 10. */
  maxTurns?:   number
  /**
   * Dollars at most, read after each answer: the answer that crosses it is
   * already billed, so the total can pass the cap by one answer. A model with
   * no published price is refused, since no cap could hold it.
   */
  maxCostUsd?: number
  signal?:     AbortSignal
}

export interface ToolLoopResult {
  ending:   LoopEnding
  /** The last whole answer. */
  message?: MessagesResponse
  /** Set when `ending` is `failed`. */
  error?:   AnthropicFailure
  /**
   * Every turn's usage summed. An answer that broke off or was stopped adds what
   * the vendor had reported by then, so its output tokens are a floor.
   */
  usage:    UsageSum
  /** `usage` in dollars, a floor in the same case; null when a model that answered has no published price. */
  costUsd:  number | null
  turns:    number
  /** The conversation as it stands: a loop ended by a limit is resumed by sending it again. */
  messages: MessagesRequest['messages']
}

/** `Usage` with the vendor's `null`s read as zero, so it can be added to. */
export type UsageSum = { [K in Exclude<keyof Usage, 'cache_creation' | 'iterations'>]-?: number }

const ENDING: Partial<Record<StopReason, LoopEnding>> = {
  end_turn:                      'finished',
  stop_sequence:                 'finished',
  max_tokens:                    'cut_off',
  model_context_window_exceeded: 'cut_off',
  refusal:                       'refused',
}

const failure = (kind: AnthropicFailure['kind'], message: string): AnthropicFailure => ({ kind, message: `anthropic: ${message}`, retryable: false })

function addUsage(sum: UsageSum, u: Partial<Usage>): void {
  for (const pass of billedPasses(u)) {
    sum.input_tokens                += pass.input_tokens                ?? 0
    sum.output_tokens               += pass.output_tokens               ?? 0
    sum.cache_creation_input_tokens += pass.cache_creation_input_tokens ?? 0
    sum.cache_read_input_tokens     += pass.cache_read_input_tokens     ?? 0
  }
}

/** Why the loop may not start, or null. A cap of NaN would compare false forever and hold nothing. */
function checkBudget(model: string, maxCostUsd: number | undefined): AnthropicFailure | null {
  if (maxCostUsd === undefined) return null
  if (!(maxCostUsd > 0)) return failure('refused', `maxCostUsd is a number of dollars above zero, got ${maxCostUsd}`)
  if (!priceOf(model)) return failure('refused', `${model} has no published price here, so maxCostUsd could not hold it`)
  return null
}

interface Turn {
  /** What was billed as far as the vendor said, whether or not the answer completed. */
  usage:    Partial<Usage>
  model:    string
  message?: MessagesResponse
  /** Raw text of a tool input that was not JSON, by call id. */
  invalidInput: Record<string, string>
  error?:   AnthropicFailure
}

/** One streamed answer, whole or broken. */
async function readTurn(stream: Stream, req: MessagesRequest, signal?: AbortSignal): Promise<Turn> {
  const events: StreamEvent[] = []
  for await (const ev of streamMessage(stream, req, { signal })) events.push(ev)

  const built = assemble(events)
  const start = events.find(e => e.type === 'message_start')?.message
  const turn  = { usage: built.usage, model: start?.model ?? req.model, invalidInput: built.invalidInput }

  const last = events.at(-1)
  if (last?.type === 'stream_error') return { ...turn, error: last.failure }
  // The vendor's own `error` arrives inside a 2xx, so what came before it may have been billed.
  if (last?.type === 'error') return { ...turn, error: { ...failure('server_error', last.error.message), code: last.error.type, indeterminate: true } }
  if (!start) return { ...turn, error: failure('server_error', 'an answer ended without a message_start') }

  const end = events.findLast(e => e.type === 'message_delta')?.delta
  return { ...turn, message: { ...start, content: built.content, stop_reason: built.stopReason, stop_sequence: end?.stop_sequence ?? null, ...(end?.stop_details ? { stop_details: end.stop_details } : {}), usage: built.usage as Usage } }
}

/** One call's result. What goes wrong is told to the model, which asked and can recover. */
async function runTool(tools: ToolTable, call: ToolUseBlock, badInput: string | undefined): Promise<ToolResultBlock> {
  const wrong = (content: string): ToolResultBlock => ({ type: 'tool_result', tool_use_id: call.id, is_error: true, content })
  if (badInput !== undefined) return wrong('the input was not valid JSON, so the tool did not run')
  if (!Object.hasOwn(tools, call.name)) return wrong(`no tool named '${call.name}'`)
  try {
    const out = await tools[call.name](call.input)
    // `JSON.stringify(undefined)` is undefined, for a tool that answers nothing.
    return { type: 'tool_result', tool_use_id: call.id, content: typeof out === 'string' ? out : JSON.stringify(out) ?? '' }
  } catch (e) {
    return wrong(e instanceof Error ? e.message : String(e))
  }
}

/**
 * Turns until the model is done or a limit ends it. The limits are read between
 * a turn's tool results and the next request, so `messages` can always be sent
 * again. A `pause_turn` (a server tool's own loop hit its limit) is resumed as
 * the API asks: the paused turn last, with no user turn after it.
 *
 * The whole conversation is sent each turn, so each request asks the API to
 * cache up to its last block and the next one reads that back. This takes one
 * of the four cache marks a request may carry; a caller's own `cache_control`
 * on the request replaces it.
 */
export async function runToolLoop(stream: Stream, req: MessagesRequest, tools: ToolTable, opts: ToolLoopOptions = {}): Promise<ToolLoopResult> {
  const { maxTurns = 10, maxCostUsd, signal } = opts
  const messages = [...req.messages]
  const usage: UsageSum = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  let message: MessagesResponse | undefined
  let costUsd: number | null = 0
  let turns = 0
  const end = (ending: LoopEnding, error?: AnthropicFailure): ToolLoopResult =>
    ({ ending, ...(message ? { message } : {}), ...(error ? { error } : {}), usage, costUsd, turns, messages })

  const bad = checkBudget(req.model, maxCostUsd)
  if (bad) return end('failed', bad)

  while (true) {
    if (signal?.aborted) return end('stopped')
    if (turns >= maxTurns) return end('turn_limit')
    if (maxCostUsd !== undefined && costUsd !== null && costUsd >= maxCostUsd) return end('over_budget')

    const turn = await readTurn(stream, { cache_control: { type: 'ephemeral' }, ...req, messages }, signal)
    turns++
    addUsage(usage, turn.usage)
    const cost = costOfResponse(turn.model, turn.usage)
    costUsd = costUsd === null || cost === null ? null : costUsd + cost

    if (turn.error) return signal?.aborted ? end('stopped') : end('failed', turn.error)
    message = turn.message!
    messages.push({ role: 'assistant', content: message.content })

    const stop = message.stop_reason
    if (stop !== 'tool_use' && stop !== 'pause_turn') {
      const ending = stop ? ENDING[stop] : undefined
      return ending ? end(ending) : end('failed', failure('server_error', `the answer stopped for a reason this loop does not know: ${stop}`))
    }

    if (stop === 'tool_use') {
      const results: ToolResultBlock[] = []
      for (const call of message.content) {
        if (call.type !== 'tool_use') continue
        // A tool may write; after a stop the rest are answered without running.
        if (signal?.aborted) results.push({ type: 'tool_result', tool_use_id: call.id, is_error: true, content: 'stopped before this ran' })
        else results.push(await runTool(tools, call, turn.invalidInput[call.id]))
      }
      messages.push({ role: 'user', content: results })
    }

    // A fallback model can answer in place of the one that was checked.
    if (maxCostUsd !== undefined && costUsd === null) return end('failed', failure('refused', `${turn.model} answered and has no published price here, so maxCostUsd could not hold it`))
  }
}
