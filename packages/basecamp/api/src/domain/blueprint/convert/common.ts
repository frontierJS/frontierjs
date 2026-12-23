// domain/blueprint/convert/common.ts
// What the three converters share: the refusal, the report, the compose
// service policy (`IDEAS/blueprint-catalog.md` § Supported subset, converter
// column) and the one exit every output takes, `writeBlueprint` then
// `readBlueprint`. A converter only translates: it writes a file and never rows,
// so the reader stays the only gate (Invariant 4).

import { readBlueprint, splitWords, type BlueprintData, type BlueprintParamData, type BlueprintService } from '../blueprint-reader.ts'
import { writeBlueprint } from '../blueprint-writer.ts'
import type { VolumeMount } from '../../release/runtime.ts'

export type Catalog = 'caprover' | 'coolify' | 'dokploy'

/** An input a converter will not translate. `reason` is the group the batch
 *  report counts; `detail` names the key or value. */
export class Refusal extends Error {
  constructor(public reason: string, public detail = '') { super(detail ? `${reason}: ${detail}` : reason) }
}

export interface Source { catalog: string, path: string, commit?: string, license?: string }

export interface Conversion {
  slug:    string
  text:    string
  dropped: string[]
}

/** The draft every converter fills; `finish` turns it into a file. */
export interface Draft {
  slug: string, name: string, category: string, description: string
  image: string, port: number | null, healthCheck: string | null
  volumePath: string | null, extraVolumes: VolumeMount[], command: string[], environment: Record<string, string>
  cpuLimit: number | null, memLimitMb: number | null
  notes: string | null, links: { label: string, url: string }[]
  /** With siblings: the main service's compose name, what it starts after, and the rest in file order. */
  composeService?: string, dependsOn?: string[], siblings?: BlueprintService[]
}

export class Ctx {
  dropped: string[] = []
  declared = new Map<string, BlueprintParamData>()
  port: number | null = null
  healthCheck: string | null = null
  cpuLimit: number | null = null
  memLimitMb: number | null = null
  drop(what: string, why: string) { if (!this.dropped.includes(`${what}: ${why}`)) this.dropped.push(`${what}: ${why}`) }

  /** Declare a param; a second declaration of the same key must agree. */
  param(key: string, p: Partial<BlueprintParamData> = {}): BlueprintParamData {
    const have = this.declared.get(key)
    if (have) {
      if (p.defaultValue != null && have.defaultValue != null && p.defaultValue !== have.defaultValue)
        throw new Refusal('a param with two defaults', `${key}: '${have.defaultValue}' and '${p.defaultValue}'`)
      if (p.defaultValue != null && have.defaultValue == null) have.defaultValue = p.defaultValue
      if (p.isRequired) have.isRequired = true
      return have
    }
    const made: BlueprintParamData = {
      key, label: p.label ?? humanize(key), hint: p.hint ?? null, defaultValue: p.defaultValue ?? null,
      isRequired: p.isRequired ?? false, isSecret: p.isSecret ?? looksSecret(key),
      generate: p.generate ?? null, generateLength: p.generateLength ?? null, validRegex: p.validRegex ?? null,
    }
    this.declared.set(key, made)
    return made
  }
}

export const humanize = (s: string) => {
  const t = s.replace(/[_-]+/g, ' ').trim().toLowerCase()
  return t ? t[0].toUpperCase() + t.slice(1) : s
}
export const looksSecret = (key: string) => /PASSWORD|SECRET|TOKEN|PASSWD|API_?KEY|PRIVATE|CREDENTIAL|SALT/i.test(key)
export const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'app'

/** Bytes to the characters base64 writes for them: both Dokploy's
 *  `${base64:n}` and Coolify's `SERVICE_REALBASE64_n` count BYTES, and
 *  `length` counts characters (`FJS-D2122`). */
export const base64Chars = (bytes: number) => 4 * Math.ceil(bytes / 3)

