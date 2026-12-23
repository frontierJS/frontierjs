// domain/blueprint/convert/dokploy.ts
// A Dokploy template (`blueprints/<id>/{template.toml,docker-compose.yml,meta.json}`)
// as a blueprint. `template.toml` carries the values Dokploy generates and the
// env it writes to `.env`; the compose file reads them as `${NAME}`.
//
// Units, from Dokploy's `processors.ts`: `${password:n}` is n alphanumeric
// characters, `${hash:n}` is n hex characters, `${base64:n}` is n BYTES (so
// `length` is 4*ceil(n/3) characters), `${domain}` is the host with no scheme.

import { Ctx, Refusal, asSibling, base64Chars, convertService, envMap, finish, humanize, mainOf, slugOf, type Conversion, type ServiceOut, type Source } from './common.ts'

const GENERATORS = /^(password|base64|hash|uuid|username)(?::(\d+))?$/
const REFUSED_HELPERS = /^(email|jwt|randomPort|timestamp|timestamps|timestampms)(?::.*)?$/

export interface DokployInput { toml: string, compose: string, meta?: string }

export function convertDokploy(input: DokployInput, slug: string, source?: Source): Conversion {
  const tpl = Bun.TOML.parse(input.toml) as Record<string, any>
  const doc = Bun.YAML.parse(input.compose) as Record<string, any>
  const meta = input.meta ? JSON.parse(input.meta) as Record<string, any> : {}
  const ctx = new Ctx()

  for (const k of Object.keys(doc)) {
    if (k === 'services' || k === 'volumes') continue
    if (k === 'version') { ctx.drop('version', 'compose\'s obsolete version field'); continue }
    if (k.startsWith('x-')) { ctx.drop(k, 'a YAML anchor block, already expanded'); continue }
    throw new Refusal(k === 'networks' || k === 'configs' || k === 'secrets' ? 'siblings' : 'key outside the subset', k)
  }
  for (const [name, spec] of Object.entries<any>(doc.volumes ?? {})) {
    if (spec == null) continue
    for (const k of Object.keys(spec)) {
      if (k === 'driver' && spec.driver === 'local') ctx.drop(`volumes.${name}.driver`, 'local is the default')
      else throw new Refusal('a volume option', `volumes.${name}.${k}`)
    }
  }
  const names = Object.keys(doc.services ?? {})
  if (!names.length) throw new Refusal('no services')
  const config = tpl.config ?? {}
  if ((config.mounts ?? []).length) throw new Refusal('mounted file', '[[config.mounts]]')
  const domains = (config.domains ?? []) as { serviceName?: string, port?: number }[]
  // The template's domain names the web service; the rest are its siblings.
  const mainName = mainOf(names, n => domains.some(d => d.serviceName === n))
  const svc = doc.services[mainName] ?? {}
  const ports = new Set(domains.map(d => d.port))
  if (ports.size > 1) throw new Refusal('several domains', [...ports].join(', '))
  if (domains[0]?.port != null) ctx.port = Number(domains[0].port)

  // Every name the template defines: [variables], then [config.env].
  const defs = new Map<string, string>()
  for (const [k, v] of Object.entries<any>(tpl.variables ?? {})) defs.set(k, String(v))
  const envDefs = new Map<string, string>()
  const rawEnv = config.env
  if (Array.isArray(rawEnv)) for (const e of rawEnv) { const s = String(e), at = s.indexOf('='); envDefs.set(at < 0 ? s : s.slice(0, at), at < 0 ? '' : s.slice(at + 1)) }
  else if (rawEnv && typeof rawEnv === 'object') for (const [k, v] of Object.entries<any>(rawEnv)) envDefs.set(k, String(v))

  const memo = new Map<string, string>()
  const open = new Set<string>()

  /** The blueprint text for `${token}`, owned by `owner` (the name a minted param takes). */
  const helper = (token: string, owner: string): string => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a blueprint file's own ${PARAM} form
    if (token === 'domain') return '${BLUEPRINT_HOST}'
    const g = GENERATORS.exec(token)
    if (g) {
      const [, kind, len] = g
      let key = owner.toUpperCase().replace(/[^A-Z0-9_]/g, '_'), at = 1
      const base = key
      while (ctx.declared.has(key)) key = `${base}_${++at}`
      const n = len ? Number(len) : undefined
      const spec = {
        password: { generate: 'randomAlphanumeric', length: n ?? 16, secret: true },
        base64:   { generate: 'randomBase64', length: base64Chars(n ?? 32), secret: true },
        hash:     { generate: 'randomHex', length: n ?? 8, secret: true },
        username: { generate: 'randomAlphanumeric', length: 16, secret: false },
        uuid:     { generate: 'uuid', length: null as number | null, secret: false },
      }[kind as 'password']
      ctx.param(key, { generate: spec.generate, generateLength: spec.length, isSecret: spec.secret, label: humanize(key) })
      return `\${${key}}`
    }
    if (REFUSED_HELPERS.test(token)) throw new Refusal('a helper it does not translate', `\${${token}}`)
    return ''
  }

  const expand = (text: string, owner: string): string => text.replace(/\$\{([^}]*)\}/g, (_whole, token: string) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])(.*))?$/s.exec(token)
    if (!m) {
      const made = helper(token, owner)
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the refusal quotes the file's own syntax
      if (!made) throw new Refusal('a ${…} it cannot read', token)
      return made
    }
    const [, name, op, arg] = m
    if (defs.has(name)) return resolve(defs, name)
    if (envDefs.has(name)) return resolve(envDefs, name)
    const made = helper(name, owner)
    if (made) return made
    if (name.startsWith('BLUEPRINT_')) throw new Refusal('a variable under the reserved BLUEPRINT_ prefix', name)
    ctx.param(name, { defaultValue: op?.endsWith('-') ? arg : null, isRequired: op === ':?' || op === '?' })
    return `\${${name}}`
  })

  const resolve = (table: Map<string, string>, name: string): string => {
    const id = `${table === defs ? 'v' : 'e'}:${name}`
    const hit = memo.get(id)
    if (hit != null) return hit
    if (open.has(id)) throw new Refusal('a template variable that refers to itself', name)
    open.add(id)
    const value = table.get(name)!
    // A value that is one helper call becomes a param named for the variable,
    // so `${NAME}` in the compose file resolves to it and the owner is the name.
    const one = /^\$\{([^}]+)\}$/.exec(value)
    const out = one && (GENERATORS.test(one[1]) || one[1] === 'domain') && (one[1] === name || (!defs.has(one[1]) && !envDefs.has(one[1])))
      ? helper(one[1], name) : expand(value, name)
    open.delete(id)
    memo.set(id, out)
    return out
  }

  const envOf = (one: Record<string, any>, out: ServiceOut) => {
    const env = new Map<string, string>()
    for (const [k, v] of out.environment) if (v != null) env.set(k, v); else env.set(k, expand(`\${${k}}`, k))
    const envFile = [one.env_file].flat().filter(Boolean)
    if (envFile.length) {
      if (envFile.some(f => String(f) !== '.env')) throw new Refusal('no App column', 'env_file')
      ctx.drop('env_file', 'the template\'s env is written into the service\'s environment')
      for (const k of envDefs.keys()) if (!env.has(k)) env.set(k, resolve(envDefs, k))
    }
    return env
  }
  const out = convertService(svc, ctx, { rewrite: (t, where) => expand(t, where), handled: ['env_file'] })
  const env = envOf(svc, out)
  const siblings = names.filter(n => n !== mainName).map(n => asSibling(ctx, n, () => {
    const one = doc.services[n] ?? {}
    const sib = convertService(one, ctx, { rewrite: (t, where) => expand(t, where), handled: ['env_file'] })
    return { out: sib, environment: Object.fromEntries(envOf(one, sib)) }
  }))
  for (const k of ['domains']) if (domains.some((d: any) => d.path)) ctx.drop(`config.${k}.path`, 'Basecamp routes by Domain')

  const links: { label: string, url: string }[] = []
  for (const [label, key] of [['Docs', 'docs'], ['Website', 'website'], ['Source', 'github']] as const) {
    const url = meta.links?.[key]
    if (typeof url === 'string' && /^https?:\/\//.test(url)) links.push({ label, url })
  }
  const tag = Array.isArray(meta.tags) && meta.tags[0] ? humanize(String(meta.tags[0])) : 'Apps'
  return finish({
    slug, name: String(meta.name || humanize(slug)), category: tag,
    description: String(meta.description || meta.name || slug).trim(),
    image: out.image, port: ctx.port, healthCheck: ctx.healthCheck, volumePath: out.volumePath, extraVolumes: out.extraVolumes, command: out.command,
    environment: envMap([...env]), cpuLimit: ctx.cpuLimit, memLimitMb: ctx.memLimitMb, notes: null, links,
    composeService: mainName, dependsOn: out.dependsOn, siblings,
  }, ctx, source)
}

export const dokploySlug = (id: string) => slugOf(id)
