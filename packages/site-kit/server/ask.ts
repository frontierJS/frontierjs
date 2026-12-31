// server/ask.ts — an owner asks a model for a change across their draft
// (`FJS-D1242`, on the Claude API by `FJS-D2657`).
//
// The model edits a map of the draft's content in memory, through the two tools
// in `ask-tools.ts`. It has no disk, no shell and no network, and it never sees
// the clone, so nothing it does reaches git until it passes. The app hands over
// a connection (`AskFor`), never a key.
//
// What a run leaves is graded, then committed. Every file it added or changed is
// held to the rule an owner's own save is (`FJS-D1226`), and one refusal drops
// the run whole. What passes is committed to the draft as the asker, on the head
// the run read. The draft is not the live site and Publish is still the gate, so
// Undo is the review.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runToolLoop, type Stream, type ToolLoopResult } from '@frontierjs/conduit-anthropic'
import { LOCKED_KEYS } from '../src/editable.js'
import { ASK_EFFORT_FORM, ASK_EFFORT_TEXT, ASK_MODEL, askPrompt, isFormAsk } from './ask-prompt.ts'
import { ASK_TOOLS, askTools, writeRefusal } from './ask-tools.ts'
import { filesUnder, StaleDraft, type Asked, type Author } from './checkout.ts'
import type { EditableRules } from './editable.ts'
import type { Engine } from './engine.ts'
import { readStatuses, writeStatuses } from './previews.ts'

export interface AskStatus {
  /**
   * `queued` and `running` are on their way. `kept` is committed to the draft;
   * `answered` changed nothing and its `reply` says why; `failed` says why it
   * did not commit. `undone` is a `kept` the owner reverted.
   */
  state: 'queued' | 'running' | 'answered' | 'failed' | 'kept' | 'undone'
  request: string
  by: string | null
  /** The draft's head the run read, which a save must still find there. */
  commit: string | null
  at: string
  tree: string | null
  files: Asked[]
  reply: string | null
  cost: number | null
  error: string | null
  /** The commit the ask made on the draft, which Undo reverts. */
  kept?: string | null
  /** The page it was asked on, whose files go into the prompt. */
  page?: AskPage | null
}

/** A preview page's address and the content files it shows, its own route first. */
export interface AskPage {
  path: string
  files: string[]
}

export const PAGE_MAX_FILES = 40
/** How much of a page's files goes into a prompt whole; past it a file goes by name and the run reads it. */
export const PAGE_MAX_CHARS = 40_000

/** An ask's page as the editor sent it, or why it is refused; absent is no page. */
export function askPage(rules: EditableRules, raw: unknown): AskPage | null | { refused: string } {
  if (raw == null) return null
  const { path, files } = raw as { path?: unknown; files?: unknown }
  // The address goes into the prompt as written, so a line break there is a line of the prompt.
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the control characters are what this pattern refuses
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 2048 || /[\u0000-\u001f\u007f]/.test(path))
    return { refused: "page.path is a page's address, starting with /" }
  if (!Array.isArray(files) || files.length > PAGE_MAX_FILES) return { refused: `page.files lists at most ${PAGE_MAX_FILES} files` }
  for (const f of files) {
    const why =
      typeof f === 'string' ? (rules.pathRefusal(f) ?? (f.endsWith('.md') || rules.isCode(f) ? null : `${f} is not markdown${rules.components ? ' or a component' : ''}`)) : 'page.files lists paths'
    if (why) return { refused: why }
  }
  return { path, files: [...new Set(files as string[])] }
}

/**
 * The page's files as the run will find them, in order: whole until the budget
 * is spent, then by name (`text: null`). One the draft does not hold is dropped.
 */
export function pageFiles(page: AskPage | null | undefined, before: Map<string, string>): { path: string; text: string | null }[] {
  let left = PAGE_MAX_CHARS
  const out: { path: string; text: string | null }[] = []
  for (const path of page?.files ?? []) {
    const text = before.get(path)
    if (text == null) continue
    const fits = text.length <= left
    if (fits) left -= text.length
    out.push({ path, text: fits ? text : null })
  }
  return out
}

