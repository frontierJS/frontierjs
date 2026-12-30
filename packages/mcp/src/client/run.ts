/*
 * src/client/run.ts — one command line, run against an app's `/mcp`.
 *
 * The command tree is `tools/list` at the caller's standing, read when the
 * program starts (`FJS-D396`), so a command the caller may not run is absent
 * rather than refused — and absent is said as *not offered at your standing, or
 * does not exist*, since the two cannot be told apart from here and *unknown
 * command* would be a claim this side cannot make.
 *
 * Four commands are the program's own and never reach the app: `login`,
 * `logout`, `profiles` and `use`. They win over a service of the same name.
 *
 * Global flags are read before the command, and after it only where the
 * command has no flag of that name: a model may have a column called
 * `workspace`, and its filter must not become the tenant switch.
 *
 * What a run connects with is `target.ts`'s: `--profile`, then a whole connection
 * from the environment, then the profile this folder names, then the only one.
 * `--all-profiles` asks every one, for a command that only reads.
 *
 * `--await` holds the call until the jobs it started are finished — the app
 * finds them by the call's correlation id and holds the call open
 * (`FJS-D406`); this side only asks, shows progress on stderr, and reports.
 *
 * A call answering one row is followed on stderr by its breadcrumbs — the transitions
 * the row's state allows and the rows it points at, each as the command line
 * that runs it. The app computes them at the caller's standing (`FJS-D398`);
 * this side only spells them in its own argv, so stdout stays the data.
 *
 * Exit codes, so a script can branch without reading prose:
 *   0 ok · 1 the app refused or failed the call, or an awaited job failed or
 *   was still running when the wait gave up · 2 usage — an unknown command or
 *   flag, a value its type cannot hold, not signed in · 3 unreachable.
 */

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { commandFor, parseArgs, ArgvError, type Command, type ToolListing, type ParseOptions } from './argv.ts'
import { maskToken, type ProfileFile, type ProfileStore } from './profiles.ts'
import { profileNamed, targetOf, targetText, TargetError, type Asked, type Endpoint, type Target } from './target.ts'
import { cacheKey, type ToolCache } from './cache.ts'
import { isListResult } from '@frontierjs/junction/envelope'
import { routeOffered, CallRefused, type Route } from './routes.ts'

export interface RunOptions extends ParseOptions {
  /** The app's MCP endpoint — `/mcp` under whatever prefix the app mounts. */
  url?:          string
  /** A Bearer credential: an API key (`FJS-D402`) or a session token. */
  token?:        string
  /** The header the app reads its tenant from, where it has one (`FJS-D399`). */
  tenantHeader?: string
  /** The tenant, unless `--workspace` or the profile names one. */
  tenant?:       string
  /** The program's name, as a person types it — the agent guide's command lines. */
  name?:         string
  /** The endpoint `login` uses when none is given — the app's `cli/config/`. */
  defaultUrl?:   string
  /** Ask a person for a secret, unechoed. Given only when stdin is a terminal — a pipe goes through `readStdin`. */
  readSecret?:   (prompt: string) => Promise<string>
  /** The profile this folder or shell names, unless `--profile` does. */
  profile?:      string
  /** The variable it is named with. */
  profileVar?:   string
  /** Where profiles live. Without one, `login` and its siblings are refused. */
  store?:        ProfileStore
  /** The command tree between runs of a deployed app. Without one, always live. */
  cache?:        ToolCache
  /** The app's hand-written commands (`cli/src/routes/`); each wins over a derived one of its name. */
  routes?:       Route[]
  /** One line per decision worth seeing — where the tree came from. */
  trace?:        (line: string) => void
  out:           (text: string) => void
  err:           (text: string) => void
  /** Injected by a test; the real one is `@modelcontextprotocol/client`. */
  connect?:      (url: URL, headers: Record<string, string>) => Promise<Connection>
}

export interface Connection {
  /** The build the app stated on its last response (`x-frontier-build`), or null. */
  build?(): string | null
  listTools(): Promise<ToolListing[]>
  callTool(name: string, args: Record<string, unknown>, opts?: CallOptions): Promise<CallAnswer>
  close(): Promise<void>
}

export interface CallOptions {
  /** Hold the call until the jobs it started are terminal (`FJS-D406`). */
  await?:      boolean
  onProgress?: (message: string) => void
}

export interface AwaitedJob { id: string; name: string; status: string; attempts: number; error: string | null }

