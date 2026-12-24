// ─── checks/ui.js — the UI realm's rules ──────────────────────────────────────
//
// A resource, a route, a `.mesa` screen, a style and the kit — what mesa and
// sierra compile clean and render wrong. One slice of the rule bodies
// `core/checks.js` runs; the table, the runner and the baseline stay there.
// Plain ESM on node, `@frontierjs/toolbelt` and this package only.

import { readdirSync, statSync, readFileSync, existsSync } from 'fs'
import { join, extname, basename, relative, dirname }      from 'path'
import { spawnSync }                                       from 'child_process'
import { fileURLToPath }                                   from 'url'
import { modelName, pluralize, camel }                     from '@frontierjs/toolbelt/inflect'
import { ARIA, RELATIONSHIPS }                             from '@frontierjs/toolbelt/aria'
import { appSchemaViews }                                  from '../app-schema.js'
import { parseFile }                                       from '@frontierjs/litestone/parser'
import {
  schemaFile, models, looksPlural, stripComments, readCode,
  lineOf, isAppRoot, SURFACES, sources, SCRIPT_EXT, CLIENT_SURFACES,
  modelResolver, spanFrom, closingParen, staticSurfaces, scripts,
  servingServices, bodyOf,
} from './lib.js'
import { walk, safeRead }                                  from '../fs.js'
import { findApps }                                        from '../runnables.js'

