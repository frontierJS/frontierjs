// domain/blueprint/blueprint-writer.ts
// Row data written back as a `<slug>.blueprint.yml`, the inverse of
// `readBlueprint`: file → rows → file is byte-identical for any file this
// writes. A param keeps its rule and never a value: a secret goes out blank
// and a minted one as its `generate` kind and `length` (`IDEAS/blueprint-catalog.md`
// § Export from a running App). A row's own `defaultValue` is the value shipped
// with the catalog, so it is written as the param's `default`.
//
// YAML comments are not row data and do not survive a read, so a file this
// writer owns carries none.

import type { BlueprintData, BlueprintParamData } from './blueprint-reader.ts'

/** The service and its volume carry the slug and `data`: the rows hold
 *  neither name, so the file always spells the same one. */
const VOLUME = 'data'

export function writeBlueprint(bp: BlueprintData): string {
  const service: Record<string, unknown> = { image: bp.image }
  if (Object.keys(bp.environment ?? {}).length)
    service.environment = Object.fromEntries(Object.entries(bp.environment).map(([k, v]) => [k, String(v)]))
  if (bp.command?.length) service.command = [...bp.command]
  if (bp.volumePath) service.volumes = [`${VOLUME}:${bp.volumePath}`]
  const limits: Record<string, unknown> = {}
  if (bp.cpuLimit != null)   limits.cpus   = bp.cpuLimit
  if (bp.memLimitMb != null) limits.memory = `${bp.memLimitMb}M`
  if (Object.keys(limits).length) service.deploy = { resources: { limits } }

  const meta: Record<string, unknown> = {
    slug: bp.slug, name: bp.name, category: bp.category, description: bp.description, version: bp.version,
  }
  if (bp.icon)        meta.icon        = bp.icon
  if (bp.brandColor)  meta.brandColor  = bp.brandColor
  if (bp.appKind && bp.appKind !== 'container') meta.appKind = bp.appKind
  if (bp.port != null) meta.port       = bp.port
  if (bp.healthCheck) meta.healthCheck = bp.healthCheck
  if (bp.notes)       meta.notes       = bp.notes
  if (bp.links?.length) meta.links     = bp.links.map(l => ({ label: l.label, url: l.url }))
  if (bp.params?.length) meta.params   = ordered(bp.params).map(param)

  const doc: Record<string, unknown> = { services: { [bp.slug]: service } }
  if (bp.volumePath) doc.volumes = { [VOLUME]: {} }
  doc['x-blueprint'] = meta
  return Bun.YAML.stringify(doc, null, 2)
}

function ordered(params: BlueprintParamData[]): BlueprintParamData[] {
  const at = (p: BlueprintParamData) => (p as { position?: number }).position
  return params.some(p => at(p) != null) ? [...params].sort((a, b) => (at(a) ?? 0) - (at(b) ?? 0)) : params
}

function param(p: BlueprintParamData): Record<string, unknown> {
  const out: Record<string, unknown> = { key: p.key, label: p.label }
  if (p.hint)                 out.hint       = p.hint
  if (p.defaultValue != null) out.default    = p.defaultValue
  if (p.isRequired)           out.required   = true
  if (p.isSecret)             out.secret     = true
  if (p.generate)             out.generate   = p.generate
  if (p.generateLength != null) out.length   = p.generateLength
  if (p.validRegex)           out.validRegex = p.validRegex
  return out
}
