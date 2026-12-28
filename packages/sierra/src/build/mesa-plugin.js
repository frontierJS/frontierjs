/**
 * mesa-plugin.js — Vite plugin for Mesa component compilation
 *
 * Handles .mesa and .md files:
 * - Transforms them through the Mesa compiler (@frontierjs/mesa/compiler)
 * - Strips frontmatter before compilation, passes to Sierra
 * - Exposes ctx.isStatic, ctx.islands, ctx.frontmatter per file
 * - Emits Sierra-specific warnings (unexported snippets, layout props)
 * - Wires HMR for component-level hot reload
 */

import { parseFrontmatter } from '../scanner/parse-frontmatter.js'
import { warnUnexportedSnippets, extractLayoutProps, positionless, holdHints, recordChunks } from './warnings.js'
import { injectAutoImports } from './auto-import-plugin.js'
import { rewriteMesaSlots, rewriteLayoutSlots } from './slot-rewrite.js'
import { resolve, dirname, relative } from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import { existsSync, realpathSync } from 'fs'
import { createRequire } from 'module'
import { DEV_ENV, formatDevLine } from '@frontierjs/toolbelt/devline'
// The HMR boundary and its browser client are MESA'S — this package
// reimplements the plugin, never the boundary (`FJS-D16`). Loaded the way every
// other mesa file here is loaded, off the filesystem via findMesaFile: a bare
// `@frontierjs/mesa/vite/hmr` import resolves to the node_modules COPY bun
// leaves for a workspace dep, which is a snapshot of the last install.
const HMR_CLIENT_ID = '/@frontierjs/sierra/hmr-client'

// The inspector is Mesa's too — the compiler stamps the location attribute and
// mesa-vite owns what reads it. Sierra serves the same source at an id of its
// own, exactly as it does the HMR client.
const INSPECT_CLIENT_ID = '/@frontierjs/sierra/inspect-client'

const MESA_EXTENSIONS = /\.(mesa|md)$/

// src/build/mesa-plugin.js → the sierra package root
const SIERRA_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// Is this file a layout — `_module.mesa`?
//
// The test is the BASENAME and not `id.includes('_module')`, because the string
// `node_modules` contains `_module`. Every .mesa under node_modules therefore
// read as a layout, took the layout slot rewrite instead of the page one, and
// failed to compile with `'__slot_actions' is already declared` — a message
// about a file the author never wrote a slot into. Invisible in this repo,
// where the same components resolve through an alias to packages/ui/.
const isLayoutFile = (id) => id.split('/').pop().startsWith('_module')

/**
 * Locate a file in the installed @frontierjs/mesa, wherever it is.
 *
 * The candidate order is deliberate and shared with `buildStart`: the app's own
 * dependency first, then Sierra's, then a `packages/*` checkout, then the app
 * root as the last guess. Anything that returns a path WITHOUT checking it
 * exists turns a resolvable install into a rollup "could not load" error.
 *
 * Existence is checked on the filesystem rather than through createRequire,
 * because require-resolution cannot see these files at all: mesa's exports map
 * declares `"./runtime.js": { "import": … }` with no `require` condition.
 *
 * @returns {string|undefined} absolute path, or undefined to let Vite try
 */
export function findMesaFile(file, root) {
  const candidates = []
  try {
    const req = createRequire(resolve(root, 'package.json'))
    candidates.push(req.resolve(`@frontierjs/mesa/${file}`))
  } catch { /* not resolvable from the app root — the paths below still might */ }

  // Mesa's source moved under `src/` (2026-08-04). Its exports map hides that
  // from `@frontierjs/mesa/runtime`, but these are filesystem paths, so they
  // have to name it. The flat variants stay as a fallback: `bun install` copies
  // a `workspace:*` dep rather than symlinking it, so a node_modules copy taken
  // before the move is still flat until someone reinstalls.
  for (const rel of [`src/${file}`, file]) {
    candidates.push(
      resolve(SIERRA_ROOT, 'node_modules/@frontierjs/mesa', rel),
      resolve(SIERRA_ROOT, '..', 'mesa', rel),          // packages/* checkout
      resolve(root, 'node_modules/@frontierjs/mesa', rel),
    )
  }

  // The REAL path, because a file inside mesa that imports `./runtime.js`
  // relatively is resolved from mesa's real directory: a symlinked candidate
  // handed back as-is is a second module id for the same file, so the build
  // carries two runtimes and a signal made in one is read by effects of the
  // other, tracking nothing.
  for (const c of candidates) {
    if (c && existsSync(c)) return realpathSync(c)
  }
  // Undefined rather than a guess: Vite's own resolver gets a turn, and if it
  // also fails the error names the specifier instead of a path we invented.
  return undefined
}