export const CHECKS = {

  // A Tauri tray is an Ayatana StatusNotifierItem, so the binary links
  // libayatana-appindicator3 at load. A debug build runs on the machine that
  // compiled it, where the library is installed for the build; a .deb carries no
  // such guarantee, and a package that does not depend on the library installs
  // clean and dies at launch on a machine without it. tauri.conf.json is the
  // authority for what a bundle declares and Cargo.toml for whether the shell has
  // a tray. Judged only with bundle.active on and a deb target: the scaffold's
  // bundle is off, so nothing ships and nothing is graded.
  'desktop-tray-depends': ({ root }) => {
    const shell = join(root, 'desktop', 'shell')
    const cargo = join(shell, 'Cargo.toml')
    const confFile = join(shell, 'tauri.conf.json')
    if (!existsSync(cargo) || !existsSync(confFile)) return { skipped: 'no desktop/shell' }

    const toml = readFileSync(cargo, 'utf8')
    const tray = toml.match(/^[^#\n]*"tray-icon"/m)
    if (!tray) return { skipped: 'the shell has no tray' }

    let conf
    try { conf = JSON.parse(readFileSync(confFile, 'utf8')) }
    catch { return { skipped: 'tauri.conf.json is not JSON' } }
    const bundle = conf.bundle ?? {}
    if (bundle.active !== true) return { skipped: 'bundle.active is off, nothing ships' }

    const targets = [bundle.targets ?? 'all'].flat()
    if (!targets.includes('all') && !targets.includes('deb')) return { skipped: 'no deb target' }

    const depends = bundle.linux?.deb?.depends ?? []
    if (depends.some(d => /^libayatana-appindicator3/.test(d))) return { findings: [] }

    return {
      findings: [{
        file: confFile, line: 1,
        message: `desktop/shell/Cargo.toml enables tauri's "tray-icon" and tauri.conf.json bundles a .deb ` +
                 `without bundle.linux.deb.depends naming libayatana-appindicator3-1. The package installs ` +
                 `clean and the binary fails to load on a machine without the library. The tray and ` +
                 `tauri-plugin-single-instance also need a session D-Bus at run time, which a headless ` +
                 `box or a bare env -i launch does not have unless XDG_RUNTIME_DIR is set (FJS-3966).`,
      }],
    }
  },

  // Invariant 18. A Resource is a UI-realm noun and is written in the UI-realm
  // language. A `.js` here compiles and runs, which is why nothing else objects.
  'resource-dir-mesa': ({ root }) => {
    const dirs = resourceDirs(root)
    if (!dirs.length) return { skipped: 'no web/src/resources/' }
    const findings = []
    for (const dir of dirs) {
      for (const name of readdirSync(dir)) {
        if (statSync(join(dir, name)).isDirectory()) continue
        if (extname(name) === '.mesa') continue
        findings.push({
          file: join(dir, name),
          message: `src/resources/ holds Resources, and a Resource is a .mesa file. ` +
                   `Move ${name} to src/lib/ if it is support code.`,
        })
      }
    }
    return { findings }
  },

  // Invariant 18, second half: the DATA half is `<script module>`, which runs
  // once at import and is what every other module imports. Markup is not
  // checked — a resource carries its model's default form, so a plain
  // `<script>` beside it is that form's instance scope (`FJS-D112`). What is
  // still refused is a file with no module scope at all: a resource whose
  // `createResource` ran per instance would give every page its own store, and
  // the import that another module writes would resolve to nothing.
  'resource-script': ({ root }) => {
    const files = resourceFiles(root)
    if (!files.length) return { skipped: 'no .mesa files in web/src/resources/' }
    const findings = []
    for (const path of files) {
      const src = readFileSync(path, 'utf8')
      if (!/<script\s+module[\s>]/.test(src)) findings.push({
        file: path,
        message: `a resource's data layer goes in <script module> — it runs once at import and its named ` +
                 `exports are what another module imports. Markup and a plain <script> are the model's ` +
                 `default form and belong here too; a file with only a plain <script> is a component.`,
      })
    }
    return { findings }
  },

  // Invariant 19. **The schema decides**, rather than a pluralization rule this
  // file would have to keep in step with sierra's: the filename must name a
  // model, or the resource must state the `model:` it means. That is the same
  // conclusion `modelNameFor()` reaches when it misses — except it warns into a
  // browser console at run time and degrades to a bare `make()`, so validation,
  // labels and field rules all stop being schema-derived without anything failing.

  'resource-file-name': ({ root }) => {
    const files = resourceFiles(root)
    if (!files.length) return { skipped: 'no .mesa files in web/src/resources/' }
    const schema = schemaFile(root)
    const known  = schema ? new Set(models(schema).map(m => m.name)) : null
    const viewNames = schema ? new Set(appSchemaViews(root).map(v => v.name)) : null
    const findings = []

    for (const path of files) {
      const name = basename(path, '.mesa')
      if (!/^[A-Z][A-Za-z0-9]*$/.test(name) || looksPlural(name)) {
        findings.push({
          file: path,
          message: `a resource file is named for its noun — PascalCase, singular. ` +
                   `${name}.mesa should be ${modelName(name)}.mesa.`,
        })
        continue
      }
      if (!known) continue

      // Comments stripped BEFORE anything is matched. A resource file explains
      // itself, and one explaining why it names a model quotes the option:
      // `createResource('lenses', { model: 'Lens' })` inside a doc comment was
      // read as this file's declaration, and the rule reported a file named for
      // its own prose.
      const src    = stripComments(readFileSync(path, 'utf8'))
      const stated = src.match(/\bmodel:\s*['"]([A-Za-z0-9_]+)['"]/)
      if (stated) {
        // A resource over a VIEW is the second half of Invariant 19 with a
        // declaration behind it: a projection is named like an accessor
        // (`revenueByStatus`), so no PascalCase filename can BE its name, and
        // the file takes its service noun the way a resource over nothing does.
        // The stated name still has to exist — a typo is not a view.
        if (viewNames?.has(stated[1])) {
          const svc = src.match(/createResource\(\s*['"]([A-Za-z0-9_-]+)['"]/)?.[1]
          if (!svc || modelName(svc) === name) continue
          findings.push({
            file: path,
            message: `states model: '${stated[1]}', a view, and is named ${name}.mesa while the service is ` +
                     `'${svc}'. A Resource over a view takes its SERVICE noun singularized — ` +
                     `${modelName(svc)}.mesa — because a projection is named like an accessor and has no ` +
                     `PascalCase name for the tree to carry.`,
          })
          continue
        }
        if (stated[1] !== name) findings.push({
          file: path,
          message: `states model: '${stated[1]}' but is named ${name}.mesa. Where a model exists the ` +
                   `filename IS the model name — that is what makes an irregular visible in the tree.`,
        })
        continue
      }
      if (known.has(name)) continue

      // A Resource over no model takes its SERVICE noun, singularized — which is
      // `Hub.mesa` for `createResource('hub')`, and correct. Judging it against
      // the schema alone would refuse every cross-cutting resource an app has.
      const service = src.match(/createResource\(\s*['"]([A-Za-z0-9_-]+)['"]/)?.[1]
      if (service && modelName(service) === name) continue

      findings.push({
        file: path,
        message: `no model named ${name} in db/schema.lite${service ? `, and the service is '${service}'` : ''}. ` +
                 `Either the file is misnamed, or this is a Resource over no model and should take its ` +
                 `service noun singularized — and if the service does not pluralize regularly from the ` +
                 `model, say so with model:.`,
      })
    }
    return { findings }
  },

  // Sierra rules the ROLES of a route file and says nothing about what a
  // co-located component is CALLED, and this rule does not either (`FJS-D250`).
  // What it grades is a name that already made a claim: `_orders.Row.mesa`
  // says it belongs to `routes/orders/`, and the way that becomes false is a
  // FORK — a folder copied wholesale keeps the source folder's prefix, so the
  // one thing the name was for is the one thing it is now lying about. An app
  // that writes no dotted prefix never sees this rule.
  'route-part-prefix': ({ root }) => {
    const findings = []
    let looked = 0

    for (const routes of routeDirs(root)) {
      walk(routes, 6, dir => {
        // The route SEGMENT, which is the folder the prefix is a claim about.
        // A dynamic segment (`[id]`) is a name no prefix can match, so a part
        // inside one is graded against nothing rather than against brackets.
        const folder = basename(dir)
        if (folder.startsWith('[')) return

        for (const name of safeRead(dir)) {
          if (extname(name) !== '.mesa') continue
          const base = basename(name, '.mesa')
          // `_module` is the layout and is reserved; `_Plural.mesa` and a bare
          // `Row.mesa` claim no folder. Only a dotted lowercase prefix does.
          const prefix = base.match(/^_([a-z][a-z0-9-]*)\./)?.[1]
          if (!prefix) continue
          looked++
          if (prefix === folder) continue
          findings.push({
            file: join(dir, name),
            message: `is named _${prefix}.* but sits in ${folder}/. A dotted prefix is a claim about the ` +
                     `folder that owns the part — rename it _${folder}.${base.slice(prefix.length + 2)}.mesa, ` +
                     `or drop the prefix if the part is not this route's.`,
          })
        }
      })
    }
    if (!looked && !findings.length) return { skipped: 'no _prefix.Part.mesa files' }
    return { findings }
  },

  // A nav link restates a URL the route tree already decided, and the two drift
  // in silence: a renamed folder moves the page, the link keeps the old URL, and
  // the click is a 404 no build reports. The authority is the surface's
  // committed `routes.snapshot.md`, not a walk of src/routes — it carries the
  // routes a `*.mount.js` brings in from another package, and the `snapshots`
  // phase fails it when stale. A warning, because a dead link loses no data.
  'nav-href-routes': ({ root }) => {
    const findings = []
    const unread   = []
    let graded = 0

    for (const name of safeRead(root)) {
      const nav = join(root, name, 'src', 'lib', 'nav.js')
      if (!existsSync(nav)) continue
      const routes = committedRoutes(join(root, name))
      if (!routes.length) { unread.push(`${name}/`); continue }
      graded++

      const code = readCode(nav)
      for (const m of code.matchAll(NAV_TARGET)) {
        const [, key, , value] = m
        // A template with a hole names a URL only at runtime.
        if (value.includes('${') || /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(value)) continue
        const line = lineOf(code, m.index)
        if (!value.startsWith('/')) {
          findings.push({ file: nav, line,
            message: `\`${key}: '${value}'\` is relative, so it resolves against whichever page is ` +
                     'showing. A nav link and a section path start with `/`.' })
          continue
        }
        const segs = value.replace(/[?#].*$/, '').split('/').filter(Boolean)
        // A section claims every page beneath its path, so it needs a route at
        // or under it; `/` matches only `/`, as `sectionFor` reads it.
        const beneath = key === 'path' && segs.length > 0
        if (routes.some(r => routeAnswers(r, segs, beneath))) continue
        findings.push({ file: nav, line,
          message: key === 'path'
            ? `section path \`${value}\` has no route at or beneath it in ${name}/routes.snapshot.md, ` +
              'so its tabs can never be current. Fix the path, or run `sierra routes` if the pages are new.'
            : `\`${value}\` names no route in ${name}/routes.snapshot.md, so the link opens a 404. ` +
              'Fix the href, or run `sierra routes` if the page is new.' })
      }
    }

    if (!graded && unread.length) return { skipped: `src/lib/nav.js in ${unread.join(', ')} with no ` +
      'routes.snapshot.md beside it — `sierra routes` writes one', blind: true }
    if (!graded) return { skipped: 'no src/lib/nav.js' }
    return { findings }
  },

  // Invariant 19, the other half. Two resources in one file is the same problem
  // as an irregular that does not say so: the tree stops being the index.
  'resource-one-per-file': ({ root }) => {
    const files = resourceFiles(root)
    if (!files.length) return { skipped: 'no .mesa files in web/src/resources/' }
    const findings = []
    for (const path of files) {
      const src   = readFileSync(path, 'utf8')
      const names = [...src.matchAll(/export\s+const\s+([A-Za-z0-9_$]+)\s*=\s*createResource\b/g)]
        .map(m => m[1])
      if (names.length > 1) findings.push({
        file: path,
        message: `${names.length} Resources in one file — ${names.join(', ')}. One per file, named for its ` +
                 `noun: a picker's lookup resource belongs in its own file, not folded into the one that ` +
                 `happens to need it first.`,
      })
    }
    return { findings }
  },

  // `FJS-D1751`, Invariant 19's other face. Model -> service -> Resource derive
  // end to end: `Alert.mesa` exports `alerts` and registers `alerts`, so the
  // import, the URL and the CLI command are one spelling. A Resource that
  // exports `alert` over a service `alerts` is two names for one thing, and a
  // kebab literal is the alias `FJS-D159` keeps MOUNTED, not the name to call.
  //
  // The derivation is `camel(pluralize(Model))` -- the toolbelt pair every
  // resolver reads, not a copy of its rules -- except for a SINGLETON, a model
  // whose `@id` defaults to a constant string (`FJS-D1762`): one row, so the
  // service and Resource stay `camel(Model)`. It is judged only where the file
  // IS a model's: a Resource over a view, over `model: null` or over a model the
  // filename does not name (`HubBackup.mesa` over `AppBackup`) keeps its noun,
  // and is graded for agreeing with itself.
  'resource-export-name': ({ root }) => {
    const dirs = resourceSrcDirs(root)
    if (!dirs.length) return { skipped: 'no surface src/ to read' }
    const schema = schemaFile(root)
    const { modelNamed } = schema ? modelResolver(schema, root) : { modelNamed: () => null }
    const findings = []
    const ones = schema ? singletons(schema) : new Set()

    for (const dir of dirs) {
      for (const path of sources(root, new Set(['.mesa', ...SCRIPT_EXT]), relative(root, dir))) {
        const src = stripComments(readFileSync(path, 'utf8'))
        for (const m of src.matchAll(/\bcreateResource\(\s*['"]([^'"]+)['"]/g)) {
          if (SERVICE_NAME.test(m[1])) continue
          findings.push({
            file: path, line: lineOf(src, m.index),
            message: `createResource('${m[1]}') — pass the camelCase service name (${camel(m[1])}). ` +
                     `A kebab name is the alias the URL keeps mounted, not what a Resource registers.`,
          })
        }
      }
    }

    const files = dirs.flatMap(d => safeRead(join(d, 'resources')).filter(n => extname(n) === '.mesa').map(n => join(d, 'resources', n)))
    for (const path of files) {
      const name   = basename(path, '.mesa')
      const src    = stripComments(readFileSync(path, 'utf8'))
      const exp    = src.match(/\bexport\s+const\s+([A-Za-z0-9_$]+)\s*=\s*createResource\b/)?.[1]
      const lit    = src.match(/\bcreateResource\(\s*['"]([^'"]+)['"]/)?.[1]
      if (!exp) continue
      const stated = src.match(/\bmodel:\s*(null|['"]([A-Za-z0-9_]+)['"])/)
      const own    = Boolean(modelNamed(name)) && (!stated || stated[2] === name)
      const want   = own ? (ones.has(modelNamed(name)) ? camel(name) : camel(pluralize(name))) : lit
      const line   = lineOf(src, src.search(/\bexport\s+const\s+[A-Za-z0-9_$]+\s*=\s*createResource\b/))

      if (want && exp !== want) findings.push({
        file: path, line,
        message: `exports ${exp}, and the service for ${name} is ${want}. A Resource exports the service ` +
                 `name its model derives -- camel(plural(${name})), singular for a one-row model whose ` +
                 `@id defaults to a constant -- so the import, the URL and the CLI ` +
                 `command are one spelling. An irregular is resolved by renaming the model, not by a stated model:.`,
      })
      else if (own && lit && SERVICE_NAME.test(lit) && lit !== want) findings.push({
        file: path, line,
        message: `createResource('${lit}') over ${name} -- the service is ${want}, and the Resource registers it.`,
      })
    }
    return { findings }
  },

  'vite-strict-port': ({ root }) => {
    const configs = []
    walk(root, 4, dir => {
      for (const name of readdirSync(dir)) {
        if (/^vite\.config\.[cm]?[jt]s$/.test(name)) configs.push(join(dir, name))
      }
    })
    if (!configs.length) return { skipped: 'no vite config' }
    // The flag lives in what the config returns, which a config delegating to a
    // factory never spells; the text is the grade only for one that will not load.
    let loaded = {}
    const run = spawnSync(process.versions.bun ? process.execPath : 'bun', ['-e', VITE_PORT_SCRIPT], {
      cwd: root, input: JSON.stringify(configs), encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, BUN_BE_BUN: '1' },
    })
    try { if (run.status === 0) loaded = JSON.parse(run.stdout.trim().split('\n').pop()) } catch {}
    const sets = p => loaded[p] ?? /strictPort/.test(readFileSync(p, 'utf8'))
    return { findings: configs.filter(p => !sets(p)).map(p => ({
      file: p,
      message: `no strictPort. Vite hops to the next free port without a word, so this app can end up ` +
               `serving on the port another app's test drive is pointed at — and every assertion passes ` +
               `against the wrong app.`,
    })) }
  },

  'body-tag-in-comment': ({ root }) => {
    const pages = []
    walk(root, 4, dir => {
      for (const name of readdirSync(dir)) {
        if (name === 'index.html') pages.push(join(dir, name))
      }
    })
    if (!pages.length) return { skipped: 'no index.html' }

    const findings = []
    for (const path of pages) {
      const src = readFileSync(path, 'utf8')

      // `</body>` does not match: the injection point is the OPENING tag.
      const first = src.search(/<\s*body/i)
      if (first === -1) continue

      // Inside a comment, and first, means Vite injects into the comment. A file
      // with no real tag at all lands here too, which is the same failure.
      const inComment = [...src.matchAll(/<!--[\s\S]*?-->/g)]
        .some(m => first >= m.index && first < m.index + m[0].length)
      if (!inComment) continue

      findings.push({
        file: path, line: lineOf(src, first),
        message: `the FIRST body tag in this file is inside a comment. Vite injects the built <script> ` +
                 `at the first textual match and does not skip comments — the build succeeds, the file ` +
                 `looks right, and the page loads no JavaScript.`,
      })
    }
    return { findings }
  },

  // The UI realm's only grader short of `vite build`. Lint cannot read a
  // `.mesa` and tsc is told not to, so an unclosed `{#if}` or a RULE 7 watch
  // passed the whole `bun run check` a scaffold's CI runs (`FJS-1228`).
  // A stale read is `mesa-reacts`, so an allowance for one never excuses a file
  // that does not compile (`FJS-D2520`).
  'mesa-compiles': ({ root, shared }) => {
    const verdict = mesaVerdict(root, shared)
    if (verdict.skipped) return { skipped: verdict.skipped }
    const findings = verdict.failed.filter(f => f.errors.length).map(({ file, errors }) => ({
      file,
      message: `does not compile clean — ${errors.length} Mesa error(s), which \`vite build\` stops on:\n` +
               errors.map(e => `    ${e}`).join('\n'),
    }))
    // A directory nothing could grade passed in silence while its neighbours
    // were graded: 104 of ui's files were never compiled.
    for (const { dir, why } of verdict.ungraded)
      findings.push({ file: dir, message: `no .mesa here was graded — ${why}` })
    return { findings }
  },

  'mesa-reacts': ({ root, shared }) => {
    const verdict = mesaVerdict(root, shared)
    if (verdict.skipped) return { skipped: verdict.skipped }
    return { findings: verdict.failed.filter(f => f.reactivity.length).map(({ file, reactivity }) => ({
      file,
      message: `reads reactive state the compiler cannot keep live — ${reactivity.length} reactivity hint(s) or ` +
               `warning(s), which \`bun run dev\` prints and the page renders stale:\n` +
               reactivity.map(e => `    ${e}`).join('\n'),
    })) }
  },

  // Invariant 3's third question, and the one no rule was asking. `app-layout`
  // asks whether the surfaces sit beside `db/`; `surface-config` asks whether
  // each keeps its configuration in `config/`. Neither asks what is INSIDE a
  // surface, so an `api/` with every file at its root — no `src/`, no entry —
  // passed both for as long as `example` was written that way.
  //
  // The shape is the one the root README calls canonical and `fli new` writes:
  // the ENTRY sits at the surface root, because that is the path a runner is
  // pointed at (`bun run api/index.ts`) and it is a deployment fact rather than
  // application code; everything it pulls in sits under `src/`. `web/` makes
  // the same split with `index.html`.
  //
  // What the split buys is not tidiness. An entry that STARTS the app and a
  // module that ASSEMBLES it are two files, so the assembling one can be
  // imported without binding a port — which is what `junction app --app`
  // and `junction jobs --app` need, and what an `import.meta.main` guard is
  // standing in for wherever the two are one file.
  //
  // Two findings and not three. A surface with `src/` whose entry is INSIDE it
  // is not reported: `web/`, `widgets/` and `site/` are entered through
  // `index.html` and have no root script at all, so "no entry beside src/"
  // cannot be told from the normal case for three of the five surfaces, and a
  // rule that fires on the normal case is a rule people turn off.
  //
  // Judged per surface; a surface with nothing in it is skipped rather than
  // scolded, for `surface-config`'s reason. Configuration filenames are
  // excluded because that rule already owns them, and two rules pointing at one
  // file teaches the reader to skip both.
  'surface-src': ({ root }) => {
    if (!isAppRoot(root)) return { skipped: 'not an app root' }

    const SCRIPT = new Set(['.ts', '.js', '.mjs', '.mts', '.cjs', '.cts'])
    // `index`, whatever the extension. Named rather than derived from a
    // manifest: a surface may be started by a runner this cannot see, and the
    // question here is where the file sits, not whether something runs it.
    const isEntry = f => basename(f, extname(f)) === 'index'
    // surface-config's own list, restated only to be EXCLUDED.
    const CONFIG  = /^(junction|sierra|vite|jetty|desktop)\.config\.[cm]?[jt]s$/
    // Directories a loader reads by NAME from `app.root` (`FJS-D1080`). Named and
    // not every directory: a surface root legitimately holds `deploy/`, `public/`,
    // `shell/`, so only a directory a loader owns is known to be source.
    const LOADED_DIRS = ['services', 'jobs', 'notifications']

    const findings = []
    let looked = 0

    for (const surface of SURFACES) {
      const dir = join(root, surface)
      if (!existsSync(dir)) continue

      const rootScripts = readdirSync(dir).filter(f =>
        SCRIPT.has(extname(f)) && !CONFIG.test(f) && statSync(join(dir, f)).isFile())
      const strayDirs = LOADED_DIRS.filter(d => existsSync(join(dir, d)) && statSync(join(dir, d)).isDirectory())
      const hasSrc = existsSync(join(dir, 'src'))
      // A directory somebody made is not a surface yet.
      if (!hasSrc && !rootScripts.length && !strayDirs.length) continue
      looked++

      // The whole surface is flat. The sharper of the two: nothing in it sits
      // where a generator, a doc or a drive resolves a path to.
      if (!hasSrc) {
        const named = [...rootScripts, ...strayDirs.map(d => `${d}/`)]
        const shown = named.slice(0, 3).join(', ') + (named.length > 3 ? ', …' : '')
        findings.push({
          file: dir,
          message: `${surface}/ has no src/ — its source is at the surface root (${shown}). The ` +
                   `layout is ${surface}/index.ts beside ${surface}/config/ and ${surface}/src/, ` +
                   `which is what fli new writes and what every generator resolves against, so a ` +
                   `scaffolded file lands in a directory this surface does not have. The entry is ` +
                   `the one script that belongs at the root: it starts the app, and the module it ` +
                   `imports assembles one without starting it.`,
        })
        continue
      }

      for (const f of rootScripts.filter(f => !isEntry(f))) findings.push({
        file: join(dir, f),
        message: `${surface}/${f} sits at the surface root beside ${surface}/src/. Only the entry ` +
                 `belongs there — the file a runner is pointed at, which starts the app and ` +
                 `assembles nothing. Everything it imports lives under src/.`,
      })

      for (const d of strayDirs) findings.push({
        file: join(dir, d),
        message: `${surface}/${d}/ sits at the surface root beside ${surface}/src/. A loader reads ` +
                 `${d}/ from the directory the app is created in, which is src/ — so it belongs ` +
                 `at ${surface}/src/${d}/, where the app that declares it keeps it.`,
      })
    }

    if (!looked) return { skipped: 'no surface with source in it' }
    return { findings }
  },

  // Invariant 19, for the surface next door. A widget's name is a component
  // name AND the custom element a stranger's page writes, so `booking.mesa`
  // reaches HTML as `<booking>` — not a legal custom element name, which means
  // the widget never upgrades and the host page shows nothing.
  //
  // The second half is the silent one: discovery is per directory, so a folder
  // in `src/embeds/` with no `index.mesa` is simply not a widget. That is
  // correct for a widget's own parts and wrong for a widget somebody is midway
  // through writing, and neither says anything at build time.
  'widget-entry-name': ({ root }) => {
    // The surface root, or the surface itself — `fli check` is run from an app
    // root and from inside a sub-project alike.
    const dir = [join(root, 'widgets', 'src', 'embeds'), join(root, 'src', 'embeds')]
      .find(d => existsSync(d) && statSync(d).isDirectory())
    if (!dir) return { skipped: 'no widgets/src/embeds/' }

    const findings = []
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.') || name.startsWith('_')) continue
      const full = join(dir, name)
      const isDir = statSync(full).isDirectory()
      const base  = isDir ? name : basename(name, extname(name))

      if (isDir) {
        const index = ['index.mesa', 'index.js'].some(f => existsSync(join(full, f)))
        if (!index) {
          // Not an error — this is exactly where a widget's shared parts live —
          // but it is built as nothing, and saying so beats an empty dist.
          const parts = readdirSync(full).filter(f => extname(f) === '.mesa')
          if (parts.length) findings.push({
            file: full,
            message: `no index.mesa, so nothing here is built — the ${parts.length} component(s) inside ` +
                     `are treated as another widget's parts. A widget with parts is a directory whose ` +
                     `index.mesa IS the widget.`,
          })
          continue
        }
      } else if (extname(name) !== '.mesa' && extname(name) !== '.js') {
        findings.push({
          file: full,
          message: `not a widget and not built. src/embeds/ holds one component per embeddable script — ` +
                   `a .mesa file, or a directory holding index.mesa. Stylesheets and helpers belong ` +
                   `beside the widget that imports them.`,
        })
        continue
      }

      if (!/^[A-Z][A-Za-z0-9]*$/.test(base)) findings.push({
        file: full,
        message: `"${base}" is not a widget name. PascalCase, singular — it is also the ` +
                 `custom element a host page writes, and a name with no word boundary reaches HTML as a ` +
                 `tag with no dash, which no browser will upgrade.`,
      })
    }
    return { findings }
  },

  // Invariant 2 again, for the same miss one realm over. `resource-file-name`
  // judges the FILE; this judges the NAME passed to createResource, which is
  // what actually resolves — so `ProductVariant.mesa` calling
  // `createResource('product-variants')` passes that rule and still degrades.
  //
  // A miss is silent by design: `modelNameFor` warns into a browser console and
  // falls back to a bare `make()`, so validation, labels, field rules, the
  // generated form and every constraint stop being schema-derived with the
  // screen still rendering.
  //
  // Reported only where a model plausibly EXISTS under the name — a resource
  // over no model is a whole kind of resource (`createResource('hub')`), and a
  // rule that scolded those would be answered by turning it off.
  'resource-model-miss': ({ root }) => {
    const schema = schemaFile(root)
    if (!schema) return { skipped: 'no db/schema.lite' }
    const files = sources(root, ['.mesa', ...SCRIPT_EXT], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const { resolves, modelNamed } = modelResolver(schema, root)
    const findings = []

    for (const path of files) {
      const code = readCode(path)
      for (const m of code.matchAll(/\bcreateResource\s*\(\s*(['"`])([A-Za-z0-9_-]+)\1/g)) {
        const service = m[2]
        // The whole call, so a `model:` stated in the options is seen.
        const call = spanFrom(code, code.indexOf('(', m.index))
        if (/\bmodel\s*:\s*['"`]/.test(call)) continue
        if (resolves(service)) continue

        const meant = modelNamed(modelName(service))
        if (!meant) continue

        // Two shapes: an options object to add the key to, or no second
        // argument at all, where the whole option goes in before the `)`.
        const paren = code.indexOf('(', m.index)
        const close = closingParen(code, paren)
        const brace = code.indexOf('{', m.index + m[0].length)
        const edit  = close === -1 ? null
          : (brace !== -1 && brace < close)
            ? optionsInsert(code, brace, `model: '${meant}'`)
            : { start: close, end: close, was: '', replacement: `, { model: '${meant}' }` }

        findings.push({
          file: path, line: lineOf(code, m.index),
          ...(edit ? { edit } : {}),
          message: `createResource('${service}') resolves to no model, and ${meant} is the one it means. ` +
                   `The miss warns into the browser console and falls back to a bare make(), so the form ` +
                   `is generated from nothing: no validation, no labels, no field rules, and a screen that ` +
                   `still renders. Say it — createResource('${service}', { model: '${meant}' }).`,
        })
      }
    }
    return { findings }
  },

  // A service holding the MODULE client has no principal. Per-request scoping
  // puts the caller's client on `$.db`, resolved off the call in progress —
  // and the module one is the root: `auth()` is null, so every row
  // policy compares against nothing and matches nothing, and a write belongs to
  // nobody in the audit trail. A read answers an empty list with a 200.
  //
  // `db.asSystem()` and `db.$setAuth(…)` are deliberate and do not match: the
  // pattern is the module binding followed by an ACCESSOR, which is the shape
  // that means *I forgot which client I am holding*.

  // ── A row a screen keeps ────────────────────────────────────────────────────
  //
  // `service.get(id)` answers a plain object. It is the raw proxy by design —
  // the same escape hatch `service.find()` is — and nothing can reach a plain
  // object: not a WS push, not a write from another tab, not a job. So a screen
  // that assigns one to state it KEEPS is stale from the moment somebody else
  // writes that row, and it looks right the whole time, because the screen
  // usually re-reads after its own actions and never after anyone else's.
  //
  // Every detail screen in this repo was that, and none of them looked broken
  // (`FJS-518`). `resource.record(id)` is a view of the row's node — same path
  // a list takes, filtered to one — so a push moves the screen (`FJS-D138`).
  //
  // **Bare assignment only, and that is the whole of the heuristic.** `order =
  // await …` in a Mesa script is an outer `let`: state the component keeps.
  // `const row = await …` is a local, which is a genuinely one-shot read — a
  // label, a check, something handed straight to another call — and flagging
  // those would be answered by turning the rule off.
  //
  // `X.service.get(…)` is the whole test for *is this a resource*: `.service`
  // exists on nothing else, and every resource has `record()`. No binding to
  // trace, so a resource imported from `src/resources/` is judged the same as
  // one made in the file.
  //
  // A WARNING, and it fails open. A screen may legitimately keep a row nothing
  // will ever write again — an archived order, a row read to seed a form that
  // then owns it — and a rule that cannot tell those apart must not be the
  // thing that fails a build. No `--fix` either: the change is a subscribe, a
  // release and a lifetime, and a half-applied one is a green check over a leak.
  // A `@money` column holds MINOR units, so printing it is a price a hundred
  // times too big — and there is no error, no warning and no wrong-looking
  // output, which is what `FJS-D242` was ruled about. The authority is the
  // SCHEMA: the app declared the column, so *this number is cents* is a fact in
  // the tree rather than a claim a paragraph makes.
  //
  // It has been written wrong at every tier. Five copies of `£${n.toFixed(2)}`
  // across this repo's own example app; the kit's own `<Cell>` handed the stored
  // integer to `formatMoney`, which takes MAJOR units (`FJS-1051`); and the
  // generated list page before it printed the raw integer.
  'money-rendered-raw': ({ root }) => {
    // ── which column names ARE money, and which are ambiguous ───────────────
    //
    // A `.mesa` says `{order.total}` and nothing in it says what `order` holds,
    // so this is name-based and has to be narrowed by the schema rather than by
    // a guess: a name declared `@money` on one model and as a plain column on
    // another cannot be judged from the interpolation, and is DROPPED. Being
    // silent about an ambiguous name is the cost; reporting one is advice that
    // is wrong, which is worse than none.
    const money  = new Set()
    const plain  = new Set()
    let declared = 0

    // The app's whole seed — `schema.lite` and the siblings an `import` in it
    // reaches, which is the layout `fli auth:install` writes.
    for (const file of sources(root, ['.lite'], 'db')) {
      // A `view` column carries no attributes at all — a projection is a SELECT
      // and there is nowhere on it to write `@money` — so its plainness is not
      // evidence of anything, and counting it drops the name for every model
      // that DID declare it. `revenueByStatus.total` is that exact case here:
      // it sums a `@money` column and is therefore cents, declared `Int`
      // because a view has no other spelling.
      let inView = false
      let depth  = 0
      for (const raw of readCode(file).split('\n')) {
        const line = raw.replace(/\/\/.*$/, '')
        if (/^\s*view\s+[A-Za-z_$][\w$]*/.test(line)) { inView = true; depth = 0 }
        depth += (line.match(/\{/g) || []).length - (line.match(/\}/g) || []).length
        const col = line.match(/^\s*([A-Za-z_$][\w$]*)\s+[A-Za-z]/)?.[1]
        if (col) {
          if (/@money\b/.test(line)) { money.add(col); declared++ }
          else if (!inView) plain.add(col)
        }
        if (inView && depth <= 0 && /\}/.test(line)) inView = false
      }
    }
    if (!declared) return { skipped: 'no @money column in this seed' }

    for (const name of plain) money.delete(name)
    if (!money.size) return { skipped: 'every @money column shares its name with a plain one' }

    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const findings = []
    const cols = [...money].join('|')
    // A WHOLE interpolation that is just `thing.col` — so `{money(o.total)}` and
    // `{fromMinor(o.total, c)}` do not match, which is the point: what is being
    // reported is the absence of anything between the column and the screen.
    const bare = new RegExp(`\\{\\s*([A-Za-z_$][\\w$]*)\\.(${cols})\\s*\\}`, 'g')
    // `thing.col.toCurrency(` / `thing.col?.toCurrency(` — sugar's MAJOR-unit
    // formatter handed a MINOR-unit column (`FJS-D1515`). Unlike the bare case it
    // is wrong in an attribute too: nothing downstream divides it back.
    const major = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\.(${cols})\\s*\\??\\.toCurrency\\s*\\(`, 'g')

    for (const path of files) {
      const lines = readCode(path).split('\n')
      for (let i = 0; i < lines.length; i++) {
        for (const m of lines[i].matchAll(major)) {
          findings.push({
            file: path, line: i + 1,
            message: `\`${m[1]}.${m[2]}\` is a \`@money\` column and \`.toCurrency()\` formats MAJOR units, ` +
                     `so the screen shows a number a hundred times too big (a hundred times too small for ` +
                     `a yen amount). The column stores MINOR units: use \`.toMoney(code)\`, which reads ` +
                     `minor units, or \`<Cell value={${m[1]}.${m[2]}} column={c} />\` (\`FJS-D1515\`). ` +
                     `\`.toCurrency()\` on a value already in major units is a fair exception; baseline ` +
                     `it with a reason.`,
          })
        }
        for (const m of lines[i].matchAll(bare)) {
          // TEXT position only. An ATTRIBUTE — `value={row.total}` — is handing
          // the raw column to something whose job is to render it, which is
          // exactly what `<Cell value={row.total} column={c} />` is, and
          // flagging that would report the fix as the bug.
          if (lines[i][m.index - 1] === '=') continue
          findings.push({
            file: path, line: i + 1,
            message: `\`${m[1]}.${m[2]}\` is a \`@money\` column and this prints it. The column stores ` +
                     `MINOR units, so the screen shows a number a hundred times too big — or a yen amount ` +
                     `a hundred times too small, since the scale is the CURRENCY's and not a constant. ` +
                     `Nothing refuses it and nothing looks wrong, which is the only way a number goes ` +
                     `wrong quietly (\`FJS-D242\`). ` +
                     `Render it with \`<Cell value={${m[1]}.${m[2]}} column={c} />\` where the column entry ` +
                     `comes from \`resource.columns()\`, which reads the declaration; or, outside a table, ` +
                     `with \`formatMoney(fromMinor(v, code), code)\` from \`@frontierjs/toolbelt/units\` — ` +
                     `never a hand-rolled division, which is right for the dollar and wrong for the yen. ` +
                     `An integer somebody genuinely wants raw is a fair exception; baseline it with a reason.`,
          })
        }
      }
    }

    return { findings }
  },

  'table-column-key': ({ root }) => {
    // A column identifies a FIELD, and `name` is what the field is called
    // everywhere else it is named — `resource.columns()` emits it, `<FilterBar>`
    // reads it off the same list, the schema declares it. `<Table>` alone said
    // `key`, so every caller carried a `.map` to translate between two spellings
    // of one thing and the translation had no owner (`FJS-1081`).
    //
    // It is an ERROR rather than a warning because of what a miss looks like:
    // `col.name` is `undefined`, the header still renders its label, the rows
    // still render, and only the sort is dead — `aria-sort` stuck at `none` and
    // a header that never reverses. Nothing throws and nothing looks wrong,
    // which is the failure class the rule exists for.
    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    // Only a file that actually renders one. `key:` is an ordinary property
    // name — a keyed `{#each}`, a KeyboardEvent, a lookup table — so judging a
    // file that never imports the component is advice that is wrong.
    const users = files.filter(p => /display\/Table\.mesa/.test(readCode(p)))
    if (!users.length) return { skipped: 'no screen renders a <Table>' }

    // The column shape, and only it: a `key` whose sibling is a `label`. The
    // word boundary is load-bearing — `providerKey:` and `sshKey:` are
    // ordinary object keys in this repo's own screens.
    const DECLARED = /\bkey(\s*:\s*['"][A-Za-z_$][\w$]*['"]\s*,\s*label\s*:)/g
    // The translation itself, which is the thing the rename exists to delete.
    const MAPPED   = /\bkey\s*:\s*([A-Za-z_$][\w$]*)\.name\b/g

    const findings = []
    for (const path of users) {
      const code  = readCode(path)
      const spans = tableColumnSpans(code)
      const inColumns = i => spans.some(([a, b]) => i >= a && i < b)

      for (const m of code.matchAll(DECLARED)) {
        if (!inColumns(m.index)) continue
        findings.push({
          file: path, line: lineOf(code, m.index),
          // A whole fix: the property is renamed and nothing else moves, which
          // is what `--fix` may touch.
          edit: { start: m.index, end: m.index + 3, was: 'key', replacement: 'name' },
          message: 'a `<Table>` column names its field `name`, not `key` — the spelling the schema, ' +
                   '`resource.columns()` and `<FilterBar>` all already use. With `key` the component ' +
                   'reads `undefined`: the header still draws its label and the rows still render, and ' +
                   'only the sort is dead — `aria-sort` stuck at `none` and a header that never ' +
                   'reverses. Nothing throws (`FJS-1081`).',
        })
      }

      for (const m of code.matchAll(MAPPED)) {
        if (!inColumns(m.index)) continue
        findings.push({
          file: path, line: lineOf(code, m.index),
          // Deliberately no `edit`: collapsing `cols.map(c => ({…}))` to a
          // spread is a change to the expression around this, and a partial fix
          // here would leave a map that no longer maps anything.
          message: `\`${m[1]}.name\` is being copied onto \`key\` — \`<Table>\` reads \`name\` directly ` +
                   'now, so the whole `.map` is `...cols`. A column carries its alignment and its ' +
                   'display beside its name, and a map that lists three properties drops the rest ' +
                   'silently (`FJS-1081`).',
        })
      }
    }

    return { findings }
  },

  'page-path-retired': ({ root }) => {
    // `page.path` was `pathname + search` — a value `window.location` has no
    // word for, wearing a name that reads like `pathname`. It is retired in
    // favour of the browser's own two, and this is the rule that makes the
    // retirement safe to have made: the field is simply absent now, so a page
    // still reading it gets `undefined` and `goto(undefined, q)` navigates
    // somewhere wrong rather than throwing. Nothing in the build objects and
    // nothing on the screen says why (`FJS-1083`).
    //
    // `to.path` is the same field on the navigation context and is retired with
    // it, which is where the live defect was: an exact `publicRoutes` rule was
    // compared against a path that carried the query, so `/login/` stopped
    // matching `/login/?returnTo=…`.
    const files = sources(root, ['.mesa', ...SCRIPT_EXT], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    // A member access on `page` or on a navigation target, and nothing else:
    // `node.path`, `route.path` and `join(a.path)` are all ordinary and common.
    const RETIRED = /\b(page|to|from)\.path\b(?!name)/g

    const findings = []
    for (const path of files) {
      const code = readCode(path)
      for (const m of code.matchAll(RETIRED)) {
        const whole = m[1] === 'page'
        findings.push({
          file: path, line: lineOf(code, m.index),
          // No `edit`: which of the two replacements is right depends on what
          // the caller wanted, and that is the whole reason the field was split.
          // `goto(page.path.split('?')[0], q)` wants `pathname`; an OAuth
          // `returnTo` wants both halves. A fix that guessed would be a green
          // check over a wrong navigation.
          message: `\`${m[1]}.path\` is retired — the router speaks \`pathname\` (the path with no ` +
                   'query) and `search` (the raw query string, leading `?`), which are ' +
                   '`window.location`\'s own words. It reads `undefined` now, so a `goto` built on it ' +
                   'navigates somewhere wrong rather than throwing. Want the path alone? ' +
                   `\`${m[1]}.pathname\`. Want what the address bar shows` +
                   (whole ? ' — an OAuth `returnTo`, a saved return path' : '') +
                   `? \`${m[1]}.pathname + ${m[1]}.search\` (\`FJS-1083\`).`,
        })
      }
    }

    return { findings }
  },

  'detail-read-dead': ({ root }) => {
    const files = sources(root, ['.mesa', ...SCRIPT_EXT], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const findings = []
    let looked = 0

    for (const path of files) {
      const lines = readCode(path).split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const at   = line.indexOf('.service.get(')
        if (at < 0) continue
        looked++

        // What is being read, and what it is being kept in. The resource name
        // is the identifier immediately left of `.service`.
        const left = line.slice(0, at)
        const res  = left.match(/([A-Za-z_$][\w$]*)$/)?.[1]
        if (!res) continue

        // `NAME =` and nothing else before it. A declaration keyword means a
        // local; anything else (a property, an argument, a comparison) is not
        // an assignment to kept state.
        //
        // The assignment is often a line UP — `customer = cond ? await … : null`
        // wraps — so a continuation is followed back. Only one line, and only
        // over an operator that cannot end a statement, because the alternative
        // is pairing an assignment with a call that has nothing to do with it.
        // `NAME = ` at the start of a statement, and nothing that merely looks
        // like one: `==`, `!=`, `<=`, `>=` and `=>` are all rejected by the
        // character on either side of the `=`, and a declaration keyword means
        // a local rather than kept state.
        const named = (text) => {
          const m = text.match(/^\s*([A-Za-z_$][\w$]*)\s*([=!<>+\-*/%&|^]?)=(=?)/)
          if (!m || m[2] || m[3]) return null
          return m[1]
        }

        let kept = /^\s*(?:const|let|var)\b/.test(line) ? null : named(left)
        // A continuation — this line, or the one it hangs off, opens with an
        // operator that cannot begin a statement. Walked back at most three,
        // which covers the wrapped ternary every one of these screens writes
        // (`x = cond ? await …get(id) : null`) and stops well short of pairing
        // an assignment with a call that has nothing to do with it.
        for (let back = i - 1; !kept && back >= 0 && i - back <= 3; back--) {
          const hangs = /^\s*[?:&|+]/.test(lines[back + 1]) || /[=?:,(&|+]\s*$/.test(lines[back])
          if (!hangs) break
          if (/^\s*(?:const|let|var)\b/.test(lines[back])) break
          kept = named(lines[back])
        }
        // The other spelling, and the one a GENERATOR reaches for: the call is
        // a statement and the assignment is inside the callback that resolves
        // it.
        //
        //   orders.service.get(id)
        //     .then(row => { record = row })
        //
        // The walk above cannot see it — it goes backward, looking for the
        // wrapped ternary a person writes, and this assignment is forward. So
        // `fli check` was silent on the shape `fli admin:generate` emits, once
        // per model, which is the worst place for a blind spot: a hand-written
        // screen is one screen and a generated one is every screen.
        //
        // Bounded the same way and for the same reason — three lines, and only
        // while the chain is still open, so an assignment further down the file
        // is not paired with a call it has nothing to do with.
        // Only a `.then` handler receives the row: `.catch` and `.finally`
        // assign the error and a flag, so reading them named `error` as the
        // variable holding the row (`FJS-2741`). A chain on one line is read
        // from the call onward, and each handler runs to the next one.
        const keptIn = (text) => {
          for (const part of text.split(/(?=\.(?:then|catch|finally)\s*\()/)) {
            if (!/^\.then\s*\(/.test(part)) continue
            const inner = part.match(/=>\s*{?\s*([A-Za-z_$][\w$]*)\s*=(?!=)/)
            if (inner) return inner[1]
          }
          return null
        }
        if (!kept) kept = keptIn(line.slice(at))
        for (let fwd = i + 1; !kept && fwd < lines.length && fwd - i <= 3; fwd++) {
          // The line must CONTINUE this call — a leading `.then` and nothing
          // else. Accepting any line holding an arrow was the loose version and
          // it reported `total` for `lines.forEach(x => { total = … })` three
          // lines under an unrelated one-shot read.
          if (!/^\s*\.(?:then|catch|finally)\b/.test(lines[fwd])) break
          kept = keptIn(lines[fwd].trim())
        }

        if (!kept) continue
        const assign = [null, kept]

        findings.push({
          file: path, line: i + 1,
          message: `\`${assign[1]}\` keeps a row that nothing can update. \`service.get()\` is the raw ` +
                   `proxy and answers a plain object, so a write from another tab, a job or a webhook ` +
                   `reaches the store and never this variable — the screen is stale with nothing said. ` +
                   `Watch it instead: \`const row = ${res}.record(id)\`, \`row.subscribe(v => ${assign[1]} = v)\`, ` +
                   `and release it when the screen goes. ` +
                   `**Where this service's \`get()\` answers MORE than the row** — an \`include:\`, a ` +
                   `\`withWidgets()\`, a count assembled per call — declare it: \`${res}.record(id, ` +
                   `{ composed: true })\`. A node holds one shape and a push carries the row alone, so a ` +
                   `plain watch drops the children at the first announcement, silently; declaring it makes ` +
                   `the node the trigger and re-runs this read instead (\`FJS-533\`). ` +
                   `What is left is a read with nothing to subscribe to — a row nothing will write again, ` +
                   `or an answer that is not a row at all — and that is a fair exception. Baseline it ` +
                   `with a reason.`,
        })
      }
    }

    return looked ? { findings } : { skipped: 'no service.get() on a client surface' }
  },

  // `find` answers the list envelope and `invoke` answers what the method
  // returned (`FJS-D76`, `FJS-D937`), so a client reading an answer two ways
  // is guessing at a shape the server already fixed. The guess was harmless
  // while both halves were right; it stops being harmless the day the method
  // changes, because nothing then says which half the screen relied on.
  //
  // Only the two spellings that name ONE value both ways are graded. A bare
  // `x?.data ?? []` is also how a screen guards a call it caught to `null`, and
  // text cannot tell that from a guess.
  'envelope-hedge': ({ root }) => {
    const files = sources(root, ['.mesa', ...SCRIPT_EXT], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const ID     = '[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*'
    const HEDGES = [
      new RegExp(`(?<![\\w$.])(${ID})\\?\\.data\\s*\\?\\?\\s*\\1(?![\\w$.?\\[])`, 'g'),
      new RegExp(`Array\\.isArray\\(\\s*(${ID})\\s*\\)\\s*\\?\\s*\\1\\s*:\\s*\\(?\\s*\\1\\??\\.data\\b`, 'g'),
    ]

    const findings = []
    for (const path of files) {
      const code = readCode(path)
      for (const re of HEDGES) {
        for (const m of code.matchAll(re)) {
          findings.push({
            file: path, line: lineOf(code, m.index),
            message: `\`${m[0]}\` reads one answer as two shapes. \`find\` always answers the list ` +
                     'envelope, so read `.data` (or call `findData()`); `invoke` answers what the method ' +
                     'returned, an array as the array and an object as the object (`FJS-D937`). Pick the ' +
                     'one the server gives: against an array, the `?.data ?? []` half of a hedge is an ' +
                     'empty screen and no error.',
          })
        }
      }
    }

    return { findings }
  },

  // ─── the build-time half, as far as text can reach it ────────────────────────
  //
  // A prerendered page is public: whatever is in it is served to anyone, CDN
  // cached and indexed, and cannot be recalled. Sierra proves each one at BUILD
  // time — reads are tapped around the route's companion and graded against
  // `@@gate`, fail-closed — and no text rule can replace that, because the
  // question is what a `load()` actually read.
  //
  // What text CAN see is whether that proof is switched on, and the rule below
  // is the way it silently is not.

  // The tap needs a Litestone client, which the app hands the build as `db` in
  // its Sierra config. Without one, every route with a companion is refused
  // whatever its `publishes:` says, and the build cannot be made green except
  // by wiring the client or deleting the companion.
  //
  // Only for a surface whose routes actually READ: a site with no companion
  // pulls no data, so there is nothing to observe and no client to want.
  'static-publish-db': ({ root }) => {
    if (!schemaFile(root)) return { skipped: 'no db/schema.lite — no gates to prove' }
    const surfaces = staticSurfaces(root)
    if (!surfaces.length) return { skipped: 'no target: static surface' }

    const findings = []
    for (const s of surfaces) {
      if (/^\s*db\s*:/m.test(s.config)) continue
      const companions = sources(root, ['.js', '.ts'], relative(root, s.routes))
        .filter(f => /\.meta\.[jt]s$/.test(basename(f)))
      if (!companions.length) continue

      findings.push({
        file: s.path,
        message: `target: 'static' with no db:, and ${companions.length} route(s) here load data. The ` +
                 `publish check taps that client to see what a load() read; with none it can observe ` +
                 `nothing, so every route with a companion is refused, and no publishes: declaration ` +
                 `changes that. Point db: at the app's own client (db: '../api/src/core/db.ts').`,
      })
    }
    return { findings }
  },

  // ─── required-system-unfilled ───────────────────────────────────────────
  //
  // `@system` is out of create-mode `required`, so a generated form never asks
  // for the column and a page that sends it anyway is refused by name. A
  // required one with no `@default` therefore has exactly one filler — the
  // application — and where the application never names it, every create is
  // refused at the Data boundary: *apiToken is @system and was not supplied*.
  // Its first sighting was a schema-first build where that model was the root
  // of every other row, so nobody could create anything (`FJS-1825`).
  //
  // Litestone's `advise` carries the schema half under the same id; it cannot
  // read code, so it reports every such column whether or not something fills
  // it. This is the half that can.
  //
  // ── Filled means any of three spellings, in a file that is not a test ──
  //
  // `system: ['col']` on a litestone call, `ctx.system.add('col')` in a hook
  // (junction passes the set on as `system:`), and an `asSystem()` create of
  // the model naming the column. Matched loosely — the column's literal in a
  // file that names `system:` at all — because a list built in a constant is a
  // legal spelling, and this rule misses rather than misfires. A test seeding a
  // row through `asSystem()` is not the application filling it.
  //
  // ── Graded only once a service serves create ──
  //
  // The schema is written first and the service after it (`transition-methods`,
  // `FJS-1778`), so a model with no service, or one whose `methods:` leaves
  // `create` out, has no create for the gap to break yet.
  'required-system-unfilled': ({ root }) => {
    const schema = schemaFile(root)
    if (!schema) return { skipped: 'no db/schema.lite' }

    const columns = requiredSystemColumns(schema)
    if (!columns.length) return { skipped: 'no required @system column without a @default in db/schema.lite' }

    const files = scripts(root, 'api')
    if (!files.length) return { skipped: 'no api/ source — no service serves a create' }

    const code     = files.map(p => readCode(p))
    const served   = servingServices(root, files, code, schema)
    const isTest   = (p) => /(^|[/\\])tests?[/\\]/.test(relative(root, p)) || /\.(test|spec)\.[cm]?[jt]s$/.test(p)
    const app      = code.filter((_, i) => !isTest(files[i]))
    const findings = []

    // junction's bearer fills its `column:` on the caller's create from a
    // `mintOnCreate()` hook (or `mint()`), so neither spelling names `system:`
    // at the install site.
    const mints   = app.some(src => /\.mint(OnCreate)?\s*\(/.test(src))
    const fills = (src, model, field) => {
      if (mints && new RegExp(`\\bcolumn\\s*:\\s*['"\`]${field}['"\`]`).test(src)) return true
      const quoted = new RegExp(`['"\`]${field}['"\`]`)
      if (quoted.test(src) && /\bsystem\s*:|\.system\s*\.\s*add\s*\(/.test(src)) return true
      const accessor = model[0].toLowerCase() + model.slice(1)
      return /\basSystem\s*\(/.test(src) &&
        new RegExp(`\\.${accessor}\\s*\\.\\s*(create|createMany|upsert|upsertMany)\\b`).test(src) &&
        new RegExp(`\\b${field}\\b`).test(src)
    }

    for (const c of columns) {
      const over = (served.get(c.model) ?? []).filter(svc => svc.servesCreate)
      if (!over.length) continue
      if (app.some(src => fills(src, c.model, c.field))) continue
      findings.push({
        file: schema.path, line: c.line,
        message: `${c.model}.${c.field} is required and @system with no @default, ` +
                 `${over.map(svc => basename(svc.path)).join(', ')} serves create, and nothing under api/ ` +
                 `supplies it — no system: ['${c.field}'] on a write, no ctx.system.add('${c.field}') in a ` +
                 `hook, no asSystem() create naming it. So every create is refused at the Data boundary ` +
                 `("${c.field} is @system and was not supplied"), and a page cannot fill it: @system ` +
                 `refuses a caller's payload naming the column. Fill it in a before.create hook ` +
                 `(ctx.data.${c.field} = …; ctx.system.add('${c.field}')), give it a @default, or make it optional.`,
      })
    }

    return { findings }
  },

  'css-token-undefined': ({ root }) => {
    const defined = shippedTokens(root)
    if (!defined.size) return { skipped: 'no dependency ships CSS' }
    // The app's own stylesheets define tokens too: a theme that sets `--brand`
    // once for every component reading it. Counted after the skip, so an app
    // whose dependencies ship no CSS is still skipped rather than graded on its
    // own sheets alone (FJS-1532).
    for (const token of appTokens(root)) defined.add(token)

    const findings = []
    for (const surface of CLIENT_SURFACES) {
      walk(join(root, surface), 6, (dir) => {
        for (const name of safeRead(dir)) {
          if (!name.endsWith('.mesa') && !name.endsWith('.css')) continue
          const file = join(dir, name)
          let text
          try { text = readFileSync(file, 'utf8') } catch { continue }

          // Declared anywhere in this file counts. A Mesa style block is scoped
          // to the file, so file scope is the smallest honest unit — narrower
          // than that reports a knob set in one block and read in the next.
          const local = new Set([...text.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)].map(m => m[1]))

          const seen = new Set()
          for (const m of text.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)\s*\)/g)) {
            const token = m[1]
            if (defined.has(token) || local.has(token) || seen.has(token)) continue
            seen.add(token)
            findings.push({
              file,
              line: lineOf(text, m.index),
              message: `var(${token}) — nothing defines this token, so every declaration reading it is ` +
                       `dropped whole. Name the one you meant, or give it a fallback if it is a knob a ` +
                       `caller may set.`,
            })
          }
        }
      })
    }
    return { findings }
  },

  'css-raw-literal': ({ root }) => {
    if (!shippedTokens(root).size) return { skipped: 'no dependency ships CSS' }

    // A color is never a hairline; 1px is, and 0 is no value. 1rem is 16px.
    const RAW = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(|(?<![\w.-])(?:(?:\d*\.\d+|[2-9]|\d{2,})(?:\.\d+)?(?:px|rem|em)|1(?:rem|em))\b/g
    // A keyword is a color too, and only a value holds one — .blue in a selector is a class.
    const NAMED = new RegExp(`(?<![\\w.#-])(?:${CSS_NAMED_COLORS.join('|')})(?![\\w-])`, 'gi')
    const findings = []
    for (const file of styledMesa(root)) {
      let text
      try { text = readFileSync(file, 'utf8') } catch { continue }
      // A comment that says "the <style> block below" otherwise opens a
      // block there, and every `&#123;` in the markup after it reads as a color.
      const scan = text.replace(/<!--[\s\S]*?-->/g, s => s.replace(/[^\n]/g, ' '))

      for (const block of scan.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
        const start = block.index + block[0].indexOf('>') + 1
        // Blanked rather than cut, so every index still maps to its line.
        const css = block[1]
          .replace(/\/\*[\s\S]*?\*\//g, s => s.replace(/[^\n]/g, ' '))
          // A color that is the data (a levels ramp, a hue swatch) is declared in --data-* (FJS-D1001).
          .replace(/--data-[A-Za-z0-9_-]+\s*:[^;}]*/g, s => s.replace(/[^\n]/g, ' '))
          // A var() fallback names the token first.
          .replace(/var\([^)]*\)/g, s => s.replace(/[^\n]/g, ' '))
          // A condition cannot read var(), so a breakpoint has no token spelling to offer.
          .replace(/@(?:media|container|supports)\b[^{;]*/g, s => s.replace(/[^\n]/g, ' '))
        // Declaring a size token is where a literal belongs; a color in one is graded.
        const tokens = [...css.matchAll(/--[A-Za-z0-9_-]+\s*:[^;}]*/g)].map(t => [t.index, t.index + t[0].length])
        const inToken = (i) => tokens.some(([a, b]) => i >= a && i < b)
        const hits = [...css.matchAll(RAW)].filter(m => !inToken(m.index) || !/^[\d.]/.test(m[0]))
        for (const d of css.matchAll(/:([^;{}]*)/g)) {
          for (const m of d[1].matchAll(NAMED)) hits.push({ 0: m[0], index: d.index + 1 + m.index })
        }
        hits.sort((a, b) => a.index - b.index)
        for (const m of hits) {
          const token = inToken(m.index)
          findings.push({
            file,
            line: lineOf(text, start + m.index),
            message: `${m[0].replace(/\($/, '(…)')} in a <style> — ` + (token
              ? `a raw color in a custom property is themed by nothing. A color that is the data goes in a ` +
                `--data-* property; any other color is a tone and a treatment, or a token from @frontierjs/css.`
              : `a raw color, size or spacing value is the one thing @frontierjs/css rules out, since a theme ` +
                `switch and a density change cannot reach it. Say what the thing is and what is true of it — ` +
                `a tone and a treatment on the element — or read a token with var(--…), or --data-* for a ` +
                `color that is the data.`),
          })
        }
      }
    }
    return { findings }
  },

  // FJS-D2022: a width in a condition cannot read a token, so the scale is the
  // installed package's own table, read rather than copied here.
  'css-width-off-scale': ({ root }) => {
    let doc
    try { doc = JSON.parse(readFileSync(join(root, 'node_modules/@frontierjs/css/vocabulary.json'), 'utf8')) }
    catch { return { skipped: '@frontierjs/css is not installed' } }
    if (!doc.breakpoints || !doc.containerSteps) return { skipped: 'the installed @frontierjs/css names no width scale' }

    const viewport = Object.values(doc.breakpoints)
    const container = Object.values(doc.containerSteps)
    const steps = [...viewport, ...container]
    const scale = `${viewport.join(' · ')}; container ${[...container].sort((a, b) => a - b).join(' · ')}`
    const toPx = (n, unit) => Number(n) * (unit === 'px' ? 1 : 16)
    // `max-width` and `<=` sit one pixel under the step they stop before, and
    // `.99` spells the same twin; so any width up to 1px under a step is on it.
    const onScale = (px) => steps.some(s => px === s || (s - px > 0 && s - px <= 1))

    const LEN = '(\\d*\\.?\\d+)(px|rem|em)'
    const FEATURE = new RegExp(
      `\\(\\s*(?:(?:min|max)-(?:width|inline-size)\\s*:\\s*${LEN}` +
      `|(?:width|inline-size)\\s*(?:>=|<=|>|<)\\s*${LEN}` +
      `|${LEN}\\s*(?:>=|<=|>|<)\\s*(?:width|inline-size)(?:\\s*(?:>=|<=|>|<)\\s*${LEN})?)\\s*\\)`, 'g')

    const findings = []
    for (const surface of CLIENT_SURFACES) {
      walk(join(root, surface), 6, (dir) => {
        for (const name of safeRead(dir)) {
          if (!name.endsWith('.mesa')) continue
          const file = join(dir, name)
          let text
          try { text = readFileSync(file, 'utf8') } catch { continue }
          const scan = text.replace(/<!--[\s\S]*?-->/g, s => s.replace(/[^\n]/g, ' '))

          // A Switcher's `--switch-at` is a width the layout changes at too,
          // inline or in a rule, and it is the same question as a query's.
          for (const s of scan.matchAll(new RegExp(`--switch-at\\s*:\\s*${LEN}`, 'g'))) {
            const px = toPx(s[1], s[2])
            if (onScale(px)) continue
            findings.push({
              file,
              line: lineOf(text, s.index),
              message: `${s[0]} — ${+px.toFixed(2)}px is not on the scale (${scale}). ` +
                       `A companion rule cannot match a width the package and its other apps do not use; take a step.`,
            })
          }

          for (const block of scan.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
            const start = block.index + block[0].indexOf('>') + 1
            const css = block[1].replace(/\/\*[\s\S]*?\*\//g, s => s.replace(/[^\n]/g, ' '))
            for (const cond of css.matchAll(/@(media|container)\b([^{;]*)/g)) {
              for (const f of cond[2].matchAll(FEATURE)) {
                for (let i = 1; i < f.length; i += 2) {
                  if (f[i] === undefined) continue
                  const px = toPx(f[i], f[i + 1])
                  if (onScale(px)) continue
                  const at = start + cond.index + cond[0].indexOf(f[0], cond[1].length + 1)
                  findings.push({
                    file,
                    line: lineOf(text, at),
                    message: `@${cond[1]} ${f[0]} — ${+px.toFixed(2)}px is not on the scale (${scale}). ` +
                             `A layout change at a width the package and its other apps do not use cannot be matched ` +
                             `by a companion rule; take a step, or its one-pixel twin for a max-width.`,
                  })
                }
              }
            }
          }
        }
      })
    }
    return { findings }
  },

  'css-raw-utility': ({ root }) => {
    let doc
    try { doc = JSON.parse(readFileSync(join(root, 'node_modules/@frontierjs/css/vocabulary.json'), 'utf8')) }
    catch { return { skipped: '@frontierjs/css is not installed' } }

    // What the vocabulary names: a term's class, a tone, a treatment, a density.
    const semantic = new Set([
      ...(doc.terms ?? []).map(t => t.class ?? (t.class === undefined ? t.term?.toLowerCase() : null)),
      ...['tone', 'treatment', 'density'].flatMap(axis => doc.notATerm?.[axis] ?? []),
    ].filter(Boolean))

    // A palette-scale or white/black utility on a color property. A layout or
    // type utility (`gap-2`, `text-sm`) is none, and `text-primary` is a name.
    const RAW = /^-?(?:text|bg|border(?:-[trblxy])?|ring|fill|stroke|divide|outline|from|via|to|decoration|accent|caret|shadow|placeholder)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}|white|black)(?:\/\d+)?$/

    let raw = 0, sem = 0
    const perFile = new Map()
    for (const surface of CLIENT_SURFACES) {
      walk(join(root, surface), 6, (dir) => {
        for (const name of safeRead(dir)) {
          if (!name.endsWith('.mesa')) continue
          const file = join(dir, name)
          let text
          try { text = readFileSync(file, 'utf8') } catch { continue }
          for (const attr of text.matchAll(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g)) {
            for (const token of (attr[1] ?? attr[2] ?? attr[3]).split(/[\s'"`]+/)) {
              // `hover:` and `md:` are variants of the utility, not part of its name.
              const bare = token.slice(token.lastIndexOf(':') + 1)
              if (RAW.test(bare)) {
                raw++
                perFile.set(file, (perFile.get(file) ?? 0) + 1)
              } else if (semantic.has(bare)) sem++
            }
          }
        }
      })
    }
    if (raw <= sem) return { findings: [] }

    // A count and a ratio, not a refusal: an app may run UnoCSS beside
    // @frontierjs/css, and the rule cannot tell a stray from the next necessary one.
    const worst = [...perFile].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5)
    return {
      findings: [{
        file: worst[0][0],
        line: 1,
        message: `${raw} raw color utilities against ${sem} semantic classes — a theme switch cannot reach ` +
                 `\`text-gray-500\` or \`bg-red-600\`. Name what the thing is and what is true of it — a tone ` +
                 `(\`danger\`) and a treatment (\`outlined\`) — and let the theme choose the color. Most: ` +
                 `${worst.map(([f, n]) => `${relative(root, f)} (${n})`).join(', ')}.`,
      }],
    }
  },

  'css-class-undefined': ({ root }) => {
    // A class nothing defines is not an error to a browser: `btn sm` draws a
    // plain button and `text-right` leaves a money column on the left, on a page
    // that otherwise looks right (FJS-4940).
    if (!existsSync(join(root, 'node_modules/@frontierjs/css/vocabulary.json'))) return { skipped: '@frontierjs/css is not installed' }
    const engine = utilityEngine(root)
    if (engine) return { skipped: `${engine} makes classes at build time, which no stylesheet here shows` }
    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const known = shippedClasses(root)
    for (const name of appClasses(root)) known.add(name)
    for (const name of selectorNames(root)) known.add(name)
    const scoped = new Map(files.map(file => [file, new Set(styleBlocks(readFileSync(file, 'utf8')).flatMap(classesIn))]))

    const findings = []
    const labels   = new Map()
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      const seen = new Set()
      for (const { name, index } of markupClasses(markupOnly(text))) {
        if (known.has(name) || scoped.get(file).has(name) || seen.has(name)) continue
        seen.add(name)
        const line     = lineOf(text, index)
        const instead  = kitSpelling(name)
        const neighbor = instead ? null : files.find(f => scoped.get(f).has(name))
        if (!instead && !neighbor) {
          if (!labels.has(name)) labels.set(name, { file, line })
          continue
        }
        findings.push({
          file, line,
          message: `class="${name}" draws nothing here — ` + (instead
            ? `no stylesheet defines it. The kit's spelling is ${instead}.`
            : `${relative(root, neighbor)} styles that name, and a component's <style> reaches only its own markup. ` +
              `Move the rule to a stylesheet both load, or use a class @frontierjs/css ships.`),
        })
      }
    }

    // A name that is neither may be a label nobody meant to style, so the rest
    // are one line for the app: listed, because `spread` and `cols-2` hide among them.
    if (labels.size) {
      const [first] = labels.values()
      const names   = [...labels.keys()]
      findings.push({
        ...first,
        message: `${names.length} class name${names.length === 1 ? '' : 's'} nothing defines and no script selects by: ` +
                 `${names.slice(0, 20).join(', ')}${names.length > 20 ? ', …' : ''}. Style each, or delete it.`,
      })
    }
    return { findings }
  },

  'css-class-collision': ({ root }) => {
    let doc
    try { doc = JSON.parse(readFileSync(join(root, 'node_modules/@frontierjs/css/vocabulary.json'), 'utf8')) }
    catch { return { skipped: '@frontierjs/css is not installed' } }

    // class → term. A component's `.item` is scoped by a hash class, which
    // narrows its own rule and leaves the kit's `.item { display: flex }`
    // applying to the same element all the same (FJS-2512).
    const owned = new Map((doc.terms ?? []).filter(t => t.class).map(t => [t.class, t.term]))
    const findings = []
    for (const surface of CLIENT_SURFACES) {
      walk(join(root, surface), 6, (dir) => {
        for (const name of safeRead(dir)) {
          if (!name.endsWith('.mesa')) continue
          const file = join(dir, name)
          let text
          try { text = readFileSync(file, 'utf8') } catch { continue }
          const scan = text.replace(/<!--[\s\S]*?-->/g, s => s.replace(/[^\n]/g, ' '))

          const seen = new Set()
          for (const block of scan.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)) {
            const start = block.index + block[0].indexOf('>') + 1
            const css = block[1].replace(/\/\*[\s\S]*?\*\//g, s => s.replace(/[^\n]/g, ' '))
            // A selector is what precedes a `{`; a declaration value never does.
            for (const rule of css.matchAll(/([^{};]+)\{/g)) {
              if (rule[1].trimStart().startsWith('@')) continue
              // `:global(.item)` reaches the kit's rule on purpose. Its parens
              // are matched balanced: `:global(.a:has(.b))` ends at the second `)`.
              const selector = blankGlobals(rule[1])
              for (const m of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) {
                const term = owned.get(m[1])
                if (!term || seen.has(m[1])) continue
                seen.add(m[1])
                findings.push({
                  file,
                  line: lineOf(text, start + rule.index + m.index),
                  message: `.${m[1]} in a <style> — @frontierjs/css's ${term} owns that class, so this element ` +
                           `takes the kit's rules as well as this one. Rename the component's own class, or use ` +
                           `the ${term} as the kit ships it.`,
                })
              }
            }
          }
        }
      })
    }
    return { findings }
  },

  'kit-prop-unknown': ({ root }) => {
    // A prop the component does not declare is not an error to Mesa: it is the
    // component's `$attributes`, spread onto its root element. So a prop
    // misremembered from a sibling (`<EmptyState sub="…">` after `<StatCard
    // sub>`) renders as `sub="…"` on a div and the sentence never appears.
    // Nothing throws and a drive asserting the title passes (FJS-1648).
    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const findings = []
    let importers = 0
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      if (!text.includes('@frontierjs/ui/')) continue
      importers++
      for (const use of kitUnknownProps(text, dirname(file))) {
        findings.push({
          file, line: lineOf(text, use.index),
          message: `<${use.tag} ${use.name}> — ${use.tag} declares ${use.declared.length ? use.declared.join(', ') : 'no props'}, ` +
                   `and ${use.name} is not an HTML attribute either, so it lands on the root element as ` +
                   `${use.name}="…" and renders nothing. A misremembered prop name; the text of a component ` +
                   `that takes none is its children (FJS-1648).`,
        })
      }
    }
    if (!importers) return { skipped: 'no screen imports a kit component' }
    return { findings }
  },

  // A sentence assembled from pieces can only ever be English: word order, plural
  // categories and agreement differ by language, so `{n} {n === 1 ? 'item' :
  // 'items'}` is three fragments a translator cannot reorder, and it compiles,
  // renders and tests green until a catalog arrives a year of call sites later
  // (FJS-D12 constraint 7, FJS-D254). The authority is the source itself — a `+`
  // beside prose, or a word chosen on a count, is visible in the file before
  // anything is marked.
  //
  // What it grades is only the unambiguous: a `+` chain of two prose pieces, a
  // template literal or a text run picking a word on a COUNT, an `{#if}` around a
  // bare word on a count. One parameter in one sentence is one unit and is left
  // alone, and so is a choice between two whole messages. A word picked on
  // anything but a count (`done ? 'Done' : 'Open'`), and prose split across
  // sibling elements, are ambiguous and are not reported.
  'prose-assembled': ({ root }) => {
    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const WHY = {
      concat:   'joins prose to its parameters with `+`',
      template: 'picks a word on a count inside a template literal',
      plural:   'picks a word on a count beside other text',
      block:    'wraps a word in an {#if} on a count, inside a sentence',
    }
    const findings = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const hit of proseAssembly(text)) {
        if (!WHY[hit.kind]) continue
        findings.push({
          file, line: lineOf(text, hit.offset),
          message: `\`${hit.excerpt}\` ${WHY[hit.kind]}, so the sentence is pieces a translator cannot ` +
                   `reorder and a language with another plural cannot say. Write each sentence whole and ` +
                   `choose between WHOLE sentences — \`{n === 1 ? 'You have 1 order' : \`You have \${n} orders\`}\` — ` +
                   `or make the parameter the only moving part (FJS-D12 constraint 7, FJS-D254).`,
        })
      }
    }
    return { findings }
  },

  'aria-owed': ({ root }) => {
    // `vocabulary.js` writes `<div role="toolbar">` and a screen writes
    // `<div class="toolbar">`: the class takes the kit's rules, the role stays
    // behind, and a strip meant as one tab stop is read as a div. The page
    // renders and a drive asserting its text passes. What a term owes is
    // `@frontierjs/toolbelt/aria` (FJS-D837); a class is read where it is a
    // literal, and one built at runtime is the page audit's to grade.
    let doc
    try { doc = JSON.parse(readFileSync(join(root, 'node_modules/@frontierjs/css/vocabulary.json'), 'utf8')) }
    catch { return { skipped: '@frontierjs/css is not installed' } }
    const files = sources(root, ['.mesa'], ...CLIENT_SURFACES)
    if (!files.length) return { skipped: 'no client surface' }

    const owed = ariaByClass(doc)
    const findings = []
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      for (const f of ariaOwed(markupOnly(text), owed)) {
        findings.push({ file, line: lineOf(text, f.index), message: f.message })
      }
    }
    return { findings }
  },
}

// The CSS named colors; transparent and currentColor are not, since no theme owns them.
const CSS_NAMED_COLORS = (
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown ' +
  'burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan ' +
  'darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid ' +
  'darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet ' +
  'deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ' +
  'ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki ' +
  'lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow ' +
  'lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray ' +
  'lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine ' +
  'mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise ' +
  'mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab ' +
  'orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru ' +
  'pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown ' +
  'seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan ' +
  'teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen'
).split(' ').sort((a, b) => b.length - a.length)

// ─── reading markup ───────────────────────────────────────────────────────────

// A selector with each `:global(…)` blanked to spaces, offsets intact. The
// parens are counted: `[^)]*` ends at the first `)` and leaves the classes
// after a nested `:has(…)` or `:is(…)` to the class scan. Unbalanced blanks to the end.
function blankGlobals(selector) {
  let out = ''
  for (let i = 0; i < selector.length;) {
    if (!selector.startsWith(':global(', i)) { out += selector[i++]; continue }
    let depth = 0
    let j = i + ':global'.length
    for (; j < selector.length; j++) {
      if (selector[j] === '(') depth++
      else if (selector[j] === ')' && --depth === 0) { j++; break }
    }
    out += ' '.repeat(j - i)
    i = j
  }
  return out
}

// The array literals a `<Table>` is handed as `columns` — `columns={X}`, the
// `{columns}` shorthand, or an inline `columns={[…]}` — as [start, end) offsets.
// A `{ key, label }` lookup table beside a Table (a status legend, a filter
// chip list) is not a column list, and renaming its `key` breaks every
// `s.key` that reads it.
function tableColumnSpans(code) {
  const names  = new Set()
  const starts = []
  for (const m of code.matchAll(/<Table\b(?:[^>]|=>)*?(?:\{\s*columns\s*\}|\bcolumns\s*=\s*\{\s*(\[|[A-Za-z_$][\w$]*))/g)) {
    if (m[1] === '[') starts.push(m.index + m[0].length - 1)
    else names.add(m[1] ?? 'columns')
  }
  for (const name of names) {
    const decl = new RegExp(`\\b(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*\\[`, 'g')
    for (const m of code.matchAll(decl)) starts.push(m.index + m[0].length - 1)
  }
  return starts.map(start => [start, closingBracket(code, start)])
}

// The offset just past the `]` matching the `[` at `start`, skipping string
// and template contents. Unbalanced runs to the end of the text.
function closingBracket(code, start) {
  let depth = 0
  let quote = null
  for (let i = start; i < code.length; i++) {
    const c = code[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === quote) quote = null
      continue
    }
    if (c === "'" || c === '"' || c === '`') quote = c
    else if (c === '[') depth++
    else if (c === ']' && --depth === 0) return i + 1
  }
  return code.length
}

// ─── css-class-undefined ───────────────────────────────────────────────────

// What another framework calls a thing this kit has its own word for. Each value
// is prose; the classes inside its `class="…"` are real ones, held to the
// shipped CSS by checks.test.js.
export const KIT_SPELLING = {
  'sm':          'class="dense" for the smaller box and class="text-sm" for the smaller text, or <Button size="sm">',
  'xs':          'class="dense" for the smaller box and class="text-xs" for the smaller text, or <Button size="xs">',
  'lg':          'class="roomy" for the larger box and class="text-lg" for the larger text, or <Button size="lg">',
  'text-left':   'class="align-start"',
  'text-start':  'class="align-start"',
  'text-center': 'class="align-center"',
  'text-right':  'class="align-end"',
  'text-end':    'class="align-end"',
  'text-base':   'class="text-md"',
  'sr-only':     'class="visually-hidden"',
  'truncate':    'class="clamp-1"',
  'hidden':      'the hidden attribute',
  'input':       'class="field"',
  'button':      'class="btn"',
  'list':        'class="rows divided" for records, class="items" for lightweight entries',
  'field-label': 'a <label> inside class="field-group", which the kit already styles',
  'active':      'ARIA state: aria-current, aria-selected or aria-pressed',
  'selected':    'ARIA state: aria-current, aria-selected or aria-pressed',
  'current':     'ARIA state: aria-current',
}

const kitSpelling = name =>
  (Object.hasOwn(KIT_SPELLING, name) ? KIT_SPELLING[name] : null) ??
  (/^text-\dxl$/.test(name) ? 'class="text-xl" at most; louder than that is a heading, an <h1>–<h6> or class="h1"' : null) ??
  (/^(?:card|dialog|drawer|modal)-(?:header|body|footer)$/.test(name) ? `class="surface-${name.split('-')[1]}"` : null)

/** The package that writes utility classes at build time, or null. */
function utilityEngine(root) {
  for (const dir of ['', ...CLIENT_SURFACES]) {
    let pkg
    try { pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) } catch { continue }
    const found = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).find(n => /^(?:@unocss\/|unocss$|@tailwindcss\/|tailwindcss$)/.test(n))
    if (found) return found
  }
  return null
}

/** Every class a stylesheet's selectors name. A declaration's value (`1.5em`, `url(a.png)`) is not one. */
function classesIn(css) {
  const out = []
  for (const rule of css.replace(/\/\*[\s\S]*?\*\//g, ' ').matchAll(/([^{};]+)\{/g))
    for (const m of rule[1].matchAll(/\.([A-Za-z_][\w-]*)/g)) out.push(m[1])
  return out
}

function styleBlocks(text) {
  return [...text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)].map(m => m[1])
}

function shippedClasses(root) {
  const out = new Set()
  eachShippedCss(root, css => { for (const name of classesIn(css)) out.add(name) })
  return out
}

/**
 * The classes an app defines for every screen: its stylesheets, a page's inline
 * `<style>`, and what a component's style reaches through `:global()`. A
 * component's scoped class is its own file's only, so it is not one of these.
 */
function appClasses(root) {
  const out = new Set()
  for (const file of sources(root, ['.css', '.scss', '.html', '.mesa'], ...CLIENT_SURFACES)) {
    const text = readFileSync(file, 'utf8')
    const kind = extname(file)
    if (kind === '.css' || kind === '.scss') for (const name of classesIn(text)) out.add(name)
    else for (const css of styleBlocks(text)) {
      if (kind === '.html' || /:global\s*\{/.test(css)) for (const name of classesIn(css)) out.add(name)
      else for (const m of css.matchAll(/:global\(/g)) {
        for (const c of spanFrom(css, m.index + m[0].length - 1).matchAll(/\.([A-Za-z_][\w-]*)/g)) out.add(c[1])
      }
    }
  }
  return out
}

/**
 * Every class a script or a drive finds an element by. It styles nothing on
 * purpose, so it is not a mistake. A dot is read as a selector where it opens
 * one (after a quote, a space, a combinator), never as `row.name`, and a name
 * followed by `(` is a method call.
 */
function selectorNames(root) {
  const out  = new Set()
  const text = sources(root, new Set([...SCRIPT_EXT, '.mesa']), ...SURFACES, 'test', 'tests', 'scripts', 'shared')
  for (const file of text) {
    const code = readFileSync(file, 'utf8').replace(/<style\b[\s\S]*?<\/style>/g, ' ')
    for (const m of code.matchAll(/(?:['"`][a-z][\w-]*|['"`\s>+~,(])((?:\.[A-Za-z_][\w-]*)+)(?![\w(-])/g))
      for (const name of m[1].slice(1).split('.')) out.add(name)
    for (const m of code.matchAll(/(?:classList\.contains|getElementsByClassName)\(\s*['"`]([\w -]+)['"`]/g))
      for (const name of m[1].split(' ')) out.add(name)
  }
  return out
}

/**
 * Every class the markup writes as text, as `{ name, index }`: the words of a
 * quoted `class` and each `class:name`. A word touching a `{…}` is half a name,
 * and what an expression answers is decided at runtime; both are left alone.
 */
function markupClasses(markup) {
  const out = []
  for (const open of markup.matchAll(/<([A-Za-z][\w.-]*)(?=[\s/>])/g)) {
    for (const { name, index, literal } of readAttributes(markup, open.index + open[0].length).attrs) {
      if (name.startsWith('class:')) out.push({ name: name.slice(6), index })
      if (name !== 'class' || typeof literal !== 'string') continue
      for (const word of literal.replace(/\{[^}]*(?:\}|$)/g, '\0').split(/\s+/))
        if (/^[A-Za-z_][\w-]*$/.test(word)) out.push({ name: word, index })
    }
  }
  return out
}

// ─── kit-prop-unknown ──────────────────────────────────────────────────────

// Names HTML itself gives an element, so a component that spreads `$attributes`
// is rightly handed them. Lowercase only: a camelCase name is a prop's spelling.
const HTML_ATTRS = new Set((
  'accept action allow alt async autocapitalize autocomplete autofocus autoplay capture checked cite class cols colspan ' +
  'content contenteditable controls coords crossorigin datetime decoding default defer dir dirname disabled download ' +
  'draggable enctype enterkeyhint for form formaction formenctype formmethod formnovalidate formtarget headers height ' +
  'hidden high href hreflang id inert inputmode integrity is itemid itemprop itemref itemscope itemtype kind label lang ' +
  'list loading loop low max maxlength media method min minlength multiple muted name nonce novalidate open optimum ' +
  'pattern ping placeholder playsinline popover poster preload readonly referrerpolicy rel required reversed role rows ' +
  'rowspan sandbox scope selected shape size sizes slot span spellcheck src srcdoc srclang srcset start step style ' +
  'tabindex target title translate type usemap value width wrap key part exportparts'
).split(' '))

/** The text with comments, `<script>` and `<style>` blanked to spaces, offsets intact. */
function markupOnly(text) {
  const blank = s => s.replace(/[^\n]/g, ' ')
  return text.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/g, blank)
}

/** Where `@frontierjs/ui` is installed as seen from `dir`, or null. */
function installedKit(dir) {
  for (let here = dir; ; here = dirname(here)) {
    const kit = join(here, 'node_modules', '@frontierjs', 'ui')
    if (existsSync(join(kit, 'package.json'))) return kit
    if (dirname(here) === here) return null
  }
}

/**
 * Every attribute written on a kit component that the component does not
 * declare and HTML does not name, as `{ tag, name, index, declared }`.
 * Judged only where the component's `export let` list is readable: one that
 * reads `$$props` consumes undeclared names itself, and a file that is not
 * found is not a component this rule can speak for.
 */
function kitUnknownProps(text, dir) {
  const imports = new Map()
  for (const m of text.matchAll(/\bimport\s+([A-Z]\w*)\s+from\s+['"]@frontierjs\/ui\/(components\/[^'"]+?)(\.mesa)?['"]/g)) {
    imports.set(m[1], m[2])
  }
  if (!imports.size) return []
  const kit = installedKit(dir)
  if (!kit) return []

  const declaredBy = new Map()
  for (const [tag, rel] of imports) {
    const file = join(kit, `${rel}.mesa`)
    if (!existsSync(file)) continue
    const code = readCode(file)
    if (/\$\$props\b/.test(code)) continue
    declaredBy.set(tag, [...code.matchAll(/\bexport\s+(?:let|var)\s+([A-Za-z_$][\w$]*)/g)].map(m => m[1]))
  }

  const markup = markupOnly(text)
  const found = []
  for (const open of markup.matchAll(/<([A-Z]\w*)(?=[\s/>])/g)) {
    const declared = declaredBy.get(open[1])
    if (!declared) continue
    for (const { name, index } of readAttributes(markup, open.index + open[0].length).attrs) {
      // Only a plain lowercase word: `data-*`, `aria-*`, `bind:`, `on:` and
      // `onclick` are the transport's, and a camelCase name is a prop's.
      if (!/^[a-z]+$/.test(name) || name.startsWith('on')) continue
      if (declared.includes(name) || HTML_ATTRS.has(name)) continue
      found.push({ tag: open[1], name, index, declared })
    }
  }
  return found
}

/**
 * The attributes of the tag whose name ends at `i`, each `{ name, index,
 * literal }` — `literal` is a quoted value's text, `null` for a bare attribute,
 * and `undefined` where the value is an expression. A `{...rest}` sets `spread`
 * and names nothing, since what it carries is decided at runtime.
 */
function readAttributes(markup, i) {
  const attrs = []
  let spread = false
  while (i < markup.length) {
    while (/\s/.test(markup[i] ?? '')) i++
    const c = markup[i]
    if (c === undefined || c === '>' || (c === '/' && markup[i + 1] === '>')) break
    if (c === '{') {
      if (markup.startsWith('{...', i)) spread = true
      i = skipBraces(markup, i)
      continue
    }
    const start = i
    while (i < markup.length && !/[\s=/>{]/.test(markup[i])) i++
    const name = markup.slice(start, i)
    if (!name) { i++; continue }
    while (/\s/.test(markup[i] ?? '')) i++
    let literal = null
    if (markup[i] === '=') {
      i++
      while (/\s/.test(markup[i] ?? '')) i++
      const q = markup[i]
      if (q === '"' || q === "'") {
        const close = markup.indexOf(q, i + 1)
        literal = markup.slice(i + 1, close === -1 ? markup.length : close)
        i = close === -1 ? markup.length : close + 1
      } else if (q === '{') {
        literal = undefined
        i = skipBraces(markup, i)
      } else {
        const from = i
        while (i < markup.length && !/[\s>]/.test(markup[i])) i++
        literal = markup.slice(from, i)
      }
    }
    attrs.push({ name, index: start, literal })
  }
  return { attrs, spread, end: i }
}

/**
 * The aria kit keyed by the class a screen writes: a term's own row under the
 * class the vocabulary gives it, each part under the anatomy class that names
 * it. A term the installed vocabulary does not hold is left out with its parts,
 * so the rule grades only what the app's css can style.
 */
function ariaByClass(doc) {
  const classOf = new Map((doc.terms ?? []).filter(t => t.class).map(t => [t.term, t.class]))
  const out = new Map()
  for (const [term, entry] of Object.entries(ARIA)) {
    const cls = classOf.get(term)
    if (!cls) continue
    if (entry.role || entry.requires) out.set(cls, { term, part: null, role: entry.role ?? null, requires: entry.requires ?? [] })
    for (const [part, sub] of Object.entries(entry.parts ?? {})) {
      if (!sub.role && !sub.requires) continue
      out.set(part, { term, part, role: sub.role ?? null, requires: sub.requires ?? [] })
    }
  }
  return out
}

/**
 * Every element whose literal `class` names a kit row and whose attributes do
 * not satisfy it, as `{ index, message }`. A role written as an expression is
 * taken as the kit's; a `{...rest}` on the element is left alone, since the
 * spread may carry what the row asks for.
 */
function ariaOwed(markup, owed) {
  const found = []
  for (const open of markup.matchAll(/<([a-z][\w-]*)(?=[\s/>])/g)) {
    const { attrs, spread } = readAttributes(markup, open.index + open[0].length)
    if (spread) continue
    const cls = attrs.find(a => a.name === 'class')
    if (!cls || typeof cls.literal !== 'string') continue
    const has = name => attrs.some(a => a.name === name)
    for (const token of cls.literal.split(/\s+/)) {
      const row = token.includes('{') ? null : owed.get(token)
      if (!row) continue
      const who  = row.part ? `${row.term}'s .${row.part}` : `a ${row.term}`
      const self = `<${open[1]} class="${token}">`
      if (row.role) {
        const role = attrs.find(a => a.name === 'role')
        if (!role) {
          found.push({ index: open.index, message: `${self} — ${who} is role="${row.role}" (@frontierjs/toolbelt/aria) and this element writes none. ` +
                                                   `Write the role and own what it promises, or use a class the kit does not read as one.` })
        } else if (typeof role.literal === 'string' && role.literal !== row.role) {
          found.push({ index: role.index, message: `${self} — ${who} is role="${row.role}" (@frontierjs/toolbelt/aria) and this element writes role="${role.literal}".` })
        }
      }
      for (const rel of row.requires) {
        if (RELATIONSHIPS[rel].some(has)) continue
        const want = rel === 'label' ? `an accessible name (${RELATIONSHIPS[rel].join(' or ')})` : RELATIONSHIPS[rel].join(' or ')
        found.push({ index: open.index, message: `${self} — ${who} owes ${want} (@frontierjs/toolbelt/aria) and this element carries none.` })
      }
    }
  }
  return found
}

/** The index just past the `}` closing the `{` at `i`; strings and templates are skipped whole. */
function skipBraces(text, i) {
  let depth = 0
  for (; i < text.length; i++) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < text.length && text[i] !== c; i++) if (text[i] === '\\') i++
    } else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return text.length
}

/**
 * The edit that adds one entry to an options object literal, written the way
 * the object already is.
 *
 * Three shapes and they are the three an app writes: `{}` takes the entry and
 * no comma, `{ a: 1 }` takes it first with one, and an object opened on its own
 * line takes a line of its own indented like its neighbor. The alternative —
 * one canonical form — reformats somebody's file to fix a missing key, which is
 * how a `--fix` gets a reputation.
 */
function optionsInsert(text, brace, entry) {
  const after = text.slice(brace + 1)
  const empty = /^\s*\}/.test(after)
  const block = /^[ \t]*\r?\n/.test(after)

  let replacement
  if (empty)      replacement = `{ ${entry} `
  else if (block) {
    const indent = after.match(/\r?\n([ \t]*)\S/)?.[1] ?? '  '
    replacement  = `{\n${indent}${entry},`
  }
  else replacement = `{ ${entry},`

  return { start: brace, end: brace + 1, was: '{', replacement }
}

// ─── reading the tree ─────────────────────────────────────────────────────────

/** `web/src/resources/` and `src/resources/` under it — a Sierra app's shape. */
function resourceDirs(root) {
  return [join(root, 'web', 'src', 'resources'), join(root, 'src', 'resources')]
    .filter(d => existsSync(d) && statSync(d).isDirectory())
}

// Every surface's route tree. A surface is a directory beside `db/`
// (Invariant 3) and `src/routes` is the default sierra reads; a surface that
// moved it says so in its own config, which `staticSurfaces` already parses for
// the static ones. Probed rather than derived from where a vite config sits.
function routeDirs(root) {
  const out = []
  for (const name of safeRead(root)) {
    const dir = join(root, name, 'src', 'routes')
    try { if (statSync(dir).isDirectory()) out.push(dir) } catch { /* not a surface */ }
  }
  for (const s of staticSurfaces(root)) if (!out.includes(s.routes)) {
    try { if (statSync(s.routes).isDirectory()) out.push(s.routes) } catch { /* declared, not written */ }
  }
  return out
}

// `href: '/x/'` and `path: '/x/'` in a nav table — a quoted literal only. A
// `match` predicate's `path` parameter is never followed by a colon.
const NAV_TARGET = /\b(href|path)\s*:\s*(['"`])([^'"`\n]*)\2/g

// The URL patterns a surface's committed route tables list, as segments — every
// `routes*.snapshot.md` beside it, since a second target writes a second file.
// The rows are read from § Routes alone; the sections around it hold other paths.
function committedRoutes(surface) {
  const out = []
  for (const name of safeRead(surface)) {
    if (!/^routes(\.[\w-]+)?\.snapshot\.md$/.test(name)) continue
    let text = ''
    try { text = readFileSync(join(surface, name), 'utf8') } catch { continue }
    const section = text.split(/^## /m).find(s => s.startsWith('Routes\n')) ?? ''
    for (const m of section.matchAll(/^\| `(\/[^`]*)` \|/gm)) out.push(m[1].split('/').filter(Boolean))
  }
  return out
}

// Does a route pattern answer these path segments — or, with `beneath`, any URL
// under them? `:param` takes one segment and a spread (`*`) the rest. A ROOT
// spread is the app's catch-all 404, which answers every URL and so vouches for
// none of them.
function routeAnswers(pattern, segs, beneath) {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === '*') return i > 0
    if (i >= segs.length) return beneath
    if (pattern[i][0] !== ':' && pattern[i] !== segs[i]) return false
  }
  return pattern.length === segs.length
}

/** The models whose `@id` defaults to a constant string -- one row each (`FJS-D1762`). */
function singletons(schema) {
  const lines = schema.text.split('\n')
  return new Set(models(schema)
    .filter(m => /@id\b[^\n]*@default\(\s*["'][^"']*["']\s*\)|@default\(\s*["'][^"']*["']\s*\)[^\n]*@id\b/.test(bodyOf(lines, m.line - 1)))
    .map(m => m.name))
}

// A service name as `createResource` registers it: camelCase, no separator.
const SERVICE_NAME = /^[a-z][A-Za-z0-9]*$/

/** Every client surface's `src/resources/`, and an app-less `src/resources/` -- the dirs whose files are Resources. */
function resourceSrcDirs(root) {
  const surfaces = CLIENT_SURFACES.map(s => join(root, s, 'src')).concat(join(root, 'src'))
  return surfaces.filter(d => existsSync(d) && statSync(d).isDirectory())
}

function resourceFiles(root) {
  return resourceDirs(root).flatMap(dir =>
    readdirSync(dir).filter(n => extname(n) === '.mesa').map(n => join(dir, n)))
}

// ─── the CSS a dependency ships ───────────────────────────────────────────────

// Every custom property the CSS this app INSTALLS declares.
//
// Read off the dependencies for `package-model-drift`'s reason: the answer is a
// property of what is installed, and a list written here goes stale the first
// time a package adds a rung. A package is included when its `exports` names a
// `.css` file; the whole of its shipped CSS is then read, because a bundle and
// the sources it was built from declare the same tokens and either may be the
// one an app links.
/**
 * Every custom property an app's own stylesheets declare — `.css` and `.scss`
 * under each client surface, `content/` included, with `dist/` and
 * `node_modules/` skipped by `walk`. A declaration anywhere counts, as it does
 * for a dependency's: which selector it sits under is the cascade's business.
 */
function appTokens(root) {
  const out = new Set()
  for (const surface of CLIENT_SURFACES) {
    walk(join(root, surface), 6, (dir) => {
      for (const file of safeRead(dir)) {
        if (!file.endsWith('.css') && !file.endsWith('.scss')) continue
        try {
          for (const m of readFileSync(join(dir, file), 'utf8').matchAll(/(--[A-Za-z0-9_-]+)\s*:/g))
            out.add(m[1])
        } catch { /* unreadable is not a definition */ }
      }
    })
  }
  return out
}

function shippedTokens(root) {
  const out = new Set()
  eachShippedCss(root, css => {
    for (const m of css.matchAll(/(--[A-Za-z0-9_-]+)\s*:/g)) out.add(m[1])
  })
  return out
}

function eachShippedCss(root, read) {
  let pkg
  try { pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) } catch { return }

  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    const dir = join(root, 'node_modules', name)
    let manifest
    try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { continue }

    const shipsCss = Object.values(manifest.exports ?? {})
      .some(t => typeof t === 'string' && t.endsWith('.css'))
    if (!shipsCss) continue

    // `exports` targets may be patterns (`./foundation/*.css`), so the files are
    // walked rather than resolved one by one — a pattern names a directory, and
    // globbing it here would be a second implementation of `files:`.
    walk(dir, 4, (sub) => {
      for (const file of safeRead(sub)) {
        if (!file.endsWith('.css')) continue
        try { read(readFileSync(join(sub, file), 'utf8')) } catch { /* unreadable is not a definition */ }
      }
    })
  }
}

/**
 * Every column a create cannot leave out and no caller may supply — required,
 * `@system`, and nothing at the Data boundary that fills it. `{ model, field,
 * line }`, read off the parsed schema so a column a `@@trait` splices in counts
 * (`FJS-3978`). `line` is the field's own line, else the model's: a spliced
 * column has no line in this file.
 *
 * A scalar list is not one: its column is `NOT NULL DEFAULT '[]'`, so a create
 * that never names it succeeds (`FJS-2044`). `@updatedAt` stamps the create too.
 * Only models declared in this file are graded, so an imported model's gap is
 * not reported against a line of this one.
 */
function requiredSystemColumns({ path, text }) {
  const parsed = parseFile(path)
  if (!parsed.valid) return []
  const lines = text.split('\n')
  const has   = (f, ...kinds) => (f.attributes ?? []).some(a => kinds.includes(a.kind))
  const out   = []

  for (const m of parsed.schema.models ?? []) {
    const start = lines.findIndex(l => new RegExp(`^\\s*model\\s+${m.name}\\s*\\{`).test(l))
    if (start < 0 || has(m, 'external')) continue
    let end = lines.findIndex((l, i) => i > start && /^\s*(model|view|enum|trait)\s/.test(l))
    if (end < 0) end = lines.length
    for (const f of m.fields ?? []) {
      if (!has(f, 'system') || f.type?.optional || f.type?.array) continue
      if (has(f, 'default', 'generated', 'sequence', 'updatedAt', 'computed', 'derived', 'from')) continue
      // A mirror's columns are the sync's to fill, and no form creates one.
      if (f.attributes.some(a => a.kind === 'system' && a.generated === 'mirror')) continue
      const own = lines.findIndex((l, i) => i > start && i < end && new RegExp(`^\\s*${f.name}\\s+\\w`).test(l))
      out.push({ model: m.name, field: f.name, line: (own < 0 ? start : own) + 1 })
    }
  }
  return out
}

// Sierra owns what a build does to a file before Mesa sees it, so the compile
// is `@frontierjs/sierra/check`, resolved from the file's own package — the copy
// it builds with — and else from this cli, so a package that cannot resolve
// sierra from where it sits is still graded. The compiler is async and this
// runner is not, hence the child process. Both mesa rules read one verdict per
// root from the run's `shared` map, so a file compiles once.
function mesaVerdict(root, shared = new Map()) {
  const key = `mesa-verdict:${root}`
  if (!shared.has(key)) shared.set(key, compileMesa(root))
  return shared.get(key)
}

function compileMesa(root) {
  // Each set is compiled from its directory, so sierra resolves as that
  // directory builds with it; a Set, so a file reached two ways compiles once.
  const homes = new Map()
  const home  = dir => homes.get(dir) ?? homes.set(dir, { files: new Set(), mounts: [] }).get(dir)
  const placed = new Set()
  if (isAppRoot(root)) for (const surface of safeRead(root)) {
    const dir = join(root, surface)
    const files  = filesUnder(join(dir, 'src'), '.mesa')
    // A package's routes are compiled in this surface's build and sit in no
    // src/ here, so a mount is followed to the directory it names (`FJS-3352`).
    const mounts = filesUnder(join(dir, 'src'), '.mount.js')
    if (!files.length && !mounts.length) continue
    for (const f of files) { home(dir).files.add(f); placed.add(f) }
    home(dir).mounts.push(...mounts)
  }
  // A .mesa outside every src/ is shipped too, and 33 reactivity hints sat in
  // files nothing walked (`FJS-D2520`). A nested app grades its own in its
  // own run, as ci splits the workspace, so nothing is reported twice; at the
  // workspace root that leaves the packages.
  const apps = findApps(root).filter(a => a !== root)
  for (const file of trackedMesa(root)) {
    if (placed.has(file) || apps.some(a => file.startsWith(a + '/'))) continue
    home(packageDir(root, file)).files.add(file)
  }
  const known = [...homes.values()].flatMap(h => [...h.files])
  const seen  = new Set()
  const failed = []
  const ungraded = []
  let looked = 0
  for (const [dir, h] of homes) {
    const files = [...h.files]
    // Without --no-install a tree with no node_modules has bun fetch the
    // published sierra, and the file is graded by a copy nothing builds with.
    const run = spawnSync(process.versions.bun ? process.execPath : 'bun', ['--no-install', '-e', MESA_CHECK_SCRIPT], {
      cwd: dir, input: JSON.stringify({ files, mounts: h.mounts, known, fallback: CLI_DIR }), encoding: 'utf8',
      timeout: 120_000, env: { ...process.env, BUN_BE_BUN: '1' },
    })
    const out = run.stdout?.trim().split('\n').pop()
    let verdict = null
    try { verdict = run.status === 0 && out ? JSON.parse(out) : null } catch { /* reported below */ }
    if (!verdict || verdict.unresolved) {
      ungraded.push({ dir, why: verdict ? 'neither it nor fli resolves @frontierjs/sierra/check'
                                        : `the compile did not finish${run.error ? ` (${run.error.message})` : ''}` })
      continue
    }
    looked += files.length
    // The app's installed sierra can predate the `reactivity` list; that copy
    // puts its hints in `errors`, so mesa-compiles still reports them.
    for (const f of verdict.failed) if (!seen.has(f.file)) { seen.add(f.file); failed.push({ reactivity: [], ...f }) }
  }
  if (!looked) return { skipped: ungraded.length
    ? `no Sierra resolves to grade a .mesa from ${ungraded.map(u => `${relative(root, u.dir) || '.'} (${u.why})`).join(', ')}`
    : isAppRoot(root) ? 'no .mesa files in a Sierra surface or tracked by git'
                      : 'not an app root, and git tracks no .mesa under it' }
  return { failed, ungraded }
}

const CLI_DIR = dirname(fileURLToPath(import.meta.url))

// A test or fixture folder holds a .mesa written to fail, or to stand in for
// an app, so grading it as shipped code fails the check on its own inputs.
const NOT_SHIPPED = new Set(['test', 'tests', 'fixture', 'fixtures', '__tests__', '__fixtures__'])

/** Whether a root-relative path is a shipped file: no folder on it is a test or fixture folder. */
export const isShipped = rel => !rel.split('/').slice(0, -1).some(dir => NOT_SHIPPED.has(dir))

// What git tracks, so scratch and build output are never graded; a root git
// does not know adds nothing, and the src/ walk still runs.
export function trackedMesa(root) {
  const run = spawnSync('git', ['ls-files', '-z', '--', '*.mesa'], { cwd: root, encoding: 'utf8' })
  if (run.status !== 0) return []
  return run.stdout.split('\0')
    .filter(rel => rel && isShipped(rel))
    .map(rel => join(root, rel))
    .filter(file => existsSync(file))
}

// Every .mesa whose <style> an app answers for: its client surfaces', and one
// git tracks in a folder that is no surface. A whole theme in raw colors sat in
// haven's `editor/`, which no surface list names (`FJS-4726`).
function styledMesa(root) {
  const apps = findApps(root).filter(a => a !== root)
  return [...new Set([
    ...sources(root, ['.mesa'], ...CLIENT_SURFACES),
    ...trackedMesa(root).filter(file => !apps.some(a => file.startsWith(a + '/'))),
  ])]
}

// The nearest directory holding a package.json, up to the root: the package a
// file ships in, so it compiles against the sierra that package builds with.
function packageDir(root, file) {
  for (let dir = dirname(file); dir.startsWith(root + '/'); dir = dirname(dir))
    if (existsSync(join(dir, 'package.json'))) return dir
  return root
}

function filesUnder(dir, suffix) {
  const out = []
  for (const name of safeRead(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) out.push(...filesUnder(full, suffix))
    else if (name.endsWith(suffix)) out.push(full)
  }
  return out
}

// Run in the package's directory, so sierra resolves as that package builds it.
const MESA_CHECK_SCRIPT = `
const { files, mounts, known, fallback } = JSON.parse(await Bun.stdin.text())
let checkMesaFiles
for (const from of [process.cwd(), fallback]) {
  try { ({ checkMesaFiles } = await import(Bun.resolveSync('@frontierjs/sierra/check', from + '/'))); break } catch {}
}
if (!checkMesaFiles) { console.log(JSON.stringify({ unresolved: true })); process.exit(0) }
// A mount can name a directory another set already compiles.
const taken = new Set(known)
// Resolved as sierra's scanner resolves one. A mount that will not import is
// left to the scanner, which refuses it by name at the first build or dev boot.
const { fileURLToPath } = await import('node:url')
for (const mount of mounts) {
  let dir
  try { dir = (await import(mount)).default } catch { continue }
  if (dir instanceof URL || String(dir).startsWith('file:')) dir = fileURLToPath(dir)
  if (typeof dir !== 'string') continue
  for (const f of new Bun.Glob('**/*.mesa').scanSync({ cwd: dir, absolute: true })) if (!taken.has(f)) { taken.add(f); files.push(f) }
}
console.log(JSON.stringify({ failed: await checkMesaFiles(files, { root: process.cwd() }) }))
`

// Reads the flag off the config a surface RETURNS. `null` is a config that would
// not load, left to the caller's text grade.
const VITE_PORT_SCRIPT = `
import { pathToFileURL } from 'node:url'
const out = {}
for (const file of JSON.parse(await Bun.stdin.text())) {
  try {
    let config = (await import(pathToFileURL(file).href)).default
    if (typeof config === 'function') config = await config({ command: 'serve', mode: 'development' })
    out[file] = config?.server?.strictPort === true
  } catch { out[file] = null }
}
console.log(JSON.stringify(out))
`

// ─── prose-assembled: reading the sentences a .mesa file renders ──────────────
//
// The scanner knows the SHAPE of a markup file and nothing of Mesa's semantics:
// a text run is the text and `{…}` between two tags, a quoted attribute value is
// a run of its own, and `<script>` and `<style>` are not read. It answers
// `{ kind, offset, excerpt }` with offsets into the text it was given, so the
// caller owns the line number. Exported for the rule's tests and nothing else.

// The attributes whose value a person reads. Any other (`class`, `href`, `id`,
// `data-*`) is a machine's string, and a `+` in it is not prose.
const PROSE_ATTRS = new Set([
  'title', 'aria-label', 'aria-description', 'aria-placeholder', 'placeholder', 'alt',
  'label', 'hint', 'description', 'caption', 'tooltip', 'heading', 'text', 'message',
  'helper', 'legend', 'summary',
])

// A string a person could read: a word of two letters or more. `'r'`, `' / '`
// and `''` are an id fragment, a separator and nothing.
const hasWord = s => /[A-Za-z]{2,}/.test(s)

// A plural suffix is one letter (`'s'`), so a pick is judged on any letter.
const hasLetter = s => /[A-Za-z]/.test(s)

const QUOTED = /^(['"])(?:(?!\1)[^\\])*\1$/

// The index after the string or template literal opening at `i`.
function skipLiteral(src, i) {
  const q = src[i++]
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue }
    if (src[i] === q) return i + 1
    if (q === '`' && src[i] === '$' && src[i + 1] === '{') { i = exprEnd(src, i + 2) + 1; continue }
    i++
  }
  return src.length
}

// The index of the `}` closing a `{` already consumed; src.length when unbalanced.
function exprEnd(src, i) {
  let depth = 1
  while (i < src.length) {
    const c = src[i]
    if (c === '"' || c === "'" || c === '`') { i = skipLiteral(src, i); continue }
    if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i
    i++
  }
  return src.length
}

// An expression's strings (whole) and its `+ ? : && || ??` operators, with the
// bracket depth each sits at — what a rule needs to ask *is there a `+` beside a
// literal* without a parser.
function topLevel(expr) {
  const out = []
  let depth = 0
  for (let i = 0; i < expr.length;) {
    const c = expr[i]
    if (c === '"' || c === "'" || c === '`') {
      const end = skipLiteral(expr, i)
      out.push({ at: 'str', text: expr.slice(i, end), depth, pos: i })
      i = end
      continue
    }
    if ('([{'.includes(c)) depth++
    if (')]}'.includes(c)) depth--
    const two = expr.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '??' || two === '?.') { out.push({ at: 'op', text: two, depth, pos: i }); i += 2; continue }
    if ('+?:'.includes(c)) out.push({ at: 'op', text: c, depth, pos: i })
    i++
  }
  return out
}

const isOp = (t, s) => t?.at === 'op' && t.text === s

// A word-pick: the expression chooses between literals, one of them a word —
// `cond ? 'row' : 'rows'`, `cond && ' (optional)'`. Answers the condition's text,
// or null. A branch that is a template, a call or a name is a computed value and
// no pick: `cond ? 'Open' : label` is not judged.
function wordPick(expr) {
  const flat = topLevel(expr).filter(t => t.depth === 0)
  const q = flat.find(t => isOp(t, '?'))
  if (q) {
    const colon = flat.find(t => t.pos > q.pos && isOp(t, ':'))
    if (!colon) return null
    const a = expr.slice(q.pos + 1, colon.pos).trim()
    const b = expr.slice(colon.pos + 1).trim()
    const empty = s => ['', "''", '""', 'null', 'undefined'].includes(s)
    if (!(QUOTED.test(a) || empty(a)) || !(QUOTED.test(b) || empty(b))) return null
    if (!hasLetter(a) && !hasLetter(b)) return null
    return expr.slice(0, q.pos).trim()
  }
  const and = flat.filter(t => isOp(t, '&&')).pop()
  if (and && !flat.some(t => isOp(t, '||') || isOp(t, '??'))) {
    const right = expr.slice(and.pos + 2).trim()
    if (QUOTED.test(right) && hasLetter(right)) return expr.slice(0, and.pos).trim()
  }
  return null
}

// The condition names a COUNT: a comparison against 0, 1 or 2, a length, a
// plural. That is grammar the language owns (`Intl.PluralRules`), and the one
// word-pick whose meaning no translator can reconstruct from the pieces.
const COUNTED = /[=!]=+\s*[012]\b|\b[012]\s*[=!]=+|[<>]=?\s*[12]\b|\bplural/i

// Whether a `+` chain assembles a sentence: prose literals and two or more other
// pieces, or two or more prose literals. One literal and one parameter is one
// unit written the long way (`'Clear ' + label`), and a choice between two
// whole messages (`a ? x + ' from' : 'From'`) is judged a branch at a time.
function plusProse(expr) {
  const cuts = topLevel(expr).filter(t => t.depth === 0 && t.at === 'op' && ['?', ':', '&&', '||', '??'].includes(t.text))
  const segments = []
  let from = 0
  for (const c of cuts) { segments.push(expr.slice(from, c.pos)); from = c.pos + c.text.length }
  segments.push(expr.slice(from))
  return segments.some(seg => {
    const pluses = topLevel(seg).filter(t => t.depth === 0 && isOp(t, '+'))
    if (!pluses.length) return false
    const operands = []
    let at = 0
    for (const p of pluses) { operands.push(seg.slice(at, p.pos).trim()); at = p.pos + 1 }
    operands.push(seg.slice(at).trim())
    const live  = operands.filter(Boolean)
    const prose = live.filter(o => QUOTED.test(o) && hasWord(o)).length
    const other = live.filter(o => !QUOTED.test(o)).length
    return prose >= 1 && (prose >= 2 || other >= 2)
  })
}

// A template literal that picks a word inside itself, as the pick's condition:
// `${n} item${n === 1 ? '' : 's'}`.
function templatePick(expr) {
  for (const t of topLevel(expr)) {
    if (t.at !== 'str' || t.text[0] !== '`') continue
    for (let i = 0; i < t.text.length; i++) {
      if (t.text[i] !== '$' || t.text[i + 1] !== '{') continue
      const end = exprEnd(t.text, i + 2)
      const cond = wordPick(t.text.slice(i + 2, end))
      if (cond !== null) return cond
      i = end
    }
  }
  return null
}

/**
 * Where a `.mesa` source assembles a sentence from pieces.
 *
 * `kind` is `concat` (a `+` beside prose), `template` (a template literal that
 * picks a word on a count inside itself), `plural` (a count-shaped word pick beside other
 * text), `block` (an `{#if}` around a bare word beside other text, on a count),
 * and `pick` — any other word pick beside prose, which is ambiguous and which
 * the rule does not grade. A sentence with ONE parameter, a lone
 * `{a ? 'whole' : 'other'}` and a choice between two whole messages are one unit
 * each and are not reported.
 */
export function proseAssembly(src) {
  const found = []
  const runs  = []
  let run = []

  const flush = () => { if (run.length) runs.push(run); run = [] }
  const note = (kind, offset, excerpt) =>
    found.push({ kind, offset, excerpt: excerpt.replace(/\s+/g, ' ').trim().slice(0, 90) })
  // An expression read on its own: the `+` and the template pick need no neighbours.
  const lone = (expr, offset) => {
    if (plusProse(expr)) { note('concat', offset, expr); return }
    const cond = templatePick(expr)
    if (cond !== null) note(COUNTED.test(cond) ? 'template' : 'pick', offset, expr)
  }

  let i = 0
  while (i < src.length) {
    if (src.startsWith('<!--', i)) { const e = src.indexOf('-->', i); i = e < 0 ? src.length : e + 3; continue }
    const raw = /^<(script|style)\b/.exec(src.slice(i, i + 8))
    if (raw) {
      flush()
      const e = src.indexOf(`</${raw[1]}`, i)
      i = e < 0 ? src.length : e + raw[1].length + 3
      continue
    }
    if (src[i] === '<' && /[A-Za-z/]/.test(src[i + 1] ?? '')) {
      flush()
      i = readTag(src, i, lone, note)
      continue
    }
    if (src[i] === '{') {
      const end  = exprEnd(src, i + 1)
      const body = src.slice(i + 1, end)
      run.push(/^[#:/@]/.test(body) ? { at: 'block', body: body.trim(), offset: i } : { at: 'expr', body, offset: i + 1 })
      i = end + 1
      continue
    }
    let j = i
    while (j < src.length && src[j] !== '{' && !(src[j] === '<' && /[A-Za-z/!]/.test(src[j + 1] ?? ''))) j++
    run.push({ at: 'text', body: src.slice(i, j), offset: i })
    i = j
  }
  flush()

  for (const r of runs) judgeRun(r, lone, note)
  return found.sort((a, b) => a.offset - b.offset)
}

// One tag: its prose attributes are judged. Answers the index after the `>`.
function readTag(src, start, lone, note) {
  let i = start + 1 + /^[^\s>/{]*/.exec(src.slice(start + 1))[0].length
  while (i < src.length && src[i] !== '>') {
    if (/[\s/]/.test(src[i])) { i++; continue }
    if (src[i] === '{') { i = exprEnd(src, i + 1) + 1; continue }
    const name = /^[^\s=>/{]+/.exec(src.slice(i))?.[0] ?? ''
    i += name.length || 1
    if (!name || src[i] !== '=') continue
    i++
    const user = PROSE_ATTRS.has(name)
    if (src[i] === '{') {
      const end = exprEnd(src, i + 1)
      if (user) lone(src.slice(i + 1, end), i + 1)
      i = end + 1
    } else if (src[i] === '"' || src[i] === "'") {
      const q = src[i]
      const parts = []
      let j = i + 1
      let from = j
      while (j < src.length && src[j] !== q) {
        if (src[j] !== '{') { j++; continue }
        if (j > from) parts.push({ at: 'text', body: src.slice(from, j), offset: from })
        const end = exprEnd(src, j + 1)
        parts.push({ at: 'expr', body: src.slice(j + 1, end), offset: j + 1 })
        j = from = end + 1
      }
      if (j > from) parts.push({ at: 'text', body: src.slice(from, j), offset: from })
      if (user) judgeRun(parts, lone, note)
      i = j + 1
    } else {
      while (i < src.length && !/[\s>]/.test(src[i])) i++
    }
  }
  return i + 1
}

// A run of text and `{…}`: each expression on its own, then the word picks, which
// are judged against what else the run says.
function judgeRun(run, lone, note) {
  for (const p of run) if (p.at === 'expr') lone(p.body, p.offset)

  const reads = p => (p.at === 'text' && hasWord(p.body)) || p.at === 'expr'

  for (const p of run) {
    if (p.at !== 'expr') continue
    const cond = wordPick(p.body)
    if (cond === null || plusProse(p.body)) continue
    // Alone, a pick is a whole message chosen between two others.
    if (!run.some(o => o !== p && reads(o))) continue
    note(COUNTED.test(cond) ? 'plural' : 'pick', p.offset, p.body)
  }

  // `{#if n !== 1}s{/if}`: the block holds a bare word, and text or a parameter
  // outside every block completes the sentence the block does not own.
  let depth = 0
  let outside = false
  for (const p of run) {
    if (p.at === 'block') { depth += /^#/.test(p.body) ? 1 : /^\//.test(p.body) ? -1 : 0; continue }
    if (depth === 0 && reads(p)) outside = true
  }
  if (!outside) return
  for (let k = 0; k < run.length; k++) {
    const p = run[k]
    if (p.at !== 'block' || !/^#if\b/.test(p.body)) continue
    const inner = []
    let d = 1
    for (let m = k + 1; m < run.length; m++) {
      const q = run[m]
      if (q.at === 'block') {
        d += /^#/.test(q.body) ? 1 : /^\//.test(q.body) ? -1 : 0
        if (d === 0) break
        continue
      }
      inner.push(q)
    }
    if (!inner.length || inner.some(q => q.at !== 'text') || !inner.some(q => hasWord(q.body) || /\S/.test(q.body))) continue
    note(COUNTED.test(p.body) ? 'block' : 'pick', p.offset, `{${p.body}} ${inner.map(q => q.body.trim()).join(' | ')}`)
  }
}
