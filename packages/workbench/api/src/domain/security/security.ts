// api/src/domain/security/security.ts
// Every machine every Basecamp in `basecamps.json` watches, as one security
// list: each Basecamp's own grade, read over its API with the entry's key and
// grouped by the control that fails, so one flaw on four boxes is one finding.
//
// Nothing here grades a control: Basecamp's `domain/host/posture.ts` does, and
// this reads the answer through fli's `readPostures`, as `fli basecamp:posture`
// does. The one check made here is the one no single Basecamp can make, that
// two of them hold the same ENCRYPTION_KEY.
//
// A Basecamp that did not answer, a machine that never reported and one whose
// report is stale are listed as unread. Leaving them out would show a clean
// page exactly when nothing was looked at.
//
// The local dev Basecamp is not asked: it is no server, and it is usually off,
// so listing it as unread would keep the warning up when nothing is wrong. The
// page says it was left out.
//
// No credential leaves this module: a key is compared by the fingerprint
// Basecamp prints, twelve hex characters of a digest.

export type Severity = 'high' | 'medium' | 'low'

/** One graded check, as Basecamp answers it. */
export type Control = { id: string, severity?: string, ok: boolean | 'unknown', message: string, fix?: string }

/** A `readPostures` row. The Basecamp's own box carries `host` and the `hub.*` controls. */
export type Machine = {
  serverId?: string | null, serverName: string, host?: boolean, enrolled?: boolean,
  reported: boolean, stale: boolean, at: string | null, controls: Control[]
}

/** A `hub.fleet` row: every workspace's machines, counted and without their controls. */
type HubRow = { id: string, name: string, workspace: string | null, posture: { reported: boolean, stale: boolean, at: string | null, failing: number, unknown: number } }

/** What one Basecamp answered, or why it did not. */
export type Reading =
  | { name: string, url: string, ok: false, why: string }
  | { name: string, url: string, ok: true, machines: Machine[], elsewhere: HubRow[] }

export type Place = { basecamp: string, machine: string | null, message: string, fix: string | null, href: string }

export type Finding = { id: string, severity: Severity, places: Place[] }

export type MachineRow = {
  basecamp: string, name: string, host: boolean, workspace: string | null, href: string
  state: 'failing' | 'passing' | 'stale' | 'unreported'
  at: string | null, failing: number, unknown: number
}

export type Security = {
  readAt:   string
  findings: Finding[]
  /** Checks nobody could answer, grouped the same way. */
  unknown:  Finding[]
  machines: MachineRow[]
  /** Basecamps that gave no grade at all. */
  unread:   Array<{ name: string, url: string, why: string }>
  /** How many Basecamps said which ENCRYPTION_KEY they hold, out of those asked. */
  keys:     { compared: number, of: number }
  /** Whether a local dev Basecamp is filed, and so was left out. */
  devLeftOut: boolean
}

const RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2 }
const STATE_RANK = { failing: 0, stale: 1, unreported: 2, passing: 3 }

const severityOf = (raw: string | undefined): Severity => raw === 'medium' || raw === 'low' ? raw : 'high'

const plural = (n: number, one: string, many: string) => n === 1 ? one : many

// Basecamp answers the key in use only inside this control's message, in one of
// two wordings. A message this does not recognize counts as not compared, which
// the page says, and never as a key nobody shares.
export function keyOf(machines: Machine[]): string | null {
  const said = machines.flatMap(m => m.controls).find(c => c.id === 'hub.key-escrowed')?.message ?? ''
  return /(?:ENCRYPTION_KEY|key in use) ([0-9a-f]{12})\b/.exec(said)?.[1] ?? null
}

function machineHref(url: string, m: { host?: boolean, serverId?: string | null }) {
  if (m.host) return `${url}/hub/security/`
  return m.serverId ? `${url}/servers/${m.serverId}/#server-posture` : `${url}/security/`
}

function stateOf(m: { reported: boolean, stale: boolean }, failing: number): MachineRow['state'] {
  if (failing)     return 'failing'
  if (!m.reported) return 'unreported'
  return m.stale ? 'stale' : 'passing'
}

/** Controls in one state, one finding per control, most severe and most widespread first. */
function grouped(read: Array<Extract<Reading, { ok: true }>>, state: false | 'unknown'): Finding[] {
  const byId = new Map<string, Finding>()
  for (const r of read) for (const m of r.machines) for (const c of m.controls) {
    if (c.ok !== state) continue
    const severity = severityOf(c.severity)
    const finding  = byId.get(c.id) ?? { id: c.id, severity, places: [] }
    if (RANK[severity] < RANK[finding.severity]) finding.severity = severity
    finding.places.push({ basecamp: r.name, machine: m.serverName, message: c.message, fix: c.fix ?? null, href: machineHref(r.url, m) })
    byId.set(c.id, finding)
  }
  return [...byId.values()].sort(worstFirst)
}

const worstFirst = (a: Finding, b: Finding) =>
  RANK[a.severity] - RANK[b.severity] || b.places.length - a.places.length || a.id.localeCompare(b.id)