/**
 * The source Mesa is handed for a `.mesa` file, before auto-imports.
 *
 * Two callers compile a `.mesa`: this plugin in a build, and `checkMesaFiles`
 * under `fli check`. A checker compiling the raw file would report a route's
 * frontmatter and a page's `<mesa:slot>` as errors no build ever sees.
 *
 * @returns {{ frontmatter: object, content: string|null }} `content` is null
 *   for a redirect-only route, which is never compiled.
 */
export function prepareMesaSource(source, id) {
  const { frontmatter, content: raw } = parseFrontmatter(source)
  if (frontmatter?.redirect && raw.trim() === '') return { frontmatter, content: null }
  // A fenced block is escaped only under frontmatter, where a route is prose.
  const body = Object.keys(frontmatter).length > 0 ? _escapeFencedCodeBlocks(raw) : raw
  const content = isLayoutFile(id) ? rewriteLayoutSlots(body) : rewriteMesaSlots(body)
  return { frontmatter, content }
}

// The `---` block exactly as `parseFrontmatter` finds it, kept verbatim so a
// `.md` file can be handed back to Mesa with it.
const FRONTMATTER_BLOCK = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/

/**
 * The source Mesa compiles for a file, in EVERY build that compiles one — the
 * Vite transform and the `static` target's prerender. They used to prepare it
 * separately, and only the transform injected auto-imports, so `<Hero />`
 * rendered in `vite dev` and failed `site:build` with *Hero is not defined*
 * (`FJS-1491`).
 *
 * A `.md` file keeps its frontmatter. `compileMd` turns each key into a prop,
 * and stripping the block here meant a Markdown component's `{classes}`
 * rendered in the prerender and was an undeclared name in dev (`FJS-1492`).
 * Its fenced code is left to `compileMd` too, which owns fences in Markdown.
 *
 * @returns {string|null} null for a redirect-only route, which is never compiled
 */
export function prepareForCompile(source, id, autoImportMap) {
  const md = id.endsWith('.md')
  const content = md ? prepareMarkdownBody(source, id) : prepareMesaSource(source, id).content
  if (content === null) return null

  const injected = autoImportMap?.size > 0 ? injectAutoImports(content, autoImportMap, id) : content
  if (!md) return injected
  const body = injected.replaceAll(SAMPLE_MARK, '')

  // Injected into the BODY, then the block goes back in front: `compileMd`
  // reads frontmatter only at the top of the file and the component's script
  // only directly after it.
  return (source.match(FRONTMATTER_BLOCK)?.[0] ?? '') + body
}

// In a `.md` body only a <script> ahead of all content is the component's; any
// other is a code sample, or one `compileMd` refuses. The slot rewrite and the
// auto-import each look for the first <script> in the source, and wrote their
// import into the sample (FJS-5001), so the rest are marked while they run.
const SAMPLE_MARK = '\uE000'
const LEADING_SCRIPT = /^\s*<script[^>]*>[\s\S]*?<\/script>/

function markSampleScripts(body) {
  const own = body.match(LEADING_SCRIPT)?.[0] ?? ''
  // Lowercase only: `<Script />` is a component an app may name, and marked it
  // takes no auto-import, so the build stops on a tag that names nothing (FJS-5002).
  return own + body.slice(own.length).replace(/<(?=\/?script\b)/g, `<${SAMPLE_MARK}`)
}

