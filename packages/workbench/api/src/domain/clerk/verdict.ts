// api/src/domain/clerk/verdict.ts
// What Clerk may do with one Bash command: `run` it, `ask` the owner, or
// `refuse` it (`FJS-D2652`). This is the security boundary of the chat: no rule
// in the CLI's argv allows a program, so every command it does not run by
// itself reaches here.
//
// Two rules hold it up. Only a SIMPLE command (words and quotes, nothing the
// shell expands or joins) can ever be `run`. And each program has an allow-list
// of READS; whatever is not on it is a change. Never list writes instead: a
// program gains verbs, and an unlisted one would run unasked.

import { resolve, sep } from 'node:path'

export type Mode = 'off' | 'read' | 'ask' | 'free'

export type Verdict =
  | { do: 'run', skill: string | null, change: boolean }
  | { do: 'ask', skill: string | null, send?: { to: string, message: string } }
  | { do: 'refuse', skill: string | null, reason: string }

export type Context = {
  /** Every skill's mode by name; a program whose skill is not here is off. */
  modes:    Record<string, Mode>
  /** The Basecamp program, as `TODOS_BIN` spells it. */
  basecamp: string
  /** The folder the run is in, then every other folder it may read. */
  folders:  string[]
  /** The path a name really leads to; the lexical one unless the caller follows links. */
  real?:    (path: string) => string
}

export const PROGRAMS = ['basecamp', 'tpm', 'bcamp', 'workbench'] as const
type Program = typeof PROGRAMS[number]

// ─── words ───────────────────────────────────────────────────────────────────

/** The words bash would make of a simple command, or null when it is not one. */
export function words (command: string): string[] | null {
  const out: string[] = []
  let word: string | null = null
  for (let i = 0; i < command.length; i++) {
    const c = command[i]
    if (c === ' ' || c === '\t') {
      if (word !== null) out.push(word)
      word = null
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1)
      if (end < 0) return null
      word = (word ?? '') + command.slice(i + 1, end)
      i = end
    } else if (c === '"') {
      word ??= ''
      for (i++; command[i] !== '"'; i++) {
        const d = command[i]
        if (d === undefined || d === '$' || d === '`' || d === '\n' || d === '\r' || d === '\0') return null
        if (d !== '\\') { word += d; continue }
        const e = command[++i]
        if (e === undefined || e === '\n') return null
        word += '"\\$`'.includes(e) ? e : `\\${e}`
      }
    } else {
      if (';&|<>()$`\\*?[]{}'.includes(c) || c.charCodeAt(0) < 32 || c === '\x7f') return null
      if ((c === '#' || c === '~' || c === '!') && word === null) return null
      if (c === '~' && word!.endsWith('=')) return null
      word = (word ?? '') + c
    }
  }
  if (word !== null) out.push(word)
  return out.length ? out : null
}

// ─── reads ───────────────────────────────────────────────────────────────────

const set = (text: string) => new Set(text.trim().split(/\s+/))

const GENERIC = set('find get aggregate')

/** `<service> <method>` programs: the named reads beside the generic three. */
const PAIRS: Record<'tpm' | 'bcamp' | 'workbench', Set<string>> = {
  tpm: new Set([
    'projects list', 'projects show', 'todos list', 'intakeFields gaps',
    'articles list', 'articles show', 'articles codes', 'bookings list',
    'clientPosts open', 'checkRuns today',
  ]),
  bcamp: new Set([
    'fleet health', 'apps list', 'apps show', 'apps logs',
    'deployments recent', 'variables list', 'servers status',
  ]),
  workbench: new Set(['chat people', 'chat rooms', 'chat read', 'chat search', 'cloud status']),
}

/** These print a plan and change nothing until `--yes`. */
const PLANS: Partial<Record<Program, Set<string>>> = {
  bcamp:     new Set(['apps deploy', 'apps rollback', 'variables set']),
  workbench: new Set(['chat send', 'cloud start', 'cloud close']),
}

/** `apiKeys` and `hub` hold keys; the rest are the client's own sign-in commands, not services. */
const NEVER = set('apiKeys hub login logout use profiles')

