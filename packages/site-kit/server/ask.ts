// server/ask.ts — an owner asks a model for a change across their draft
// (`FJS-D1242`).
//
// The run is Claude Code over a copy of the draft's content, in the box the app
// hands over (`AskBox`): `Edit` and `Write` allowed in that folder and denied
// everywhere else, every settings source and hook off, no shell. It never sees
// the clone, so nothing it does reaches git until it passes.
//
// What a run leaves is graded, then committed. Every file it added, changed or
// removed is held to the rule an owner's own save is (`FJS-D1226`), and to not
// holding the credential, and one refusal drops the run whole. What passes is
// committed to the draft as the asker, on the head the run read. The draft is
// not the live site and Publish is still the gate, so Undo is the review.

import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAsk, type AskEvent } from '@frontierjs/claude'
import { LOCKED_KEYS } from '../src/editable.js'
import { ASK_EFFORT_FORM, ASK_EFFORT_TEXT, askPrompt, isFormAsk } from './ask-prompt.ts'
import { filesUnder, StaleDraft, type Asked, type Author } from './checkout.ts'
import type { EditableRules } from './editable.ts'
import type { AskBox, Engine } from './engine.ts'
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

/** What an ask is told when the app hands the plugin no `ask`. */
export const NOT_SET_UP = 'Ask is not set up yet'

/** The box this site's asks run in, or why there is none. */
export const askBoxFor = async (engine: Engine, site: string): Promise<AskBox | { refused: string }> =>
  await engine.ask?.(site) ?? { refused: NOT_SET_UP }

type AskResult = Extract<AskEvent, { type: 'result' }>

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
 * `dir` the run wrote. A run reaches only `content/`, so a file outside it means
 * that limit failed, and it is refused like any developer file.
 */
export function gradeAsk(rules: EditableRules, dir: string, before: Map<string, string>): string[] {
  const after = new Set(filesUnder(dir))
  const reasons: string[] = []
  for (const path of [...new Set([...before.keys(), ...after])].sort()) {
    const was = before.get(path) ?? null
    const now = after.has(path) ? readFileSync(join(dir, path), 'utf8') : null
    if (was === now) continue
    const why =
      rules.changeRefusal(path, was, now) ??
      (path.endsWith('.md') || rules.isCode(path) ? null : `${path} is a photo, which changes through the page that shows it`)
    if (why) reasons.push(why)
  }
  return reasons
}

/** Every file the run added or changed that holds `secret`, which a preview would show. */
export function leakedFiles(dir: string, before: Map<string, string>, secret: string): string[] {
  if (!secret) return []
  return filesUnder(dir)
    .filter((path) => {
      const now = readFileSync(join(dir, path), 'utf8')
      return now !== before.get(path) && now.includes(secret)
    })
    .sort()
}

const redact = (text: string | null, secret: string): string | null => (text && secret ? text.split(secret).join('[credential]') : text)

/**
 * Run the draft's queued ask. Every failure is written to the status in the
 * words that refused it; none throws, because a retry would spend again.
 * `author` is the asker as a commit names them, read when the ask was queued.
 */
