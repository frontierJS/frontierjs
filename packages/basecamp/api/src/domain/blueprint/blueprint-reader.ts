// domain/blueprint/blueprint-reader.ts
// A `<slug>.blueprint.yml` read into the row data `Blueprint` and
// `BlueprintParam` take (`IDEAS/blueprint-catalog.md` § Supported subset).
//
// **The one place a blueprint file is validated** (Invariant 4): the catalog
// loader, a hub import and every converter's output go through `readBlueprint`.
// A file runs as root on a fleet machine, so a key this reader does not know
// is refused by name and never dropped; dropping one would deploy something
// other than what the file says. Range rules a column already states
// (`@length`, `@gte`) stay litestone's, which refuses them on create.

import { BadRequest } from '@frontierjs/junction'
import { interpolate, DEFERRED_BUILTINS } from './interpolate.ts'

/** A param's row data, in the shape `BlueprintParam` takes. */
export interface BlueprintParamData {
  key:            string
  label:          string
  hint:           string | null
  defaultValue:   string | null
  isRequired:     boolean
  isSecret:       boolean
  generate:       string | null
  generateLength: number | null
  validRegex:     string | null
}

/** A blueprint's row data with its params, the shape the writer takes back. */
export interface BlueprintData {
  slug:        string
  name:        string
  category:    string
  description: string
  version:     string
  image:       string
  icon:        string | null
  brandColor:  string | null
  appKind:     string
  port:        number | null
  volumePath:  string | null
  healthCheck: string | null
  cpuLimit:    number | null
  memLimitMb:  number | null
  command:     string[]
  notes:       string | null
  links:       { label: string, url: string }[]
  environment: Record<string, string>
  params:      BlueprintParamData[]
}

// ─── What the file may say ───────────────────────────────────────────────

/** `enum ParamGenerator` in `db/schema.lite`; a test holds the two equal. */
export const PARAM_GENERATORS = ['randomHex', 'randomAlphanumeric', 'randomBase64', 'uuid', 'ntfyToken']
/** The kinds that take no `length`. */
export const UNMEASURED_GENERATORS = ['uuid', 'ntfyToken']
export const APP_KINDS = ['container', 'database']

const BLUEPRINT_KEYS = ['slug', 'name', 'category', 'description', 'version', 'icon', 'brandColor', 'appKind',
                        'port', 'healthCheck', 'notes', 'links', 'params']
const PARAM_KEYS     = ['key', 'label', 'hint', 'default', 'required', 'secret', 'generate', 'length', 'validRegex']
const SERVICE_KEYS   = ['image', 'environment', 'volumes', 'command', 'deploy']

const HOST_ACCESS = 'host access; a container started from this file would run with the machine\'s own authority'
const NO_COLUMN   = 'the App has no column for it; add one when a curated blueprint needs it'
const PHASE_4     = 'siblings come with several services, which this reader does not read yet'

const TOP_REFUSED: Record<string, string> = {
  name:     'a second copy of x-blueprint.slug',
  networks: PHASE_4,
  configs:  'a mounted file, which a blueprint cannot carry yet',
  secrets:  'a blueprint\'s secrets are its params',
  include:  'a file that reads other files means more than it says',
}

