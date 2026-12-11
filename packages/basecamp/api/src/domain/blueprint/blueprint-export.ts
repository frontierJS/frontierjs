// domain/blueprint/blueprint-export.ts
// A running App as a `<slug>.blueprint.yml` (`FJS-D2124`): the one format, with
// the App's values filled in. The rows go to `writeBlueprint` and the text it
// makes is read back through `readBlueprint` before it is returned, so an
// export this reader would refuse never leaves.
//
// A secret never leaves. A secret Variable made from a blueprint keeps that
// blueprint's template and the params it names, so the file re-mints it by its
// `generate` rule; any other secret becomes a blank param the importer fills.

import { BadRequest } from '@frontierjs/junction'
import { readBlueprint, APP_KINDS, type BlueprintData, type BlueprintParamData, type BlueprintService } from './blueprint-reader.ts'
import { writeBlueprint } from './blueprint-writer.ts'
import { DEFERRED_BUILTINS } from './interpolate.ts'

export interface ExportApp {
  slug: string, name: string, kind: string, source: unknown
  port: number | null, volumePath: string | null, extraVolumes?: { name: string, path: string }[] | null
  healthCheck: string | null
  cpuLimit: number | null, memLimitMb: number | null, command: string[] | null
  composeService?: string | null, dependsOn?: string[] | null
}
/** A sibling of the App exported, with its own Variables (`FJS-D2533`). */
export interface ExportSibling { app: ExportApp, variables: ExportVariable[] }
export interface ExportVariable { key: string, isSecret: boolean, value: string | null }
export interface ExportBlueprint {
  category: string, description: string, version: string, icon: string | null, brandColor: string | null
  notes: string | null, links: { label: string, url: string }[] | null
  environment: Record<string, string> | null
  siblings?: BlueprintService[] | null
  params: Array<BlueprintParamData & { position?: number }>
}

const TEMPLATE_NAME = /\$\{([A-Za-z_][A-Za-z0-9_]*)/g
const DEFERRED_TEMPLATE = new RegExp(`\\$\\{(?:${DEFERRED_BUILTINS.join('|')})(?::-[^}]*)?\\}`, 'g')

/** A stored value as file text: a literal `$` is `$$`, and a deferred
 *  built-in's template is left as the template a release fills. */
function literal(value: string): string {
  const keep = value.match(DEFERRED_TEMPLATE) ?? []
  let i = 0
  return value.split(DEFERRED_TEMPLATE).map(part => part.replaceAll('$', '$$$$')).reduce((out, part, n) => out + (n ? keep[i++] : '') + part, '')
}

/** The App as a file; an App in a group is exported with its siblings, the
 *  group being one blueprint (`FJS-D2124`). `app` is the group's main App. */
export function exportBlueprint(app: ExportApp, variables: ExportVariable[], from: ExportBlueprint | null, siblings: ExportSibling[] = []): string {
  const declared = new Map<string, BlueprintParamData>()
  const rows = new Map((from?.params ?? []).map(p => [p.key, p]))
  const declare = (p: BlueprintParamData) => { if (!declared.has(p.key)) declared.set(p.key, p) }
  const main = exportService(app, variables, from?.environment ?? null, rows, declare)
  const others: BlueprintService[] = siblings.map(s => {
    const template = from?.siblings?.find(b => b.composeService === s.app.composeService)?.environment ?? null
    const out = exportService(s.app, s.variables, template, rows, declare)
    return {
      composeService: s.app.composeService ?? s.app.slug, image: out.image, command: s.app.command ?? [],
      volumePath: s.app.volumePath, extraVolumes: s.app.extraVolumes ?? [], environment: out.environment,
      cpuLimit: s.app.cpuLimit, memLimitMb: s.app.memLimitMb, dependsOn: s.app.dependsOn ?? [],
    }
  })

  const data: BlueprintData = {
    slug: app.slug, name: app.name,
    category:    from?.category ?? 'Exported',
    description: from?.description ?? `${app.name}, exported from Basecamp.`,
    version:     from?.version ?? '1',
    image:       main.image,
    icon: from?.icon ?? null, brandColor: from?.brandColor ?? null, appKind: app.kind,
    port: app.port, volumePath: app.volumePath, extraVolumes: app.extraVolumes ?? [], healthCheck: app.healthCheck,
    cpuLimit: app.cpuLimit, memLimitMb: app.memLimitMb, command: app.command ?? [],
    notes: from?.notes ?? null, links: from?.links ?? [],
    environment: main.environment,
    composeService: others.length ? app.composeService ?? app.slug : null,
    dependsOn: others.length ? app.dependsOn ?? [] : [],
    siblings: others,
    params: [...declared.values()],
  }
  const text = writeBlueprint(data)
  try { readBlueprint(text) }
  catch (e) { throw new BadRequest(`${app.name} does not export as a blueprint: ${(e as Error).message}`) }
  return text
}

function exportService(app: ExportApp, variables: ExportVariable[], template: Record<string, string> | null,
                       rows: Map<string, BlueprintParamData>, declare: (p: BlueprintParamData) => void) {
  const source = app.source as { kind?: string, image?: string } | null
  if (source?.kind !== 'image' || !source.image)
    throw new BadRequest(`${app.name} is not an image App, and a blueprint runs an image`)
  if (!APP_KINDS.includes(app.kind))
    throw new BadRequest(`${app.name} is a ${app.kind} App, and a blueprint is one of ${APP_KINDS.join(', ')}`)

  const environment: Record<string, string> = {}
  for (const v of [...variables].sort((a, b) => a.key.localeCompare(b.key))) {
    if (!v.isSecret) { environment[v.key] = literal(v.value ?? ''); continue }
    const kept = template?.[v.key]
    const named = [...(kept ?? '').matchAll(TEMPLATE_NAME)].map(m => m[1]).filter(k => rows.has(k))
    if (kept != null && named.length) {
      // The rule travels and the minted value does not.
      for (const key of named) {
        const p = rows.get(key)!
        declare({ ...p, defaultValue: p.isSecret ? null : p.defaultValue })
      }
      environment[v.key] = kept
      continue
    }
    declare({ key: v.key, label: v.key, hint: null, defaultValue: null, isRequired: false, isSecret: true,
              generate: null, generateLength: null, validRegex: null })
    environment[v.key] = `\${${v.key}}`
  }
  return { image: source.image.replaceAll('$', '$$$$'), environment }
}
