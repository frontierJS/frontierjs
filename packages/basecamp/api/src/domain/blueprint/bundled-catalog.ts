// domain/blueprint/bundled-catalog.ts
// The catalog Basecamp ships: `db/blueprints/<slug>.blueprint.yml`, read
// through `readBlueprint` and written to the rows by `db:seed` and
// `db:catalog-sync`. The file is the catalog's origin and the row is derived
// from it (`FJS-D2523`).

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { BadRequest } from '@frontierjs/junction'
import { readBlueprint, type BlueprintData } from './blueprint-reader.ts'

export const CATALOG_DIR = join(import.meta.dir, '..', '..', '..', '..', 'db', 'blueprints')
const SUFFIX = '.blueprint.yml'

/** Every bundled file, read, in file order. A file whose name is not its slug
 *  is refused, because a hub import checks a slug against the directory by
 *  filename. */
export function readBundled(dir = CATALOG_DIR): BlueprintData[] {
  return readdirSync(dir).sort().map(name => {
    if (!name.endsWith(SUFFIX)) throw new BadRequest(`${dir} holds '${name}', which is not a <slug>${SUFFIX} file`)
    let bp: BlueprintData
    try { bp = readBlueprint(readFileSync(join(dir, name), 'utf8')) }
    catch (e) { throw new BadRequest(`${name}: ${(e as Error).message}`) }
    if (`${bp.slug}${SUFFIX}` !== name) throw new BadRequest(`${name} declares slug '${bp.slug}'`)
    return bp
  })
}

/** The slugs the directory holds a file for, which `syncCatalog` owns. */
export function bundledSlugs(dir = CATALOG_DIR): string[] {
  return readdirSync(dir).filter(n => n.endsWith(SUFFIX)).map(n => n.slice(0, -SUFFIX.length)).sort()
}

export interface SyncResult { slug: string, status: 'added' | 'updated' | 'unchanged', params: number }

/**
 * Write each blueprint to the catalog by slug: a missing slug is created, and
 * an existing row has its columns, params and `environment` rewritten from the
 * file. `deprecatedAt` and every App's `blueprintId` are left alone, because
 * the file does not carry them and the row's id never changes. A row that
 * already matches its file is not written, so a second run stamps nothing.
 * A hand edit to a bundled row is overwritten here.
 *
 * Blueprint first, params after, as the service makes a caller do: the create
 * schema is closed and `params` is a relation.
 */
export async function syncCatalog(sys: any, blueprints: BlueprintData[]): Promise<SyncResult[]> {
  const out: SyncResult[] = []
  for (const bp of blueprints) {
    const { params, ...columns } = bp
    const have = await sys.blueprint.findFirst({ where: { slug: bp.slug }, include: { params: true } })
    if (!have) {
      const row = await sys.blueprint.create({ data: columns })
      await writeParams(sys, row.id, params)
      out.push({ slug: bp.slug, status: 'added', params: params.length })
      continue
    }
    const columnsMatch = Object.entries(columns).every(([k, v]) => canon(have[k]) === canon(v))
    const paramsMatch  = canon(paramsOf(have.params)) === canon(params.map(p => ({ ...p })))
    if (columnsMatch && paramsMatch) { out.push({ slug: bp.slug, status: 'unchanged', params: params.length }); continue }
    if (!columnsMatch) {
      const { slug: _same, ...rest } = columns
      // `revision` is `@version`: an update carries the one it read.
      await sys.blueprint.update({ where: { id: have.id }, data: { ...rest, revision: have.revision } })
    }
    if (!paramsMatch) {
      await sys.blueprintParam.deleteMany({ where: { blueprintId: have.id } })
      await writeParams(sys, have.id, params)
    }
    out.push({ slug: bp.slug, status: 'updated', params: params.length })
  }
  return out
}

async function writeParams(sys: any, blueprintId: string, params: BlueprintData['params']) {
  for (const [position, p] of params.entries())
    await sys.blueprintParam.create({ data: { blueprintId, ...p, position } })
}

/** A stored param row as the file's param data, in `position` order. */
function paramsOf(rows: any[]) {
  return [...rows].sort((a, b) => a.position - b.position).map(r => ({
    key: r.key, label: r.label, hint: r.hint ?? null, defaultValue: r.defaultValue ?? null,
    isRequired: r.isRequired === true, isSecret: r.isSecret === true,
    generate: r.generate ?? null, generateLength: r.generateLength ?? null, validRegex: r.validRegex ?? null,
  }))
}

/** JSON with sorted keys, so two Json columns compare by content. */
function canon(v: unknown): string {
  return JSON.stringify(v ?? null, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1))
      : x)
}
