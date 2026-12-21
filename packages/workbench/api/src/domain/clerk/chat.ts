// api/src/domain/clerk/chat.ts
// Asking Clerk's repo a question, as a chat. One thread is open at a time: the
// first question starts a Claude session, each follow-up resumes the session
// the last answer ended in, and "New chat" drops the thread and starts empty.
// A run is read-only (`runAsk`'s default profile: Read, Grep, Glob and a narrow
// Bash, no edit), so an answer can never change the repo; filing one is Keep,
// the ingest's proposal path (`ingest.ts`).
//
// The thread is an append-only ndjson under Workbench's data dir, so a reload
// or an API restart reads it back. A question that was still answering when the
// process went has no end record and reads back as `interrupted`: the child
// was detached from nothing this process can reattach to.
//
// One run at a time. The page polls `status`; the reply grows as the run writes it.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { runAsk } from '@frontierjs/claude'
import { childEnv } from '@frontierjs/junction'
import { clerkDir, env as appEnv, workbenchDir } from '../../core/env.ts'
import { RUN_LIMIT_MS, type KeepInput, type Refused } from './ingest.ts'

export const MAX_QUESTION = 4000
const MAX_STEPS = 60

export type TurnState = 'running' | 'done' | 'failed' | 'interrupted'

type Turn = {
  id: string, question: string, state: TurnState, answer: string, error: string | null,
  session: string | null, steps: string[], startedAt: number, endedAt: number | null,
}

export type Options = {
  root?:    () => string
  bin?:     () => string
  environ?: () => Record<string, string | undefined>
  /** Where the thread is kept; Workbench's `logs/clerk-chat.ndjson` unless a test says. */
  file?:    () => string
  /** Files a turn's answer: the ingest's proposal path. */
  keep?:    (input: KeepInput) => Promise<unknown>
}

/** What `claude -p` is told. Workbench's, not the repo's: the repo's CLAUDE.md is what it follows. */
export const askPrompt = (question: string, followUp: boolean) =>
  `${followUp ? 'Follow-up question' : 'Question'} for this repo, answered per the Ask section of CLAUDE.md. ` +
  'Read index.md first, then the journal days\' summaries, then open only the wiki pages and sources the question needs. ' +
  'Cite each part of the answer with a Markdown link whose target is the file\'s path from the repo root, like [SSH keys](wiki/ssh-keys.md). ' +
  'Mark anything that did not come from the repo with `not in the repo:`. This run is read-only; do not try to change anything.\n\n' +
  question

