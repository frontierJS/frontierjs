// domain/blueprint/convert/caprover.ts
// A CapRover one-click app (`public/v5/apps/<slug>.yml`, and the v4 form whose
// services carry `dockerfileLines`) as a blueprint (`IDEAS/blueprint-catalog.md`
// § The CapRover catalog, counted).
//
// `$$cap_gen_random_hex(n)` counts hex CHARACTERS (caprover-frontend's
// `createRandomStringHex`), so `length: n` needs no conversion.

import { Ctx, Refusal, asSibling, convertService, envMap, mainOf, escapeDollars, finish, foldCase, humanize, type Conversion, type Source } from './common.ts'

const TOP_KEYS = ['captainVersion', 'services', 'caproverOneClickApp', 'caproverLegacyStartup', 'volumes', 'version']
const DOCKER_TERMS = /^(FROM|CMD|ENV|EXPOSE)$/

export function convertCaprover(doc: any, slug: string, source?: Source): Conversion {
  if (!doc || typeof doc !== 'object') throw new Refusal('not a one-click app')
  if (![4, 5, '4', '5'].includes(doc.captainVersion)) throw new Refusal('not a captainVersion 4 or 5 file', String(doc.captainVersion))
  const ctx = new Ctx()
  for (const k of Object.keys(doc)) if (!TOP_KEYS.includes(k)) throw new Refusal('key outside the subset', k)
  if (doc.caproverLegacyStartup != null) ctx.drop('caproverLegacyStartup', 'the v4 form of the service\'s image and command, which the service already carries')
  if (doc.volumes != null) ctx.drop('volumes', 'a declaration; the mounted volume is written from the service')
  if (doc.version != null) ctx.drop('version', 'compose\'s obsolete version field')

  const keys = Object.keys(doc.services ?? {})
  if (!keys.length) throw new Refusal('no services')
  // A sibling's key is `$$cap_appname-<x>`, and `srv-captain--` before it is
  // CapRover's own address for it; both become the service name `<slug>-<x>`.
  const nameOf = (key: string): string => {
    if (keys.length === 1) return slug
    const m = /^\$\$cap_appname((?:-[A-Za-z0-9_]+)*)$/.exec(key)
    if (!m) throw new Refusal('a service name that is not $$cap_appname-<x>', key)
    return slug + m[1]
  }
  const serviceNames = keys.map(nameOf)
  const extraOf = (key: string) => ((doc.services[key] ?? {}).caproverExtra ?? {}) as Record<string, any>
  const mainKey = mainOf(keys, k => String(extraOf(k).notExposeAsWebApp) !== 'true')
  const app = doc.caproverOneClickApp ?? {}
  const declared = new Map<string, any>()
  for (const v of app.variables ?? []) {
    const id = String(v.id ?? '')
    if (!id.startsWith('$$cap_')) throw new Refusal('a variable whose id is not $$cap_NAME', id)
    declared.set(id.slice(6), v)
  }

  // An id is a param key with each run of characters outside [A-Za-z0-9_] as `_`;
  // two ids sharing a key would be one param holding two variables' values.
  const keyOf = (id: string) => id.replace(/[^A-Za-z0-9_]+/g, '_')
  const idOfKey = new Map<string, string>()

  // `$$cap_a-b_c` is one id when the app declares it, and `$$cap_a` followed by
  // `-b_c` when it declares only `a`; the longest declared hyphen prefix wins.
  const resolve = (token: string): { name: string, rest: string } => {
    for (let at = token.length; at > 0; at = token.lastIndexOf('-', at - 1)) {
      const name = token.slice(0, at)
      if (declared.has(name) || name === 'appname' || name === 'root_domain') return { name, rest: token.slice(at) }
    }
    const first = token.split('-')[0]
    return { name: first, rest: token.slice(first.length) }
  }

  const rewrite = (text: string, where: string): string => {
    text = text.replace(/srv-captain--\$\$cap_appname((?:-[A-Za-z0-9_]+)*)/g, (whole, rest: string) => {
      if (!serviceNames.includes(slug + rest)) throw new Refusal('a sibling not in the file', whole)
      return slug + rest
    })
    if (text.includes('srv-captain--')) throw new Refusal('a sibling (srv-captain--)', where)
    const pair = text.replace(/\$\$cap_appname\.\$\$cap_root_domain/g, '\u0000HOST\u0000')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: NUL marks the host built-in until the split below reads it
    return pair.split(/(\$\$cap_gen_random_hex\(\d+\)|\$\$cap_[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*|\u0000HOST\u0000)/).map((part, i) => {
      if (i % 2 === 0) return escapeDollars(part)
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a blueprint file's own ${PARAM} form
      if (part === '\u0000HOST\u0000') return '${BLUEPRINT_HOST}'
      const gen = /^\$\$cap_gen_random_hex\((\d+)\)$/.exec(part)
      if (gen) {
        const n = Number(gen[1])
        if (n < 1 || n > 256) throw new Refusal('a random length outside 1..256', part)
        const base = where.replace(/[^A-Za-z0-9_]/g, '_')
        let key = base, at = 1
        while (ctx.declared.has(key)) key = `${base}_${++at}`
        ctx.param(key, { label: humanize(key), isSecret: true, generate: 'randomHex', generateLength: n, isRequired: false })
        return `\${${key}}`
      }
      const { name, rest } = resolve(part.slice(6))
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a blueprint file's own ${PARAM} form
      if (name === 'appname') return '${BLUEPRINT_SLUG}' + escapeDollars(rest)
      // Alone it is the hub's base domain, not this app's host, and no built-in
      // carries that; only the appname.root_domain pair above means the host.
      if (name === 'root_domain') throw new Refusal('a root domain that is not the app\'s host', where)
      const v = declared.get(name)
      if (!v) throw new Refusal('an undeclared $$cap_ variable', part)
      const key = keyOf(name)
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Refusal('a variable name that is not an environment name', name)
      if (key.startsWith('BLUEPRINT_')) throw new Refusal('a variable under the reserved BLUEPRINT_ prefix', name)
      const owner = idOfKey.get(key)
      if (owner !== undefined && owner !== name) throw new Refusal('two variable ids that make one param key', `${owner} and ${name}`)
      idOfKey.set(key, name)
      const has = (k: string) => v[k] !== undefined && v[k] !== null
      let validRegex: string | null = null
      if (typeof v.validRegex === 'string') {
        const m = /^\/(.*)\/([a-z]*)$/s.exec(v.validRegex)
        if (!m) throw new Refusal('a validRegex that is not /…/', v.validRegex)
        if (m[2] !== '' && m[2] !== 'i') throw new Refusal('a validRegex with flags', v.validRegex)
        // Dropping the flag would accept input the app refuses.
        validRegex = m[2] === 'i' ? foldCase(m[1]) : m[1]
        if (validRegex === null) throw new Refusal('a validRegex with flags', v.validRegex)
      }
      ctx.param(key, {
        label: String(v.label ?? humanize(name)), hint: v.description != null ? String(v.description) : null,
        defaultValue: has('defaultValue') ? String(v.defaultValue) : null, isRequired: !has('defaultValue'), validRegex,
      })
      return `\${${key}}` + escapeDollars(rest)
    }).join('')
  }

  const main = convertOne(doc.services[mainKey] ?? {}, ctx, rewrite, nameOf)
  const siblings = keys.filter(k => k !== mainKey).map(k =>
    asSibling(ctx, nameOf(k), () => {
      const one = convertOne(doc.services[k] ?? {}, ctx, rewrite, nameOf)
      return { out: one, environment: envMap(one.environment.map(([key, v]) => [key, v ?? ''])) }
    }))
  const out = main

  const instructions = app.instructions ?? {}
  const notes = ['start', 'end'].map(k => instructions[k]).filter(Boolean)
    .map(t => String(t).trim().replace(/\$\$cap_appname/g, slug).replace(/\$\$cap_root_domain/g, 'your root domain').replace(/\$\$cap_(\w+)/g, '$1')).join('\n\n')
  const docUrl = /https?:\/\/[^\s)]+[^\s).,]/.exec(String(app.documentation ?? ''))?.[0]

  return finish({
    slug, name: String(app.displayName || humanize(slug)), category: 'Apps',
    description: String(app.description || app.displayName || slug).trim(),
    image: out.image, port: ctx.port, healthCheck: ctx.healthCheck, volumePath: out.volumePath, extraVolumes: out.extraVolumes, command: out.command,
    environment: envMap(out.environment.map(([k, v]) => [k, v ?? ''])),
    cpuLimit: ctx.cpuLimit, memLimitMb: ctx.memLimitMb, notes: notes || null,
    links: docUrl ? [{ label: 'Docs', url: docUrl }] : [],
    composeService: nameOf(mainKey), dependsOn: out.dependsOn, siblings,
  }, ctx, source)
}

