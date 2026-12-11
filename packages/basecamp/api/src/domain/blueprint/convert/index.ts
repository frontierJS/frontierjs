// domain/blueprint/convert/index.ts
// The converters' one door and the batch over a whole catalog
// (`IDEAS/blueprint-catalog.md` 3.1, 3.5). `convertEntry` never throws for an
// input it does not take: a refusal is a reason in the report.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { convertCaprover } from './caprover.ts'
import { convertCoolify, coolifySlug } from './coolify.ts'
import { convertDokploy, dokploySlug } from './dokploy.ts'
import { Refusal, KNOWN_SERVICE_KEYS, REFUSED_SERVICE_KEYS, slugOf, type Catalog, type Conversion, type Source } from './common.ts'

export { Refusal, type Catalog, type Conversion, type Source } from './common.ts'
export const CATALOGS: Catalog[] = ['caprover', 'coolify', 'dokploy']

export interface Outcome {
  slug:     string
  path:     string
  converted?: Conversion
  refusal?: { reason: string, detail: string }
  /** The plan's own measure (§ The Coolify and Dokploy catalogs, counted), asked of the raw input. */
  convertible: boolean
}

/** One catalog entry: a file (CapRover, Coolify) or a directory or any of the
 *  files in it (Dokploy's `template.toml`). */
export function convertEntry(from: Catalog, path: string, source?: Source): Outcome {
  let slug = slugOf(basename(path).replace(/\.(ya?ml|toml)$/, ''))
  let raw: unknown
  try {
    if (from === 'dokploy') {
      const dir = statSync(path).isDirectory() ? path : dirname(path)
      slug = dokploySlug(basename(dir))
      const toml = readFileSync(join(dir, 'template.toml'), 'utf8')
      const compose = readFileSync(join(dir, 'docker-compose.yml'), 'utf8')
      const meta = existsSync(join(dir, 'meta.json')) ? readFileSync(join(dir, 'meta.json'), 'utf8') : undefined
      raw = { toml, compose }
      return done(slug, path, () => convertDokploy({ toml, compose, meta }, slug, source), convertible(from, raw))
    }
    const text = readFileSync(path, 'utf8')
    raw = text
    if (from === 'coolify') slug = coolifySlug(basename(path))
    return done(slug, path, () => from === 'coolify' ? convertCoolify(text, slug, source) : convertCaprover(Bun.YAML.parse(text), slug, source), convertible(from, raw))
  } catch (e) {
    return { slug, path, convertible: false, refusal: { reason: 'unreadable input', detail: (e as Error).message.slice(0, 160) } }
  }
}

function done(slug: string, path: string, run: () => Conversion, convertibleByRules: boolean): Outcome {
  try { return { slug, path, converted: run(), convertible: convertibleByRules } }
  catch (e) {
    if (e instanceof Refusal) return { slug, path, convertible: convertibleByRules, refusal: { reason: e.reason, detail: e.detail } }
    return { slug, path, convertible: convertibleByRules, refusal: { reason: 'converter error', detail: (e as Error).message.slice(0, 160) } }
  }
}

/** § Supported subset's rule for "convertible", asked of the raw file and not
 *  of the converter: in every service, no host access, no `build:`, no mounted
 *  file, and every key one the converter reads or drops. A multi-volume app
 *  counts; the converter names its first volume `data` and says so. */
function convertible(from: Catalog, raw: unknown): boolean {
  try {
    let services: Record<string, any>
    let mountedFile = false
    if (from === 'dokploy') {
      const { toml, compose } = raw as { toml: string, compose: string }
      services = (Bun.YAML.parse(compose) as any).services ?? {}
      mountedFile = ((Bun.TOML.parse(toml) as any).config?.mounts ?? []).length > 0
    } else {
      const text = raw as string
      if (from === 'coolify' && /^#\s*ignore:\s*true/m.test(text)) return false
      services = (Bun.YAML.parse(text) as any).services ?? {}
    }
    const names = Object.keys(services)
    if (!names.length || mountedFile) return false
    return names.every(name => {
      const svc = services[name] ?? {}
      for (const k of Object.keys(svc)) if (REFUSED_SERVICE_KEYS.has(k) && k !== 'env_file' && k !== 'networks' || (!KNOWN_SERVICE_KEYS.has(k) && !REFUSED_SERVICE_KEYS.has(k))) return false
      if (svc.build != null) return false
      const vols = JSON.stringify(svc.volumes ?? [])
      if (/docker\.sock|"content"|\.\.?\/files\//.test(vols)) return false
      if ((svc.volumes ?? []).some((v: any) => typeof v === 'string' ? /^[/.~]/.test(v) : v?.type === 'bind')) return false
      return true
    })
  } catch { return false }
}

/** The entries of a catalog directory, in name order. */
export function catalogEntries(from: Catalog, dir: string): string[] {
  const names = readdirSync(dir).sort()
  if (from === 'dokploy') return names.map(n => join(dir, n)).filter(p => statSync(p).isDirectory() && existsSync(join(p, 'template.toml')))
  const ext = from === 'coolify' ? /\.ya?ml$/ : /\.yml$/
  return names.filter(n => ext.test(n)).map(n => join(dir, n))
}

export interface Batch {
  from: Catalog
  total: number
  convertible: number
  converted: number
  /** Converted among those the plan's rules count as convertible. */
  convertedOfConvertible: number
  refused: Map<string, { count: number, convertible: number, examples: string[] }>
  outcomes: Outcome[]
}

export function runBatch(from: Catalog, dir: string, source?: (path: string) => Source | undefined): Batch {
  const outcomes = catalogEntries(from, dir).map(p => convertEntry(from, p, source?.(p)))
  const refused = new Map<string, { count: number, convertible: number, examples: string[] }>()
  for (const o of outcomes) {
    if (!o.refusal) continue
    const r = refused.get(o.refusal.reason) ?? { count: 0, convertible: 0, examples: [] }
    r.count++
    if (o.convertible) r.convertible++
    if (r.examples.length < 3) r.examples.push(o.refusal.detail ? `${o.slug} (${o.refusal.detail})` : o.slug)
    refused.set(o.refusal.reason, r)
  }
  return {
    from, outcomes, refused, total: outcomes.length,
    convertible: outcomes.filter(o => o.convertible).length,
    converted: outcomes.filter(o => o.converted).length,
    convertedOfConvertible: outcomes.filter(o => o.converted && o.convertible).length,
  }
}