// ─── The compose service policy ──────────────────────────────────────────

const HOST_ACCESS = new Set(['privileged', 'cap_add', 'devices', 'security_opt', 'sysctls', 'userns_mode', 'ipc',
  'network_mode', 'pid', 'runtime', 'extra_hosts', 'dns', 'uts'])
const NO_COLUMN = new Set(['entrypoint', 'user', 'working_dir', 'stop_grace_period', 'shm_size', 'ulimits', 'tmpfs',
  'init', 'tty', 'stdin_open', 'env_file'])
const WEAKENING = new Set(['cap_drop', 'read_only'])
const SIBLINGS = new Set(['networks', 'links', 'volumes_from', 'profiles', 'secrets', 'configs'])
const DROPPED: Record<string, string> = {
  restart:         'Outpost runs every container --restart unless-stopped',
  hostname:        'Basecamp names containers',
  container_name:  'Basecamp names containers',
  logging:         'Outpost owns logs',
  pull_policy:     'Outpost owns pulls',
  platform:        'Outpost owns pulls',
  exclude_from_hc: 'a Coolify marker for its own health view',
}
/** Every key a converter reads or drops; the batch's own count of what is
 *  convertible by § Supported subset's rules asks this, not `convertService`. */
export const KNOWN_SERVICE_KEYS = new Set([...Object.keys(DROPPED), 'image', 'environment', 'volumes', 'command',
  'deploy', 'ports', 'expose', 'healthcheck', 'labels', 'mem_limit', 'cpus', 'documentation', 'caproverExtra', 'depends_on'])
export const REFUSED_SERVICE_KEYS = new Set([...HOST_ACCESS, ...NO_COLUMN, ...WEAKENING, ...SIBLINGS])

export interface ServiceOptions {
  /** Rewrites one text value into the blueprint's `${PARAM}` form. `where` is
   *  the env key, so a generated value can be named after it. */
  rewrite: (text: string, where: string) => string
  /** Service keys this catalog consumes itself and the common pass skips. */
  handled?: string[]
  /** A service name as the blueprint writes it; CapRover's carry `$$cap_appname`. */
  rename?: (service: string) => string
}

export interface ServiceOut {
  image: string, environment: [string, string | null][], command: string[]
  volumePath: string | null, extraVolumes: VolumeMount[]
  dependsOn: string[]
}

/** One compose-like service through the supported subset: translate, drop with
 *  a printed reason, or refuse by name. Host access is checked first, so it is
 *  the reason a file with several is counted under. */
export function convertService(svc: Record<string, any>, ctx: Ctx, opts: ServiceOptions): ServiceOut {
  const handled = new Set(opts.handled ?? [])
  const keys = Object.keys(svc).filter(k => !handled.has(k))
  for (const k of keys) if (HOST_ACCESS.has(k)) throw new Refusal('host access', k)
  if (svc.build != null) throw new Refusal('build:', 'a blueprint runs an image; a build is not read yet')
  for (const k of keys) {
    if (NO_COLUMN.has(k)) throw new Refusal('no App column', k)
    if (WEAKENING.has(k)) throw new Refusal('drops a restriction', k)
    if (SIBLINGS.has(k)) throw new Refusal('siblings', k)
    if (!KNOWN_SERVICE_KEYS.has(k)) throw new Refusal('key outside the subset', k)
  }
  for (const k of keys) if (k in DROPPED) ctx.drop(k, DROPPED[k])
  if (svc.documentation != null && !handled.has('documentation')) ctx.drop('documentation', 'a link, not a runtime key')

  if (typeof svc.image !== 'string' || svc.image === '') throw new Refusal('no image')
  const image = opts.rewrite(svc.image, 'image')

  const environment = readEnvironment(svc.environment).map(([k, v]) => [k, v == null ? null : opts.rewrite(v, k)] as [string, string | null])
  const command = readCommand(svc.command, opts.rewrite)
  readLimits(svc, ctx)
  readLabels(svc.labels)
  readHealthcheck(svc.healthcheck, ctx)
  readExpose(svc.expose, ctx)
  readPorts(svc.ports, ctx)
  const dependsOn = readDependsOn(svc.depends_on, opts.rename ?? (n => n), ctx)
  return { image, environment, command, dependsOn, ...readVolumes(svc.volumes, ctx, opts.rewrite) }
}

