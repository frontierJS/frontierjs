---
title: site-kit:install
description: Install the site editor's models — appends Site and Deployment to db/schema.lite and prints the wiring
alias: site-kit-install
examples:
  - fli site-kit:install
  - fli site-kit:install --db main
  - fli site-kit:install --dry
flags:
  db:
    char: d
    type: string
    description: Database block the tables live in (must exist in schema.lite)
    defaultValue: main
  dry:
    type: boolean
    description: Show what would be done without writing anything
    defaultValue: false
  push:
    type: boolean
    description: Apply the schema to the database afterwards
    defaultValue: true
---

<script>
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { resolve }                                  from 'path'

// ─── Copied, not imported ────────────────────────────────────────────────────
//
// `@frontierjs/site-kit` ships `db/site.lite` and this writes its bytes into the
// app's own schema, as `fli lackey:install` does (FJS-D2437): the app adds a
// tenant column and the policies that say whose site is whose, which an import
// could not. `fli check`'s `package-model-drift` compares the copy.

const PKG    = '@frontierjs/site-kit'
const MODELS = ['Site', 'Deployment']
const MARK   = '// ─── Site editor — installed by fli site-kit:install ─'

const { shippedFile, declaresRowTenancy } = await import(resolve(global.fliRoot, 'core/app-schema.js'))
const { schemaApplyStep }                 = await import(resolve(global.fliRoot, 'core/schema-apply.js'))

const wiringHint = `  import { siteDrafts, siteModels } from '@frontierjs/site-kit/server'
  import { dockerBox }              from '@frontierjs/site-kit/server/docker'

  const box   = dockerBox({ name: 'your-app' })
  const sites = siteModels({
    db: () => db,
    // Who is asking: their own client, and 'edit', 'publish' or null for a site.
    caller: async (me) => {
      const principal = await principalOf(me)   // yours; 'me' may be an id alone
      return { db: db.$setAuth(principal), roleOf: () => principal.isAdmin ? 'publish' : null }
    },
  })

  app.configure(caravan({ db: jobsDb }))   // first: it runs the builds
  app.configure(siteDrafts({
    sites, dir, env, publicUrl, builder: box.builder,
    observers: { previewed: sites.recordPreview },
  }))

  // web/src/routes/sites/[site]/index.mesa and …/[site]/edit/index.mesa mount
  // SiteScreen.mesa and EditorSignIn.mesa from '@frontierjs/site-kit/screens/'.
`

function readSchema ($, log) {
  const path = resolve($.paths.db, 'schema.lite')
  if (!existsSync(path)) {
    log.error(`schema.lite not found at ${path}`)
    log.error('Run this from an app root — `fli new` writes one.')
    return null
  }
  return { path, text: readFileSync(path, 'utf8') }
}

// Either name declared already is a refusal: `Site` and `Deployment` are words an
// app may have used for something of its own, and a second one fails the parse.
const declared = (text) => MODELS.filter(name => new RegExp(`^\\s*model\\s+${name}\\b`, 'm').test(text))

// The named block has to exist, `main` included: an install naming a database
// nobody declared fails at createClient rather than here.
const hasDatabase = (text, db) => new RegExp(`database\\s+${db}\\s*\\{`).test(text)

// Anchored to the line, because the file's header prose may name the attribute.
const retargetDb = (source, db) =>
  db === 'main' ? source : source.replace(/^([ \t]*)@@db\(main\)/gm, `$1@@db(${db})`)

const blockFor = (shipped, db) => [
  '',
  MARK + '───────────────────',
  '//',
  `// Copied from ${PKG}/db/site.lite. It is yours to grow — a tenant column, a`,
  "// policy per person — and `fli check`'s package-model-drift compares what",
  '// stayed against the file it came from.',
  '',
  retargetDb(shipped.text, db).trim(),
  '',
].join('\n')

function applySchema ($, step) {
  try {
    $.exec({ command: `${$.paths.root}/node_modules/.bin/litestone ${step.argv}`, cwd: $.paths.root })
    return null
  } catch (e) {
    return e.message
  }
}
</script>

Installs the two models an app needs to edit websites itself: `Site`, one per
website, and `Deployment`, one per build of it. `siteModels()` in
`@frontierjs/site-kit/server` reads and writes them.

They are **appended** rather than imported, because they are the app's models.
Their gates ship closed: an administrator, and nobody else. An app that lets a
client in lowers the gate and adds the `@@allow` naming that client's rows.

Under `tenancy { strategy row }` the schema is not applied, because `Site` needs
the app's tenant column first.

```js
const schema = readSchema($, log)
if (!schema) { $.config.abort = true; return }

if (schema.text.includes(MARK)) {
  log.warn('The site editor is already in this schema — nothing to append')
  echo(wiringHint)
  return
}

const taken = declared(schema.text)
if (taken.length) {
  log.error(`This schema already declares ${taken.join(' and ')}, and ${PKG} ships its own`)
  log.error("If they are this package's, there is nothing to install. If they are yours, write `Sites` over them (site-kit's README, § The site editor's server).")
  $.config.abort = true
  return
}

if (!hasDatabase(schema.text, flag.db)) {
  log.error(`Database block '${flag.db}' not found in schema.lite`)
  log.error(`Add a 'database ${flag.db} { path ... }' block first, or pass --db <name>`)
  $.config.abort = true
  return
}

const shipped = shippedFile($.paths.root, PKG, './schema.lite')
if (!shipped) {
  log.error(`Could not read ${PKG}/schema.lite from ${$.paths.root} — install it first: bun add ${PKG}`)
  $.config.abort = true
  return
}

const isRowTenancy = declaresRowTenancy(schema.text)
const step         = schemaApplyStep($.paths.db, 'site_editor')

if (flag.dry) {
  log.dry(`Would append ${MODELS.join(' and ')} (${shipped.file}) to ${schema.path}`)
  if (flag.push && !isRowTenancy) log.dry(`Would run: ${step.dry}`)
  echo(wiringHint)
  return
}

writeFileSync(schema.path, schema.text.replace(/\s*$/, '\n') + blockFor(shipped, flag.db), 'utf8')
const isApplied   = flag.push && !isRowTenancy
const applyFailed = isApplied ? applySchema($, step) : null

echo.lines([
  chalk`  {green ✓} Appended ${MODELS.join(' and ')} to schema.lite`,
  isApplied && !applyFailed && chalk`  {green ✓} ${step.done}`,
  applyFailed && chalk`  {yellow !} ${step.command} failed: ${applyFailed} {dim — run it once the schema parses}`,
  isRowTenancy && chalk`  {yellow !} Add your tenant column to Site, then run ${step.command} {dim — Deployment is scoped through its site}`,
])
echo`
  {bold Wire it} — caravan first, then the plugin:

${wiringHint}`
```
