---
title: lackey:install
description: Install @frontierjs/lackey — appends its five models to db/schema.lite and prints the wiring
alias: lackey-install
examples:
  - fli lackey:install
  - fli lackey:install --db main
  - fli lackey:install --dry
flags:
  db:
    char: d
    type: string
    description: Database block the Lackey tables live in (must exist in schema.lite)
    defaultValue: main
  dry:
    type: boolean
    description: Show what would be done without writing anything
    defaultValue: false
  push:
    type: boolean
    description: Push the schema to the database afterwards
    defaultValue: true
---

<script>
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { resolve }                                  from 'path'

// ─── Copied, not imported ────────────────────────────────────────────────────
//
// `@frontierjs/lackey` ships `db/lackey.lite` and this writes its bytes into the
// app's own schema, as `fli notifications:install` does (FJS-D2437): the app
// relates userId to its own User and adds a tenant key, which an import could
// not. `fli check`'s `package-model-drift` compares the copy against the file.

const PKG    = '@frontierjs/lackey'
const MODELS = ['LackeyThread', 'LackeyMessage', 'LackeyApproval', 'LackeyUsage', 'LackeyTask']
const MARK   = '// ─── Lackey — installed by fli lackey:install ─'

// One owner for *is this shipped file installed HERE*. Never
// `createRequire(...).resolve()` — bun answers that from its global install
// cache for a package the app does not have.
const { shippedFile } = await import(resolve(global.fliRoot, 'core/app-schema.js'))

const wiringHint = `  import { mcp }    from '@frontierjs/mcp'
  import { lackey } from '@frontierjs/lackey'

  // mcp FIRST: the agent's tools are its projection, and lackey declares
  // requires: ['mcp'], so the wrong order is refused at startup.
  app.configure(mcp({ name: 'your-app' }))
  app.configure(lackey({ db }))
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

// The marker, or any one of the five written by hand. Appending beside even one
// of them declares a model twice, and a duplicate fails the whole parse.
function installedModels (text) {
  const found = MODELS.filter(name => new RegExp(`^\\s*model\\s+${name}\\b`, 'm').test(text))
  return { marked: text.includes(MARK), found }
}

// The named block has to exist, `main` included: an install naming a database
// nobody declared fails at createClient rather than here.
const hasDatabase = (text, db) => new RegExp(`database\\s+${db}\\s*\\{`).test(text)

// A shipped `.lite` parses standalone, so it spells `@@db(main)` out. Anchored
// to the line, because the file's header prose names the attribute too.
const retargetDb = (source, db) =>
  db === 'main' ? source : source.replace(/^([ \t]*)@@db\(main\)/gm, `$1@@db(${db})`)

const blockFor = (shipped, db) => [
  '',
  MARK + '───────────────────────────',
  '//',
  `// Copied from ${PKG}/db/lackey.lite. It is yours to grow — a relation back to`,
  "// your own User, a tenant key — and `fli check`'s package-model-drift compares",
  '// what stayed against the file it came from.',
  '',
  retargetDb(shipped.text, db).trim(),
  '',
].join('\n')

function pushSchema ($) {
  try {
    $.exec({ command: `${$.fli} db:push`, cwd: $.paths.root })
    return null
  } catch (e) {
    return e.message
  }
}
</script>

Installs the five models `@frontierjs/lackey` requires: `LackeyThread`,
`LackeyMessage`, `LackeyApproval`, `LackeyUsage` and `LackeyTask`.

They are **appended** rather than imported, because they are the app's models.
The package writes every row through `asSystem()`, while the app relates
`userId` to its own `User` and decides who sees a thread on which screen.

```js
const schema = readSchema($, log)
if (!schema) { $.config.abort = true; return }

const { marked, found } = installedModels(schema.text)
if (marked || found.length) {
  log.warn(found.length && found.length < MODELS.length
    ? `This schema already declares ${found.join(', ')} — install the rest by hand from ${PKG}/db/lackey.lite`
    : 'Lackey is already in this schema — nothing to append')
  echo(wiringHint)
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

if (flag.dry) {
  log.dry(`Would append ${MODELS.join(', ')} (${shipped.file}) to ${schema.path}`)
  echo(wiringHint)
  return
}

writeFileSync(schema.path, schema.text.replace(/\s*$/, '\n') + blockFor(shipped, flag.db), 'utf8')
const pushFailed = flag.push ? pushSchema($) : null

echo.lines([
  chalk`  {green ✓} Appended ${MODELS.join(', ')} to schema.lite`,
  flag.push && !pushFailed && chalk`  {green ✓} Schema pushed`,
  pushFailed && chalk`  {yellow !} db:push failed: ${pushFailed} {dim — run it once the schema parses}`,
])
echo`
  {bold Wire it} — mcp first, then the plugin:

${wiringHint}`
```