export async function askDraft(engine: Engine, siteId: string, draft: string, author: Author, { timeoutMs = ASK_TIMEOUT_MS } = {}): Promise<AskStatus | null> {
  const { core, rules, formKit } = engine
  const asked = askStatuses(engine.dir, siteId)[draft]
  if (!asked || asked.state !== 'queued') return asked ?? null
  let secret = ''
  const mark = (patch: Partial<AskStatus> & { state: AskStatus['state'] }) =>
    markAsk(engine.dir, siteId, draft, { ...patch, reply: redact(patch.reply ?? null, secret), error: redact(patch.error ?? null, secret) })
  const fail = (error: string) => mark({ state: 'failed', error })

  let dir: string | null = null
  let clear = async () => {}
  try {
    const box = await askBoxFor(engine, siteId)
    if ('refused' in box) return fail(box.refused)
    const { credential } = box
    secret = credential.value
    const site = await engine.sites.system(siteId)
    if (!site) return fail('this site is no longer here')
    const workRoot = box.workRoot ?? tmpdir()
    mkdirSync(workRoot, { recursive: true })
    const run = dir = mkdtempSync(join(workRoot, 'run-'))
    const name = `site-ask-${randomBytes(6).toString('hex')}`

    const { head, blobs } = await core.exportDraftContent(site, draft, run, { components: rules.components })
    const before = new Map([...blobs.keys()].map((path) => [path, readFileSync(join(run, path), 'utf8')]))
    mark({ state: 'running', commit: head })
    clear = async () => { await box.stop?.(name) }
    const bringBack = await box.prepare?.(run, name)

    const page  = asked.page ? { path: asked.page.path, files: pageFiles(asked.page, before) } : null
    const shown = (asked.page?.files ?? []).map((path) => before.get(path) ?? '')
    const guide = rules.components && formKit && isFormAsk(formKit, asked.request, shown)
      ? await core.packedFile(site, head, { pkg: formKit.package, path: formKit.guide })
      : null

    const end = await claudeRun(box, { dir: run, name, timeoutMs,
      prompt: askPrompt({ request: asked.request, locked: LOCKED_KEYS, page }, { components: rules.components, guide }),
      effort: guide ? ASK_EFFORT_FORM : ASK_EFFORT_TEXT,
    })
    if ('error' in end) return mark({ state: 'failed', cost: end.cost, reply: end.reply, error: end.error })
    const { cost, reply } = end
    try {
      await bringBack?.()
    } catch (err) {
      return mark({ state: 'failed', cost, reply, error: `nothing was kept: ${(err as Error).message}` })
    }

    const leaked = leakedFiles(run, before, secret)
    if (leaked.length) return mark({ state: 'failed', cost, reply: null, error: `nothing was kept: ${leaked.join(', ')} would show the Claude credential` })
    const refused = gradeAsk(rules, run, before)
    if (refused.length) return mark({ state: 'failed', cost, reply, error: `nothing was kept: ${refused.join('; ')}` })
    const { tree, files } = await core.treeFromExport(site, head, run, blobs)
    if (!files.length) return mark({ state: 'answered', tree, files, cost, reply })
    try {
      const saved = await core.commitTree(site, draft, { tree, head, message: askMessage(asked.request) }, author)
      return mark({ state: 'kept', tree, files, cost, reply, kept: saved.commit })
    } catch (err) {
      if (err instanceof StaleDraft) return mark({ state: 'failed', cost, reply, error: err.message })
      throw err
    }
  } catch (err) {
    return fail((err as Error).message)
  } finally {
    await clear().catch((err) => engine.log.warn('an ask left something behind in its box', { error: (err as Error).message }))
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
}

type RunEnd = { cost: number | null, reply: string | null }

/** One run in the box, stopped at `timeoutMs`: what it said and cost, with `error` when it did not finish. */
async function claudeRun(box: AskBox, { dir, name, prompt, effort, timeoutMs }:
  { dir: string, name: string, prompt: string, effort: string, timeoutMs: number }): Promise<RunEnd | RunEnd & { error: string }> {
  const texts:  string[] = []
  const errors: string[] = []
  let result: AskResult | null = null
  const run = runAsk({
    root: dir, edit: join(dir, 'content'), bin: box.bin, prompt, effort,
    env: { ...box.envFor(dir, name), [box.credential.name]: box.credential.value },
    onEvent: (e) => {
      if (e.type === 'text' && e.text) texts.push(e.text)
      if (e.type === 'error' && e.text) errors.push(e.text)
      if (e.type === 'result') result = e
    },
  })
  if ('error' in run) return { cost: null, reply: null, error: run.error }
  const timer = setTimeout(() => {
    // Detached, so a signal to the group takes the run's own children with it.
    try { process.kill(-run.child.pid!, 'SIGTERM') } catch {}
    void (async () => box.stop?.(name))().catch(() => {})
  }, timeoutMs)
  await run.done.finally(() => clearTimeout(timer))

  const r = result as AskResult | null
  const end = { cost: r?.cost ?? null, reply: texts.at(-1) ?? null }
  if (r?.ok) return end
  const error = r?.stop === 'error_max_budget_usd'
    ? 'the ask reached its spending limit before it finished'
    : errors.at(-1) ?? (r ? `the run ended without finishing (${r.stop})` : 'the run ended without an answer')
  return { ...end, error }
}
