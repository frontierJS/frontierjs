// db/catalog-sync.js — make a live catalog match `db/blueprints/*.blueprint.yml`
// (`bun run db:catalog-sync`).
//
// The catalog is written once by `db:seed`, and a hub whose database predates a
// file never shows it: `db:seed` rebuilds the whole database and a dev or live
// hub holds fleet rows no seed recreates. This upserts by slug (`FJS-D2523`): a
// missing slug is created, and an existing row's columns, params and
// `environment` are rewritten from its file. **A hand edit to a bundled row is
// overwritten by the next sync.** `deprecatedAt` and every App's `blueprintId`
// are left alone, so a withdrawn row stays withdrawn. Run twice, it changes
// nothing.

import { createBasecampDb }         from '../api/src/core/db.ts'
import { readBundled, syncCatalog } from '../api/src/domain/blueprint/bundled-catalog.ts'

const db  = await createBasecampDb()
const results = await syncCatalog(db.asSystem(), readBundled())

for (const r of results.filter(r => r.status !== 'unchanged'))
  console.log(`${r.status} ${r.slug} (${r.params} params)`)
const changed = results.filter(r => r.status !== 'unchanged').length
console.log(changed ? `${changed} blueprint(s) written` : 'catalog already matches every file')
process.exit(0)
