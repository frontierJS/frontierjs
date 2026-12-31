// src/argv.ts — the command line each profile starts `claude` with.
//
// `claude -p` started in the project root, the prompt on STDIN (a CI run's
// output is past the size one argv string may be), stream-json read line by
// line into the few events the page draws. A follow-up resumes the session by
// id, so the second question does not re-send what the first already did, and
// the same id is what `claude --resume` takes in a terminal.
//
// READ-ONLY, by construction rather than by asking: `--tools` leaves the
// built-ins in `ASK_TOOLS` and nothing else, Bash answers only `ASK_BASH`, and
// `dontAsk` denies every other call whatever mode the account defaults to — an
// account set to `auto` or `bypassPermissions` would otherwise run any Bash.
// Measured: a `touch` came back as a permission denial and the file was never made. Another
// session is usually editing this tree, and an agent nobody is watching must
// not join it.
//
// Hooks are OFF. This repo's Stop hook runs `fli done` (~25s) and BLOCKS on an
// unfinished item, so a one-question session would spend its turns chasing the
// tree's close-out — and the hook writes which items were SHOWN beside `.git`,
// so an ask would silence them for the person's own session. `--strict-mcp-config`
// with no config drops every MCP tool the account would otherwise lend it.
//
// EDIT is the one widening, and it is a path, not a mode: `Edit` and `Write`
// scoped to a directory or a file, or a list of them (Clerk's ingest writes
// `journal/`, `wiki/` and `index.md`, never the rules file beside them), every
// settings source dropped so no allow rule in a settings file reaches past it,
// and `dontAsk` so a call outside it is denied rather than accepted by whatever
// mode the account defaults to. An `Edit` rule covers Write too — measured, for each tool the
// call inside the scope landed and the one beside it came back as a denial.
// Each path gets two rules, `Edit(<path>)` and `Edit(<path>/**)`, so it may name
// a file the session has yet to write (the workbench's Build plan) as well as a
// directory; whichever of the two does not apply grants nothing. Measured with
// a file path: a Write to it landed and a Write beside it was denied.
// `reads` adds a `Read(<dir>/**)` rule per directory, which Grep and Glob obey
// too; with no rule a Read outside the cwd is denied, and so are an app's
// framework packages, installed at the app root above the Vite root.
//
// WORK is the opposite end, for Basecamp's workbench: a build session in a
// checkout its operator pinned, every tool and every permission. Nothing above
// holds there — it is the account's own Claude Code, minus the prompts — so
// the two levers left are the budget, and whether the repo's own hooks run (a
// Stop hook that blocks spends the run's turns). The workbench's REVIEWER is
// the read-only default again.

import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ASK_BASH, ASK_BUDGET_USD, ASK_TOOLS, DRAW_BUDGET_USD, EDIT_TOOLS, WORK_BUDGET_USD, isEffort } from './limits.ts'
import { MODES } from './catalog.ts'

export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** `:ask`'s agent: one MCP server, named as its tools are allowed under. */
export type Agent = {
  server:   string
  url:      string
  /** The door's only: a header on argv shows in `ps`, so the `agent` profile refuses one and the door passes a config FILE. */
  headers?: Record<string, string>
}

/**
 * ANSWER is `claudeDoor`: one question, one reply, no hooks and no settings, a
 * session only when kept. Every field narrows or names something the door set up.
 */
export type Answer = {
  /** `--json-schema`: the reply's `structured_output`. */
  schema?:    Record<string, unknown> | null
  /** `--system-prompt`: replaces Claude Code's own. */
  system?:    string | null
  /** `--allowedTools` rules, e.g. `Read`, `Bash(rg:*)`; `--tools` is derived from their tool names. */
  allow?:     readonly string[]
  /** `--disallowedTools` rules; one beats any `allow`. A `Read(<path>)` rule also hides the path from Grep and Glob, and from nothing a Bash command runs. */
  deny?:      readonly string[]
  /** One MCP server, allowed as `mcp__<server>`. */
  agent?:     Agent | null
  /** The PATH of the `--mcp-config` file the door wrote; never inline JSON. */
  mcpConfig?: string | null
  addDirs?:   readonly string[]
  budget?:    number
  /** Keep the session; `--no-session-persistence` otherwise. */
  persist?:   boolean
}

/** The `--mcp-config` JSON for one agent: the one owner of its shape. */
export function mcpConfigOf(agent: Agent): { mcpServers: Record<string, Record<string, unknown>> } {
  if (!agent?.server) throw new Error('mcpConfigOf: an agent names its MCP server')
  const entry: Record<string, unknown> = { type: 'http', url: String(agent.url) }
  if (agent.headers && Object.keys(agent.headers).length) entry.headers = { ...agent.headers }
  return { mcpServers: { [agent.server]: entry } }
}