/** Basecamp's groups and the verbs under each that only read. `''` is the group's own verb. */
const BASECAMP: Record<string, string> = {
  accounts: 'list show', assignments: 'completed due list', attachments: 'list',
  auth: 'status', boost: 'list show', bookmarks: 'list check', calendars: 'show',
  cards: 'list show columns steps', chat: 'list messages show line',
  checkins: 'questions answers reminders', comments: 'list show thread', config: 'show',
  drafts: 'list', files: 'list show versions', forwards: 'list inbox show replies',
  gauges: 'list needles needle', hillcharts: 'show', lineup: 'list',
  messageboards: 'show', messages: 'list show', messagetypes: 'list show', notes: 'show',
  notifications: 'list bubbleups', people: 'list show pingable', projects: 'list show',
  recordings: 'list', reports: 'assignable assigned overdue schedule',
  schedule: 'entries show info', subscriptions: 'show', subtasks: 'list show',
  templates: 'list show', timesheet: 'report', todolistgroups: 'list show',
  todolists: 'list show', todos: 'list show', todosets: 'list show', uploads: 'list show',
  url: 'parse', webhooks: 'list show',
}

const ALIAS: Record<string, string> = {
  account: 'accounts', boosts: 'boost', campfire: 'chat', checkin: 'checkins', docs: 'files',
  documents: 'files', file: 'files', folders: 'files', vault: 'files', vaults: 'files',
  msgs: 'messages', project: 'projects', todolist: 'todolists', todolistgroup: 'todolistgroups',
  tlgroup: 'todolistgroups', tlgroups: 'todolistgroups', webhook: 'webhooks',
}

/** Commands that are a read whatever follows them. */
const ALONE = set('show search me version commands cmds timeline')

/** The flags a Basecamp read may carry. Others write a file (`--out`, `--download-attachments`, `--cache-dir`) or are unknown. */
const BASECAMP_FLAGS = set(`
  --account --agent --all --all-comments --assignee --card-table --column --comments --completed --count
  --creator --end --exclude-chat --file-type --folder --from --help --hints --ids-only --in --json --jq
  --limit --list --markdown --md --message-board --no-comments --no-hints --no-stats --overdue --page
  --person --profile --project --questionnaire --quiet --reverse --room --schedule --since --sort --start
  --stats --status --styled --to --todolist --type --unassigned --vault --verbose
  -a -h -j -m -P -p -q -v
`)

const flagName = (token: string) => token.split('=')[0]

/** `--jq` runs jq inside the program, where `env` answers this process's environment. */
const jqLeaks = (args: string[]) => args.some((a, i) => {
  if (flagName(a) !== '--jq') return false
  const expression = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1] ?? ''
  return /env|import|include/i.test(expression)
})

function basecampReads (args: string[]): boolean {
  const [first = '', second = ''] = args
  if (jqLeaks(args)) return false
  if (!args.every(a => !a.startsWith('-') || BASECAMP_FLAGS.has(flagName(a)))) return false
  if (ALONE.has(first)) return true
  // `events <id>` is one item's history; `events ticket` mints a credential.
  if (first === 'events') return /^\d+$/.test(second)
  const group = ALIAS[first] ?? first
  const verbs = Object.hasOwn(BASECAMP, group) ? BASECAMP[group].split(' ') : []
  if (group === 'files' && ['documents', 'folders', 'uploads'].includes(second)) return args[2] === 'list'
  return verbs.includes(second)
}

function pairReads (program: 'tpm' | 'bcamp' | 'workbench', args: string[]): boolean {
  // `@path` on a JSON flag reads a local file and sends it to the server. The
  // chat commands take only text, where `@nick` names a person.
  const chat = program === 'workbench' && PAIRS.workbench.has(`${args[0]} ${args[1]}`) || program === 'workbench' && args[0] === 'chat' && args[1] === 'send'
  if (!chat && args.some(a => a.startsWith('@') || a.includes('=@'))) return false
  if (program !== 'workbench' && args.length === 1 && args[0] === 'profiles') return true
  const [service = '', method = ''] = args
  if (!service || !method || service.startsWith('-') || method.startsWith('-') || NEVER.has(service)) return false
  const pair = `${service} ${method}`
  if (service === 'variables' && (method === 'reveal' || method === 'exportSecrets')) return false
  if (PLANS[program]?.has(pair)) return !args.some(a => a.startsWith('--y') || a.startsWith('-y'))
  return GENERIC.has(method) || PAIRS[program].has(pair)
}

