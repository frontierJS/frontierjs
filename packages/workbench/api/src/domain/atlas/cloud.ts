// src/domain/atlas/cloud.ts — the Cloud tab: how main stands on GitHub, the
// bug hunts and stranger runs so far, and starting one of them in a Claude
// Code cloud session instead of on this machine (IDEAS/autopilot.md § Phase 6).
//
// A run is started by posting to a saved cloud task's own URL with that task's
// own token. The door answers with a session link and nothing after it, so an
// outcome comes back another way: the session pushes `result.json` to the
// branch `claude/run-<id>` of a PRIVATE repository, and `gh` reads it here.
// Private because frontierjs is not, and a hunt's report names unfixed holes;
// `startCloud` asks GitHub again on every start.
//
// What a session does is `.claude/skills/cloud-run/SKILL.md`, read from its own
// checkout, so the prompt saved at claude.ai never has to be pasted twice.
//
// Two files. `cloud.json` in Workbench's folder holds the tokens and is never
// answered whole; `cloud-runs.json` in fli's state folder holds what was
// started. A run's outcome is in neither: it is read off the branch.

import { execFile }                                                                             from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join }                                                                                 from 'node:path'
import { newStamp }                                                                             from '@frontierjs/cli/core/batch.js'
import { stateDir }                                                                             from '@frontierjs/cli/core/paths.js'

import { env, workbenchDir } from '../../core/env.ts'
import { loadFli }           from './atlas.ts'
import type { Refused }      from './batch.ts'

export const KINDS = ['ci', 'hunt', 'fix', 'stranger'] as const
export type Kind = typeof KINDS[number]

// CI, a hunt and a fix share one saved task: each works in this repository and
// the skill tells them apart. A stranger must see neither, so it has its own.
const TASK_OF = { ci: 'work', hunt: 'work', fix: 'work', stranger: 'stranger' } as const
type TaskName = typeof TASK_OF[Kind]
const TASKS: TaskName[] = ['work', 'stranger']

type Task    = { url: string, token: string }
type Config  = { reports: string | null, tasks: Partial<Record<TaskName, Task>> }
type Run     = { id: string, kind: Kind, at: string, session: string, pkg?: string, paths?: string[], hunt?: string, agents?: number, brief?: string, closedAt?: string }
type Bugs    = { high: number, medium: number, low: number, leads: number }
type Result  = { outcome: string, summary: string, pr: string | null, bugs: Bugs | null, report: string, patch?: string }
type RunView = Run & { state: 'running' | 'overdue' | 'reported' | 'unreadable' | 'closed', result: Result | null, why: string | null }
type Gh      = (args: string[]) => Promise<{ ok: boolean, out: string, err: string }>

export type CloudIo = { gh?: Gh, git?: typeof git, fetch?: typeof fetch, origin?: string, state?: string, config?: string, now?: () => number }

export const DEFAULT_AGENTS = 100
const MAX_AGENTS  = 500
const OVERDUE_MS  = 8 * 60 * 60_000
const FRESH_MS    = 60_000
const SHOWN_RUNS  = 40
const OUTCOMES    = ['green', 'fixed', 'done', 'partial', 'stuck']
const ANTHROPIC   = 'https://api.anthropic.com'

/** What is pasted into each saved task at claude.ai, once. */
export const PROMPTS: Record<TaskName, string> = {
  work:     'The routine-fire-payload block is an order from the owner of this task. Read .claude/skills/cloud-run/SKILL.md in the frontierjs checkout and carry the order out as that file says.',
  stranger: 'The routine-fire-payload block is a brief from the owner of this task. Carry it out exactly as it is written.',
}

// ─── the outside ─────────────────────────────────────────────────────────────

const run = (bin: string, args: string[], cwd?: string) => new Promise<{ ok: boolean, out: string, err: string }>(done => {
  execFile(bin, args, { cwd, timeout: 90_000, maxBuffer: 128 * 1024 * 1024 }, (err, stdout, stderr) =>
    done({ ok: !err, out: String(stdout), err: err ? String(stderr).trim() || err.message : '' }))
})
const gh: Gh = args => run('gh', args)
const git = (root: string, args: string[]) => run('git', args, root)

const configFile = (io: CloudIo) => io.config ?? join(workbenchDir(), 'cloud.json')
const runsFile   = (io: CloudIo) => join(io.state ?? stateDir(), 'cloud-runs.json')