/** One next step the app offered after a one-row answer — `_meta['frontierjs/breadcrumbs']`. */
export type Breadcrumb =
  | { kind: 'transition'; tool: string; args: { id: unknown }; transition: string; field: string; to: string }
  | { kind: 'belongsTo';  tool: string; args: { id: unknown }; relation: string }
  | { kind: 'hasMany';    tool: string; args: { query: Record<string, unknown> }; relation: string }

export interface CallAnswer {
  isError?: boolean
  text:     string
  /** Present when the call was awaited: where each job it started ended up. */
  jobs?:    AwaitedJob[]
  settled?: boolean
  /** Present when the call answered one row of a model. */
  breadcrumbs?: Breadcrumb[]
}

export const EXIT = { ok: 0, refused: 1, usage: 2, unreachable: 3 } as const

// The client's own timeout, past the server's longest hold, so the SERVER is
// the one that gives up and answers with where each job got to.
const AWAIT_TIMEOUT_MS = 11 * 60_000
// A machine that is off drops packets rather than refusing them.
const CONNECT_TIMEOUT_MS = 20_000

const GLOBALS = new Set(['json', 'quiet', 'workspace', 'help', 'agent', 'profile', 'await', 'all-profiles'])
const LOCAL   = new Set(['login', 'logout', 'profiles', 'use'])
const DEFAULT_PROFILE = 'default'

interface Globals { json: boolean; quiet: boolean; help: boolean; agent: boolean; await: boolean; everywhere: boolean; workspace?: string; profile?: string }

// ─── the run ─────────────────────────────────────────────────────────────────

export async function run(argv: string[], opts: RunOptions): Promise<number> {
  const g: Globals = { json: false, quiet: false, help: false, agent: false, await: false, everywhere: false }

  // Globals before the command are always globals.
  let i = 0
  for (; i < argv.length && argv[i].startsWith('--'); i++) {
    const r = takeGlobal(argv, i, g)
    if (r < 0) { opts.err(`unknown option ${argv[i]} before the command`); return EXIT.usage }
    i = r
  }
  let words = argv.slice(i)

  // Which app this is has to be known before connecting, so the flags that say
  // so are read after the command too. One left for the command's own parser was
  // accepted there and changed nothing: the run went to another profile (`FJS-5116`).
  const late = { workspace: lateValue(words, 'workspace'), profile: lateValue(words, 'profile') }
  g.workspace ??= late.workspace
  g.profile   ??= late.profile
  g.everywhere ||= words.includes('--all-profiles')
  words = words.filter(w => w !== '--all-profiles')

  let file: ProfileFile
  try { file = opts.store?.read() ?? { profiles: {} } }
  catch (e) { opts.err((e as Error).message); return EXIT.usage }

  try {
    if (LOCAL.has(words[0])) {
      if (g.everywhere) throw new TargetError(`${words[0]} takes one profile, not --all-profiles`)
      return await local(without(without(words, 'workspace'), 'profile'), g, file, opts)
    }
    if (g.everywhere) return await runEverywhere(words, g, late, file, opts)
    const at = targetOf(file, g, opts)
    return await runAt(at, words, g, late, isAmbiguous(file, at), opts)
  } catch (e) {
    if (e instanceof TargetError) { opts.err(e.message); return EXIT.usage }
    throw e
  }
}

/** Whether a person could have meant another app than this one. */
const isAmbiguous = (file: ProfileFile, at: Endpoint) =>
  Object.keys(file.profiles).length > (at.profile ? 1 : 0)

/**
 * One reading command against every profile, side by side. One that cannot be
 * reached is shown as that and sets the exit code: left out, its broken apps
 * would read as none.
 */