/** `depends_on` as names. A running sibling counts as ready (`FJS-D2532`), so
 *  `service_healthy` is written as `service_started` and the drop printed: a
 *  database with no HTTP path has nothing to wait on, and refusing it would
 *  turn most compose files away. `service_completed_successfully` names a
 *  one-shot job that must finish, which a release never waits for, so it is
 *  refused. The reader still refuses a file that says either. */
function readDependsOn(raw: unknown, rename: (s: string) => string, ctx: Ctx): string[] {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw.map(n => rename(String(n)))
  if (typeof raw !== 'object') throw new Refusal('depends_on is not a list or map')
  return Object.entries(raw as Record<string, any>).map(([name, spec]) => {
    for (const k of Object.keys(spec ?? {})) {
      if (k === 'condition' && spec.condition === 'service_started') continue
      if (k === 'condition' && spec.condition === 'service_healthy') {
        ctx.drop(`depends_on.${name}`, `condition: service_healthy written as service_started; a running sibling counts as ready (FJS-D2532)`)
        continue
      }
      if (k === 'condition') throw new Refusal(String(spec.condition), `depends_on.${name}`)
      throw new Refusal('a depends_on option', `depends_on.${name}.${k}`)
    }
    return rename(name)
  })
}

/** A service beside the main one. Port, health check and limits are the main
 *  service's on `Ctx`, so a sibling's are taken here and the main's put back:
 *  a sibling is reached by its name on the group network and never published. */
export function asSibling(ctx: Ctx, composeService: string, convert: () => { out: ServiceOut, environment: Record<string, string> }): BlueprintService {
  const kept = { port: ctx.port, healthCheck: ctx.healthCheck, cpuLimit: ctx.cpuLimit, memLimitMb: ctx.memLimitMb }
  ctx.port = null; ctx.healthCheck = null; ctx.cpuLimit = null; ctx.memLimitMb = null
  try {
    const { out, environment } = convert()
    if (ctx.port != null) ctx.drop(`${composeService} port ${ctx.port}`, 'a sibling is reached by its service name and never published')
    if (ctx.healthCheck != null) ctx.drop(`${composeService} healthcheck`, 'Basecamp checks the main service\'s HTTP path')
    return {
      composeService, image: out.image, command: out.command, volumePath: out.volumePath, extraVolumes: out.extraVolumes,
      environment, cpuLimit: ctx.cpuLimit, memLimitMb: ctx.memLimitMb, dependsOn: out.dependsOn,
    }
  } finally { Object.assign(ctx, kept) }
}

/** The service a Domain goes on, of several. */
export function mainOf(names: string[], isMain: (name: string) => boolean): string {
  if (names.length === 1) return names[0]
  const found = names.filter(isMain)
  if (found.length !== 1) throw new Refusal('no one web service', found.length ? found.join(', ') : names.join(', '))
  return found[0]
}

/** `environment:` as ordered [key, value] pairs; a bare key has a null value. */
export function readEnvironment(raw: unknown): [string, string | null][] {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw.map(e => {
    const s = String(e), at = s.indexOf('=')
    return at < 0 ? [s, null] : [s.slice(0, at), s.slice(at + 1)]
  })
  if (typeof raw !== 'object') throw new Refusal('environment is not a map or list')
  return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, v == null ? null : String(v)])
}