export function createChat (options: Options = {}) {
  const rootOf  = options.root ?? clerkDir
  const binOf   = options.bin ?? (() => appEnv.CLAUDE_BIN)
  const environ = options.environ ?? (() => childEnv(appEnv))
  const fileOf  = options.file ?? (() => join(workbenchDir(), 'logs', 'clerk-chat.ndjson'))

  let turns: Turn[] | null = null
  let active: { turn: Turn, kill: () => void } | null = null

  const write = (record: Record<string, unknown>) => {
    const file = fileOf()
    mkdirSync(dirname(file), { recursive: true })
    appendFileSync(file, `${JSON.stringify({ ...record, at: Date.now() })}\n`)
  }

  /** The thread from the file: everything after the last `new`, an unfinished turn marked interrupted and closed in the file. */
  function load (): Turn[] {
    if (turns) return turns
    turns = []
    const file = fileOf()
    if (!existsSync(file)) return turns
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      let r: any
      try { r = JSON.parse(line) } catch { continue }
      if (r?.type === 'new') turns = []
      else if (r?.type === 'turn') turns.push({ id: r.id, question: String(r.question), state: 'running', answer: '', error: null, session: null, steps: [], startedAt: r.at, endedAt: null })
      else if (r?.type === 'end') {
        const t = turns.find(x => x.id === r.id)
        if (t) Object.assign(t, { state: r.state, answer: r.answer ?? '', error: r.error ?? null, session: r.session ?? null, steps: r.steps ?? [], endedAt: r.at })
      }
    }
    for (const t of turns) if (t.state === 'running') {
      t.state = 'interrupted'
      t.error = 'The API restarted while this was answering'
      write({ type: 'end', id: t.id, state: t.state, answer: '', error: t.error, session: null, steps: [] })
    }
    return turns
  }

  const view = (t: Turn) => ({
    id: t.id, question: t.question, state: t.state, answer: t.answer, error: t.error, steps: t.steps.slice(-MAX_STEPS),
    elapsedMs: (t.endedAt ?? Date.now()) - t.startedAt,
  })

  function status () {
    const list = load()
    return { running: !!active, turns: list.map(view) }
  }

  /** The session a follow-up resumes: the one the last finished answer ended in. */
  const resumeFrom = (list: Turn[]) => [...list].reverse().find(t => t.state === 'done' && t.session)?.session ?? null

  async function ask (input: unknown): Promise<ReturnType<typeof status> | Refused> {
    const question = typeof input === 'string' ? input.replace(/\r\n/g, '\n').trim() : ''
    if (!question) return { refused: 'Ask a question' }
    if (question.length > MAX_QUESTION) return { refused: `A question is at most ${MAX_QUESTION} characters` }
    if (active) return { refused: 'An answer is still being written' }
    const root = rootOf()
    if (!existsSync(root)) return { refused: `There is no Clerk repo at ${root}` }
    const list = load()
    const session = resumeFrom(list)
    const turn: Turn = { id: crypto.randomUUID(), question, state: 'running', answer: '', error: null, session: null, steps: [], startedAt: Date.now(), endedAt: null }
    list.push(turn)
    write({ type: 'turn', id: turn.id, question })
    const slot = { turn, kill: () => {} }
    active = slot

    const blocks: string[] = []
    let streaming = ''
    let final = ''
    let ended = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // The reply as written so far: finished blocks, then the one being streamed.
    const live = () => [...blocks, streaming].filter(Boolean).join('\n\n')
    const settle = (state: TurnState, error: string | null) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      turn.state = state
      turn.error = error
      turn.answer = (state === 'done' ? (final || blocks[blocks.length - 1] || live()) : live()).trim()
      turn.endedAt = Date.now()
      write({ type: 'end', id: turn.id, state, answer: turn.answer, error, session: turn.session, steps: turn.steps.slice(-MAX_STEPS) })
      if (active === slot) active = null
    }

    const run = runAsk({
      root, prompt: askPrompt(question, !!session), session, partial: true,
      bin: binOf(), env: environ(), effort: null,
      onFrame: frame => { if (frame?.type === 'result' && typeof frame.result === 'string') final = frame.result },
      onEvent: e => {
        if (e.type === 'session') turn.session = e.id
        else if (e.type === 'delta') { streaming += e.text; turn.answer = live() }
        else if (e.type === 'text') { blocks.push(e.text.trim()); streaming = ''; turn.answer = live() }
        else if (e.type === 'tool') turn.steps.push(e.text.replaceAll(`${root}/`, ''))
        else if (e.type === 'error') turn.error = e.text
        else if (e.type === 'result' && !e.ok) turn.error = `The run ended: ${e.stop ?? 'not ok'}`
      },
      onExit: (code, signal) => {
        if (code === 0 && !turn.error) settle('done', null)
        else settle('failed', turn.error ?? (signal ? `The run was stopped (${signal})` : `claude exited with code ${code}`))
      },
    })
    if ('error' in run) { settle('failed', run.error); return status() }
    slot.kill = () => { try { process.kill(-run.child.pid!, 'SIGTERM') } catch { run.child.kill() } }
    timer = setTimeout(() => { turn.error = `The run was stopped after ${RUN_LIMIT_MS / 60000} minutes`; slot.kill() }, RUN_LIMIT_MS)
    return status()
  }

  /** End the thread, stopping an answer in progress; the next question starts a new session. */
  function reset () {
    load()
    active?.kill()
    active = null
    turns = []
    write({ type: 'new' })
    return status()
  }

  /** File one answered turn through the ingest's proposal path. */
  async function keep (id: unknown) {
    const t = load().find(x => x.id === id)
    if (!t) return { refused: 'That answer is not in this chat' } as Refused
    if (t.state !== 'done' || !t.answer || !t.session) return { refused: 'Only a finished answer can be kept' } as Refused
    if (!options.keep) return { refused: 'Keeping an answer is not wired here' } as Refused
    return options.keep({ question: t.question, session: t.session }) as Promise<object | Refused>
  }

  return { ask, status, reset, keep }
}