async function runEverywhere(words: string[], g: Globals, late: Asked, file: ProfileFile, opts: RunOptions): Promise<number> {
  const names = Object.keys(file.profiles)
  if (g.profile || g.workspace) throw new TargetError('--all-profiles goes to every profile in its own workspace, so it takes no --profile and no --workspace')
  const has = (flag: string) => words.includes(`--${flag}`)
  g.json ||= has('json')
  if (g.quiet || g.await || g.help || ['quiet', 'await', 'help'].some(has)) throw new TargetError('--all-profiles takes --json, and none of --quiet, --await and --help')
  if (!words[0] || !words[1] || words[1].startsWith('--')) throw new TargetError('--all-profiles needs a command: <service> <method>')
  if (!names.length) targetOf(file, {}, { defaultUrl: opts.defaultUrl })
  if (words.some(w => w === '-' || w.endsWith('=-'))) throw new TargetError('--all-profiles cannot read a value from a pipe')

  const answers = await Promise.all(names.map(async name => {
    const at  = targetOf(file, { profile: name }, opts)
    const out: string[] = [], err: string[] = []
    const code = await runAt(at, words, { ...g }, late, false, { ...opts, out: t => { out.push(t) }, err: t => { err.push(t) } })
    return { at, out, err, code }
  }))

  // 3 is the one a script must not read as an answer, so it wins over a refusal.
  const code = Math.max(...answers.map(a => a.code))
  if (g.json) {
    opts.out(JSON.stringify({ ok: code === EXIT.ok, profiles: answers.map(({ at, out, err, code }) => {
      const said = parsed(out.join('\n'))
      return said ? { ...said, target: shown(at) } : { ok: false, error: { message: err.join('\n') || `exit ${code}` }, target: shown(at) }
    }) }))
    return code
  }
  answers.forEach(({ at, out, err }, i) => {
    opts.out(`${i ? '\n' : ''}── ${targetText(at)}`)
    if (out.length) opts.out(out.join('\n'))
    for (const line of err) opts.err(`${at.profile}: ${line}`)
  })
  return code
}

/** One command line against one app. `isOneOfSeveral` is why the answer has to say which. */
async function runAt(at: Endpoint, words: string[], g: Globals, late: Asked, isOneOfSeveral: boolean, opts: RunOptions): Promise<number> {
  const { url, token } = at
  const tenant  = at.tenant ?? undefined
  const headers: Record<string, string> = {}
  if (token) headers.authorization = `Bearer ${token}`

  let connection: Connection
  try {
    connection = await (opts.connect ?? connectMcp)(new URL(url), withTenant(opts, tenant, headers))
  } catch (e) {
    if (e instanceof ArgvError) { opts.err(e.message); return EXIT.usage }
    opts.err(`could not reach ${url}: ${(e as Error).message}`)
    return EXIT.unreachable
  }

  try {
    const key = cacheKey(url, token, tenant)
    let { tools, cached } = await treeFor(connection, opts, key)
    const [service, method, ...tail] = words
    const routes = opts.routes ?? []
    const find = () => {
      // A route wins over the derived command of its name, and is offered only
      // while every tool it uses is in this caller's list.
      const own     = routes.filter(r => routeOffered(r, tools))
      const byName  = new Map(own.map(r => [`${r.service} ${r.method}`, r]))
      const derived = tools.map(commandFor).filter(c => !byName.has(`${c.service} ${c.method}`))
      const all     = [...derived, ...own.map(routeCommand)]
      const of      = all.filter(c => c.service === service)
      const cmd     = of.find(c => c.method === method)
      return { commands: all, ofService: of, cmd, route: cmd ? byName.get(`${cmd.service} ${cmd.method}`) : undefined }
    }
    let { commands, ofService, cmd, route } = find()

    // A cached tree answers for the build, not for a standing that moved since:
    // before anything is called *not offered*, the live list is asked.
    if (cached && service && (!ofService.length || (method && !method.startsWith('--') && !cmd))) {
      tools = await live(connection, opts, key)
      ;({ commands, ofService, cmd, route } = find())
    }

    if (!service && g.help && g.agent) {
      opts.out(agentGuide(opts, url, tenant, routes.filter(r => routeOffered(r, tools)), commands))
      return EXIT.ok
    }
    if (!service) { opts.out(helpAll(commands)); return g.help ? EXIT.ok : EXIT.usage }

    if (!method || method.startsWith('--')) {
      if (!ofService.length) { opts.err(notOffered(service)); return EXIT.usage }
      opts.out(helpService(service, ofService))
      return g.help || method === '--help' ? EXIT.ok : EXIT.usage
    }

    if (!cmd) { opts.err(notOffered(`${service} ${method}`)); return EXIT.usage }

    // The tenant went out on the connection, before the command was known. A
    // command with a `workspace` column of its own makes the late flag mean two
    // things, and the header has already been sent under one of them.
    for (const name of ['workspace', 'profile'] as const) {
      if (late[name] === undefined || !cmd.flags.some(f => f.name === name)) continue
      opts.err(`${service} ${method} has a --${name} of its own; put ${name === 'workspace' ? 'the tenant' : 'the profile'} before the command: --${name} <${name === 'workspace' ? 'id' : 'name'}> ${service} ${method} …`)
      return EXIT.usage
    }
    if (g.everywhere && !readsOnly(cmd, route)) {
      opts.err(`${service} ${method} is not a plain read, so it runs against one profile at a time`)
      return EXIT.usage
    }

    // After the command, a global is one only where the command has no flag of
    // that name.
    const own  = new Set([...cmd.flags.map(f => f.name), ...(cmd.whole ? [cmd.whole.name] : []), ...(cmd.id ? ['id'] : [])])
    const rest: string[] = []
    for (let j = 0; j < tail.length; j++) {
      const name = tail[j].startsWith('--') ? tail[j].slice(2).split('=')[0] : ''
      if (name && GLOBALS.has(name) && !own.has(name)) { j = takeGlobal(tail, j, g); continue }
      rest.push(tail[j])
    }

    if (g.help) {
      const schema = route ? route.input ?? null : tools.find(t => t.name === cmd!.tool)?.inputSchema ?? null
      opts.out(g.agent ? JSON.stringify(schema, null, 2) : helpCommand(cmd))
      return EXIT.ok
    }

    let args: Record<string, unknown>
    try { args = parseArgs(cmd, rest, opts) }
    catch (e) {
      if (e instanceof ArgvError) { opts.err(e.message); return EXIT.usage }
      throw e
    }

    // A plan and a --json answer carry it; a derived write has only this line.
    if (isOneOfSeveral && !g.json && !g.quiet) opts.err(`· at ${targetText(at)}`)
    if (route) return await runRoute(route, args, connection, g, at, opts)

    const result = await connection.callTool(cmd.tool, args,
      g.await ? { await: true, onProgress: m => opts.err(`· ${m}`) } : undefined)
    return print(result, g, at, opts, isOneOfSeveral, commands)
  } catch (e) {
    opts.err(`${(e as Error).message}`)
    return EXIT.refused
  } finally {
    await connection.close().catch(() => {})
  }
}