const SERVICE_REFUSED: Record<string, string> = {
  restart:        'Outpost runs every container with --restart unless-stopped',
  depends_on:     'one service until several are read',
  build:          'a blueprint runs an image; a build is not read yet',
  healthcheck:    'Basecamp checks an HTTP path; write it as x-blueprint.healthCheck',
  expose:         'the container port is x-blueprint.port',
  mem_limit:      'write it as deploy.resources.limits.memory',
  cpus:           'write it as deploy.resources.limits.cpus',
  hostname:       'Basecamp names containers',
  container_name: 'Basecamp names containers',
  logging:        'Outpost owns logs',
  pull_policy:    'Outpost owns pulls',
  platform:       'Outpost owns pulls',
  exclude_from_hc: 'not a compose key Basecamp reads',
  labels:         'Basecamp routes by Domain, not by a proxy\'s labels',
  ports:          'a published port has no Blueprint column yet; a web app\'s container port is x-blueprint.port',
  privileged: HOST_ACCESS, cap_add: HOST_ACCESS, devices: HOST_ACCESS, security_opt: HOST_ACCESS,
  sysctls: HOST_ACCESS, userns_mode: HOST_ACCESS, ipc: HOST_ACCESS, network_mode: HOST_ACCESS,
  pid: HOST_ACCESS, runtime: HOST_ACCESS, extra_hosts: HOST_ACCESS, dns: HOST_ACCESS,
  cap_drop:  'dropping a restriction would deploy something less safe than the file reads',
  read_only: 'dropping a restriction would deploy something less safe than the file reads',
  entrypoint: NO_COLUMN, user: NO_COLUMN, working_dir: NO_COLUMN, stop_grace_period: NO_COLUMN,
  shm_size: NO_COLUMN, ulimits: NO_COLUMN, tmpfs: NO_COLUMN, init: NO_COLUMN, tty: NO_COLUMN,
  stdin_open: NO_COLUMN, env_file: NO_COLUMN,
  links: PHASE_4, volumes_from: PHASE_4, profiles: PHASE_4, secrets: PHASE_4, configs: PHASE_4,
}

const BLUEPRINT_REFUSED: Record<string, string> = {
  main:    'one service has nothing to choose between',
  source:  'Blueprint has no column for where a file came from yet',
  license: 'Blueprint has no column for a license yet',
}

// ─── The reader ──────────────────────────────────────────────────────────

/** The file's text as row data. Throws a `BadRequest` that names the key. */
export function readBlueprint(text: string): BlueprintData {
  let doc: unknown
  try { doc = Bun.YAML.parse(text) }
  catch (e) { throw new BadRequest(`The blueprint file is not YAML: ${(e as Error).message}`) }
  const top = asMap(doc, 'The blueprint file')

  for (const key of Object.keys(top)) {
    if (['services', 'volumes', 'x-blueprint'].includes(key)) continue
    if (key in TOP_REFUSED) refuse('The file', key, TOP_REFUSED[key])
    if (key.startsWith('x-')) refuse('The file', key, 'only x-blueprint is read, and dropping another would hide what the file says')
    unknown('The file', key)
  }

  if (top['x-blueprint'] == null) throw new BadRequest('The file has no x-blueprint block')
  const meta = readMeta(asMap(top['x-blueprint'], 'x-blueprint'))
  const params = readParams(top['x-blueprint'] as Record<string, unknown>)
  const service = readService(top, meta.slug)

  // Every name an image or an env value interpolates must be a param or a
  // built-in this deploy answers; apps.fromBlueprint refuses it otherwise.
  // The image is read at creation, before any Domain exists, so only an env
  // value may name the release-time built-ins.
  const scope = { declared: new Set(params.map(p => p.key)), values: new Map(), builtins: { BLUEPRINT_SLUG: meta.slug } }
  interpolate(service.image, 'The image', scope)
  for (const [key, value] of Object.entries(service.environment))
    interpolate(value, `The environment value for '${key}'`, { ...scope, deferred: DEFERRED_BUILTINS })

  const { cpuLimit, memLimitMb } = service.limits
  return {
    slug: meta.slug, name: meta.name, category: meta.category, description: meta.description, version: meta.version,
    image: service.image,
    icon: meta.icon, brandColor: meta.brandColor, appKind: meta.appKind,
    port: meta.port, volumePath: service.volumePath, healthCheck: meta.healthCheck,
    cpuLimit, memLimitMb, command: service.command,
    notes: meta.notes, links: meta.links, environment: service.environment, params,
  }
}