function readCommand(raw: unknown, rewrite: ServiceOptions['rewrite']): string[] {
  if (raw == null) return []
  const words = typeof raw === 'string' ? splitWords(raw, 'command') : Array.isArray(raw) ? raw.map(String) : null
  if (!words) throw new Refusal('command is not a string or list')
  return words.map(w => rewrite(w, 'command'))
}

function readLimits(svc: Record<string, any>, ctx: Ctx) {
  const cpus = svc.cpus ?? svc.deploy?.resources?.limits?.cpus
  if (cpus != null) {
    const n = Number(cpus)
    if (!Number.isFinite(n) || n <= 0) throw new Refusal('unreadable cpu limit', String(cpus))
    ctx.cpuLimit = n
  }
  const mem = svc.mem_limit ?? svc.deploy?.resources?.limits?.memory
  if (mem != null) {
    const m = /^(\d+)\s*([mg])b?$/i.exec(String(mem))
    if (!m) throw new Refusal('unreadable memory limit', String(mem))
    ctx.memLimitMb = Number(m[1]) * (m[2].toLowerCase() === 'g' ? 1024 : 1)
  }
  if (svc.deploy != null) {
    for (const k of Object.keys(svc.deploy)) {
      if (k === 'resources') continue
      if (k === 'restart_policy') { ctx.drop('deploy.restart_policy', 'Outpost runs every container --restart unless-stopped'); continue }
      throw new Refusal('deploy key outside the subset', `deploy.${k}`)
    }
    for (const k of Object.keys(svc.deploy.resources ?? {}))
      if (k !== 'limits') throw new Refusal('deploy key outside the subset', `deploy.resources.${k}`)
    for (const k of Object.keys(svc.deploy.resources?.limits ?? {}))
      if (k !== 'cpus' && k !== 'memory') throw new Refusal('deploy key outside the subset', `deploy.resources.limits.${k}`)
  }
}

const PROXY_LABEL = /^(traefik|caddy|coolify|dokploy)/i
function readLabels(raw: unknown) {
  if (raw == null) return
  const keys = Array.isArray(raw) ? raw.map(l => String(l).split('=')[0]) : Object.keys(raw as object)
  const other = keys.find(k => !PROXY_LABEL.test(k))
  if (other) throw new Refusal('labels', other)
}

/** A `curl`/`wget` against localhost becomes `x-blueprint.healthCheck`; any
 *  other check is dropped, since Basecamp checks only an HTTP path. */