/** A route as a command: its `input` read by the same parser as a tool's. */
function routeCommand(r: Route): Command {
  const tool = `${r.service}_${r.method}`
  if (!r.input) return { tool, service: r.service, method: r.method, description: r.description, id: null, flags: [], whole: null, payload: 'none' }
  return { ...commandFor({ name: tool, description: r.description, inputSchema: r.input }), service: r.service, method: r.method }
}

async function runRoute(route: Route, args: Record<string, unknown>, connection: Connection, g: Globals, at: Endpoint, opts: RunOptions): Promise<number> {
  const call = async (tool: string, a: Record<string, unknown> = {}) => {
    // Undeclared is refused rather than allowed: `uses` is what the offer and
    // `checkRoutes` both read, so a call outside it is one neither can see.
    if (!route.uses.includes(tool))
      throw new Error(`${route.file}: calls ${tool}, which is not in its uses — add it there`)
    const r = await connection.callTool(tool, a)
    if (r.isError) throw new CallRefused(tool, r.text)
    try { return JSON.parse(r.text) } catch { return r.text }
  }
  try {
    return (await route.run({ args, call, out: opts.out, err: opts.err, json: g.json, target: shown(at) })) ?? EXIT.ok
  } catch (e) {
    if (e instanceof CallRefused) {
      if (g.json) opts.out(JSON.stringify({ ok: false, error: { message: e.message, tool: e.tool }, target: shown(at) }))
      else        opts.err(e.message)
      return EXIT.refused
    }
    throw e
  }
}

/** The command tree: the cache when the app's build matches it, else live. */
async function treeFor(connection: Connection, opts: RunOptions, key: string): Promise<{ tools: ToolListing[]; cached: boolean }> {
  const build = connection.build?.() ?? null
  const hit   = build && opts.cache ? opts.cache.get(key) : null
  if (hit && hit.build === build) {
    opts.trace?.(`tools: cache, build ${build}`)
    return { tools: hit.tools, cached: true }
  }
  return { tools: await live(connection, opts, key), cached: false }
}

async function live(connection: Connection, opts: RunOptions, key: string): Promise<ToolListing[]> {
  const tools = await connection.listTools()
  const build = connection.build?.() ?? null
  if (build && opts.cache) opts.cache.set(key, { build, tools })
  opts.trace?.(`tools: live, build ${build ?? '(none — not cached)'}`)
  return tools
}