function readMeta(x: Record<string, unknown>) {
  for (const key of Object.keys(x)) {
    if (key in BLUEPRINT_REFUSED) refuse('x-blueprint', key, BLUEPRINT_REFUSED[key])
    if (!BLUEPRINT_KEYS.includes(key)) unknown('x-blueprint', key)
  }
  const appKind = x.appKind == null ? 'container' : text(x.appKind, 'x-blueprint.appKind')
  if (!APP_KINDS.includes(appKind)) throw new BadRequest(`x-blueprint.appKind '${appKind}' is not one of ${APP_KINDS.join(', ')}`)
  return {
    slug:        text(x.slug, 'x-blueprint.slug', true),
    name:        text(x.name, 'x-blueprint.name', true),
    category:    text(x.category, 'x-blueprint.category', true),
    description: text(x.description, 'x-blueprint.description', true),
    version:     text(x.version, 'x-blueprint.version', true),
    icon:        optionalText(x.icon, 'x-blueprint.icon'),
    brandColor:  optionalText(x.brandColor, 'x-blueprint.brandColor'),
    appKind,
    port:        optionalInt(x.port, 'x-blueprint.port'),
    healthCheck: optionalText(x.healthCheck, 'x-blueprint.healthCheck'),
    notes:       optionalText(x.notes, 'x-blueprint.notes'),
    links:       readLinks(x.links),
  }
}

function readLinks(raw: unknown) {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new BadRequest('x-blueprint.links must be a list of { label, url }')
  return raw.map((l, i) => {
    const where = `x-blueprint.links[${i}]`
    const link = asMap(l, where)
    for (const key of Object.keys(link)) if (key !== 'label' && key !== 'url') unknown(where, key)
    return { label: text(link.label, `${where}.label`, true), url: text(link.url, `${where}.url`, true) }
  })
}

function readParams(x: Record<string, unknown>): BlueprintParamData[] {
  if (x.params == null) return []
  if (!Array.isArray(x.params)) throw new BadRequest('x-blueprint.params must be a list')
  const seen = new Set<string>()
  return x.params.map((raw, i) => {
    const where = `x-blueprint.params[${i}]`
    const p = asMap(raw, where)
    for (const key of Object.keys(p)) if (!PARAM_KEYS.includes(key)) unknown(where, key)
    const key = text(p.key, `${where}.key`, true)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new BadRequest(`${where}.key '${key}' is not an environment variable name`)
    if (key.startsWith('BLUEPRINT_')) throw new BadRequest(`${where}.key '${key}' is under the BLUEPRINT_ prefix, which is reserved for the built-ins`)
    if (seen.has(key)) throw new BadRequest(`${where}.key '${key}' is declared twice`)
    seen.add(key)
    const generate = optionalText(p.generate, `${where}.generate`)
    const generateLength = optionalInt(p.length, `${where}.length`)
    if (generate != null && !PARAM_GENERATORS.includes(generate))
      throw new BadRequest(`${where}.generate '${generate}' is not one of ${PARAM_GENERATORS.join(', ')}`)
    if (generate == null && generateLength != null) throw new BadRequest(`${where} has a length and no generate`)
    if (generate != null && UNMEASURED_GENERATORS.includes(generate) && generateLength != null)
      throw new BadRequest(`${where}: '${generate}' takes no length`)
    if (generate != null && !UNMEASURED_GENERATORS.includes(generate) && generateLength == null)
      throw new BadRequest(`${where}: '${generate}' needs a length`)
    const validRegex = optionalText(p.validRegex, `${where}.validRegex`)
    if (validRegex != null) {
      try { new RegExp(validRegex) } catch { throw new BadRequest(`${where}.validRegex is not a regular expression: ${validRegex}`) }
    }
    return {
      key,
      label:          text(p.label, `${where}.label`, true),
      hint:           optionalText(p.hint, `${where}.hint`),
      defaultValue:   optionalText(p.default, `${where}.default`, 'quote it so YAML keeps it the text you wrote'),
      isRequired:     optionalBool(p.required, `${where}.required`),
      isSecret:       optionalBool(p.secret, `${where}.secret`),
      generate, generateLength, validRegex,
    }
  })
}