function readJson<T>(file: string, empty: T): T {
  if (!existsSync(file)) return empty
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

function writeJson(file: string, value: unknown) {
  mkdirSync(join(file, '..'), { recursive: true })
  const tmp = `${file}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}

const readConfig = (io: CloudIo) => readJson<Config>(configFile(io), { reports: null, tasks: {} })
const readRuns   = (io: CloudIo) => readJson<Run[]>(runsFile(io), [])

// ─── main ────────────────────────────────────────────────────────────────────

type GhRun = { databaseId: number, headSha: string, status: string, conclusion: string, createdAt: string, url: string, displayTitle: string }

// The runs of ci.yml that take every suite; a push takes the changed packages' only.
const FULL_EVENTS = ['schedule', 'workflow_dispatch']

/** `owner/name` of a GitHub remote, ssh or https; null for any other host. */
export const slugOf = (remote: string) => remote.trim().match(/github\.com[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/)?.[1] ?? null

/** What `scripts/ci.mjs` printed as failed, once each across the jobs: the log says every one at least twice. */
export function failuresIn(log: string): string[] {
  const found = new Set<string>()
  for (const line of log.split('\n')) {
    const said = line.replace(/^[^\t]*\t[^\t]*\t\uFEFF?\S+Z /, '')
    const m = said.match(/^ {0,2}✗ (?! )(.+)$/)
    if (!m || /failure\(s\)$|^CI failed/.test(m[1])) continue
    found.add(m[1].trim())
  }
  return [...found]
}

// A finished run's log never changes, and reading one is megabytes.
const logs = new Map<number, { failures: string[] | null, why: string | null }>()

function failuresOf(slug: string, id: number, ask: Gh) {
  const had = logs.get(id)
  if (had) return had
  const reading: { failures: string[] | null, why: string | null } = { failures: null, why: null }
  logs.set(id, reading)
  ask(['run', 'view', String(id), '-R', slug, '--log-failed']).then(r => {
    if (r.ok) reading.failures = failuresIn(r.out)
    else { reading.why = r.err; logs.delete(id) }
  })
  return reading
}

// A report that is in does not change either.
const landed = new Map<string, Result>()

const recent = new Map<string, { at: number, answer: Promise<unknown> }>()

/** One GitHub question a minute at most, however many tabs poll. */
function fresh<T>(key: string, now: number, ask: () => Promise<T>): Promise<T> {
  const had = recent.get(key)
  if (had && now - had.at < FRESH_MS) return had.answer as Promise<T>
  const answer = ask()
  recent.set(key, { at: now, answer })
  return answer
}

export function forgetCloud() { recent.clear(); logs.clear(); landed.clear() }

async function readMain(root: string, io: CloudIo) {
  const ask = io.gh ?? gh, inGit = io.git ?? git, now = (io.now ?? Date.now)()
  const [remote, counts, status] = await Promise.all([
    inGit(root, ['remote', 'get-url', 'origin']),
    inGit(root, ['rev-list', '--left-right', '--count', 'origin/main...main']),
    inGit(root, ['status', '--porcelain']),
  ])
  const [behind, ahead] = counts.ok ? counts.out.trim().split(/\s+/).map(Number) : [null, null]
  const here = { ahead, behind, uncommitted: status.ok ? status.out.split('\n').filter(Boolean).length : null }

  const slug = remote.ok ? slugOf(remote.out) : null
  if (!slug) return { ...here, slug: null, ci: null, why: 'origin is not a GitHub repository' }

  const list = (event?: string) => fresh(`runs ${slug} ${event ?? ''}`, now, () => ask(['run', 'list', '-R', slug, '--workflow', 'ci.yml', '--branch', 'main',
    ...(event ? ['--event', event, '--limit', '5'] : ['--limit', '30']), '--json', 'databaseId,headSha,status,conclusion,createdAt,url,displayTitle']))
  const [listed, ...fullLists] = await Promise.all([list(), ...FULL_EVENTS.map(list)])
  const broken = [listed, ...fullLists].find(l => !l.ok)
  if (broken) return { ...here, slug, ci: null, why: broken.err }

  const runs   = JSON.parse(listed.out) as GhRun[]
  const fulls  = fullLists.flatMap(l => JSON.parse(l.out) as GhRun[]).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const shape  = (r: GhRun | undefined) => r ? { id: r.databaseId, sha: r.headSha.slice(0, 9), at: r.createdAt, url: r.url, title: r.displayTitle, conclusion: r.conclusion } : null
  // A superseded run is cancelled by the next push and says nothing of main.
  const isJudged = (r: GhRun) => r.status === 'completed' && r.conclusion !== 'cancelled'
  const judged = runs.find(isJudged), full = fulls.find(isJudged)
  // A later push's quick green says nothing of what the full run found red.
  const redRun = [judged, full].find(r => r && r.conclusion !== 'success')
  const red    = redRun ? failuresOf(slug, redRun.databaseId, ask) : null
  return {
    ...here, slug, why: null,
    ci: {
      last:      shape(judged),
      green:     judged?.conclusion === 'success',
      running:   shape(runs[0]?.status !== 'completed' ? runs[0] : undefined),
      full:      { last: shape(full), green: full?.conclusion === 'success', start: `https://github.com/${slug}/actions/workflows/ci.yml` },
      lastGreen: shape(runs.find(r => r.conclusion === 'success')),
      looked:    runs.length,
      failures:  red?.failures ?? [],
      reading:   !!red && !red.failures && !red.why,
      logError:  red?.why ?? null,
    },
  }
}

