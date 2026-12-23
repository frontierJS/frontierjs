// domain/blueprint/convert/coolify.ts
// A Coolify service template (`templates/compose/<slug>.yaml`) as a blueprint.
// The header comments (`# slogan:`, `# category:`, `# port:`, `# documentation:`)
// become `x-blueprint`, and the magic names become `generate` params and the
// `BLUEPRINT_` built-ins (`FJS-D2016`, `FJS-D2122`).
//
// Units, from Coolify's `generateEnvValue`: `SERVICE_PASSWORD_n` and
// `SERVICE_BASE64_n` (which is NOT base64, a random alphanumeric string) are n
// characters; `SERVICE_REALBASE64_n` is n BYTES of base64; `SERVICE_HEX_n`
// is n hex characters; `SERVICE_USER_X` is 16 alphanumeric.

import { Ctx, Refusal, asSibling, base64Chars, convertService, envMap, finish, humanize, mainOf, slugOf, type Conversion, type ServiceOut, type Source } from './common.ts'

const MAGIC_URL = /^SERVICE_(URL|FQDN)_(.+?)(?:_(\d+))?$/
const MAGIC_GEN = /^SERVICE_(PASSWORDWITHSYMBOLS|PASSWORD|BASE64|REALBASE64|HEX|USER|LOWERCASEUSER)(?:_(\d+))?_(.+)$/

export function convertCoolify(text: string, slug: string, source?: Source): Conversion {
  const header: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^#\s*([a-z_]+):\s*(.*)$/.exec(line)
    if (m) header[m[1]] = m[2].trim()
    else if (!line.startsWith('#') && line.trim() !== '') break
  }
  if (header.ignore === 'true') throw new Refusal('marked ignore by the catalog')
  const doc = Bun.YAML.parse(text) as Record<string, any>
  const ctx = new Ctx()
  for (const k of Object.keys(doc)) {
    if (k === 'services' || k === 'volumes') continue
    if (k === 'version') { ctx.drop('version', 'compose\'s obsolete version field'); continue }
    if (k.startsWith('x-')) { ctx.drop(k, 'a YAML anchor block, already expanded'); continue }
    throw new Refusal(k === 'networks' ? 'siblings' : 'key outside the subset', k)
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
  // Coolify's web service is the one declaring its own URL with a port
  // (`SERVICE_URL_<NAME>_<port>`); the rest are reached by their names.
  const mainName = mainOf(names, n => /SERVICE_(?:URL|FQDN)_[A-Z0-9_]+_\d+/.test(JSON.stringify(doc.services[n]?.environment ?? '')))
  const svc = doc.services[mainName] ?? {}

  const rewriteName = (name: string, fallback: string | undefined, required: boolean, where: string): string => {
    const url = MAGIC_URL.exec(name)
    if (url) {
      if (url[3]) ctx.port ??= Number(url[3])
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a blueprint file's own ${PARAM} form
      return url[1] === 'URL' ? '${BLUEPRINT_URL}' : '${BLUEPRINT_HOST}'
    }
    const gen = MAGIC_GEN.exec(name)
    if (gen) {
      const [, kind, len, who] = gen
      const n = len ? Number(len) : undefined
      void who
      const p = (generate: string, length: number, isSecret: boolean) => ctx.param(name, { generate, generateLength: length, isSecret, label: humanize(name.replace(/^SERVICE_/, '')) })
      if (kind === 'PASSWORD') p('randomAlphanumeric', n ?? 32, true)
      else if (kind === 'BASE64') p('randomAlphanumeric', n ?? 32, true)
      else if (kind === 'REALBASE64') p('randomBase64', base64Chars(n ?? 32), true)
      else if (kind === 'HEX') p('randomHex', n ?? 32, true)
      else if (kind === 'USER') p('randomAlphanumeric', 16, false)
      else throw new Refusal('a generator with no equivalent', name)
      return `\${${name}}`
    }
    if (name.startsWith('SERVICE_')) throw new Refusal('a magic variable it does not know', name)
    if (name.startsWith('BLUEPRINT_')) throw new Refusal('a variable under the reserved BLUEPRINT_ prefix', name)
    void where
    ctx.param(name, { defaultValue: fallback ?? null, isRequired: required })
    return `\${${name}}`
  }

  // `$SERVICE_URL_X` with no braces is compose's own form, and Coolify uses it
  // for its magic names only; any other bare `$NAME` stays for the reader to refuse.
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the text is a blueprint file's own ${PARAM} form
  const braced = (value: string) => value.replace(/\$(SERVICE_[A-Z0-9_]+)/g, '${$1}')
  const rewrite = (value: string, where: string): string => braced(value).replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-?])([^}]*))?\}/g,
    (_w, name: string, op: string | undefined, arg: string | undefined) =>
      rewriteName(name, op?.endsWith('-') ? arg : undefined, op === ':?' || op === '?', where))

  if (header.port && /^\d+$/.test(header.port)) ctx.port = Number(header.port)
  // A bare key (`- SERVICE_URL_X_3001`, `- KEY`) declares the value, and
  // Coolify puts it in the container; the same name is written as a param.
  const envOf = (out: ServiceOut): [string, string | null][] => out.environment.map(([k, v]) =>
    v != null ? [k, v] : [k.replace(MAGIC_URL, 'SERVICE_$1_$2'), rewriteName(k, undefined, false, k)])
  const out = convertService(svc, ctx, { rewrite, handled: [] })
  const env = envOf(out)
  const siblings = names.filter(n => n !== mainName).map(n => asSibling(ctx, n, () => {
    const one = convertService(doc.services[n] ?? {}, ctx, { rewrite, handled: [] })
    return { out: one, environment: envMap(envOf(one)) }
  }))

  const port = ctx.port ?? (header.port ? Number(header.port) : null)
  if (header.outdated != null) ctx.drop('# outdated', 'a catalog marker')
  for (const k of ['logo', 'tags', 'minversion', 'amd_only', 'ports']) if (header[k] != null) ctx.drop(`# ${k}`, 'no Blueprint column')
  const doc_ = header.documentation && /^https?:\/\//.test(header.documentation) ? header.documentation : null
  return finish({
    slug, name: humanize(slug), category: header.category ? humanize(header.category) : 'Apps',
    description: header.slogan || humanize(slug),
    image: out.image, port, healthCheck: ctx.healthCheck, volumePath: out.volumePath, extraVolumes: out.extraVolumes, command: out.command,
    environment: envMap(env), cpuLimit: ctx.cpuLimit, memLimitMb: ctx.memLimitMb, notes: null,
    links: doc_ ? [{ label: 'Docs', url: doc_ }] : [],
    composeService: mainName, dependsOn: out.dependsOn, siblings,
  }, ctx, source)
}

export const coolifySlug = (file: string) => slugOf(file.replace(/\.ya?ml$/, ''))