/**
 * Which line of `original` each line of `prepared` came from, 1-based, or null
 * when nothing moved. `prepareForCompile` inserts lines (an auto-import, a
 * slot's prop) and drops them (frontmatter), and the compiler stamps
 * `data-fjs-loc` from what it was handed, so without this every element below
 * an insertion opened its source a line or more off. An inserted line maps to
 * the line before it; a line rewritten in place maps to itself.
 */
export function locLines(original, prepared) {
  if (original === prepared) return null
  const a = original.split('\n'), b = prepared.split('\n')
  const out = new Array(b.length)
  const WINDOW = 200
  let i = 0, j = 0
  while (j < b.length) {
    if (i < a.length && a[i] === b[j]) { out[j++] = ++i; continue }
    let ins = -1, del = -1
    for (let k = j + 1; k < Math.min(b.length, j + WINDOW) && i < a.length; k++) if (b[k] === a[i]) { ins = k; break }
    for (let k = i + 1; k < Math.min(a.length, i + WINDOW); k++) if (a[k] === b[j]) { del = k; break }
    if (ins !== -1 && (del === -1 || ins - j <= del - i)) while (j < ins) out[j++] = Math.max(1, i)
    else if (del !== -1) i = del
    else out[j++] = i < a.length ? ++i : Math.max(1, i)
  }
  return out
}

/** A `.md` body: the slot rewrite, and no fence escaping — `compileMd` owns fences. */
function prepareMarkdownBody(source, id) {
  const { frontmatter, content: raw } = parseFrontmatter(source)
  if (frontmatter?.redirect && raw.trim() === '') return null
  const body = markSampleScripts(raw)
  return isLayoutFile(id) ? rewriteLayoutSlots(body) : rewriteMesaSlots(body)
}

/**
 * @param {object} mesaOptions — passed through to @frontierjs/mesa/compiler
 * @param {object} sierraContext — shared state between plugins
 * @returns {import('vite').Plugin}
 */
/**
 * Pre-process fenced code blocks in Mesa source files.
 * Converts ``` fences into <pre class="code lang">{@html `...`}</pre>
 * so Mesa doesn't parse the code content as template syntax.
 * Only active when the file has frontmatter (YAML --- block).
 */