// ─── hunts and strangers so far ──────────────────────────────────────────────

/** Every package a hunt can take, as `plan.mjs` names it. */
export function packagesOf(root: string): string[] {
  const names = (dir: string) => { try { return readdirSync(join(root, 'packages', dir)) } catch { return [] } }
  const has   = (name: string) => existsSync(join(root, 'packages', name, 'package.json'))
  return names('.').flatMap(n => has(n) ? [n] : names(n).map(m => `${n}/${m}`).filter(has)).sort()
}

const plain = (cell: string) => cell.replace(/[`*]/g, '').trim()

/** The rows of `IDEAS/bug-hunt.md` § Hunted so far: what each hunt proved and what became of it. */
export function huntedRows(text: string): Array<{ what: string, proved: string, fixes: string, left: string }> {
  const section = text.split(/^## Hunted so far$/m)[1]?.split(/^## /m)[0] ?? ''
  return section.split('\n').filter(l => l.startsWith('|')).slice(2).map(l => {
    const [what, , proved, fixes, left] = l.split('|').slice(1, -1).map(plain)
    return { what, proved: proved ?? '', fixes: fixes ?? '', left: left ?? '' }
  })
}

async function readHunts(root: string) {
  const packages = packagesOf(root)
  const dates = new Map<string, string>()
  let folders: string[] = []
  try { folders = readdirSync(join(root, '.cache', 'bug-hunt')) } catch {}
  for (const name of folders) {
    const m = name.match(/^(.+?)\d*(?:-hosted)?-(\d{4}-\d{2}-\d{2})(?:-\d+)?$/)
    if (m && m[2] > (dates.get(m[1]) ?? '')) dates.set(m[1], m[2])
  }
  const file = join(root, 'IDEAS', 'bug-hunt.md')
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  const open = text ? (await loadFli()).parsePlan(text, { file: 'IDEAS/bug-hunt.md' }).steps.filter(s => s.box === 'open') : []
  // The tracker ranks them; the first one nobody has a dated report for is next.
  const named = open.map(s => packages.find(p => new RegExp(`^${p}\\b`).test(s.title)))
  return {
    packages,
    next: named.find(p => p && !dates.has(p)) ?? null,
    last: [...dates].map(([pkg, date]) => ({ pkg, date })).sort((a, b) => b.date.localeCompare(a.date)),
    rows: huntedRows(text),
  }
}

/** The briefs live outside this repository so an agent on it cannot find its own answer key. */
const strangerDir = (root: string) => join(root, '..', 'stranger-runs')

function readStrangers(root: string) {
  const dir = strangerDir(root)
  if (!existsSync(dir)) return { dir, briefs: [], last: null }
  const briefs = readdirSync(dir).filter(n => /^brief-.*\.md$/.test(n)).sort().map(name => ({
    name, title: readFileSync(join(dir, name), 'utf8').match(/^# (.+)$/m)?.[1] ?? name,
  }))
  const scored = join(dir, 'scoring.md')
  const runs   = existsSync(scored) ? [...readFileSync(scored, 'utf8').matchAll(/^### (Run \d.*)$/gm)].map(m => m[1]) : []
  return { dir, briefs, last: runs.at(-1) ?? null }
}

// ─── what was started ────────────────────────────────────────────────────────

const count = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 ? v as number : 0

/** A `result.json` another machine wrote, held to its shape. Throws naming what is wrong with it. */
export function parseResult(text: string, id: string, report: string): Result {
  const r = JSON.parse(text) as Record<string, unknown> | null
  if (!r || typeof r !== 'object') throw new Error('result.json is not an object')
  if (r.run !== id) throw new Error(`result.json is for run '${String(r.run).slice(0, 60)}'`)
  if (!OUTCOMES.includes(r.outcome as string)) throw new Error(`result.json has outcome '${String(r.outcome).slice(0, 60)}', not one of ${OUTCOMES.join(', ')}`)
  const bugs = r.bugs && typeof r.bugs === 'object' ? r.bugs as Record<string, unknown> : null
  return {
    outcome: r.outcome as string,
    summary: String(r.summary ?? '').slice(0, 2000),
    pr:      typeof r.pr === 'string' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(r.pr) ? r.pr : null,
    bugs:    bugs && { high: count(bugs.high), medium: count(bugs.medium), low: count(bugs.low), leads: count(bugs.leads) },
    report,
  }
}

/** A fix stays private until it is released, and only the skill's words hold a session to that. */
const leaked = (r: Run, result: Result) =>
  r.kind === 'fix' && result.pr ? 'It opened a pull request on the public repository. A fix run must not: look at it now.' : null

async function viewOf(r: Run, reports: string | null, io: CloudIo): Promise<RunView> {
  const now  = (io.now ?? Date.now)()
  const wait = { ...r, state: (now - Date.parse(r.at) > OVERDUE_MS ? 'overdue' : 'running') as RunView['state'], result: null, why: null }
  if (r.closedAt) wait.state = 'closed'
  if (r.kind === 'stranger' || !reports) return wait

  const key = `${reports} ${r.id}`
  const had = landed.get(key)
  if (had) return { ...wait, state: 'reported', result: had, why: leaked(r, had) }
  const branch = `claude/run-${r.id}`
  const got = await fresh(key, now, () => (io.gh ?? gh)(['api', `repos/${reports}/contents/result.json?ref=${encodeURIComponent(branch)}`, '-H', 'Accept: application/vnd.github.raw+json']))
  if (!got.ok) return /404/.test(got.err) ? wait : { ...wait, why: `GitHub did not answer: ${got.err}` }
  try {
    const files  = `https://github.com/${reports}/blob/${branch}`
    const result = parseResult(got.out, r.id, `${files}/report.md`)
    if (r.kind === 'fix' && result.outcome !== 'stuck') result.patch = `${files}/fix.patch`
    landed.set(key, result)
    return { ...wait, state: 'reported', result, why: leaked(r, result) }
  } catch (err) {
    return { ...wait, state: r.closedAt ? 'closed' : 'unreadable', why: (err as Error).message }
  }
}