function readService(top: Record<string, unknown>, slug: string) {
  if (top.services == null) throw new BadRequest('The file has no services')
  const services = asMap(top.services, 'services')
  const names = Object.keys(services)
  if (names.length !== 1) throw new BadRequest(`The file has ${names.length} services; this reader takes exactly one`)
  const where = `Service '${names[0]}'`
  const svc = asMap(services[names[0]], where)

  for (const key of Object.keys(svc)) {
    if (SERVICE_KEYS.includes(key)) continue
    if (key in SERVICE_REFUSED) refuse(where, key, SERVICE_REFUSED[key])
    unknown(where, key)
  }

  const image = text(svc.image, `${where}.image`, true)
  const environment = readEnvironment(svc.environment, where)
  const command = readCommand(svc.command, where)
  const limits = readLimits(svc.deploy, where)
  const volumePath = readVolume(svc.volumes, top.volumes, where)
  return { image, environment, command, limits, volumePath }
}

function readEnvironment(raw: unknown, where: string): Record<string, string> {
  if (raw == null) return {}
  const out: Record<string, string> = {}
  const add = (key: string, value: unknown) => {
    if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(key)) throw new BadRequest(`${where}.environment key '${key}' is not an environment variable name`)
    if (key in out) throw new BadRequest(`${where}.environment names '${key}' twice`)
    if (typeof value !== 'string')
      throw new BadRequest(`${where}.environment '${key}' must be text; quote a number or a true/false so YAML keeps it as written`)
    out[key] = value
  }
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.includes('='))
        throw new BadRequest(`${where}.environment entry ${JSON.stringify(entry)} must be KEY=value; a bare KEY would read the machine's own environment`)
      const at = entry.indexOf('=')
      add(entry.slice(0, at), entry.slice(at + 1))
    }
    return out
  }
  for (const [key, value] of Object.entries(asMap(raw, `${where}.environment`))) add(key, value)
  return out
}

function readCommand(raw: unknown, where: string): string[] {
  if (raw == null) return []
  if (typeof raw === 'string') return splitWords(raw, `${where}.command`)
  if (!Array.isArray(raw) || raw.some(w => typeof w !== 'string'))
    throw new BadRequest(`${where}.command must be a string or a list of strings`)
  return raw as string[]
}

/** Compose's own split of a string `command`: whitespace separates, single and
 *  double quotes group, and a backslash escapes inside double quotes. */
function splitWords(s: string, where: string): string[] {
  const out: string[] = []
  let cur = '', started = false, quote: string | null = null
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < s.length) cur += s[++i]
      else cur += c
    } else if (c === '"' || c === '\'') { quote = c; started = true }
    else if (/\s/.test(c)) { if (started) { out.push(cur); cur = ''; started = false } }
    else { cur += c; started = true }
  }
  if (quote) throw new BadRequest(`${where} has an unclosed ${quote}`)
  if (started) out.push(cur)
  return out
}

function readLimits(raw: unknown, where: string): { cpuLimit: number | null, memLimitMb: number | null } {
  const none = { cpuLimit: null, memLimitMb: null }
  if (raw == null) return none
  const at = `${where}.deploy`
  const deploy = asMap(raw, at)
  for (const key of Object.keys(deploy)) if (key !== 'resources') refuse(at, key, 'only deploy.resources.limits is read')
  if (deploy.resources == null) return none
  const resources = asMap(deploy.resources, `${at}.resources`)
  for (const key of Object.keys(resources)) if (key !== 'limits') refuse(`${at}.resources`, key, 'only deploy.resources.limits is read')
  if (resources.limits == null) return none
  const limits = asMap(resources.limits, `${at}.resources.limits`)
  for (const key of Object.keys(limits)) if (key !== 'cpus' && key !== 'memory') refuse(`${at}.resources.limits`, key, 'only cpus and memory are read')

  let cpuLimit: number | null = null
  if (limits.cpus != null) {
    cpuLimit = typeof limits.cpus === 'number' ? limits.cpus : Number(limits.cpus)
    if (!Number.isFinite(cpuLimit) || cpuLimit <= 0 || (typeof limits.cpus === 'string' && !/^\d*\.?\d+$/.test(limits.cpus)))
      throw new BadRequest(`${at}.resources.limits.cpus '${limits.cpus}' is not a positive number`)
  }
  let memLimitMb: number | null = null
  if (limits.memory != null) {
    const m = /^(\d+)\s*([mg])b?$/i.exec(String(limits.memory))
    if (!m) throw new BadRequest(`${at}.resources.limits.memory '${limits.memory}' must be whole megabytes or gigabytes, like 512M or 1G`)
    memLimitMb = Number(m[1]) * (m[2].toLowerCase() === 'g' ? 1024 : 1)
  }
  return { cpuLimit, memLimitMb }
}

