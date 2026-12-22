// src/domain/atlas/ask.ts — one read-only conversation with Claude about one
// thing on an Atlas screen: a question being ruled (`explain`), or a batch
// being reviewed (`askBatch`).
//
// `@frontierjs/claude`'s `runAsk` with no widening, so the argv is what keeps
// it read-only. A follow-up resumes the session. Held in this process: a
// restart loses the conversation, which costs one press.

import { SESSION } from '@frontierjs/cli/core/autopilot.js'
import { runAsk }  from '@frontierjs/claude'

export type Turn = { ask: string | null, text: string, steps: number, doing: string }
export type Thread = {
  id: string, state: 'working' | 'done' | 'error', turns: Turn[], cost: number, error: string | null, startedAt: string,
}
export type Threads = Map<string, Thread & { session: string | null }>

const ASK_MAX = 2000

/** The thread as a screen draws it: a copy, without the session id. */
export function shownThread(threads: Threads, id: string): Thread | null {
  const held = threads.get(id)
  if (!held) return null
  const { session, ...shown } = held
  return { ...shown, turns: held.turns.map(t => ({ ...t })) }
}

type AskInput = {
  root: string, ask: string, bin?: string
  /** The prompt, told whether it resumes a session that has already been given the setting. */
  prompt: (resuming: boolean) => string
  /** What to do with a finished answer; what it returns is what the screen shows, and a throw is the thread's error. */
  answered?: (text: string) => string
}

/** One more turn on thread `id`, starting it when there is none. */
export function ask(threads: Threads, id: string, { root, ask, bin, prompt, answered }: AskInput): Thread | { refused: string } {
  if (ask.length > ASK_MAX) return { refused: `that is ${ask.length} characters; ${ASK_MAX} is the limit` }
  const entry = threads.get(id) ?? { id, state: 'working' as const, turns: [], cost: 0, error: null, startedAt: new Date().toISOString(), session: null }
  if (entry.turns.length && entry.state === 'working') return { refused: 'Claude is still answering the last one' }
  const turn: Turn = { ask: ask || null, text: '', steps: 0, doing: '' }

  const run = runAsk({ root, prompt: prompt(!!entry.session), session: entry.session, bin, ...SESSION, onEvent: e => {
    if (e.type === 'session') entry.session = e.id
    // Text before a tool call is narration ("let me read the paper"); the
    // last text block is the answer.
    if (e.type === 'text')    turn.text = e.text
    if (e.type === 'tool')    { turn.steps++; turn.doing = e.text }
    if (e.type === 'result' && !e.ok) entry.error = `Claude stopped before finishing (${e.stop ?? 'unknown'})`
    if (e.type === 'result')  entry.cost += e.cost ?? 0
    if (e.type === 'error')   entry.error = e.text
  } })
  if ('error' in run) return { refused: run.error }

  entry.state = 'working'
  entry.error = null
  entry.turns.push(turn)
  threads.set(id, entry)
  run.done.then(code => {
    if (!entry.error && !code && answered) {
      try { turn.text = answered(turn.text) } catch (err) { entry.error = (err as Error).message }
    }
    entry.state = entry.error || code ? 'error' : 'done'
  })
  return shownThread(threads, id)!
}