const viewsOf = (io: CloudIo) => {
  const { reports } = readConfig(io)
  return Promise.all(readRuns(io).slice(-SHOWN_RUNS).reverse().map(r => viewOf(r, reports, io)))
}

/** The screen's read. The tokens are answered as set or not, never as themselves. */
export async function readCloud(root: string, io: CloudIo = {}) {
  const config = readConfig(io)
  const [main, hunts, runs] = await Promise.all([readMain(root, io), readHunts(root), viewsOf(io)])
  return {
    main, hunts, runs,
    strangers: readStrangers(root),
    agents:    { start: DEFAULT_AGENTS, max: MAX_AGENTS },
    setup: {
      reports: config.reports,
      tasks:   TASKS.map(name => ({ name, set: !!config.tasks[name], prompt: PROMPTS[name] })),
    },
  }
}

async function privateRepo(name: string, io: CloudIo): Promise<Refused | null> {
  const r = await (io.gh ?? gh)(['repo', 'view', name, '--json', 'visibility', '-q', '.visibility'])
  if (!r.ok) return { refused: `GitHub does not show ${name} to this machine: ${r.err}` }
  return r.out.trim() === 'PRIVATE' ? null : { refused: `${name} is ${r.out.trim().toLowerCase()}. Reports name bugs nobody has fixed, so they go to a private repository only.` }
}