function readHealthcheck(raw: unknown, ctx: Ctx) {
  if (raw == null) return
  const test = (raw as any).test
  const line = Array.isArray(test) ? test.join(' ') : String(test ?? '')
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::(\d+))?(\/[^\s'"\\)]*)?/.exec(line)
  if (m && /curl|wget/.test(line)) {
    if (ctx.healthCheck == null) ctx.healthCheck = m[2] ?? '/'
    if (m[1] && ctx.port == null) ctx.port = Number(m[1])
    ctx.drop('healthcheck', `moved to x-blueprint.healthCheck ${ctx.healthCheck}`)
  } else ctx.drop('healthcheck', 'not an HTTP path check, and Basecamp checks only an HTTP path')
}

function readExpose(raw: unknown, ctx: Ctx) {
  if (raw == null) return
  // A web port the catalog already named makes `expose` documentation: it
  // publishes nothing, so a list of them is not a second port to refuse.
  if (ctx.port != null) { ctx.drop('expose', 'it publishes nothing, and the web port is already x-blueprint.port'); return }
  const ports = (Array.isArray(raw) ? raw : [raw]).map(p => Number(String(p).split('/')[0]))
  if (ports.length !== 1 || !Number.isInteger(ports[0])) throw new Refusal('several exposed ports', JSON.stringify(raw))
  if (ctx.port == null) ctx.port = ports[0]
  else if (ctx.port !== ports[0]) throw new Refusal('several exposed ports', `${ctx.port} and ${ports[0]}`)
  ctx.drop('expose', 'folded into x-blueprint.port')
}

function readPorts(raw: unknown, ctx: Ctx) {
  if (raw == null) return
  const list = Array.isArray(raw) ? raw : [raw]
  for (const p of list) {
    const s = typeof p === 'object' ? String((p as any).target ?? '') : String(p).replace(/\/(tcp|udp)$/, '')
    const container = Number(s.split(':').pop())
    if (!Number.isInteger(container)) throw new Refusal('a published port', String(p))
    if (ctx.port == null) ctx.port = container
    if (ctx.port !== container) throw new Refusal('a published port other than the web port', String(p))
    ctx.drop('ports', `the web port ${container} is x-blueprint.port; placement picks the host port`)
  }
}

/** The named volumes' container paths. Refused by kind: a host path or
 *  docker.sock is host access, a file the template carries is a mounted file.
 *  The volume named `data`, else the first the service lists, is `data`, the
 *  one Basecamp keeps at the app's data directory (`FJS-D2529`); every other
 *  keeps its name, made a host directory's name. */
function readVolumes(raw: unknown, ctx: Ctx, rewrite: ServiceOptions['rewrite']): { volumePath: string | null, extraVolumes: VolumeMount[] } {
  if (raw == null) return { volumePath: null, extraVolumes: [] }
  if (!Array.isArray(raw)) throw new Refusal('volumes is not a list')
  const named = new Map<string, string>()
  for (const entry of raw) {
    let source: string, target: string, mode: string | undefined
    if (typeof entry === 'string') {
      if (entry.includes('docker.sock')) throw new Refusal('host access', 'docker.sock')
      const parts = entry.split(':')
      if (parts.length < 2) throw new Refusal('anonymous volume', entry)
      ;[source, target, mode] = parts
    } else if (entry && typeof entry === 'object') {
      const e = entry as Record<string, any>
      if (e.content != null) throw new Refusal('mounted file', 'content:')
      if (JSON.stringify(e).includes('docker.sock')) throw new Refusal('host access', 'docker.sock')
      if (e.type === 'tmpfs') throw new Refusal('no App column', 'tmpfs')
      if (e.type === 'bind') throw new Refusal(/files\//.test(String(e.source)) ? 'mounted file' : 'host access', `a bind mount of ${e.source}`)
      source = String(e.source ?? ''); target = String(e.target ?? '')
      if (e.read_only) mode = 'ro'
      if (!source || !target) throw new Refusal('anonymous volume', JSON.stringify(e))
    } else throw new Refusal('volumes entry is not text')
    if (/^\.\.?\/files\//.test(source)) throw new Refusal('mounted file', source)
    if (/^[/.~]/.test(source)) throw new Refusal('host access', `a host path: ${source}`)
    if (mode === 'rw') ctx.drop('volumes', ':rw is compose\'s default')
    else if (mode) throw new Refusal('volume options', `${source}:${target}:${mode}`)
    if (named.has(source)) throw new Refusal('one volume mounted twice', source)
    named.set(source, target)
  }
  const listed = [...named]
  const first = listed.find(([source]) => source === 'data') ?? listed[0]
  if (!first) return { volumePath: null, extraVolumes: [] }
  const rest = listed.filter(v => v !== first)
  if (rest.length && first[0] !== 'data') ctx.drop(`volumes ${first[0]}`, `the first volume listed is 'data', the app's data directory`)
  const extraVolumes = rest.map(([source, target]) => {
    const name = volumeName(source)
    if (name !== source) ctx.drop(`volumes ${source}`, `named '${name}', a host directory's name`)
    return { name, path: rewrite(target, 'volumes') }
  })
  return { volumePath: rewrite(first[1], 'volumes'), extraVolumes }
}

/** A compose volume name as a host directory's: lowercase letters, digits,
 *  '-' and '_'. One with nothing left, or that lands on `data`, is refused. */
function volumeName(source: string): string {
  const name = source.toLowerCase().replace(/\$+/g, '').replace(/[^a-z0-9_-]+/g, '-').replace(/^[-_]+/, '').slice(0, 63)
  if (!name || name === 'data') throw new Refusal('a volume name', source)
  return name
}

/** The tag a version label should carry: the image's own, or its param's default. */
export function versionOf(image: string, ctx: Ctx): string {
  const tag = /^[^\s]*\/?[^/:\s]+:([^/\s]+)$/.exec(image)?.[1]
  if (!tag) return 'latest'
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?\}$/.exec(tag)
  if (!m) return tag
  return ctx.declared.get(m[1])?.defaultValue || m[2] || 'latest'
}

/** The environment as the blueprint holds it; a bare key is the caller's to resolve first. */
export function envMap(pairs: [string, string | null][]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of pairs) {
    if (v == null) throw new Refusal('a bare environment key', k)
    out[k] = v
  }
  return out
}

/** The exit every converter takes: write the file and read it back through
 *  `readBlueprint`. A file the reader refuses is a refusal, never a crash. */
export function finish(d: Draft, ctx: Ctx, source?: Source): Conversion {
  const used = new Set<string>()
  const scan = (s: string) => { for (const m of s.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)/g)) used.add(m[1]) }
  scan(d.image); Object.values(d.environment).forEach(scan); d.command.forEach(scan)
  for (const sib of d.siblings ?? []) { scan(sib.image); Object.values(sib.environment).forEach(scan); sib.command.forEach(scan) }
  for (const key of [...ctx.declared.keys()]) if (!used.has(key)) { ctx.drop(`param ${key}`, 'declared but never used'); ctx.declared.delete(key) }
  const bp: BlueprintData = {
    slug: d.slug, name: d.name, category: d.category, description: d.description,
    version: versionOf(d.image, ctx), image: d.image, icon: null, brandColor: null, appKind: 'container',
    port: d.port, volumePath: d.volumePath, extraVolumes: d.extraVolumes ?? [], healthCheck: d.healthCheck, cpuLimit: d.cpuLimit, memLimitMb: d.memLimitMb,
    command: d.command, notes: d.notes, links: d.links, environment: d.environment,
    composeService: d.siblings?.length ? d.composeService ?? d.slug : null,
    dependsOn: d.siblings?.length ? d.dependsOn ?? [] : [], siblings: d.siblings ?? [],
    params: [...ctx.declared.values()],
  }
  bp.notes = cutNotes(bp.notes, ctx)
  let text = writeBlueprint(bp)
  try { readBlueprint(text) }
  catch (e) { throw new Refusal(`the reader refuses it`, (e as Error).message.replace(/Service '[^']*'/g, 'Service')) }
  if (source) text = sourceHeader(source) + text
  return { slug: d.slug, text, dropped: ctx.dropped }
}

/** `Blueprint.notes` holds 1,000 characters and the import's create refuses
 *  more, so a longer note is cut at the last sentence end (`. `, `! `, `? ` or a
 *  newline) that leaves at most 1,000, else at 1,000, and the cut is printed. */
export const NOTES_LIMIT = 1000
export function cutNotes(notes: string | null, ctx: Ctx): string | null {
  if (notes == null || notes.length <= NOTES_LIMIT) return notes
  const head = notes.slice(0, NOTES_LIMIT + 1)
  let at = -1
  for (const m of head.matchAll(/[.!?](?=\s)|\n/g)) {
    const end = m.index! + (m[0] === '\n' ? 0 : 1)
    if (end <= NOTES_LIMIT) at = end
  }
  const cut = (at > 0 ? notes.slice(0, at) : notes.slice(0, NOTES_LIMIT)).trimEnd()
  ctx.drop('notes', `${notes.length - cut.length} characters cut; Blueprint.notes holds ${NOTES_LIMIT}`)
  return cut
}

/** Where a file came from, as comments: the reader has no column for it yet
 *  (`x-blueprint.source` is refused), and a comment is ignored by it. */
function sourceHeader(s: Source): string {
  const lines = [`# source: ${s.catalog} ${s.path}${s.commit ? ` @ ${s.commit}` : ''}`]
  if (s.license) lines.push(`# license: ${s.license}`)
  lines.push('# converted by `bun run blueprint:convert`; review before it joins db/blueprints/', '')
  return lines.join('\n')
}

/** `text` with every `$` that is not part of a name this converter rewrites
 *  written as compose's `$$`, so a literal dollar stays literal. */
export const escapeDollars = (s: string) => s.replace(/\$/g, '$$$$')

/**
 * A pattern that matches what `/pattern/i` matches, written without the flag,
 * or null when it cannot be made exact. Basecamp tests a param's `validRegex`
 * with `new RegExp(pattern)`, so dropping an `i` would accept input the app
 * refuses. Exact for ASCII: a non-u `i` match never pairs an ASCII letter with
 * a non-ASCII one. Back references, `\x`/`\u`/`\c`/`\p`/`\k` escapes, named
 * groups and lookbehind return null.
 */
export function foldCase(pattern: string): string | null {
  const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
  const swap = (c: number) => c >= 97 ? c - 32 : c + 32
  const REFUSED_ESCAPE = /[xuckpP0-9]/
  let out = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]
    const code = ch.charCodeAt(0)
    if (code > 127) return null
    if (ch === '\\') {
      const next = pattern[i + 1]
      if (next === undefined || REFUSED_ESCAPE.test(next) || next.charCodeAt(0) > 127) return null
      out += ch + next
      i += 2
    } else if (ch === '[') {
      out += '['
      i++
      if (pattern[i] === '^') { out += '^'; i++ }
      let extra = ''
      // One class atom: a literal or an escaped literal, as source text and code point; a class escape has no code point.
      const atom = (): { src: string, code: number | null } | null => {
        const c = pattern[i]
        if (c === undefined || c.charCodeAt(0) > 127) return null
        if (c !== '\\') { i++; return { src: c, code: c.charCodeAt(0) } }
        const n = pattern[i + 1]
        if (n === undefined || REFUSED_ESCAPE.test(n) || n.charCodeAt(0) > 127) return null
        i += 2
        return { src: c + n, code: /[A-Za-z]/.test(n) ? null : n.charCodeAt(0) }
      }
      for (;;) {
        if (i >= pattern.length) return null
        if (pattern[i] === ']') { i++; break }
        const lo = atom()
        if (!lo) return null
        let hi = lo
        if (pattern[i] === '-' && pattern[i + 1] !== undefined && pattern[i + 1] !== ']') {
          i++
          const h = atom()
          if (!h || lo.code === null || h.code === null || h.code < lo.code) return null
          out += `${lo.src}-${h.src}`
          hi = h
        } else out += lo.src === '-' ? '\\-' : lo.src // a bare `-` left last would make the appended case ranges a range from it
        if (lo.code === null) continue
        for (const [from, to] of [[97, 122], [65, 90]]) {
          const a = Math.max(lo.code, from), b = Math.min(hi.code!, to)
          if (a <= b) extra += a === b ? String.fromCharCode(swap(a)) : `${String.fromCharCode(swap(a))}-${String.fromCharCode(swap(b))}`
        }
      }
      out += extra + ']'
    } else if (ch === '(') {
      if (pattern[i + 1] === '?' && !/^\(\?[:=!]/.test(pattern.slice(i, i + 3))) return null
      out += ch
      i++
    } else if (ch === '{') {
      const q = /^\{\d+(,\d*)?\}/.exec(pattern.slice(i))
      if (!q) return null
      out += q[0]
      i += q[0].length
    } else if (isLetter(code)) {
      out += `[${ch}${String.fromCharCode(swap(code))}]`
      i++
    } else {
      out += ch
      i++
    }
  }
  return out
}
