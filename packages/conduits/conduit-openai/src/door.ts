// src/door.ts — `openaiDoor`: any chat-completions server as a one-answer door.
//
// A door is `@frontierjs/toolbelt/ask`'s contract: one question in, one `Reply`
// out, never a throw, a reason from the closed set when nothing answered. Its
// siblings are `claudeDoor` and `anthropicDoor`, so an app moves a question to
// OpenAI, DigitalOcean, Groq or a local Ollama without changing a line above
// `app.ai` (FJS-D2327).
//
// ─── What differs from the Anthropic door, and why ───────────────────────
// `model` is required: a protocol has no default model. There is no token cap
// option: OpenAI and DigitalOcean read `max_completion_tokens`, Ollama and
// llama.cpp `max_tokens`, so the cap goes in `extra` under the server's own
// spelling. `costUsd` is always null: the same model id has a different price
// on every server, and a zero would read as a free answer.
//
// ─── The one resend ──────────────────────────────────────────────────────
// A 429 was refused before anything ran, so it is sent once more (FJS-D2326).
// A spent quota is also a 429 and is not resent: the next second answers the
// same. A timeout, a dropped connection and a 5xx may have been billed.

import { setTimeout as sleep } from 'node:timers/promises'
import { unanswered } from '@frontierjs/toolbelt/ask'
import type { AskOptions, Door, Question, Reason, Reply } from '@frontierjs/toolbelt/ask'
import { chatCompletion, type Send } from './index.ts'
import type { OpenAIFailure } from './errors.ts'
import type { ChatRequest, ChatResponse } from './types.ts'

export type OpenAIDoorOptions = {
  /** `bindSend(conduit, target.id)`: which server answers. */
  send:   Send
  /** The door's model; a question's own `model` wins. */
  model:  string
  /** The server's own fields, on every request: `{ max_completion_tokens: 500 }`, `{ routing_preference: 'budget' }`. */
  extra?: Record<string, unknown>
}

/** A 429 that carries no `retry-after` is waited out this long before the one resend. */
const RESEND_WAIT_MS = 1_000
/** Past this the caller is better placed to decide than a call holding the question open. */
const RESEND_WAIT_CAP_MS = 30_000

const NO_KEY = "No API key for this server: the credential its target's `ref` names is not set."

/** The reason a failed request is, from the one reader of status and code (`errors.ts`). */
function reasonOf(f: OpenAIFailure): Reason {
  switch (f.kind) {
    // No status: conduit never reached the server because no key resolved.
    case 'auth_failed':       return f.status === undefined ? 'not_set_up' : 'signed_out'
    case 'forbidden':
    case 'model_gone':
    case 'too_long':
    case 'refused':           return f.kind
    case 'client_error':
    case 'invalid_request':   return 'refused'
    // `overloaded` is conduit's concurrency cap: shed locally, and it clears.
    case 'quota':
    case 'rate_limited':
    case 'overloaded':        return 'rate_limited'
    case 'timeout':           return 'timeout'
    case 'connection_failed': return 'lost'
    case 'aborted':           return 'aborted'
    case 'target_not_found':  return 'not_set_up'
    default:                  return 'model_error'
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** True after `ms`, false if `signal` fires first. */
const waited = (ms: number, signal?: AbortSignal) => sleep(ms, true, { signal }).catch(() => false)

function requestFor(question: Question, model: string, extra: Record<string, unknown> = {}): ChatRequest {
  // Sent as the caller wrote it, without OpenAI's `strict`, which refuses any
  // schema holding an optional property.
  const format = question.schema && { response_format: { type: 'json_schema', json_schema: { name: 'answer', schema: question.schema } } }
  return {
    model,
    messages: [
      ...(question.system ? [{ role: 'system' as const, content: question.system }] : []),
      { role: 'user', content: question.prompt },
    ],
    extra: { ...extra, ...format },
  }
}

export function openaiDoor(options: OpenAIDoorOptions): Door {
  return async (question: Question, opts: AskOptions = {}): Promise<Reply> => {
    const t0 = Date.now()
    const requested = opts.model || options.model
    const fail = (reason: Reason, message?: string, detail?: unknown, model = requested): Reply =>
      ({ ok: false, door: 'openai', model, ms: Date.now() - t0, failure: unanswered(reason, message, detail) })
    const failed = (f: OpenAIFailure): Reply => {
      const reason = reasonOf(f)
      return fail(reason, reason === 'not_set_up' && f.kind === 'auth_failed' ? NO_KEY : undefined, f.message)
    }

    try {
      if (opts.signal?.aborted) return fail('aborted')

      const request = requestFor(question, requested, options.extra)
      let sent = await chatCompletion(options.send, request, { signal: opts.signal })
      if (sent.error?.kind === 'rate_limited' && sent.error.status === 429) {
        const wait = sent.error.retryAfterMs ?? RESEND_WAIT_MS
        if (wait > RESEND_WAIT_CAP_MS) return failed(sent.error)
        if (!await waited(wait, opts.signal)) return fail('aborted')
        sent = await chatCompletion(options.send, request, { signal: opts.signal })
      }
      if (sent.error) return failed(sent.error)

      const completion = sent.completion as ChatResponse
      const { message, finish_reason } = completion.choices[0]
      // A router answers with the model it picked, which is the one billed.
      const model = completion.model || requested
      const text  = message.content ?? ''

      if (message.refusal) return fail('refused', message.refusal, undefined, model)
      if (finish_reason === 'content_filter') return fail('refused', undefined, text || 'finish_reason: content_filter', model)
      if (finish_reason === 'length') return fail('cut_off', undefined, text, model)
      if (finish_reason !== 'stop') return fail('model_error', undefined, `finish_reason: ${finish_reason}`, model)

      const u = completion.usage
      const usage = u ? { inputTokens: u.prompt_tokens ?? null, outputTokens: u.completion_tokens ?? null } : null
      const answered = (answer: Record<string, unknown> | string): Reply =>
        ({ ok: true, door: 'openai', model, ms: Date.now() - t0, answer, usage, costUsd: null })

      if (!question.schema) return text.trim() ? answered(text) : fail('no_answer', undefined, text, model)
      let parsed: unknown
      try { parsed = JSON.parse(text) } catch { return fail('no_answer', undefined, text, model) }
      return isObject(parsed) ? answered(parsed) : fail('no_answer', undefined, text, model)
    } catch (e) {
      return fail('lost', undefined, e instanceof Error ? e.message : String(e))
    }
  }
}