/** Writes `mcpConfigOf(agent)` as `mcp.json` in `dir`, readable by its owner only, and returns its path. */
export function writeMcpConfig(dir: string, agent: Agent): string {
  const path = join(dir, 'mcp.json')
  writeFileSync(path, JSON.stringify(mcpConfigOf(agent)), { mode: 0o600 })
  return path
}
export type Draw  = { system: string, budget?: number }
// `permission`, `settingSources`, `mcp` and `addDirs` are the headless loops' (`scripts/headless.mjs`):
// an auto-mode or plan run over the project's own settings, a lane's worktree beside its main tree.
export type Work  = {
  budget?:         number
  hooks?:          boolean
  permission?:     string
  settingSources?: string
  /** `false` keeps the account's MCP servers out (`--strict-mcp-config`). */
  mcp?:            boolean
  addDirs?:        readonly string[]
}

export type AskProfile = {
  session?: string | null
  edit?:    string | readonly string[] | null
  reads?:   readonly string[]
  work?:    Work | null
  agent?:   Agent | null
  draw?:    Draw | null
  answer?:  Answer | null
  /** The read-only profile's Bash patterns: they REPLACE `ASK_BASH`, so a caller that adds one spreads it in. A pattern for a program that writes makes the run no longer read-only. */
  bash?:    readonly string[]
  /** Folders beside the working directory the read-only profile may read; without one every read there is denied. */
  addDirs?: readonly string[]
  /** The read-only profile's budget; `ASK_BUDGET_USD` without it. */
  budget?:  number
}

export type AskArgvOptions = AskProfile & {
  fork?:   boolean
  images?: boolean
  effort?: string | null
  model?:  string | null
  /** `--include-partial-messages`: the reply as it is written (an edit run has it already). */
  partial?: boolean
  /** `--append-system-prompt`: what the host adds to Claude Code's own. */
  appendSystem?: string | null
}

// `fork` resumes `session` under a NEW id filed under the run's own directory,
// which is what lets `claude --resume` from a workbench branch's folder find it;
// a plain resume from there answers but stays filed under the old directory.
// No `effort` leaves it to the account, which is what the workbench passes.
export function askArgv({ session = null, edit = null, reads = [], work = null, agent = null, draw = null, answer = null, bash, addDirs, budget, fork = false, images = false, effort = null, model = null, partial = false, appendSystem = null }: AskArgvOptions = {}): string[] {
  const argv = askFlags({ session, edit, reads, work, agent, draw, answer, bash, addDirs, budget, fork })
  if (effort) argv.push('--effort', effort)
  if (model)  argv.push('--model', model)
  if (partial && !argv.includes('--include-partial-messages')) argv.push('--include-partial-messages')
  if (appendSystem) argv.push('--append-system-prompt', appendSystem)
  if (images) argv.push('--input-format', 'stream-json')
  return argv
}

// SESSION is a long-lived process a host talks to over stdin
// (`fjs-prototypes/lathe/docs/claude-control-protocol.md`): every permission
// prompt, question and plan approval comes back to the host as a
// `can_use_tool` request, which is why the settings sources are named — they
// are what turns the project's hooks on, and without `stdio` as the prompt
// tool AskUserQuestion and the plan tools silently vanish.

/** A session pointed at one app's MCP server and nothing else: the dev door's in-app agent. */
export type SessionAgent = Agent & {
  /** The tools that run without asking: bare names on `server`, or `mcp__<server>__<name>`. Every other tool on it arrives as a permission prompt. */
  allow?:  readonly string[]
  /** `--system-prompt`: replaces Claude Code's own. */
  system?: string | null
}

/**
 * GATED is a run whose every other call the host decides: the built-in tools
 * named and no more, no settings file, hooks or MCP server, mode `default`.
 * Anything neither `allow` nor `deny` names (and the CLI does not run by
 * itself) arrives as a permission prompt.
 */
export type Gated = {
  tools:    readonly string[]
  /** `--allowedTools` rules; a program named here is one the host never hears about. */
  allow?:   readonly string[]
  deny?:    readonly string[]
  addDirs?: readonly string[]
  budget?:  number
}

export type SessionArgvOptions = {
  session?:        string | null
  model?:          string | null
  effort?:         string | null
  permissionMode?: string | null
  allowBypass?:    boolean
  agent?:          SessionAgent | null
  /** The PATH of the agent's `--mcp-config` file; never inline JSON. */
  mcpConfig?:      string | null
  gated?:          Gated | null
}