/** Reads one global at `i`; answers the index it consumed up to, or -1. */
function takeGlobal(argv: string[], i: number, g: Globals): number {
  const [name, inline] = argv[i].slice(2).split(/=(.*)/s)
  switch (name) {
    case 'json':  g.json  = true; return i
    case 'quiet': g.quiet = true; return i
    case 'help':  g.help  = true; return i
    case 'agent': g.agent = true; return i
    case 'await': g.await = true; return i
    case 'all-profiles': g.everywhere = true; return i
    case 'workspace':
    case 'profile':
      if (inline !== undefined) { g[name] = inline; return i }
      g[name] = argv[i + 1]
      return i + 1
    default: return -1
  }
}

/**
 * The tenant travels on every call, including `tools/list` — the list itself is
 * graded at the role the tenant's membership row gives (`FJS-D399`).
 */
function withTenant(opts: RunOptions, tenant: string | undefined, base: Record<string, string>): Record<string, string> {
  if (tenant === undefined) return base
  if (!opts.tenantHeader)
    throw new ArgvError('--workspace needs the header this app reads its tenant from, and none is configured', 'workspace')
  return { ...base, [opts.tenantHeader]: tenant }
}

/** A flag written after the command, which is read before the command is known. */
function lateValue(words: string[], name: string): string | undefined {
  for (let i = 0; i < words.length; i++) {
    if (words[i] === `--${name}`) return words[i + 1]
    if (words[i].startsWith(`--${name}=`)) return words[i].slice(name.length + 3)
  }
  return undefined
}

function without(words: string[], name: string): string[] {
  const i = words.findIndex(w => w === `--${name}` || w.startsWith(`--${name}=`))
  return i < 0 ? words : words.toSpliced(i, words[i].includes('=') ? 1 : 2)
}

// The methods junction itself defines as reads. A custom method may write whatever
// it is called, and the tool list does not say, so it is not taken for one.
const READS = ['find', 'get', 'aggregate']

function readsOnly(cmd: Command, route: Route | undefined): boolean {
  return route ? route.uses.every(tool => READS.some(m => tool.endsWith(`_${m}`))) : READS.includes(cmd.method)
}

const shown = ({ profile, url, tenant }: Target): Target => ({ profile, url, tenant })

function parsed(text: string): Record<string, unknown> | null {
  try { return JSON.parse(text) } catch { return null }
}

async function connectMcp(url: URL, headers: Record<string, string>): Promise<Connection> {
  // The build rides every response, `initialize` included, so it is known before
  // the tree would be asked for — read off the transport's own fetch.
  let build: string | null = null
  const fetchNoting = async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetch(input, init)
    build = res.headers.get('x-frontier-build') ?? build
    return res
  }
  const client = new Client({ name: 'frontierjs-cli', version: '0.0.0' })
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers }, fetch: fetchNoting }), { timeout: CONNECT_TIMEOUT_MS })
  return {
    build: () => build,
    listTools: async () => (await client.listTools()).tools as ToolListing[],
    callTool:  async (name, args, o) => {
      const r = await client.callTool(
        { name, arguments: args, ...(o?.await ? { _meta: { 'frontierjs/await': true } } : {}) },
        o?.await ? {
          timeout: AWAIT_TIMEOUT_MS, resetTimeoutOnProgress: true,
          onprogress: (p: { message?: string }) => { if (p.message) o.onProgress?.(p.message) },
        } : undefined,
      ) as { isError?: boolean; content?: Array<{ text?: string }>; _meta?: Record<string, unknown> }
      const crumbs = r._meta?.['frontierjs/breadcrumbs']
      return {
        isError: r.isError,
        text:    r.content?.[0]?.text ?? '',
        ...(Array.isArray(crumbs) ? { breadcrumbs: crumbs as Breadcrumb[] } : {}),
        ...(o?.await ? { jobs: (r._meta?.['frontierjs/jobs'] ?? []) as AwaitedJob[], settled: r._meta?.['frontierjs/settled'] !== false } : {}),
      }
    },
    close: () => client.close(),
  }
}

// ─── the program's own commands ──────────────────────────────────────────────

/** `--name value` / `--name=value` pairs, for the four commands that are not tools. */
function ownFlags(words: string[], known: string[]): Record<string, string> | string {
  const out: Record<string, string> = {}
  for (let i = 0; i < words.length; i++) {
    const w = words[i]
    if (!w.startsWith('--')) return `unexpected argument '${w}'`
    const [name, inline] = w.slice(2).split(/=(.*)/s)
    if (!known.includes(name)) return `unknown flag --${name}. It takes: ${known.map(k => `--${k}`).join(' ')}`
    const v = inline ?? words[++i]
    if (v === undefined) return `--${name} needs a value`
    out[name] = v
  }
  return out
}

