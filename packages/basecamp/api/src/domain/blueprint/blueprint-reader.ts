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
import { interpolate, serviceHosts, DEFERRED_BUILTINS } from './interpolate.ts'
import { volumesProblem, type VolumeMount } from '../release/runtime.ts'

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

/** A service beside the main one, as `Blueprint.siblings` holds it. */
export interface BlueprintService {
  composeService: string
  image:          string
  command:        string[]
  volumePath:     string | null
  extraVolumes:   VolumeMount[]
  environment:    Record<string, string>
  cpuLimit:       number | null
  memLimitMb:     number | null
  dependsOn:      string[]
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
  extraVolumes: VolumeMount[]
  healthCheck: string | null
  cpuLimit:    number | null
  memLimitMb:  number | null
  command:     string[]
  notes:       string | null
  links:       { label: string, url: string }[]
  environment: Record<string, string>
  composeService: string | null
  dependsOn:   string[]
  siblings:    BlueprintService[]
  params:      BlueprintParamData[]
}

// ─── What the file may say ───────────────────────────────────────────────

/** `enum ParamGenerator` in `db/schema.lite`; a test holds the two equal. */
export const PARAM_GENERATORS = ['randomHex', 'randomAlphanumeric', 'randomBase64', 'uuid', 'ntfyToken']
/** The kinds that take no `length`. */
export const UNMEASURED_GENERATORS = ['uuid', 'ntfyToken']
export const APP_KINDS = ['container', 'database']

const BLUEPRINT_KEYS = ['slug', 'name', 'category', 'description', 'version', 'main', 'icon', 'brandColor', 'appKind',
                        'port', 'healthCheck', 'notes', 'links', 'params']
const PARAM_KEYS     = ['key', 'label', 'hint', 'default', 'required', 'secret', 'generate', 'length', 'validRegex']
const SERVICE_KEYS   = ['image', 'environment', 'volumes', 'command', 'deploy', 'depends_on']

const HOST_ACCESS = 'host access; a container started from this file would run with the machine\'s own authority'
const NO_COLUMN   = 'the App has no column for it; add one when a curated blueprint needs it'
const BY_NAME     = 'siblings reach each other by service name on the group\'s own network (FJS-D2530)'

const TOP_REFUSED: Record<string, string> = {
  name:     'a second copy of x-blueprint.slug',
  networks: BY_NAME,
  configs:  'a mounted file, which a blueprint cannot carry yet',
  secrets:  'a blueprint\'s secrets are its params',
  include:  'a file that reads other files means more than it says',
}

const SERVICE_REFUSED: Record<string, string> = {
  restart:        'Outpost runs every container with --restart unless-stopped',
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
  links: BY_NAME, volumes_from: 'a volume belongs to one service; siblings share by service name, not by disk',
  profiles: 'every service in the file is deployed', secrets: 'a blueprint\'s secrets are its params',
  configs: 'a mounted file, which a blueprint cannot carry yet',
}