/** A kept ask's commit message: the owner's words, the first line as its subject. */
export function askMessage(request: string): string {
  const first = request.split('\n')[0].trim()
  const subject = `Asked: ${first.length > 60 ? `${first.slice(0, 59)}…` : first}`
  return subject.slice(7) === request ? subject : `${subject}\n\n${request}`
}

/** Longest an ask runs before it is stopped; a stale `running` past twice this is no longer in the way. */
export const ASK_TIMEOUT_MS = 10 * 60 * 1000

export const ASK_MAX_REQUEST = 2000

/** The most one ask may spend, in dollars. A new form is about 60 cents. */
export const ASK_MAX_COST_USD = 2
/** The most requests one ask makes; the forms measured took 5 or 6. */
const ASK_MAX_TURNS = 60
/** Thinking counts toward this, and a whole new component is written in one answer. */
const ASK_MAX_TOKENS = 64_000

/** What an ask is told when the app hands the plugin no `ask`, or has no key to answer with. */
export const NOT_SET_UP = 'Ask is not set up yet'

/** Where this site's asks are sent, or why there is nowhere. */
export const askStreamFor = async (engine: Engine, site: string): Promise<Stream | { refused: string }> =>
  await engine.ask?.(site) ?? { refused: NOT_SET_UP }

const fileOf = (dir: string, site: string) => join(dir, `${site}.asks.json`)

/** Each draft's last ask, by the draft's name. */
export const askStatuses = (dir: string, site: string): Record<string, AskStatus> => readStatuses(fileOf(dir, site))

/** Whether an ask on this draft is still on its way — a new one waits for it. */
export function askBusy(status: AskStatus | undefined, now = Date.now()): boolean {
  if (!status || (status.state !== 'queued' && status.state !== 'running')) return false
  return now - Date.parse(status.at) < 2 * ASK_TIMEOUT_MS
}

function write(dir: string, site: string, draft: string, next: AskStatus): AskStatus {
  writeStatuses(dir, fileOf(dir, site), { ...askStatuses(dir, site), [draft]: next })
  return next
}

/** A new ask on the draft, replacing whatever the last one left. */
export const queueAsk = (dir: string, site: string, draft: string, ask: { request: string, by: string | null, commit: string, page?: AskPage | null }): AskStatus =>
  write(dir, site, draft, { state: 'queued', ...ask, at: new Date().toISOString(), tree: null, files: [], reply: null, cost: null, error: null })

export function markAsk(dir: string, site: string, draft: string, patch: Partial<AskStatus> & { state: AskStatus['state'] }): AskStatus | null {
  const prev = askStatuses(dir, site)[draft]
  if (!prev) return null
  return write(dir, site, draft, { ...prev, ...patch, at: new Date().toISOString(), error: patch.error ?? null })
}

/** A discarded ask: the draft has no ask, and an unkept tree is left for git to collect. */
export function dropAsk(dir: string, site: string, draft: string): void {
  const { [draft]: dropped, ...rest } = askStatuses(dir, site)
  if (dropped) writeStatuses(dir, fileOf(dir, site), rest)
}

/**
 * Why the run's changes cannot be kept, one reason a file, or none when every
 * one is the owner's. `before` is each file as it went out; anything else under
 * `dir` the run wrote. The tools refuse the same changes as they are made, so a
 * reason here means one of them let something past.
 */
export function gradeAsk(rules: EditableRules, dir: string, before: Map<string, string>): string[] {
  const after = new Set(filesUnder(dir))
  const reasons: string[] = []
  for (const path of [...new Set([...before.keys(), ...after])].sort()) {
    const was = before.get(path) ?? null
    const now = after.has(path) ? readFileSync(join(dir, path), 'utf8') : null
    if (was === now) continue
    const why = writeRefusal(rules, path, was, now)
    if (why) reasons.push(why)
  }
  return reasons
}