async function local(words: string[], g: Globals, file: ProfileFile, opts: RunOptions): Promise<number> {
  const store = opts.store
  if (!store) { opts.err(`${words[0]} needs somewhere to keep profiles, and none is configured`); return EXIT.usage }
  const save = (profiles: ProfileFile['profiles']) => store.write({ profiles })
  const only = Object.keys(file.profiles).length === 1 ? Object.keys(file.profiles)[0] : null

  switch (words[0]) {
    case 'login': {
      const f = ownFlags(words.slice(1), ['api-key', 'url'])
      if (typeof f === 'string') { opts.err(`login: ${f}`); return EXIT.usage }
      // Never the environment's address: the key typed here would be sent to it.
      const name  = profileNamed(file, g, opts) ?? DEFAULT_PROFILE
      const saved = file.profiles[name]
      const url   = f.url ?? saved?.url ?? opts.defaultUrl
      if (saved && url !== saved.url && !g.profile) {
        opts.err(`'${name}' is signed in to ${saved.url} — name this one: login --api-key - --url ${url} --profile <name>`)
        return EXIT.usage
      }
      if (!url) { opts.err('login needs --url <the app\'s /mcp>'); return EXIT.usage }
      if (!f['api-key']) { opts.err('login needs --api-key <key>, or --api-key - to read it from stdin'); return EXIT.usage }
      const key = f['api-key'] !== '-' ? f['api-key']
        : (opts.readSecret ? await opts.readSecret('API key: ') : opts.readStdin?.() ?? '').trim()
      if (!key) { opts.err('login: the key is empty'); return EXIT.usage }
      const tenant = g.workspace ?? saved?.tenant

      // An App with accounts answers a key it cannot verify 401 (`FJS-D1924`),
      // so the refusal is the app's own and needs no second list to compare.
      let withKey: ToolListing[]
      try {
        withKey = await listOnce(opts, url, { ...withTenant(opts, tenant, {}), authorization: `Bearer ${key}` })
      } catch (e) {
        if (e instanceof ArgvError) { opts.err(e.message); return EXIT.usage }
        if ((e as { status?: unknown }).status === 401) {
          opts.err('the app refused this key — it is mistyped, revoked or expired. Nothing was saved.')
          return EXIT.refused
        }
        opts.err(`could not reach ${url}: ${(e as Error).message}`)
        return EXIT.unreachable
      }

      save({ ...file.profiles, [name]: { url, token: key, ...(tenant ? { tenant } : {}) } })
      opts.out(`signed in as profile '${name}' — ${withKey.length} commands at this key's standing. Saved to ${store.where}`)
      return EXIT.ok
    }

    case 'logout': {
      const name = profileNamed(file, g, opts) ?? DEFAULT_PROFILE
      if (!file.profiles[name]) { opts.err(`no profile named '${name}'`); return EXIT.usage }
      const { [name]: _gone, ...profiles } = file.profiles
      save(profiles)
      opts.out(`signed out of '${name}'. The key itself is still valid until it is revoked in the app.`)
      return EXIT.ok
    }

    case 'profiles': {
      const rows = Object.entries(file.profiles)
      const here = opts.profile ?? only
      if (!rows.length) { opts.out('no profiles — run: login --api-key - --url <the app\'s /mcp>'); return EXIT.ok }
      if (g.json) {
        opts.out(JSON.stringify({ ok: true, data: rows.map(([n, p]) => ({ name: n, isUsedHere: n === here, url: p.url, tenant: p.tenant ?? null, key: maskToken(p.token) })) }))
        return EXIT.ok
      }
      opts.out(rows.map(([n, p]) => `${n === here ? '*' : ' '} ${n.padEnd(12)} ${p.url}  ${p.tenant ? `tenant ${p.tenant}  ` : ''}key ${maskToken(p.token)}`).join('\n'))
      return EXIT.ok
    }

    case 'use': {
      const [, tenant, ...extra] = words
      if (!tenant || extra.length) { opts.err('use <tenant> — the tenant this profile acts in from now on'); return EXIT.usage }
      const name = profileNamed(file, g, opts) ?? DEFAULT_PROFILE
      const p = file.profiles[name]
      if (!p) { opts.err(`no profile named '${name}' — sign in first`); return EXIT.usage }
      if (!opts.tenantHeader) { opts.err('this app names no tenant header, so there is no tenant to use'); return EXIT.usage }
      save({ ...file.profiles, [name]: { ...p, tenant } })
      opts.out(`profile '${name}' now acts in ${tenant}`)
      return EXIT.ok
    }
  }
  return EXIT.usage
}