/** The one named volume the service mounts, as its container path. */
function readVolume(raw: unknown, declared: unknown, where: string): string | null {
  const names = declared == null ? {} : asMap(declared, 'volumes')
  for (const [name, spec] of Object.entries(names)) {
    if (spec == null) continue
    const body = asMap(spec, `volumes.${name}`)
    for (const key of Object.keys(body)) refuse(`volumes.${name}`, key, 'a named volume is a bare name; Outpost owns where it lives')
  }
  if (raw == null) {
    if (Object.keys(names).length) throw new BadRequest(`volumes '${Object.keys(names).join("', '")}' is declared and no service mounts it`)
    return null
  }
  if (!Array.isArray(raw)) throw new BadRequest(`${where}.volumes must be a list`)
  if (raw.length > 1) throw new BadRequest(`${where} mounts ${raw.length} volumes; this reader takes at most one`)
  if (raw.length === 0) return null
  const entry = raw[0]
  if (typeof entry !== 'string') {
    const content = entry && typeof entry === 'object' && 'content' in entry
    throw new BadRequest(content
      ? `${where}.volumes carries content:, a mounted file, which a blueprint cannot carry yet`
      : `${where}.volumes must be name:/path, not the long form`)
  }
  if (entry.includes('docker.sock')) throw new BadRequest(`${where}.volumes '${entry}' mounts docker.sock: host access`)
  const parts = entry.split(':')
  const source = parts[0]
  if (source.startsWith('../files/') || source.startsWith('./files/')) throw new BadRequest(`${where}.volumes '${entry}' mounts a file the template carries, which a blueprint cannot carry yet`)
  if (/^[/.~]/.test(source)) throw new BadRequest(`${where}.volumes '${entry}' mounts a host path: host access`)
  if (parts.length < 2) throw new BadRequest(`${where}.volumes '${entry}' must be a named volume and a path, like data:/var/lib/app`)
  if (parts.length > 2) throw new BadRequest(`${where}.volumes '${entry}' carries mount options, which are not read`)
  if (!(source in names)) throw new BadRequest(`${where}.volumes names '${source}', which the file's volumes: does not declare`)
  if (Object.keys(names).length > 1) throw new BadRequest(`volumes declares ${Object.keys(names).length} volumes; this reader takes at most one`)
  return parts[1]
}

// ─── Small checks ────────────────────────────────────────────────────────

function asMap(v: unknown, where: string): Record<string, unknown> {
  if (v == null || typeof v !== 'object' || Array.isArray(v)) throw new BadRequest(`${where} must be a map`)
  return v as Record<string, unknown>
}

function text(v: unknown, where: string, required = false): string {
  if (typeof v !== 'string' || (required && v === '')) throw new BadRequest(`${where} must be text${required ? ' and is required' : ''}`)
  return v
}

function optionalText(v: unknown, where: string, hint = 'quote it'): string | null {
  if (v == null) return null
  if (typeof v !== 'string') throw new BadRequest(`${where} must be text; ${hint}`)
  return v
}

function optionalInt(v: unknown, where: string): number | null {
  if (v == null) return null
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new BadRequest(`${where} must be a whole number`)
  return v
}

function optionalBool(v: unknown, where: string): boolean {
  if (v == null) return false
  if (typeof v !== 'boolean') throw new BadRequest(`${where} must be true or false`)
  return v
}

function refuse(where: string, key: string, why: string): never {
  throw new BadRequest(`${where}: '${key}' is refused: ${why}`)
}

function unknown(where: string, key: string): never {
  throw new BadRequest(`${where}: '${key}' is not a key a blueprint file may carry`)
}