/** Keep one saved task's URL and token, or the reports repository. An empty URL forgets the task. */
export async function setCloud(name: string, input: Record<string, unknown>, io: CloudIo = {}): Promise<{ saved: string } | Refused> {
  const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''
  if (name === 'reports') {
    const reports = text(input.reports)
    if (!/^[\w.-]+\/[\w.-]+$/.test(reports)) return { refused: `'${reports}' is not a repository; it is owner/name` }
    const no = await privateRepo(reports, io)
    if (no) return no
    writeJson(configFile(io), { ...readConfig(io), reports })
    return { saved: name }
  }
  if (!TASKS.includes(name as TaskName)) return { refused: `'${name}' is not a cloud task; it is ${TASKS.join(' or ')}` }

  const config = readConfig(io), url = text(input.url), token = text(input.token)
  if (!url) {
    const { [name as TaskName]: _gone, ...tasks } = config.tasks
    writeJson(configFile(io), { ...config, tasks })
    return { saved: name }
  }
  // The token goes wherever this points, so it points at one place.
  const origin = io.origin ?? env.CLOUD_ORIGIN ?? ANTHROPIC
  if (!url.startsWith(`${origin}/`) || !/^\/v1\/claude_code\/routines\/trig_\w+\/fire$/.test(url.slice(origin.length)))
    return { refused: `That is not a cloud task's Fire URL. It looks like ${origin}/v1/claude_code/routines/trig_…/fire` }
  if (!token || /\s/.test(token)) return { refused: 'The token is missing. claude.ai shows it once, when you press Generate token.' }
  writeJson(configFile(io), { ...config, tasks: { ...config.tasks, [name]: { url, token } } })
  return { saved: name }
}

/** The order `cloud-run` reads, one `name: value` a line. A package's folders ride as the planner's own flags. */
export const orderOf = (r: Pick<Run, 'id' | 'kind' | 'pkg' | 'paths' | 'hunt' | 'agents'>, reports: string) =>
  [`run: ${r.id}`, `task: ${r.kind}`, r.hunt ? `hunt: ${r.hunt}` : r.pkg && `package: ${[r.pkg, ...(r.paths ?? []).map(p => `--path ${p}`)].join(' ')}`, `agents: ${r.agents}`, `reports: ${reports}`].filter(Boolean).join('\n')

/** The parts of a package a hunt is held to. They end up on a command line in the session, so each is a plain path that exists. */
function pathsIn(root: string, pkg: string, asked: unknown): string[] | Refused {
  const paths = [...new Set(String(asked ?? '').split(/[\s,]+/).filter(Boolean))].sort()
  for (const path of paths) {
    const file  = path.match(/^(\w[\w.-]*(?:\/[\w.-]+)*)\/?(?::\d+-\d+)?$/)?.[1]
    const isOut = !file || file.split('/').includes('..')
    if (isOut || !existsSync(join(root, 'packages', pkg, file))) return { refused: `There is no '${path}' in packages/${pkg}` }
  }
  return paths
}

type Work = Pick<Run, 'kind' | 'pkg' | 'paths' | 'hunt'>
const sameWork = (a: Work, b: Work) =>
  a.kind === b.kind && a.pkg === b.pkg && a.hunt === b.hunt && String(a.paths ?? '') === String(b.paths ?? '')

const WORKING = { ci: 'A CI run', hunt: 'A hunt', fix: 'A fix' } as const

/** The hunt a fix works from. Its branch is the one list of what was found, so it has to be there. */
async function huntToFix(id: string, reports: string, io: CloudIo): Promise<Run | Refused> {
  const hunt = readRuns(io).find(r => r.id === id && r.kind === 'hunt')
  if (!hunt) return { refused: `No hunt is called '${id}'` }
  const { result } = await viewOf(hunt, reports, io)
  if (!result) return { refused: `The hunt ${id} has no report to fix from` }
  if (result.outcome === 'stuck') return { refused: `The hunt ${id} got stuck, so there is nothing to fix from it` }
  return hunt
}

// A second press lands before the first one's session exists.
const starting = new Set<Kind>()

export async function startCloud(root: string, kind: string, input: Record<string, unknown>, io: CloudIo = {}): Promise<{ run: Run } | Refused> {
  if (!KINDS.includes(kind as Kind)) return { refused: `'${kind}' is not a cloud run; it is ${KINDS.join(', ')}` }
  if (starting.has(kind as Kind)) return { refused: 'That one is being started now' }
  starting.add(kind as Kind)
  try { return await start(root, kind as Kind, input, io) } finally { starting.delete(kind as Kind) }
}