const BLUEPRINT_REFUSED: Record<string, string> = {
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
  const xb = asMap(top['x-blueprint'], 'x-blueprint')
  const meta = readMeta(xb)
  const params = readParams(xb)
  const { main, siblings, names } = readServices(top, optionalText(xb.main, 'x-blueprint.main'))

  // Every name an image or an env value interpolates must be a param or a
  // built-in this deploy answers; apps.fromBlueprint refuses it otherwise.
  // The image is read at creation, before any Domain exists, so only an env
  // value may name the release-time built-ins, a sibling's answered with its
  // group main's address.
  const hosts = serviceHosts(names)
  const shadowed = params.find(p => p.key in hosts)
  if (shadowed) throw new BadRequest(`x-blueprint.params key '${shadowed.key}' is the built-in naming service '${hosts[shadowed.key]}'; rename the param`)
  const scope = { declared: new Set(params.map(p => p.key)), values: new Map(), builtins: { BLUEPRINT_SLUG: meta.slug, ...hosts } }
  for (const svc of [main, ...siblings]) {
    const at = svc === main ? '' : `Service '${svc.name}': `
    interpolate(svc.image, `${at}The image`, scope)
    for (const [key, value] of Object.entries(svc.environment))
      interpolate(value, `${at}The environment value for '${key}'`, { ...scope, deferred: DEFERRED_BUILTINS })
  }

  return {
    slug: meta.slug, name: meta.name, category: meta.category, description: meta.description, version: meta.version,
    image: main.image,
    icon: meta.icon, brandColor: meta.brandColor, appKind: meta.appKind,
    port: meta.port, volumePath: main.volumePath, extraVolumes: main.extraVolumes, healthCheck: meta.healthCheck,
    cpuLimit: main.limits.cpuLimit, memLimitMb: main.limits.memLimitMb, command: main.command,
    notes: meta.notes, links: meta.links, environment: main.environment,
    composeService: siblings.length ? main.name : null,
    dependsOn: main.dependsOn,
    siblings: siblings.map(svc => ({
      composeService: svc.name, image: svc.image, command: svc.command,
      volumePath: svc.volumePath, extraVolumes: svc.extraVolumes, environment: svc.environment,
      cpuLimit: svc.limits.cpuLimit, memLimitMb: svc.limits.memLimitMb, dependsOn: svc.dependsOn,
    })),
    params,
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

const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/

/** Every service, the one `x-blueprint.main` names apart (`FJS-D2533`): with several
 *  it is required, since only one of them gets the Domain. */
function readServices(top: Record<string, unknown>, mainName: string | null) {
  if (top.services == null) throw new BadRequest('The file has no services')
  const services = asMap(top.services, 'services')
  const names = Object.keys(services)
  if (!names.length) throw new BadRequest('The file has no services')
  if (names.length === 1 && mainName != null) refuse('x-blueprint', 'main', 'one service has nothing to choose between')
  if (names.length > 1 && mainName == null)
    throw new BadRequest(`The file has ${names.length} services ('${names.join("', '")}'); name the one a Domain goes on as x-blueprint.main`)
  const main = mainName ?? names[0]
  if (!names.includes(main)) throw new BadRequest(`x-blueprint.main '${main}' is not one of the file's services ('${names.join("', '")}')`)
  if (names.length > 1) {
    const bad = names.find(n => !SERVICE_NAME.test(n))
    if (bad) throw new BadRequest(`Service '${bad}' is not a name a sibling can reach: letters, digits, '.', '-' and '_', starting with a letter or digit`)
    const hosts = Object.entries(serviceHosts(names))
    if (hosts.length < names.length) throw new BadRequest(`Two services share one <SERVICE>_HOST name; rename one of '${names.join("', '")}'`)
  }

  const declared = top.volumes == null ? {} : asMap(top.volumes, 'volumes')
  for (const [name, spec] of Object.entries(declared)) {
    if (spec == null) continue
    const body = asMap(spec, `volumes.${name}`)
    for (const key of Object.keys(body)) refuse(`volumes.${name}`, key, 'a named volume is a bare name; Outpost owns where it lives')
  }
  const read = names.map(name => readService(name, services[name], declared, names))

  const owner = new Map<string, string>()
  for (const svc of read) for (const m of svc.mounts) {
    if (owner.has(m)) throw new BadRequest(`volumes '${m}' is mounted by services '${owner.get(m)}' and '${svc.name}'; a volume belongs to one service`)
    owner.set(m, svc.name)
  }
  const unmounted = Object.keys(declared).filter(name => !owner.has(name))
  if (unmounted.length) throw new BadRequest(`volumes '${unmounted.join("', '")}' is declared and no service mounts it`)
  refuseCycle(read)

  return { main: read.find(s => s.name === main)!, siblings: read.filter(s => s.name !== main), names }
}

function readService(name: string, raw: unknown, declared: Record<string, unknown>, names: string[]) {
  const where = `Service '${name}'`
  const svc = asMap(raw, where)
  for (const key of Object.keys(svc)) {
    if (SERVICE_KEYS.includes(key)) continue
    if (key in SERVICE_REFUSED) refuse(where, key, SERVICE_REFUSED[key])
    unknown(where, key)
  }

  const image = text(svc.image, `${where}.image`, true)
  const environment = readEnvironment(svc.environment, where)
  const command = readCommand(svc.command, where)
  const limits = readLimits(svc.deploy, where)
  const dependsOn = readDependsOn(svc.depends_on, where, name, names)
  const { volumePath, extraVolumes, mounts } = readVolumes(svc.volumes, declared, where, name)
  return { name, image, environment, command, limits, volumePath, extraVolumes, mounts, dependsOn }
}

/** Compose's `depends_on`, list or map. A running sibling counts as ready
 *  (`FJS-D2532`), so the map form's only condition is `service_started`: the
 *  others would promise a wait no release makes. */
function readDependsOn(raw: unknown, where: string, self: string, names: string[]): string[] {
  if (raw == null) return []
  const at = `${where}.depends_on`
  let out: string[]
  if (Array.isArray(raw)) {
    if (raw.some(n => typeof n !== 'string')) throw new BadRequest(`${at} must be a list of service names`)
    out = raw as string[]
  } else {
    const map = asMap(raw, at)
    out = Object.keys(map)
    for (const dep of out) {
      if (map[dep] == null) continue
      const entry = asMap(map[dep], `${at}.${dep}`)
      for (const key of Object.keys(entry)) if (key !== 'condition') refuse(`${at}.${dep}`, key, 'only condition: service_started is read')
      if (entry.condition != null && entry.condition !== 'service_started')
        refuse(`${at}.${dep}`, `condition: ${entry.condition}`, 'a sibling counts as ready once it is running (FJS-D2532); only service_started is read')
    }
  }
  for (const dep of out) {
    if (dep === self) throw new BadRequest(`${at} names '${dep}' itself`)
    if (!names.includes(dep)) throw new BadRequest(`${at} names '${dep}', which is not a service in this file`)
  }
  if (new Set(out).size !== out.length) throw new BadRequest(`${at} names a service twice`)
  return out
}

/** A `depends_on` loop has no first service to start. */
function refuseCycle(services: { name: string, dependsOn: string[] }[]) {
  const deps = new Map(services.map(s => [s.name, s.dependsOn]))
  const state = new Map<string, 'open' | 'done'>()
  const visit = (name: string, path: string[]) => {
    if (state.get(name) === 'done') return
    if (state.get(name) === 'open') {
      const loop = [...path.slice(path.indexOf(name)), name]
      throw new BadRequest(`depends_on goes round in a loop: ${loop.join(' → ')}`)
    }
    state.set(name, 'open')
    for (const dep of deps.get(name) ?? []) visit(dep, [...path, name])
    state.set(name, 'done')
  }
  for (const s of services) visit(s.name, [])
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
export function splitWords(s: string, where: string): string[] {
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

/**
 * The named volumes the service mounts. One volume is `volumePath` whatever its name; with several,
 * the one named `data` (or `<service>-data`, which a sibling's must be when main's is `data`) is,
 * since that is the directory every live app keeps at `apps/<app>/data/` (`FJS-D2529`), and every other is an `extraVolumes` entry under its compose name, in file order.
 */
function readVolumes(raw: unknown, names: Record<string, unknown>, where: string, service: string): { volumePath: string | null, extraVolumes: VolumeMount[], mounts: string[] } {
  if (raw != null && !Array.isArray(raw)) throw new BadRequest(`${where}.volumes must be a list`)
  const mounts = ((raw ?? []) as unknown[]).map(entry => readMount(entry, names, where))
  const twice = mounts.find((m, i) => mounts.findIndex(o => o.name === m.name) !== i)
  if (twice) throw new BadRequest(`${where}.volumes mounts '${twice.name}' twice`)
  const named = mounts.map(m => m.name)
  if (!mounts.length) return { volumePath: null, extraVolumes: [], mounts: named }
  if (mounts.length === 1) return { volumePath: mounts[0].path, extraVolumes: [], mounts: named }

  // A sibling's data volume cannot also be called `data`: one file declares one `data`.
  const dataNames = ['data', `${service}-data`]
  const data = mounts.find(m => dataNames.includes(m.name))
  if (!data)
    throw new BadRequest(`${where} mounts ${mounts.length} volumes ('${named.join("', '")}') and none is named 'data' or '${service}-data'; name the one Basecamp keeps at the app's data directory so`)
  const extraVolumes = mounts.filter(m => m !== data)
  const problem = volumesProblem(data.path, extraVolumes)
  if (problem) throw new BadRequest(`${where}.volumes: ${problem}`)
  return { volumePath: data.path, extraVolumes, mounts: named }
}

/** One `name:/path` entry of a service's `volumes:`. */
function readMount(entry: unknown, names: Record<string, unknown>, where: string): VolumeMount {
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
  return { name: source, path: parts[1] }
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