/** What an ask that did not finish says. Nothing it changed is kept. */
function unfinished({ ending, error, message }: ToolLoopResult): string {
  const why = message?.stop_details?.explanation
  switch (ending) {
    case 'cut_off':     return 'the answer was cut off before it finished: ask for less at once'
    case 'refused':     return `Claude declined this request${why ? `: ${why}` : ''}`
    case 'stopped':     return 'the ask ran out of time before it finished'
    case 'over_budget': return 'the ask reached its spending limit before it finished'
    case 'turn_limit':  return 'the ask took too many steps and was stopped'
    default:            return `Claude did not answer: ${error?.message ?? ending}`
  }
}

/** The last answer's words, which are what the owner reads. */
const replyOf = (message: ToolLoopResult['message']): string | null =>
  message?.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('').trim() || null

/**
 * Run the draft's queued ask. Every failure is written to the status in the
 * words that refused it; none throws, because a retry would spend again.
 * `author` is the asker as a commit names them, read when the ask was queued.
 */
export async function askDraft(engine: Engine, siteId: string, draft: string, author: Author, { timeoutMs = ASK_TIMEOUT_MS } = {}): Promise<AskStatus | null> {
  const { core, rules, formKit } = engine
  const asked = askStatuses(engine.dir, siteId)[draft]
  if (!asked || asked.state !== 'queued') return asked ?? null
  const mark = (patch: Partial<AskStatus> & { state: AskStatus['state'] }) => markAsk(engine.dir, siteId, draft, patch)
  const fail = (error: string) => mark({ state: 'failed', error })

  let dir: string | null = null
  try {
    const stream = await askStreamFor(engine, siteId)
    if ('refused' in stream) return fail(stream.refused)
    const site = await engine.sites.system(siteId)
    if (!site) return fail('this site is no longer here')
    const run = dir = mkdtempSync(join(tmpdir(), 'site-ask-'))

    const { head, blobs } = await core.exportDraftContent(site, draft, run, { components: rules.components })
    const before = new Map([...blobs.keys()].map((path) => [path, readFileSync(join(run, path), 'utf8')]))
    mark({ state: 'running', commit: head })

    const page  = asked.page ? { path: asked.page.path, files: pageFiles(asked.page, before) } : null
    const shown = (asked.page?.files ?? []).map((path) => before.get(path) ?? '')
    const guide = rules.components && formKit && isFormAsk(formKit, asked.request, shown)
      ? await core.packedFile(site, head, { pkg: formKit.package, path: formKit.guide })
      : null

    const files = new Map(before)
    const end = await runToolLoop(stream, {
      model:         ASK_MODEL,
      max_tokens:    ASK_MAX_TOKENS,
      messages:      [{ role: 'user', content: askPrompt({ request: asked.request, locked: LOCKED_KEYS, page }, { components: rules.components, guide }) }],
      tools:         ASK_TOOLS,
      thinking:      { type: 'adaptive' },
      output_config: { effort: guide ? ASK_EFFORT_FORM : ASK_EFFORT_TEXT },
    }, askTools(files, rules), { maxTurns: ASK_MAX_TURNS, maxCostUsd: ASK_MAX_COST_USD, signal: AbortSignal.timeout(timeoutMs) })
    const cost  = end.costUsd
    const reply = replyOf(end.message)
    if (end.ending !== 'finished') return mark({ state: 'failed', cost, reply, error: unfinished(end) })

    for (const [path, text] of files) {
      if (before.get(path) === text) continue
      mkdirSync(dirname(join(run, path)), { recursive: true })
      writeFileSync(join(run, path), text)
    }
    const refused = gradeAsk(rules, run, before)
    if (refused.length) return mark({ state: 'failed', cost, reply, error: `nothing was kept: ${refused.join('; ')}` })
    const { tree, files: changed } = await core.treeFromExport(site, head, run, blobs)
    if (!changed.length) return mark({ state: 'answered', tree, files: changed, cost, reply })
    try {
      const saved = await core.commitTree(site, draft, { tree, head, message: askMessage(asked.request) }, author)
      return mark({ state: 'kept', tree, files: changed, cost, reply, kept: saved.commit })
    } catch (err) {
      if (err instanceof StaleDraft) return mark({ state: 'failed', cost, reply, error: err.message })
      throw err
    }
  } catch (err) {
    return fail((err as Error).message)
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}
