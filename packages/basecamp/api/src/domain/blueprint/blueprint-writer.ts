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
import type { VolumeMount } from '../release/runtime.ts'

/** The main service and its first volume carry the slug and `data`: the rows hold
 *  neither name, so the file always spells the same one. A sibling's first volume
 *  is `<service>-data`, since one file declares one `data`. Every other volume
 *  keeps the name its `extraVolumes` entry holds, after its service's first. */
const VOLUME = 'data'

interface ServiceRows {
  image: string, environment: Record<string, string> | null, command: string[] | null
  volumePath: string | null, extraVolumes: VolumeMount[] | null
  cpuLimit: number | null, memLimitMb: number | null, dependsOn?: string[] | null
}

/** A single-service blueprint may leave its group's fields out. */
export type WritableBlueprint = Omit<BlueprintData, 'composeService' | 'dependsOn' | 'siblings'>
  & Partial<Pick<BlueprintData, 'composeService' | 'dependsOn' | 'siblings'>>

export function writeBlueprint(bp: WritableBlueprint): string {
  const siblings = bp.siblings ?? []
  const main = siblings.length ? (bp.composeService ?? bp.slug) : bp.slug
  const volumes: string[] = []
  const services: Record<string, unknown> = { [main]: service(bp, VOLUME, volumes) }
  for (const s of siblings) services[s.composeService] = service(s, `${s.composeService}-${VOLUME}`, volumes)

  const meta: Record<string, unknown> = {
    slug: bp.slug, name: bp.name, category: bp.category, description: bp.description, version: bp.version,
  }
  if (siblings.length) meta.main    = main
  if (bp.icon)        meta.icon        = bp.icon
  if (bp.brandColor)  meta.brandColor  = bp.brandColor
  if (bp.appKind && bp.appKind !== 'container') meta.appKind = bp.appKind
  if (bp.port != null) meta.port       = bp.port
  if (bp.healthCheck) meta.healthCheck = bp.healthCheck
  if (bp.notes)       meta.notes       = bp.notes
  if (bp.links?.length) meta.links     = bp.links.map(l => ({ label: l.label, url: l.url }))
  if (bp.params?.length) meta.params   = ordered(bp.params).map(param)

  const doc: Record<string, unknown> = { services }
  if (volumes.length) doc.volumes = Object.fromEntries(volumes.map(name => [name, {}]))
  doc['x-blueprint'] = meta
  return Bun.YAML.stringify(doc, null, 2)
}

function service(s: ServiceRows, dataName: string, volumes: string[]): Record<string, unknown> {
  const extras = s.extraVolumes ?? []
  const out: Record<string, unknown> = { image: s.image }
  if (Object.keys(s.environment ?? {}).length)
    out.environment = Object.fromEntries(Object.entries(s.environment!).map(([k, v]) => [k, String(v)]))
  if (s.command?.length) out.command = [...s.command]
  if (s.volumePath) {
    out.volumes = [`${dataName}:${s.volumePath}`, ...extras.map(v => `${v.name}:${v.path}`)]
    volumes.push(dataName, ...extras.map(v => v.name))
  }
  const limits: Record<string, unknown> = {}
  if (s.cpuLimit != null)   limits.cpus   = s.cpuLimit
  if (s.memLimitMb != null) limits.memory = `${s.memLimitMb}M`
  if (Object.keys(limits).length) out.deploy = { resources: { limits } }
  if (s.dependsOn?.length) out.depends_on = [...s.dependsOn]
  return out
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