/** `<words> --help`, with nothing before it that could take it as a value. */
const isHelp = (args: string[]) => {
  const at = args.indexOf('--help')
  return at >= 0 && args.slice(0, at).every(a => !a.startsWith('-')) && args.slice(at + 1).every(a => a === '--agent' || a === '--json')
}

const programReads = (program: Program, args: string[]) =>
  isHelp(args) || (program === 'basecamp' ? basecampReads(args) : pairReads(program, args))

// ─── git, rg, ls ─────────────────────────────────────────────────────────────

// Allow-lists here too: git takes any unambiguous prefix of a long flag, so `--outp=x` writes a file.
const GIT_FLAGS = /^(-\d+|-[pnsubwz]|-U\d*|--(oneline|stat|shortstat|numstat|name-only|name-status|patch|no-patch|graph|all|decorate|cached|staged|short|branch|porcelain(=v[12])?|follow|reverse|no-color|color=never|word-diff|no-merges|merges|first-parent|abbrev-commit|no-ext-diff|no-textconv)|--(since|until|author|grep|format|pretty|date|max-count|unified)(=.*)?|--)$/

const RG_LONG = /^--(files|files-with-matches|files-without-match|count|count-matches|json|hidden|no-ignore|ignore-case|smart-case|case-sensitive|word-regexp|fixed-strings|line-regexp|invert-match|only-matching|multiline|line-number|no-line-number|heading|no-heading|with-filename|no-filename|column|trim|stats|sort(=.*)?|sortr(=.*)?|glob(=.*)?|iglob(=.*)?|type(=.*)?|type-not(=.*)?|max-count(=.*)?|max-depth(=.*)?|max-columns(=.*)?|context(=.*)?|after-context(=.*)?|before-context(=.*)?|regexp(=.*)?|color=never)$|^--$/
const RG_SHORT = /^-([niSsFwxvolcHINU]+|[ABCmgtTe].*)$/
const LS_FLAGS = /^(-[1aAlhtrSRdFGpinsX]+|--(all|almost-all|human-readable|recursive|reverse|directory|classify|color=never|sort=.*|time=.*|time-style=.*))$|^--$/

/** What these programs print about the machine; each takes only the flags here, since `date -s` and `hostnamectl set-hostname` change it. */
const MACHINE: Record<string, RegExp> = {
  lscpu: /^-[aey]$/, lsblk: /^(-[afmpSt]+|-o|[A-Z,-]+)$/, lspci: /^-(v|vv|k|nn|mm)$/, free: /^-[bkmght]+$/, df: /^-[hTPki]+$/,
  uname: /^-[asnrvmpio]+$/, uptime: /^-[ps]$/, nproc: /^--all$/, hostnamectl: /^status$/, date: /^\+[\w%:. /-]+$/, lsb_release: /^-[aidrcs]+$/,
}

export function inside (arg: string, context: Pick<Context, 'folders' | 'real'>): boolean {
  const real = context.real ?? (p => p)
  const path = real(resolve(context.folders[0], arg))
  return context.folders.some(folder => path === real(folder) || path.startsWith(real(folder) + sep))
}

/** `true` a read inside the folders, `false` not shown to be one, `null` not one of these commands. */
function shellReads (argv: string[], context: Context): boolean | null {
  const [name, ...args] = argv
  const flags = (list: string[]) => list.filter(a => a.startsWith('-') && a !== '-')
  const paths = (list: string[]) => list.filter(a => !a.startsWith('-'))

  if (Object.hasOwn(MACHINE, name)) return args.every(a => MACHINE[name].test(a))
  if (name === 'git') {
    const [sub, ...rest] = args
    if (!['status', 'diff', 'log', 'show'].includes(sub)) return false
    return flags(rest).every(f => GIT_FLAGS.test(f)) && paths(rest).every(p => inside(p, context))
  }
  if (name === 'rg') {
    if (!flags(args).every(f => f.startsWith('--') ? RG_LONG.test(f) : RG_SHORT.test(f))) return false
    // The first bare word is the pattern, unless a flag gave one or there is none.
    const patterned = args.some(a => a === '--files' || a.startsWith('--regexp') || /^-e/.test(a))
    return paths(args).slice(patterned ? 0 : 1).every(p => inside(p, context))
  }
  if (name === 'ls') return flags(args).every(f => LS_FLAGS.test(f)) && paths(args).every(p => inside(p, context))
  return null
}