/** One finding naming every Basecamp whose key another one also holds, or null. */
function sharedKeys(read: Array<Extract<Reading, { ok: true }>>): Finding | null {
  const holders = new Map<string, Array<Extract<Reading, { ok: true }>>>()
  for (const r of read) {
    const key = keyOf(r.machines)
    if (key) holders.set(key, [...(holders.get(key) ?? []), r])
  }
  const places: Place[] = []
  for (const [key, same] of holders) {
    if (same.length < 2) continue
    for (const r of same) places.push({
      basecamp: r.name, machine: null, href: `${r.url}/hub/backups/`,
      message: `Holds ENCRYPTION_KEY ${key}, as ${plural(same.length - 1, 'does', 'do')} ${same.filter(o => o !== r).map(o => o.name).join(', ')} — whoever reads it on one can decrypt the others' stored secrets and backups`,
      fix: 'Give each Basecamp its own key. Changing one re-encrypts every secret it stores, so back it up and file the new key first',
    })
  }
  return places.length ? { id: 'fleet.shared-key', severity: 'high', places } : null
}

function machineRows(r: Extract<Reading, { ok: true }>): MachineRow[] {
  const own = r.machines.map(m => {
    const failing = m.controls.filter(c => c.ok === false).length
    return {
      basecamp: r.name, name: m.serverName, host: !!m.host, workspace: null, href: machineHref(r.url, m),
      state: stateOf(m, failing), at: m.at, failing, unknown: m.controls.filter(c => c.ok === 'unknown').length,
    }
  })
  const seen = new Set(r.machines.map(m => m.serverId))
  const rest = r.elsewhere.filter(s => !seen.has(s.id)).map(s => ({
    basecamp: r.name, name: s.name, host: false, workspace: s.workspace, href: `${r.url}/hub/fleet/`,
    state: stateOf(s.posture, s.posture.failing), at: s.posture.at, failing: s.posture.failing, unknown: s.posture.unknown,
  }))
  return [...own, ...rest]
}

/** The whole page from what each Basecamp answered. */
export function summarize(readings: Reading[], readAt: string, devLeftOut = false): Security {
  const read   = readings.filter(r => r.ok)
  const shared = sharedKeys(read)
  const failed = grouped(read, false)
  return {
    readAt,
    findings: shared ? [...failed, shared].sort(worstFirst) : failed,
    unknown:  grouped(read, 'unknown'),
    machines: read.flatMap(machineRows).sort((a, b) =>
      STATE_RANK[a.state] - STATE_RANK[b.state] || b.failing - a.failing || a.name.localeCompare(b.name)),
    unread:   readings.filter(r => !r.ok).map(({ name, url, why }) => ({ name, url, why })),
    keys:     { compared: read.filter(r => keyOf(r.machines)).length, of: readings.length },
    devLeftOut,
  }
}

// ─── Reading ──────────────────────────────────────────────────────────────

type Entry = { url: string, apiKey?: string }
type Cli = {
  DEV_BASECAMP:  string
  readBasecamps: (o: { home?: string }) => Record<string, Entry>
  readPostures:  (origin: string, key: string) => Promise<{ servers: Machine[] }>
  basecamp:      (origin: string, key: string, path: string, o?: { method?: string, headers?: Record<string, string>, body?: unknown }) => Promise<unknown>
}

// The cli is a devDependency and the image installs none, so it is reached
// only on a machine where the screen is offered at all.
let cli: Promise<Cli> | null = null
const loadCli = () => cli ??= Promise.all([
  import('@frontierjs/cli/core/basecamps.js'),
  import('@frontierjs/cli/core/basecamp.js'),
]).then(mods => Object.assign({}, ...mods) as unknown as Cli)

/** One entry per address, preferring one with a key: two keys for a Basecamp are two entries, and reading both would double every finding. */
function perAddress(all: Record<string, Entry>): Array<[string, Entry]> {
  const byUrl = new Map<string, [string, Entry]>()
  for (const [name, e] of Object.entries(all)) {
    const held = byUrl.get(e.url)
    if (!held || (!held[1].apiKey && e.apiKey)) byUrl.set(e.url, [name, e])
  }
  return [...byUrl.values()]
}

// fli's `basecamp` sets no timeout, and one box that accepts and never answers
// would hold the page for all of them.
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms) })
  try { return await Promise.race([work, late]) }
  finally { clearTimeout(timer) }
}

// `hub.fleet` counts every workspace's machines; a key that is no system
// admin's is refused it and still reads its own workspace.
async function elsewhere(c: Cli, e: Entry): Promise<HubRow[]> {
  const rows = await c.basecamp(e.url, e.apiKey!, '/hub', { method: 'POST', headers: { 'x-service-method': 'fleet' }, body: {} }).catch(() => [])
  return Array.isArray(rows) ? rows : []
}

async function readOne(c: Cli, name: string, e: Entry, timeout: number): Promise<Reading> {
  if (!e.apiKey) return { name, url: e.url, ok: false, why: 'no API key — fli basecamp:key files one' }
  try {
    const [{ servers }, rest] = await within(timeout, Promise.all([c.readPostures(e.url, e.apiKey), elsewhere(c, e)]))
    return { name, url: e.url, ok: true, machines: servers, elsewhere: rest }
  } catch (err) {
    return { name, url: e.url, ok: false, why: (err as Error).message }
  }
}

export async function readSecurity(opts: { home?: string, timeout?: number } = {}): Promise<Security> {
  const c        = await loadCli()
  const { [c.DEV_BASECAMP]: dev, ...filed } = c.readBasecamps({ home: opts.home })
  const entries  = perAddress(filed)
  const readings = await Promise.all(entries.map(([name, e]) => readOne(c, name, e, opts.timeout ?? 15_000)))
  return summarize(readings, new Date().toISOString(), !!dev)
}