async function listOnce(opts: RunOptions, url: string, headers: Record<string, string>): Promise<ToolListing[]> {
  const s = await (opts.connect ?? connectMcp)(new URL(url), headers)
  try { return await s.listTools() } finally { await s.close().catch(() => {}) }
}

// ─── output ──────────────────────────────────────────────────────────────────

function print(result: CallAnswer, g: Globals, at: Endpoint, opts: RunOptions, isOneOfSeveral: boolean, commands: Command[]): number {
  let data: unknown = result.text
  try { data = JSON.parse(result.text) } catch { /* a refusal is prose */ }

  if (result.isError) {
    if (g.json) opts.out(JSON.stringify({ ok: false, error: { message: result.text }, target: shown(at) }))
    else        opts.err(result.text)
    return EXIT.refused
  }

  // An awaited call succeeded when the method did AND every job it started
  // finished `done` — a provision whose job failed is not a provisioned server.
  const jobs     = result.jobs
  const jobsOk   = !jobs || (result.settled !== false && jobs.every(j => j.status === 'done'))

  const crumbs = result.breadcrumbs
  if (g.json)       opts.out(JSON.stringify({ ok: jobsOk, data, ...(crumbs ? { breadcrumbs: crumbs } : {}), ...(jobs ? { jobs, settled: result.settled !== false } : {}), target: shown(at) }))
  else if (g.quiet) opts.out(JSON.stringify(rowsOf(data) ?? data))
  else              opts.out(human(data))

  if (crumbs && !g.json && !g.quiet) {
    for (const b of crumbs) {
      const line = commandLine(b, commands.find(c => c.tool === b.tool))
      if (line) opts.err(`· ${line}${isOneOfSeveral && at.profile ? ` --profile ${at.profile}` : ''}  — ${b.kind === 'transition' ? `${b.transition}: ${b.field} → ${b.to}` : b.kind === 'belongsTo' ? `the ${b.relation} this points at` : `its ${b.relation}`}`)
    }
  }

  if (jobs && !g.json) {
    if (!jobs.length) opts.err('· this call started no job to wait on')
    for (const j of jobs) opts.err(`· ${j.name} ${j.status}${j.error ? ` — ${j.error}` : ''}`)
    if (result.settled === false) opts.err('· stopped waiting before every job finished')
  }
  return jobsOk ? EXIT.ok : EXIT.refused
}

/**
 * A breadcrumb as the command line that runs it, in this program's own argv —
 * the id positional, a filter as its flag, and `--query` for a column that has
 * none. `null` when no command carries the tool, which a list read at the same
 * standing as the breadcrumbs should never be.
 */
function commandLine(b: Breadcrumb, cmd: Command | undefined): string | null {
  if (!cmd) return null
  const words = [cmd.service, cmd.method]
  if ('id' in b.args) words.push(shellWord(b.args.id))
  if ('query' in b.args) {
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(b.args.query)) {
      if (cmd.flags.some(f => f.slot === 'query' && f.name === k)) words.push(`--${k}`, shellWord(v))
      else rest[k] = v
    }
    if (Object.keys(rest).length) words.push('--query', shellWord(JSON.stringify(rest)))
  }
  return words.join(' ')
}