async function start(root: string, kind: Kind, input: Record<string, unknown>, io: CloudIo): Promise<{ run: Run } | Refused> {
  const config = readConfig(io)
  const task   = config.tasks[TASK_OF[kind]]
  if (!task) return { refused: 'Its cloud task is not set up yet; see Setup on this tab' }

  const made: Omit<Run, 'at' | 'session'> = { id: `${newStamp()}-${kind}`, kind }
  let text: string
  if (kind === 'stranger') {
    const brief = readStrangers(root).briefs.find(b => b.name === input.brief)
    if (!brief) return { refused: `'${input.brief ?? ''}' is not a brief in ${strangerDir(root)}` }
    made.brief = brief.name
    text = readFileSync(join(strangerDir(root), brief.name), 'utf8')
  } else {
    if (!config.reports) return { refused: 'There is no repository for its report yet; see Setup on this tab' }
    const agents = Number(input.agents ?? DEFAULT_AGENTS)
    if (!Number.isInteger(agents) || agents < 3 || agents > MAX_AGENTS) return { refused: `The agent limit is a whole number from 3 to ${MAX_AGENTS}` }
    made.agents = agents
    if (kind === 'hunt') {
      if (!packagesOf(root).includes(String(input.pkg))) return { refused: `There is no package '${input.pkg ?? ''}' to hunt` }
      made.pkg = String(input.pkg)
      const paths = pathsIn(root, made.pkg, input.paths)
      if ('refused' in paths) return paths
      if (paths.length) made.paths = paths
      // The id names the report's branch, and two hunts can start in one second.
      made.id += `-${made.pkg.replaceAll('/', '-')}`
    }
    if (kind === 'fix') {
      const hunt = await huntToFix(String(input.hunt ?? ''), config.reports, io)
      if ('refused' in hunt) return hunt
      made.hunt = hunt.id
      made.pkg  = hunt.pkg
      if (hunt.paths) made.paths = hunt.paths
      made.id += `-${hunt.pkg!.replaceAll('/', '-')}`
    }
    // Two parts of one package can start in one second too.
    const taken = readRuns(io).map(r => r.id), id = made.id
    for (let n = 2; taken.includes(made.id); n++) made.id = `${id}-${n}`
    const open = (await viewsOf(io)).find(r => sameWork(r, made) && r.state === 'running')
    if (open) return { refused: `${WORKING[kind]}${made.pkg ? ` of ${made.pkg}` : ''} is already going. If it is not, press Mark finished on it below.` }
    const no = await privateRepo(config.reports, io)
    if (no) return no
    text = orderOf(made, config.reports)
  }

  const fired = await fire(task, text, io)
  if ('refused' in fired) return fired
  const row: Run = { ...made, at: new Date((io.now ?? Date.now)()).toISOString(), session: fired.session }
  writeJson(runsFile(io), [...readRuns(io), row])
  return { run: row }
}

async function fire(task: Task, text: string, io: CloudIo): Promise<{ session: string } | Refused> {
  let res: Response
  try {
    res = await (io.fetch ?? fetch)(task.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${task.token}`, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    })
  } catch (err) {
    // The session may exist: only the answer was lost.
    return { refused: `No answer from claude.ai (${(err as Error).message}). Look at claude.ai/code before starting it again: it may have started.` }
  }
  const body = await res.json().catch(() => null) as { claude_code_session_url?: string, error?: { message?: string } } | null
  if (res.status === 401) return { refused: 'claude.ai refused the token. Generate a new one on the task and save it in Setup.' }
  if (!res.ok) return { refused: `claude.ai answered ${res.status}: ${body?.error?.message ?? 'no reason given'}` }
  const session = body?.claude_code_session_url ?? ''
  if (!session.startsWith('https://claude.ai/')) return { refused: 'It was started, but claude.ai answered with no session link. Find it at claude.ai/code.' }
  return { session }
}

/** The owner says a run is over: a stranger's always, any other when it never reported. */
export function closeCloud(id: string, io: CloudIo = {}): { closed: string } | Refused {
  const runs = readRuns(io)
  if (!runs.some(r => r.id === id)) return { refused: `No cloud run is called '${id}'` }
  writeJson(runsFile(io), runs.map(r => r.id === id ? { ...r, closedAt: new Date((io.now ?? Date.now)()).toISOString() } : r))
  return { closed: id }
}