// `allowBypass` is for a host whose mode picker offers bypassPermissions: Claude
// Code refuses a `set_permission_mode` to it unless the process was launched
// with `--allow-dangerously-skip-permissions`, which makes the mode reachable
// without starting in it.
//
// AGENT drops every settings source, so no allow rule, hook or MCP server of
// the account's reaches the app's agent, and pins `default`: under the
// account's `auto` a call the host must approve would run without asking.
export function sessionArgv({ session = null, model = null, effort = null, permissionMode = null, allowBypass = false, agent = null, mcpConfig = null, gated = null }: SessionArgvOptions = {}): string[] {
  if (agent && gated) throw new Error('sessionArgv: a session is an agent or gated, not both')
  // Without the file the server's headers are dropped and its calls go out unauthenticated.
  if (agent && !mcpConfig) throw new Error('sessionArgv: an agent is passed as an mcpConfig file')
  const argv = [
    '-p',
    '--output-format',          'stream-json',
    '--verbose',
    '--input-format',           'stream-json',
    '--permission-prompt-tool', 'stdio',
    '--include-partial-messages',
    '--include-hook-events',
    '--setting-sources',        agent || gated ? '' : 'user,project,local',
    '--replay-user-messages',
  ]
  if (agent && mcpConfig) {
    argv.push('--strict-mcp-config', '--mcp-config', mcpConfig, '--tools', '')
    const rules = agentRules(agent)
    if (rules.length) argv.push('--allowedTools', ...rules)
    argv.push('--permission-mode', 'default')
    if (agent.system) argv.push('--system-prompt', String(agent.system))
  }
  if (gated) {
    argv.push('--strict-mcp-config', '--settings', JSON.stringify({ disableAllHooks: true }), '--tools', gated.tools.join(','), '--permission-mode', 'default')
    if (gated.allow?.length) argv.push('--allowedTools', ...gated.allow)
    if (gated.deny?.length) argv.push('--disallowedTools', ...gated.deny)
    for (const d of gated.addDirs ?? []) argv.push('--add-dir', d)
    argv.push('--max-budget-usd', String(Number(gated.budget) > 0 ? Number(gated.budget) : ASK_BUDGET_USD))
  }
  if (model) argv.push('--model', String(model))
  if (effort && isEffort(effort)) argv.push('--effort', effort)
  if (!agent && !gated && permissionMode && (MODES as readonly string[]).includes(permissionMode)) argv.push('--permission-mode', permissionMode)
  if (!agent && !gated && allowBypass) argv.push('--allow-dangerously-skip-permissions')
  if (session && SESSION_ID.test(String(session))) argv.push('--resume', String(session))
  return argv
}

// A rule naming another server or a built-in would allow nothing here, so it is refused rather than passed on silently.
function agentRules(agent: SessionAgent): string[] {
  if (!agent.server) throw new Error('sessionArgv: an agent names its MCP server')
  const prefix = `mcp__${agent.server}__`
  return (agent.allow ?? []).map((rule) => {
    const r = String(rule).trim()
    if (r.startsWith(prefix) && /^[\w-]+$/.test(r.slice(prefix.length))) return r
    if (/^[\w-]+$/.test(r) && !r.startsWith('mcp__')) return prefix + r
    throw new Error(`sessionArgv: "${r.slice(0, 80)}" is not a tool on ${agent.server}`)
  })
}