const shellWord = (v: unknown) => {
  const s = String(v)
  return /^[\w.:@/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`
}

/** A `find` answers the list envelope; its rows are `.data`. */
function rowsOf(data: unknown): unknown[] | null {
  return isListResult(data) && Array.isArray(data.data) ? data.data : null
}

const SCALAR = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v)

function human(data: unknown): string {
  const rows = rowsOf(data)
  if (rows) {
    if (!rows.length) return '(no rows)'
    const cols = Object.keys(rows[0] as object).filter(k => SCALAR((rows[0] as Record<string, unknown>)[k])).slice(0, 6)
    const cell = (v: unknown) => { const s = v === null || v === undefined ? '' : String(v); return s.length > 36 ? s.slice(0, 35) + '…' : s }
    const width = cols.map(c => Math.max(c.length, ...rows.map(r => cell((r as Record<string, unknown>)[c]).length)))
    const line = (vals: string[]) => vals.map((v, k) => v.padEnd(width[k])).join('  ').trimEnd()
    return [line(cols), ...rows.map(r => line(cols.map(c => cell((r as Record<string, unknown>)[c]))))].join('\n')
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const entries = Object.entries(data).filter(([, v]) => SCALAR(v))
    const w = Math.max(...entries.map(([k]) => k.length))
    return entries.map(([k, v]) => `${k.padEnd(w)}  ${v}`).join('\n')
  }
  return typeof data === 'string' ? data : JSON.stringify(data, null, 2)
}

// ─── help ────────────────────────────────────────────────────────────────────

const notOffered = (what: string) =>
  `'${what}' is not offered at your standing, or does not exist. Run with --help for what is.`

function helpAll(commands: Command[]): string {
  const services = [...new Set(commands.map(c => c.service))].sort()
  const shadowed = services.filter(s => LOCAL.has(s))
  return ['Commands at your standing — <service> <method>:', '',
    ...services.map(s => `  ${s.padEnd(28)} ${commands.filter(c => c.service === s).map(c => c.method).join(' ')}`),
    '', 'This program\'s own: login --api-key <key|-> --url <mcp> · logout · profiles · use <tenant>',
    'Signed in to several: --profile <name> picks one, --all-profiles reads them all.',
    ...(shadowed.length ? [`(${shadowed.join(', ')} ${shadowed.length === 1 ? 'is a service' : 'are services'} this program's own command hides)`] : []),
  ].join('\n')
}

/**
 * `--help --agent`: how an agent should reach this app, written from what this
 * run already knows — the endpoint and tenant it connected with, and the routes
 * this key is offered. The key itself is never printed.
 */
function agentGuide(opts: RunOptions, url: string, tenant: string | undefined, routes: Route[], commands: Command[]): string {
  const bin    = opts.name ?? '<this program>'
  const header = opts.tenantHeader && tenant ? ` \\\n    --header "${opts.tenantHeader}: ${tenant}"` : ''
  return [
    `${bin} for an agent`,
    '',
    'An agent can use this app two ways. Both run as the key, under the same checks.',
    '',
    '1. Connect it to the MCP endpoint (recommended). The tools it is offered are the',
    '   ones this key may call, each with its description and input schema.',
    '',
    `   claude mcp add --transport http ${bin} ${url} \\`,
    `    --header "Authorization: Bearer <api-key>"${header}`,
    '',
    '   Give the agent a key of its own, scoped to what it should do.',
    '',
    `2. Run ${bin} from a shell:`,
    `   ${bin} --help                              the commands this key is offered`,
    `   ${bin} <service> <method> --help           one command's flags`,
    `   ${bin} <service> <method> --help --agent   its input schema, as JSON`,
    '   Add --json to every call: stdout is then one JSON document, and next steps go to stderr.',
    '   Exit codes: 0 ok · 1 the app refused · 2 usage or not offered · 3 unreachable.',
    ...(routes.length ? ['',
      `   These are written for ${bin} and are not MCP tools, so only the shell reaches them:`,
      ...routes.map(r => `     ${bin} ${r.service} ${r.method}`.padEnd(40) + ` ${r.description}`)] : []),
    '',
    helpAll(commands),
  ].join('\n')
}

function helpService(service: string, commands: Command[]): string {
  return [`${service} — at your standing:`, '',
    ...commands.map(c => `  ${service} ${c.method}${c.id ? (c.id.required ? ' <id>' : ' [id]') : ''}`.padEnd(44) + ` ${c.description}`)].join('\n')
}

function helpCommand(cmd: Command): string {
  const usage = `${cmd.service} ${cmd.method}${cmd.id ? (cmd.id.required ? ' <id>' : ' [id]') : ''}`
  const lines = [usage, '', cmd.description, '']
  for (const f of cmd.flags) {
    const t = f.enum ? f.enum.join('|') : f.type
    lines.push(`  --${f.name} <${t}>${f.required ? ' (required)' : ''}${f.filter ? '  [op] too' : ''}`)
  }
  if (cmd.whole) lines.push(`  --${cmd.whole.name} <json|@file|->  the whole ${cmd.whole.name === 'query' ? 'filter' : 'payload'}; flags win over it`)
  if (cmd.payload === 'undescribed') lines.push('', 'The seed does not describe this payload; --data is the way in.')
  return lines.join('\n')
}