/** One service: its `dockerfileLines`, then the compose subset, then `caproverExtra`'s port. */
function convertOne(svc: Record<string, any>, ctx: Ctx, rewrite: (text: string, where: string) => string, nameOf: (key: string) => string) {
  // v4's `dockerfileLines`, also in v5 under `caproverExtra`: only an image, a
  // command, env and a port are translatable. Anything else would build.
  const extra = (svc.caproverExtra ?? {}) as Record<string, any>
  let image: string | null = null
  const dockerEnv: [string, string | null][] = []
  let dockerCmd: string[] | null = null
  const lines: unknown[] = extra.dockerfileLines ?? svc.dockerfileLines ?? []
  for (const raw of lines) {
    const line = String(raw).trim()
    if (line === '' || line.startsWith('#')) continue
    const [, term, rest] = /^(\w+)\s*(.*)$/.exec(line) ?? []
    if (!term || !DOCKER_TERMS.test(term.toUpperCase())) throw new Refusal('dockerfileLines beyond FROM, CMD, ENV, EXPOSE', term ?? line)
    const T = term.toUpperCase()
    if (T === 'FROM') image = rest.trim()
    else if (T === 'CMD') {
      try { dockerCmd = rest.trim().startsWith('[') ? JSON.parse(rest) : null } catch { dockerCmd = null }
      if (!dockerCmd) throw new Refusal('a shell-form CMD', rest)
    } else if (T === 'ENV') {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)[=\s]\s*(.*)$/.exec(rest.trim())
      if (!m) throw new Refusal('an ENV line it cannot read', rest)
      dockerEnv.push([m[1], m[2].replace(/^"(.*)"$/, '$1')])
    } else if (T === 'EXPOSE' && ctx.port == null) ctx.port = Number(rest.split(/\s|\//)[0]) || null
  }
  const clone: Record<string, any> = { ...svc }
  if (image != null) clone.image = image
  delete clone.caproverExtra
  if (dockerCmd) clone.command = dockerCmd
  delete clone.dockerfileLines
  if (dockerEnv.length) clone.environment = [...Object.entries(envMap(readEnv(svc.environment))).map(([k, v]) => `${k}=${v}`), ...dockerEnv.map(([k, v]) => `${k}=${v}`)]

  const out = convertService(clone, ctx, { rewrite, handled: [], rename: nameOf })

  for (const k of Object.keys(extra)) {
    if (k === 'containerHttpPort') { if (!extra.notExposeAsWebApp || String(extra.notExposeAsWebApp) === 'false') ctx.port = Number(extra.containerHttpPort) || ctx.port }
    else if (k === 'notExposeAsWebApp') { if (String(extra.notExposeAsWebApp) === 'true') ctx.drop('caproverExtra.notExposeAsWebApp', 'no domain: the blueprint carries no port, so it gets none') }
    else if (k === 'websocketSupport') ctx.drop('caproverExtra.websocketSupport', 'Caddy proxies websockets with no setting')
    else if (k === 'dockerfileLines') { /* read above */ }
    else throw new Refusal('caproverExtra key outside the subset', k)
  }
  if (String(extra.notExposeAsWebApp) === 'true') ctx.port = null

  return out
}

function readEnv(raw: unknown): [string, string | null][] {
  if (raw == null) return []
  if (Array.isArray(raw)) return raw.map(e => { const s = String(e), at = s.indexOf('='); return at < 0 ? [s, null] : [s.slice(0, at), s.slice(at + 1)] })
  return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, v == null ? null : String(v)])
}