function askFlags({ session, edit, reads = [], work, agent, draw, answer, bash, addDirs, budget, fork }: AskProfile & { fork: boolean }): string[] {
  // DRAW is `project:diagram`: no tool at all and the whole system prompt
  // replaced, so stdin is the only thing it reads and one input gives one page.
  if (draw) return [
    '-p',
    '--output-format',   'stream-json',
    '--verbose',
    '--system-prompt',   String(draw.system),
    '--settings',        JSON.stringify({ disableAllHooks: true }),
    '--setting-sources', '',
    '--strict-mcp-config',
    '--tools',           '',
    '--max-budget-usd',  String(Number(draw.budget) > 0 ? Number(draw.budget) : DRAW_BUDGET_USD),
  ]
  // ANSWER is the one-answer door. `--tools` is the names in `allow` and
  // `--allowedTools` the rules, so a rule can never name a tool that is off.
  // `--setting-sources ''` drops every settings file, and `dontAsk` denies
  // whatever is left rather than prompting a process nobody is watching.
  if (answer) {
    // Without the file the server's headers are dropped and its calls go out unauthenticated.
    if (answer.agent && !answer.mcpConfig) throw new Error('askArgv: an answer\'s agent is passed as an mcpConfig file')
    const allow = answer.allow ?? []
    const tools = [...new Set(allow.map(rule => String(rule).split('(')[0].trim()).filter(Boolean))]
    const argv = [
      '-p',
      '--output-format',   'stream-json',
      '--verbose',
      '--settings',        JSON.stringify({ disableAllHooks: true }),
      '--setting-sources', '',
      '--strict-mcp-config',
      '--permission-mode', 'dontAsk',
      '--tools',           tools.join(','),
    ]
    const rules = [...allow, ...(answer.agent ? [`mcp__${answer.agent.server}`] : [])]
    if (rules.length) argv.push('--allowedTools', ...rules)
    if (answer.deny?.length) argv.push('--disallowedTools', ...answer.deny)
    if (answer.mcpConfig) argv.push('--mcp-config', answer.mcpConfig)
    if (answer.schema) argv.push('--json-schema', JSON.stringify(answer.schema))
    if (answer.system) argv.push('--system-prompt', answer.system)
    for (const d of answer.addDirs ?? []) argv.push('--add-dir', d)
    argv.push('--max-budget-usd', String(Number(answer.budget) > 0 ? Number(answer.budget) : ASK_BUDGET_USD))
    if (session) argv.push('--resume', session)
    else if (!answer.persist) argv.push('--no-session-persistence')
    return argv
  }
  // AGENT is `:ask`: no built-in tool, one MCP server (`agent.server`, the name
  // the tools are allowed under) and every tool on it. `dontAsk` denies anything
  // else rather than prompting, as in EDIT.
  if (agent) {
    if (!agent.server) throw new Error('askArgv: an agent names its MCP server')
    if (agent.headers && Object.keys(agent.headers).length) throw new Error('askArgv: an agent with headers goes through claudeDoor; a header on argv shows in `ps`')
    const argv = [
      '-p',
      '--output-format',   'stream-json',
      '--verbose',
      '--settings',        JSON.stringify({ disableAllHooks: true }),
      '--setting-sources', '',
      '--permission-mode', 'dontAsk',
      '--strict-mcp-config',
      '--mcp-config',      JSON.stringify(mcpConfigOf(agent)),
      '--tools',           '',
      '--allowedTools',    `mcp__${agent.server}`,
      '--max-budget-usd',  String(ASK_BUDGET_USD),
    ]
    if (session) argv.push('--resume', session)
    return argv
  }
  if (work) {
    const argv = [
      '-p',
      '--output-format',  'stream-json',
      '--verbose',
      '--permission-mode', work.permission || 'bypassPermissions',
      '--max-budget-usd', String(Number(work.budget) > 0 ? Number(work.budget) : WORK_BUDGET_USD),
    ]
    if (!work.hooks) argv.push('--settings', JSON.stringify({ disableAllHooks: true }))
    if (work.settingSources !== undefined) argv.push('--setting-sources', work.settingSources)
    if (work.mcp === false) argv.push('--strict-mcp-config')
    for (const d of work.addDirs ?? []) argv.push('--add-dir', d)
    if (session) argv.push('--resume', session)
    if (session && fork) argv.push('--fork-session')
    return argv
  }
  if (edit) {
    const scopes = [edit].flat().map(p => String(p).replace(/\/+$/, ''))
    if (!scopes.length || scopes.some(p => !p)) throw new Error('askArgv: edit names no path')
    const argv = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--settings',        JSON.stringify({ disableAllHooks: true }),
      '--setting-sources', '',
      '--permission-mode', 'dontAsk',
      '--strict-mcp-config',
      '--tools',           EDIT_TOOLS.join(','),
      // A file outside the working directory is not readable by default, and
      // Edit refuses a file it has not read: the plan the ask panel writes
      // at the app root, beside a Vite root that is the working directory.
      '--allowedTools',    ...scopes.flatMap(s => [`Edit(/${s})`, `Edit(/${s}/**)`, `Read(/${s})`, `Read(/${s}/**)`]), ...reads.map(d => `Read(/${String(d).replace(/\/+$/, '')}/**)`),
      '--max-budget-usd',  String(ASK_BUDGET_USD),
    ]
    // The reply streams as it is written, and a block's start says what the
    // run is doing — seconds pass before the first tool call otherwise.
    argv.push('--include-partial-messages')
    if (session) argv.push('--resume', session)
    return argv
  }
  const argv = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--settings',      JSON.stringify({ disableAllHooks: true }),
    '--strict-mcp-config',
    '--permission-mode', 'dontAsk',
    '--tools',         ASK_TOOLS.join(','),
    '--allowedTools',  ...(bash ?? ASK_BASH).map(p => `Bash(${p})`),
    '--max-budget-usd', String(Number(budget) > 0 ? Number(budget) : ASK_BUDGET_USD),
  ]
  for (const d of addDirs ?? []) argv.push('--add-dir', d)
  if (session) argv.push('--resume', session)
  return argv
}

// The terminal half of a panel conversation. `claude --resume` finds the
// session from any directory (measured, 2.1.288), but the session's paths are
// relative to the root its runs were spawned in, and so is every tool it runs.
export function resumeCommand(root: string, session: string | null | undefined): string | null {
  if (!SESSION_ID.test(String(session))) return null
  return `cd ${shellWord(root)} && claude --resume ${session}`
}

const shellWord = (s: string) => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`