function _escapeFencedCodeBlocks(src) {
  return src.replace(
    /^```(\w*)\n([\s\S]*?)^```\s*$/gm,
    (_, lang, body) => {
      // Escape for safe embedding inside a JS template literal:
      // backslashes, backticks, and ${ all need to be escaped.
      // Also HTML-encode < and > so Vite's module parser doesn't interpret
      // <script> tags inside the string as real script boundaries.
      const escaped = body
        .replace(/\\/g, '\\\\')
        .replace(/`/g, '\\`')
        .replace(/\$\{/g, '\\${')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\{(#|\/|:|@)/g, '&#123;$1')
      const cls = lang ? 'code ' + lang : 'code'
      return '<pre class="' + cls + '">{@html `' + escaped + '`}</pre>'
    }
  )
}

/** Click-to-source is on unless the app says `inspect: false`. The ask panel reads this too. */
export const inspectOn = (mesaOptions = {}) => mesaOptions.inspect !== false

/**
 * @param {object} [build]
 * @param {boolean} [build.holdHints] — a static build: reactivity hints wait for
 *   the prune step, which knows which modules a published script contains
 *   (`FJS-D629`). Dev never holds, since a dev server renders in the browser.
 * @param {boolean} [build.preview] — a review build stamps `data-fjs-loc` as dev
 *   does, for the pins that anchor to it (`FJS-D838`)
 */
export function mesaPlugin(mesaOptions = {}, sierraContext, { holdHints: hold = false, preview = false } = {}) {
  // Click-to-source. `inspect: false` turns off the injection AND the attribute
  // the compiler would stamp — the client is its only reader.
  const inspect    = mesaOptions.inspect ?? true
  const inspectKey = (typeof inspect === 'object' && inspect.key) || 'alt'
  // Files that received an import.meta.hot.accept boundary via injectHMR.
  // Mesa's own accept handler owns updates for these, so handleHotUpdate must
  // not also emit sierra:hmr — that would drive a route remount on top of the
  // in-place swap, doing the work twice.
  const _hmrBoundaries = new Set()
  let compiler = null
  let hmr      = null   // @frontierjs/mesa/vite/hmr — { injectHMR, canInject }
  let isDev = false
  let root = process.cwd()
  let absRoutesDir = resolve(root, mesaOptions.routesDir ?? 'src/routes')

  return {
    name: 'sierra:mesa',
    enforce: 'pre',

    configResolved(config) {
      isDev = config.command === 'serve'
      root = config.root ?? process.cwd()
      absRoutesDir = resolve(root, mesaOptions.routesDir ?? 'src/routes')
    },

    // Resolve @frontierjs/mesa subpath imports with .js extensions.
    // Mesa's compiler outputs `import * as $runtime from '@frontierjs/mesa/runtime'`
    // (with .js suffix). We intercept these and return absolute file paths directly.
    //
    // We can't use this.resolve() with bare specifiers here — it doesn't re-enter
    // node_modules resolution reliably across Vite versions. We also can't return
    // bare package IDs because Rollup treats them as already-resolved and tries to
    // open them as literal file paths.
    //
    // Instead we resolve to the real absolute path. mesaRoot is set in configResolved
    // (same logic as buildStart, runs before any transform). For the initial plugin
    // load phase we fall back to process.cwd().
    //
    // That path is then handed to Vite's resolver, never answered as it is: in dev
    // Vite adds `?v=…` to a file under node_modules, so `./runtime.js` imported
    // inside an installed Mesa carries the query, and a path answered without it is
    // a second runtime. `persisted()` and `media()` then change and no page redraws
    // (`FJS-5038`). A linked Mesa is outside node_modules and shows nothing.
    resolveId(id, importer) {
      if (id === HMR_CLIENT_ID) return HMR_CLIENT_ID
      if (id === INSPECT_CLIENT_ID) return INSPECT_CLIENT_ID
      // Every compiled .mesa module imports the runtime, so this is the single
      // resolution every Mesa build depends on.
      //
      // It used to return `resolve(root, 'node_modules/@frontierjs/mesa/…')`
      // unconditionally — the exact trap `buildStart` below documents and
      // guards against, applied to the compiler and never to the runtime. It
      // returns a path whether or not anything is there, so rollup fails with
      // "Could not load <root>/node_modules/@frontierjs/mesa/runtime.js" for
      // any layout where mesa is installed somewhere else: a workspace where it
      // is hoisted, or an app nested under the package that depends on it. It
      // survived because the apps exercised so far each happened to have their
      // own node_modules/@frontierjs.
      const name = /^@frontierjs\/mesa\/(runtime|compiler)$/.exec(id)?.[1]
      const file = name && findMesaFile(`${name}.js`, root)
      return file ? this.resolve(file, importer, { skipSelf: true }) : null
    },

    // Served at Sierra's own virtual id, with Mesa's source: the id is this
    // plugin's, the runtime behind it is not.
    //
    // ASKED FOR, not read. The client is two files — the registry and the DOM
    // swap jetty performs too (`FJS-259`) — and a virtual id resolves no
    // relative import, so the source has to arrive already joined. Mesa owns
    // that join; reading `client.js` alone would serve an import that cannot
    // resolve, which is a dev server where every edit full-reloads.
    // Dev only. A production build stamps no location attribute, so the client
    // would have nothing to read and every element would be a dead zone.
    transformIndexHtml() {
      if (!isDev || !inspectOn(mesaOptions)) return []
      return [{
        tag:      'script',
        attrs:    { type: 'module', src: INSPECT_CLIENT_ID },
        injectTo: 'head',
      }]
    },

    async load(id) {
      if (id === INSPECT_CLIENT_ID) {
        const mod = findMesaFile('mesa-vite/inspect-client.js', root)
        if (!mod) return null
        const { inspectClientSource } = await import(pathToFileURL(mod).href)
        return inspectClientSource({ root, key: inspectKey })
      }
      if (id !== HMR_CLIENT_ID) return null
      const assembler = findMesaFile('mesa-vite/client-source.js', root)
      if (!assembler) return null
      const { hmrClientSource } = await import(pathToFileURL(assembler).href)
      return hmrClientSource()
    },

    async buildStart() {
      const { pathToFileURL, fileURLToPath } = await import('url')
      const { resolve, dirname } = await import('path')
      const { existsSync } = await import('fs')
      const { createRequire } = await import('module')

      // src/build/mesa-plugin.js → the sierra package root
      const sierraRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

      const tried = []
      const candidates = []

      // The normal case: the app depends on @frontierjs/mesa, hoisted or not.
      try {
        const req = createRequire(resolve(root, 'package.json'))
        candidates.push(req.resolve('@frontierjs/mesa/compiler'))
      } catch {
        // Not resolvable from the app root — fall through to the paths below.
      }

      // Everything else is checked on the filesystem rather than through
      // createRequire, because require-resolution CANNOT see this file: mesa's
      // exports map declares `"./compiler.js": { "import": "./compiler.js" }`
      // with no `require` condition. A createRequire().resolve() fallback was
      // therefore dead code, and the last resort guessed a path under the app
      // root — so any layout where mesa is not under the Vite root failed with
      // "check your workspace root node_modules" even though it was installed.
      // (Same trap already documented in build/schema-plugin.js.)
      // src/ first, flat second — see the note in findMesaFile above.
      for (const rel of ['src/compiler.js', 'compiler.js']) {
        candidates.push(
          resolve(sierraRoot, 'node_modules/@frontierjs/mesa', rel),
          resolve(sierraRoot, '..', 'mesa', rel),      // packages/* checkout
          resolve(root, 'node_modules/@frontierjs/mesa', rel),
        )
      }

      let compilerPath = null
      for (const c of candidates) {
        if (!c) continue
        tried.push(c)
        if (existsSync(c)) { compilerPath = c; break }
      }

      if (!compilerPath) {
        throw new Error(
          `[Sierra] Could not load the @frontierjs/mesa compiler. Tried:\n` +
          tried.map(t => `  ${t}`).join('\n') +
          `\nInstall @frontierjs/mesa in the app, or next to @frontierjs/sierra.`
        )
      }

      try {
        compiler = await import(pathToFileURL(compilerPath).href)
      } catch (err) {
        throw new Error(
          `[Sierra] Found the Mesa compiler at ${compilerPath} but could not ` +
          `import it: ${err.message}`
        )
      }

      // The HMR boundary, from the same install as the compiler that produces
      // the output it wraps — the two have to agree about that output's shape.
      //
      // Absent, HMR is simply off and an edit takes the full-reload path, which
      // is what `canInject` already does for a shape it cannot wrap. It is NOT
      // fatal like the compiler above: a mesa old enough to lack this file still
      // compiles, and refusing to build over a dev-only affordance would be a
      // worse trade than a slower dev loop.
      const hmrPath = findMesaFile('mesa-vite/hmr.js', root)
      if (hmrPath) {
        try { hmr = await import(pathToFileURL(hmrPath).href) }
        catch { hmr = null }
      }
      if (!hmr && isDev) {
        this.warn?.(
          '[Sierra] @frontierjs/mesa/vite/hmr not found — .mesa edits will full-reload. ' +
          'Upgrade @frontierjs/mesa for in-place hot updates.'
        )
      }
    },

    // Which modules each chunk carries, read after the prune step to say which
    // held hints are about published code.
    writeBundle(_opts, bundle) {
      if (hold && !isDev && sierraContext) recordChunks(sierraContext, bundle)
    },

    async transform(source, id) {
      if (!MESA_EXTENSIONS.test(id)) return null
      if (!compiler) return null
      // Every .mesa and .md is compiled, wherever it is installed. Nothing else
      // can read one, so a skip under node_modules only ever handed a component
      // library to rolldown untransformed: the ui kit once (FJS-251), and any
      // package outside @frontierjs/ after that (FJS-1552). A workspace symlink
      // resolves to a path with no node_modules in it, so no suite here saw it.

      // A redirect-only route never renders — the router intercepts it before
      // the component loads — so it becomes a no-op component.
      const content = prepareForCompile(source, id, sierraContext?.autoImportMap)
      if (content === null) {
        return {
          code: `export default function Component() {}`,
          map: null,
        }
      }

      // Every diagnostic reaches this callback, and the analysis ones also stay
      // on `ctx.analysis` — the complete list, since the callback is drained
      // before the template is built. Left at its default the callback printed
      // each analysis warning a second time, straight to the console, while
      // the ones ONLY it carries (`<mesa:mounted>`, a block split across slots)
      // never reached Vite at all.
      const direct = []
      try {
        const ctx = await compiler.compileSource(content, {
          // An uncovered member read on an IMPORTED object is reported, whether
          // or not the file already watches something on that import.
          //
          // Sierra's own state — `page`, `status`, `theme` — is plain objects a
          // component makes reactive with a `$:` path watch, and a missing watch
          // fails the worst possible way: the expression reads nothing reactive,
          // so it is hoisted out of the render block and assigned once at mount.
          // `{connected ? 'ws connected' : 'ws offline'}` read "ws connected"
          // with the API stopped, and across a reload.
          //
          // Mesa's default confidence reports that only when the file watches
          // some OTHER path on the same import — intent is then clear and the
          // omission is an oversight. A component that watches nothing at all is
          // the shape that actually shipped the bug, and default says nothing
          // about it. Measured over the 97 components in this repo's apps:
          // 4 warnings, all on `resource.gate.<method>`, a level number the
          // schema fixes. Suppress one with `$: <path>` or read it in a `var`.
          externalReactivityHints: 'strict',
          filename: id,
          dev: isDev,
          warning: (w) => direct.push(typeof w === 'string' ? w : (w.message ?? String(w))),
          loc: preview || (isDev && inspectOn(mesaOptions)),
          locRoot: root,
          // Not dev-only: a compile error names its line through this map too,
          // and a build without it named a line short by the frontmatter. A
          // `.md` file's prose stamps go through it as well, past the script
          // block an auto-import synthesizes.
          locLines: locLines(source, content),
          // Everything the app configured, including any `externalSignals` of
          // its own. Sierra declares NONE: it exports no module-level signal, so
          // it has nothing to tell the compiler about (`FJS-060`). The map is an
          // app-facing escape hatch for a third-party package that does export
          // one — and `test/no-module-signals.test.js` is what keeps this
          // package from quietly becoming such a package again.
          ...mesaOptions,
          // Which file a `.md` file's `layout:` means (markdown-layouts.js).
          ...(sierraContext?.markdownLayouts ? { layouts: sierraContext.markdownLayouts } : {}),
        })

        if (sierraContext) {
          // ctx.islands is deliberately NOT collected here.
          //
          // It used to be, into sierraContext.islandMap, which nothing ever read —
          // the same populated-and-unused state that hid Mesa's own ctx.islands for
          // months. The island list the build actually uses is gathered by the
          // PRERENDERER (src/build/prerender.js), and has to be: this hook sees
          // every .mesa Vite transforms, which is the whole route tree, while only
          // `render: static` routes get prerendered and only those pages carry
          // markers. A map keyed on everything transformed would over-report.
          sierraContext.staticMap.set(id, ctx.isStatic ?? false)

          // If this is a layout file, extract its export let props
          // so warnDuplicateSnippets can check for conflicts
          if (isLayoutFile(id)) {
            const props = extractLayoutProps(source)
            sierraContext.layoutPropMap.set(id, props)
          }
        }

        // Compiler ERRORS fail the transform.
        //
        // They used to be dropped on the floor: the compiler filled
        // `analysis.errors`, this plugin read only `warnings`, and Vite served
        // the half-compiled module. A page with five `bind:` errors in it
        // rendered, looked right, and silently did not write anything back —
        // which is the worst of both worlds, because the compiler HAD caught it
        // and said so to nobody.
        if (ctx.analysis?.errors?.length) {
          const rel = id.replace(process.cwd() + '/', '')
          throw new Error(
            `[Mesa] ${ctx.analysis.errors.length} error(s) in ${rel}:\n` +
            ctx.analysis.errors.map(e => `  • ${e}`).join('\n')
          )
        }

        // Forward Mesa compiler warnings (e.g. redundant $: path watches) to Vite
        const analysed = ctx.analysis?.warnings ?? []
        const echoed = new Set(analysed.map((w) => `Warning: ${w}`))
        const held = hold && !isDev && sierraContext ? new Set(ctx.analysis?.reactivityHints ?? []) : new Set()
        if (held.size) holdHints(sierraContext, id, [...held])
        // Under `fli dev` a warning is a marked line naming its file, which fli
        // prints as one; Vite's own form is the message plus a Plugin and a
        // File line.
        // `positionless` strips the location, so Vite has no file to print
        // and 35 warnings in one dev server cannot be traced to a component
        // unless the message names it (`FJS-2796`).
        const warn = isDev && process.env[DEV_ENV]
          ? (msg) => console.warn(formatDevLine({ warn: { file: relative(root, id), text: msg } }))
          : (msg) => this.warn(positionless(`${msg}\n  in ${relative(root, id)}`))
        for (const w of analysed) if (!held.has(w)) warn(`[Mesa] ${w}`)
        for (const m of direct) {
          if (!echoed.has(m)) warn(`[Mesa] ${m.replace(/^Warning: /, '')}`)
        }

        // Warning 1: snippets defined in route files but not exported
        if (id.startsWith(absRoutesDir) && !isLayoutFile(id)) {
          warnUnexportedSnippets(source, id, absRoutesDir, warn)
        }

        // Declare an HMR boundary in dev so Vite stops escalating every .mesa
        // edit to a full page reload. Skipped for Sierra's own components
        // (RouterView/ChainRenderer are framework internals, not user routes)
        // and whenever the compiled shape doesn't match — better to keep the
        // old reload behavior than emit broken code.
        const wantsHMR = isDev
          && !id.includes('/node_modules/')
          && !!hmr
          && hmr.canInject(ctx.result)

        if (wantsHMR) _hmrBoundaries.add(id)
        else _hmrBoundaries.delete(id)

        return {
          code: wantsHMR ? hmr.injectHMR(ctx.result, id, root, HMR_CLIENT_ID) : ctx.result,
          map: wantsHMR ? null : (ctx.map ?? null),
        }
      } catch (err) {
        this.error(positionless(`[Sierra] Mesa compilation failed for ${id}:\n${err.message}`))
      }
    },

    configureServer(server) {
      // Receive error reports from the browser and log them to the terminal.
      // This allows coding agents and CLI tooling to see runtime Sierra errors
      // without having to inspect the browser console.
      server.ws.on('sierra:error:client', (data, client) => {
        const reset = '\x1b[0m'
        const red   = '\x1b[31m'
        const dim   = '\x1b[2m'
        const bold  = '\x1b[1m'
        const file  = data.file ? ` ${dim}${data.file}${reset}` : ''
        console.error(
          `\n${red}${bold}[Sierra] ${data.type ?? 'error'}${reset}${file}` +
          `\n${red}${data.message}${reset}`
        )
        if (data.stack) {
          const stackLines = data.stack.split('\n').slice(1, 5).join('\n')
          if (stackLines) console.error(`${dim}${stackLines}${reset}`)
        }
        console.error()
      })
    },

    handleHotUpdate({ file, server, modules }) {
      if (!MESA_EXTENSIONS.test(file)) return

      // If injectHMR gave this file a boundary, Mesa's accept handler performs
      // the update in place. Emitting sierra:hmr as well would make the client
      // re-navigate and remount the route on top of that swap. Let Vite deliver
      // the module update and stay out of the way.
      if (_hmrBoundaries.has(file)) return modules

      // Get the file path relative to the project root for the client
      const root = server.config.root
      const relativePath = file.startsWith(root)
        ? file.slice(root.length + 1)  // strip leading slash
        : file

      // Send sierra:hmr event — client re-navigates instead of full-reloading.
      // Return the affected modules so Vite re-transforms them, but suppress
      // the default full-reload by handling the update ourselves.
      server.ws.send({
        type: 'custom',
        event: 'sierra:hmr',
        data: { file: relativePath },
      })

      // Return the modules so Vite re-evaluates them (makes the new code available
      // for dynamic import), but the client WS handler drives the actual update.
      return modules
    },
  }
}