// ─── the verdict ─────────────────────────────────────────────────────────────

const READ_ONLY = (skill: string) =>
  `The owner set ${skill} to Read only, so this did not run. Only its read commands work, each as one plain command. Do not try another way; tell the owner what you would have changed.`
const OFF = (skill: string) => `The owner has not given Clerk the ${skill} skill, so this did not run. Tell them to turn it on under Skills on this page.`
const NO_SKILL = 'Nothing the owner has turned on runs this, so it did not run. Run one plain read command at a time.'

const open = (mode: Mode) => mode === 'ask' || mode === 'free'

/** A command that is not simple: refused when it names a program that may not change, else the owner decides. */
function compound (command: string, context: Context, named: (p: Program) => string): Verdict {
  const mentioned = PROGRAMS.filter(p => new RegExp(`(^|[^\\w./-])${named(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w.-])`).test(command))
  const modeOf = (p: string) => context.modes[p] ?? 'off'
  const shut = mentioned.find(p => !open(modeOf(p)))
  if (shut) return { do: 'refuse', skill: shut, reason: modeOf(shut) === 'read' ? READ_ONLY(shut) : OFF(shut) }
  const skill = mentioned.length === 1 ? mentioned[0] : null
  if (Object.values(context.modes).some(open)) return { do: 'ask', skill }
  return { do: 'refuse', skill, reason: NO_SKILL }
}

export function verdict (command: string, context: Context): Verdict {
  const named = (p: Program) => p === 'basecamp' ? context.basecamp : p
  const argv = words(command)
  if (!argv) return compound(command, context, named)

  const [name, ...args] = argv
  const program = PROGRAMS.find(p => named(p) === name)
  if (program) {
    const mode = context.modes[program] ?? 'off'
    if (mode === 'off') return { do: 'refuse', skill: program, reason: OFF(program) }
    const reads = programReads(program, args)
    if (reads || mode === 'free') return { do: 'run', skill: program, change: !reads }
    if (mode === 'read') return { do: 'refuse', skill: program, reason: READ_ONLY(program) }
    return { do: 'ask', skill: program, ...sendOf(program, args) }
  }

  const shell = shellReads(argv, context)
  if (shell) return { do: 'run', skill: null, change: false }
  // `env tpm …`, `sh -c …`, `/usr/bin/tpm …`: a program behind something else is read as a compound.
  return compound(command, context, named)
}

/**
 * Who a chat send goes to and what it says, for the card to lay out. Only the one
 * plain spelling: the CLI takes a later flag over an earlier one, `--id` over the
 * positional, a thread as another destination, and strips quotes around a whole
 * value, so anything else is shown as the command alone.
 */
function sendOf (program: Program, args: string[]): { send?: { to: string, message: string } } {
  if (program !== 'workbench' || args[0] !== 'chat' || args[1] !== 'send') return {}
  const [to, ...rest] = args.slice(2)
  let message: string | null = null
  let yes = false
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--yes' && !yes) yes = true
    else if (rest[i] === '--message' && message === null) message = rest[++i] ?? null
    else if (rest[i].startsWith('--message=') && message === null) message = rest[i].slice('--message='.length)
    else return {}
  }
  if (!to || to.startsWith('-') || message === null || message === '-' || message.startsWith('--')) return {}
  if (message.length >= 2 && message.startsWith('"') && message.endsWith('"')) return {}
  return { send: { to, message } }
}

/**
 * A send into the room the chat was started from, for the card to name that room
 * instead of its id. As strict as `sendOf`: each flag once, and a thread only when
 * it is the one the owner is in.
 */
export function roomSend (command: string, place: { channelExternalId: string, rootExternalId: string | null, label: string }): { to: string, message: string } | null {
  const argv = words(command)
  if (!argv || argv.slice(0, 3).join(' ') !== 'workbench chat send' || argv[3] !== place.channelExternalId) return null
  const at = argv.indexOf('--thread')
  const thread = at < 0 ? null : argv[at + 1]
  if (at >= 0 && (!thread || thread !== place.rootExternalId || argv[at - 1] === '--message')) return null
  const send = sendOf('workbench', argv.slice(1).filter((_, i) => at < 0 || (i + 1 !== at && i + 1 !== at + 1))).send
  return send ? { to: `${place.label}${thread ? ', in this thread' : ''}`, message: send.message } : null
}
