/**
 * build/index.js — createSierraViteConfig
 *
 * The main entry point for Sierra's Vite integration.
 * Returns a complete Vite config object from a sierra.config.js.
 *
 * Usage in vite.config.js:
 *   import { defineConfig } from 'vite'
 *   import { createSierraViteConfig } from 'sierra/build'
 *   import config from './config/sierra.config.js'
 *   export default defineConfig(createSierraViteConfig(config))
 *
 * @module sierra/build
 */

import { basename, resolve, isAbsolute, relative } from 'path'
import { readdir, rm, writeFile } from 'fs/promises'
import { mesaPlugin, prepareForCompile, inspectOn, locLines } from './mesa-plugin.js'
import { devtoolsPlugin } from '../devtools/plugin.js'
import { scannerPlugin, scanRoutes } from './scanner-plugin.js'
import { schemaPlugin }  from './schema-plugin.js'
import { localDbPlugin, localDbWorkerPlugins } from './local-db-plugin.js'
import { virtualSierraPlugin, oneSierraPlugin, storagePrefix } from '../virtual/virtual-sierra.js'
import { runPostBuild } from '../postbuild/index.js'
import { prerenderRoutes } from './prerender.js'
import { buildIslandBundle, buildHydrateBundle, injectIntoPages, islandPageSources } from './island-bundle.js'
import { pruneUnreachable, bundleUnreachable, minifyKept } from './prune-unreachable.js'
import { autoImportPlugin } from './auto-import-plugin.js'
import { markdownLayoutsPlugin } from './markdown-layouts.js'
import { expandGlobs } from './glob-expand.js'
import { appAliasPlugin } from './app-alias-plugin.js'
import { staticDataPlugin } from './static-data-plugin.js'
import { documentShellPlugin, appWritesSkipLink } from './document-shell.js'
import { browserRoutes, clientEntryTags, writeBrowserShells } from './browser-shell.js'
import { fsAllowPlugin } from './fs-allow-plugin.js'
import { widgetDevPlugin } from './widget-build.js'
import { envFlagsPlugin } from './env-flags-plugin.js'
import { askPlugin } from './ask-plugin.js'
import { devlinePlugin } from './devline-plugin.js'
import { configWatchPlugin } from './config-watch-plugin.js'
import { functionsPlugin } from './functions-plugin.js'
import { explainModuleInitFailure, shippedHints } from './warnings.js'
import { ENV_PREFIX } from './env-prefix.js'

export { ENV_PREFIX }
import { beginBuildImports, importAppModule } from './app-import.js'

/**
 * @typedef {Object} SierraConfig
 * @property {'spa'|'static'|'widget'} target
 * @property {string} [routesDir='src/routes']
 * @property {string} [base='/']
 * @property {string} [prefix] — the namespace `persisted()` stores every key
 *   under, as `prefix:key`. Default: the name in the nearest package.json above
 *   the Vite root; `''` stores keys bare.
 * @property {'always'|'never'|'preserve'} [trailingSlash='always']
 * @property {boolean} [preview] — a review build, `static` target only: every
 *   element is stamped `data-fjs-loc` as in dev, and `_headers` tells crawlers
 *   `noindex` (`FJS-D838`). The Cloudflare adapter ships one only as a preview.
 *   `SIERRA_PREVIEW=1` sets it when the config does not, which is how
 *   `fli site:build --preview` reaches an app's own vite.config.js.
 * @property {'spa'|'static'} [render='spa']
 * @property {string} [outDir='dist/client']
 * @property {{ dir?: string, outDir?: string, prefix?: string, minify?: boolean }} [widgets]
 *   — the `widget` target: where the widgets are (default `src/embeds`), where
 *   their scripts go (default `dist/embeds`), and the tag/class prefix every
 *   one of them takes (e.g. `mt-`). Built by `sierra widgets`, not by `vite build`.
 * @property {{ staticData?: boolean }} [dev]
 *   — `staticData` (default **true**) runs a `render: static` route's `load()`
 *   on the DEV SERVER and hands the page its JSON, so `vite dev` on a static
 *   surface shows the site with its data instead of correctly empty. The
 *   companion is never imported by the browser either way — the client gets a
 *   `fetch` to `/__sierra/static-data`, which is why this cannot re-open
 *   `FJS-543`. Dev only; a build is unaffected in every respect. Set it false
 *   for the old behavior, where every prerendered page renders `data: null`
 *   and says so once per route.
 *   **The dev server must run under bun** for an app whose loader reads its own
 *   database: `bun --bun vite`, the same reason `build:site` has always needed
 *   it.
 * @property {{ shadowDOM?: boolean }} [mesa]
 * @property {boolean} [hydratable] — a `static` build only: each page hydrates
 *   from one client root that adopts the prerendered markup, instead of
 *   mounting islands over it, so `$context` and a module store reach every
 *   component on the page. The route's `load()` data is embedded in the page.
 * @property {{ components?: string[], modules?: Record<string, string[]|object|string> }} [autoImport]
 * @property {string[]} [markdownLayouts] — directories whose `.mesa`/`.md` files
 *   are the names a `.md` file's `layout:` may say, a later directory winning a
 *   name. Unset, `layout:` is metadata and wraps nothing (see markdown-layouts.js).
 * @property {{ output?: string }} [routeTable] — where the generated route
 *   table is written (default `config/routes.js`)
 * @property {object} [junction]
 * @property {string} [db] — module exporting a Litestone client, used by the
 *   `static` target to observe what a route's `load()` reads (FJS-081). The
 *   module may default-export the client, or export it as `db` or `client`;
 *   a function export is called and awaited. Without it, a `render: static`
 *   route that reads data must declare `publishes:` in its frontmatter.
 * @property {object} [analytics]
 * @property {object} [vite]  — raw Vite overrides, merged last
 * @property {Array}  [plugins] — additional Vite plugins
 */

/**
 * Shared context passed between Sierra plugins so they can
 * communicate without re-running scans.
 *
 * @typedef {Object} SierraContext
 * @property {object|null} tree        — current route tree
 * @property {Map} staticMap           — file → ctx.isStatic boolean
 * @property {string[]} [cssAssets]    — the main bundle's stylesheets, read in writeBundle
 * @property {string[]} [jsChunks]     — the main bundle's chunks, which the island bundle's are not
 */

/**
 * A user plugin as Vite is handed it: everything but `closeBundle`, which the
 * post-build pipeline calls itself (FJS-1535). Anything that is not a plain
 * plugin object — an array, a falsy slot — passes through as Vite reads it.
 */
function withoutPostBuildHook(plugin) {
  if (!plugin || typeof plugin !== 'object' || Array.isArray(plugin)) return plugin
  if (typeof plugin.closeBundle !== 'function') return plugin
  const { closeBundle, ...hooks } = plugin
  return hooks
}

// The host of `FRONTIER_APP_URL`, where a person reaches the app, unless that is
// localhost, which Vite already allows. A malformed value allows nothing.
function appHost() {
  try {
    const { hostname } = new URL(process.env.FRONTIER_APP_URL ?? '')
    return hostname && hostname !== 'localhost' && hostname !== '127.0.0.1' ? hostname : null
  } catch { return null }
}

/**
 * Create a complete Vite config from a Sierra config object.
 *
 * @param {SierraConfig} config
 * @returns {import('vite').UserConfig}
 */
export function createSierraViteConfig(config = {}) {
  if (config.preview === undefined && process.env.SIERRA_PREVIEW === '1') config = { ...config, preview: true }
  const {
    target = 'spa',
    routesDir = 'src/routes',
    vite: viteOverrides = {},
    plugins: userPlugins = [],
    mesa: mesaOptions = {},
  } = config
  if (config.preview && target !== 'static') {
    throw new Error(`[Sierra] preview: a review build is a static site's, and this target is ${target}`)
  }
  const preview = config.preview === true
  // Under `mesa` the flag reaches every compile, and a flagged DOM compile
  // adopts its target's children as server markup -- an SPA or dev page has
  // none, so it would mount nothing it can explain.
  if (mesaOptions.hydratable !== undefined) {
    throw new Error(
      `[Sierra] mesa.hydratable: hydration is the top-level \`hydratable: true\` key, beside ` +
      `\`islands\`, which Sierra hands only to the static render and the bundle that adopts it`
    )
  }
  if (config.hydratable && target !== 'static') {
    throw new Error(`[Sierra] hydratable: a page hydrates from what a static build prerendered, and this target is ${target}`)
  }

  // Shared state between plugins
  /** @type {SierraContext} */
  const sierraContext = {
    tree: null,
    staticMap: new Map(),
    layoutPropMap: new Map(),  // layout file path → Set of export let prop names
    autoImportMap: new Map(),  // name → { kind, from, imported }
    markdownLayouts: null,     // layout name → file, when markdownLayouts is set
  }

  const sierraPlugins = [oneSierraPlugin()]

  if (target === 'spa' || target === 'static') {
    // Before the scanner: virtual:sierra embeds the generated model schemas,
    // so they must exist by the time it is built.
    sierraPlugins.push(schemaPlugin(config, sierraContext))
    // After the schema plugin, which is what produced the device projection it
    // emits, and before virtual:sierra, which names the URLs it writes.
    sierraPlugins.push(localDbPlugin(config, sierraContext))
    sierraPlugins.push(scannerPlugin(config, sierraContext))
    // Dev only (`apply: 'serve'`). A prerendered route's load() runs in Node,
    // and in dev this process IS the Node — so the page can be seen with its
    // data instead of correctly empty.
    if (config.dev?.staticData ?? true) sierraPlugins.push(staticDataPlugin(config, sierraContext))
    // index.html carries what every prerendered page does: a static app
    // states `document` once rather than again in the shell, and every target's
    // shell gets `lang` and the skip link where it wrote neither (`FJS-D836`).
    sierraPlugins.push(documentShellPlugin(config, target))
    sierraPlugins.push(virtualSierraPlugin(config, sierraContext))
    // The island bundle is a second Vite build, so it needs its own plugin
    // instances — a factory, not the array. Reusing the live instances would
    // hand the island build plugins that have already run configResolved for a
    // different config, and including postBuildPlugin itself would recurse:
    // its closeBundle is what starts the island build.
    sierraPlugins.push(postBuildPlugin(config, sierraContext, (extra = {}) => [
      // The island build is handed `root` explicitly, so the alias plugin
      // resolves `@` there exactly as it does in the main build.
      appAliasPlugin(),
      oneSierraPlugin(),
      envFlagsPlugin(),
      mesaPlugin({ ...mesaOptions, ...extra, routesDir }, sierraContext, { holdHints: target === 'static', preview }),
    ]))
  }

  // Auto-import (all targets — widget components benefit too)
  const aiPlugin = autoImportPlugin(config, sierraContext)
  if (aiPlugin) sierraPlugins.push(aiPlugin)
  const mlPlugin = markdownLayoutsPlugin(config, sierraContext)
  if (mlPlugin) sierraPlugins.push(mlPlugin)

  // Mesa compiler for all targets
  // Devtools toolbar — dev only, no bundle impact in production
  sierraPlugins.push(devtoolsPlugin(config))
  // Dev only: the site's host functions, which a build hands to the host and
  // `vite dev` would otherwise answer with the SPA fallback
  if (target === 'static') {
    const fns = functionsPlugin(config)
    if (fns) sierraPlugins.push(fns)
  }
  // Dev only: a linked checkout's worker files sit outside Vite's allow list (FJS-1601)
  sierraPlugins.push(fsAllowPlugin())
  // Dev only, under bun: an edit to sierra.config.js restarts the server (FJS-4847)
  const configWatch = configWatchPlugin()
  if (configWatch) sierraPlugins.push(configWatch)
  // Dev only: `virtual:sierra-widgets` embeds every widget, and a stylesheet
  // goes to the shadow root instead of the document (FJS-1990)
  if (target === 'widget') sierraPlugins.push(widgetDevPlugin(config.widgets))

  // `@` → the surface's own src/. A plugin rather than an alias entry below,
  // because the base is the Vite root and that is not known until the app's own
  // vite.config.js sets it. See app-alias-plugin.js.
  sierraPlugins.push(appAliasPlugin())
  // DEV/PROD follow the mode, not an ambient NODE_ENV (FJS-1232).
  sierraPlugins.push(envFlagsPlugin())

  sierraPlugins.push(mesaPlugin({ ...mesaOptions, routesDir }, sierraContext, { holdHints: target === 'static', preview }))
  // Dev only, when the app has @frontierjs/cli: shift+alt-click asks Claude.
  if (inspectOn(mesaOptions)) sierraPlugins.push(askPlugin({ tokenKey: config.junction?.tokenKey }))

  // Dev only, under `fli dev`: the boot banner as the line fli lays out.
  const devline = devlinePlugin(sierraContext)
  if (devline) sierraPlugins.push(devline)

  // Build the base Vite config per target
  const baseConfig = buildBaseConfig(config, sierraPlugins, userPlugins)

  // Merge user vite overrides last — they win over everything
  return deepMerge(baseConfig, viteOverrides)
}

/**
 * Build the base Vite config for a given target.
 */
function buildBaseConfig(config, sierraPlugins, userPlugins) {
  const {
    target = 'spa',
    base = '/',
    outDir = 'dist/client',
    routesDir = 'src/routes',
  } = config

  /** @type {import('vite').UserConfig} */
  const shared = {
    base,
    envPrefix: ENV_PREFIX,
    resolve: {
      alias: {
        // `@` is NOT here — appAliasPlugin contributes it, because it is the
        // Vite root that decides where it points and this object is built
        // before the app's config sets one.
        //
        // NOTE: @frontierjs/mesa subpath resolution is handled by the resolveId
        // hook in mesaPlugin, which resolves both bare and .js-suffixed forms to
        // absolute file paths. No aliases needed here.
      },
    },
    optimizeDeps: {
      // Keep Sierra out of esbuild's dep pre-scan: it contains .mesa files
      // esbuild cannot parse, and the Mesa plugin only runs after the scan.
      //
      // The name must be the PACKAGE name. An app that resolves sierra from
      // node_modules gets it pre-bundled otherwise: the scan dies on the first
      // .mesa, the entry is dropped from _metadata.json, and Vite still rewrites
      // every import to the deps path it never wrote — a 200 serving the SPA
      // fallback's HTML with an empty content type, which the browser refuses as
      // a module. The app is a blank screen. Nothing in this repo can see it,
      // because an app here resolves sierra to packages/ and Vite does not
      // pre-bundle a linked dependency at all.
      //
      // Mesa and UI for the same blindness, a different failure: pre-bundled,
      // UI's plain-JS entries carry their own copy of mesa/runtime while its
      // .mesa files import the raw one, so a store write reaches no {#if} and
      // ⌘K opens no palette (FJS-3837).
      exclude: ['@frontierjs/sierra', '@frontierjs/mesa', '@frontierjs/ui'],
    },
    plugins: [
      ...sierraPlugins,
      // A user plugin's `closeBundle` is Sierra's post-build hook, called with
      // `{ outDir, root, config, routeTable }` once the pages are written.
      // Vite would call it as well — first, and with no context — so the copy
      // Vite sees carries every hook but that one (FJS-1535).
      ...userPlugins.map(withoutPostBuildHook),
    ],
    server: {
      // `FRONTIER_PORT_FE` first — that is the name the port broker sets
      // (`packages/cli/core/ports.js`); `PORT` is what this file always read and
      // is nobody's answer. And `strictPort`, because vite otherwise hops to the
      // next free port in SILENCE, so the second app's drive tests the first
      // app's app. An app overrides both in its own config (`FJS-821`).
      port: parseInt(process.env.FRONTIER_PORT_FE ?? process.env.PORT ?? '3000', 10),
      strictPort: true,
      // `fli dev --host` sets it. An app config that replaces `server` rather
      // than spreading this one drops it, and the flag does nothing.
      host: !!process.env.FRONTIER_HOST,
      // Vite refuses a Host it was not told about, so a page reached through
      // `fli dev --tunnel` (which sets the app's URL to the tunnel's) is a 403.
      // A `.env` naming a deployed URL allows that host too: the app's own name.
      ...(appHost() && { allowedHosts: [appHost()] }),
      open: false,
      hmr: {
        overlay: true,
      },
      // Every route sits behind a lazy import(), so a server that transforms
      // only what the browser asks for compiles the whole first page on demand:
      // 1.7 s on a cold `fli dev` against 0.4 s once warm. Warming the entry
      // alone buys 300 ms; the routes and resources are the other second.
      // The entry is written as a pattern because vite warms a LITERAL path
      // whether it exists or not, and a surface with no `src/main.js` (widgets)
      // logged a pre-transform error on every start.
      warmup: {
        clientFiles: ['src/main.[j]s', `${routesDir}/**/*.mesa`, 'src/resources/*.mesa'],
      },
    },
    build: {
      outDir,
      cssCodeSplit: false,
      // No `minify` here. Vite's own default for a BUILD is 'esbuild' whatever
      // NODE_ENV says, so the override could only ever turn minification OFF —
      // and any shell or CI exporting NODE_ENV=development then shipped a
      // 140 KB production bundle where 53 KB was built, carrying the readable
      // route table with it. `FJS-473`'s shape one file over: the ambient
      // signal is not the question (`FJS-799`).
    },
    // A build applies `plugins` to the page and only this list to a worker.
    worker: { plugins: () => localDbWorkerPlugins(config) },
  }

  switch (target) {
    case 'spa':
      return {
        ...shared,
        build: {
          ...shared.build,
          rollupOptions: {
            // No special config — Vite's default chunking handles SPA well
          },
        },
      }

    case 'static':
      // Same Vite config as 'spa' — the difference is not in how the bundle is
      // produced but in what happens after it: postBuildPlugin's closeBundle
      // prerenders every route declaring `render: static` to its own
      // index.html. This branch used to carry a comment saying SSG "is handled
      // separately" and nothing handled it, so the target silently built an SPA.
      return {
        ...shared,
        build: { ...shared.build },
      }

    case 'widget':
      // This config is what a widget is COMPILED with — the Mesa compiler, the
      // auto-imports, the app's own plugins. It is not what emits the bundles:
      // a widget is a self-contained IIFE for a page with no bundler, so each
      // one is its own library build and `sierra widgets` runs the loop
      // (build/widget-build.js). What this branch is for on its own is `vite
      // dev` rooted at the `widgets/` surface, where that surface's own
      // index.html hosts the widgets while they are written — the app's `web/`
      // is a different Vite root with a different config and may not exist.
      //
      // `cssCodeSplit: false` is here as well as in the loop, so a dev server
      // and a build agree about where the stylesheet is.
      return {
        ...shared,
        build: {
          ...shared.build,
          outDir: config.widgets?.outDir ?? 'dist/embeds',
          cssCodeSplit: false,
        },
      }

    default:
      throw new Error(`[Sierra] Unknown target: ${target}. Must be 'spa', 'static', or 'widget'.`)
  }
}

/**
 * Deep merge two objects. `b` wins over `a` for scalar values.
 * Arrays are concatenated.
 */
function deepMerge(a, b) {
  if (!b || typeof b !== 'object') return a
  if (!a || typeof a !== 'object') return b

  const result = { ...a }

  for (const [key, bVal] of Object.entries(b)) {
    const aVal = a[key]

    if (Array.isArray(aVal) && Array.isArray(bVal)) {
      // Concatenate arrays (e.g. plugins)
      result[key] = [...aVal, ...bVal]
    } else if (
      aVal && bVal &&
      typeof aVal === 'object' && typeof bVal === 'object' &&
      !Array.isArray(aVal)
    ) {
      result[key] = deepMerge(aVal, bVal)
    } else {
      result[key] = bVal
    }
  }

  return result
}

/**
 * Post-build pipeline plugin.
 * Runs after vite build via the closeBundle hook.
 */
function postBuildPlugin(config, sierraContext, islandPlugins = () => []) {
  let root = process.cwd()
  let outDir = config.outDir ?? 'dist/client'
  let isBuild = false
  let viteAliases = {}
  // Whether this build skipped minifying its chunks: decided before the
  // bundle, checked after the prune (prune-unreachable.js).
  let unminified = false
  // Whether this build's output reached the disk. closeBundle runs after a
  // FAILED build too, and prerendering over one replaces the error that stopped
  // it with its own (`FJS-2701`). Success is recorded rather than failure:
  // Rolldown tells a plugin nothing when generateBundle or writeBundle throws —
  // no `renderError`, no argument to closeBundle (`FJS-4774`).
  let written = false

  return {
    name: 'sierra:postbuild',

    // JavaScript the prune will delete is not minified or gzip-measured first.
    // An app that states either key keeps its word; a `build.minify` of its
    // own is the FJS-799 case this must not reopen.
    async config(userConfig, { command }) {
      if (command !== 'build' || (config.target ?? 'spa') !== 'static') return
      const tree = await scanRoutes(config, userConfig.root ? resolve(userConfig.root) : process.cwd())
      if (!bundleUnreachable(tree)) return
      // A chunk minified after the bundle would leave its map describing other
      // code, so a build that asked for maps is minified by Vite.
      if (userConfig.build?.sourcemap) return
      const build = {}
      if (userConfig.build?.minify === undefined) {
        unminified = true
        build.minify = false
        // `minify: false` alone turns the stylesheet's minifier off with it,
        // and the stylesheet is the one asset every page links.
        if (userConfig.build?.cssMinify === undefined) build.cssMinify = true
      }
      if (userConfig.build?.reportCompressedSize === undefined) build.reportCompressedSize = false
      return { build }
    },

    configResolved(viteConfig) {
      root = viteConfig.root ?? process.cwd()
      viteAliases = pathAliases(viteConfig.resolve?.alias)
      outDir = resolve(root, viteConfig.build?.outDir ?? config.outDir ?? 'dist/client')
      isBuild = viteConfig.command === 'build'
    },

    // What CSS this build emitted. A prerendered page is assembled by Sierra
    // rather than by Vite's HTML transform, so nothing was linking the app's
    // stylesheet into it: `target: 'static'` shipped pages carrying every
    // @frontierjs/css class name and none of the rules. The bundle is only
    // visible in an output hook — closeBundle has no access to it — so it is
    // recorded here and read one hook later.
    //
    // writeBundle, not generateBundle: Vite's own CSS plugin emits the
    // stylesheet in ITS generateBundle, which runs after this plugin's (plugin
    // order), so reading the bundle a hook earlier saw an empty asset list and
    // linked nothing, with no error to say so.
    //
    // `order: 'post'` so that another plugin's writeBundle throwing leaves
    // `written` false.
    writeBundle: {
      order: 'post',
      handler(_opts, bundle) {
        const out = Object.values(bundle)
        sierraContext.cssAssets = out
          .filter((c) => c.type === 'asset' && c.fileName.endsWith('.css'))
          .map((c) => c.fileName)
        // This bundle's own chunks. The island bundle is a second build with its
        // own minifier, so its chunks surviving the prune says nothing about
        // the prediction; one of these surviving does.
        sierraContext.jsChunks = out.filter((c) => c.type === 'chunk').map((c) => c.fileName)
        written = true
      },
    },

    async closeBundle() {
      if (!isBuild || !written) return  // skip in dev server, and after a failed build
      written = false  // a rebuild under `--watch` answers for itself

      // One build, one record of what failed while loading — see app-import.js.
      beginBuildImports()

      // What the prerenderer actually emitted, for the post-build steps that
      // have to enumerate the site. Stays null on an SPA, where the route
      // table is the whole answer (`FJS-502`).
      let prerenderedUrls = null

      // Build a minimal route table from the tree Sierra already has
      const tree = sierraContext.tree
      if (!tree) return

      // Re-derive the flat arrays from the tree (same logic as generate-route-table)
      const allNodes = flattenTree(tree)
      const routeNodes = allNodes.filter(n => n.file !== null)

      const routeTable = {
        tree,
        all:       routeNodes.map(n => n.path),
        indexed:   routeNodes
          .filter(n => n.meta?.status !== 'draft')
          .filter(n => n.meta?.robots !== 'noindex')
          .filter(n => !n.meta?.redirect)
          .filter(n => !n.meta?.dynamic)
          .map(n => n.path),
        // The same list with the DYNAMIC exclusion left off. `indexed` drops
        // `/products/:slug/` because an SPA cannot know what it stands for; a
        // static build emitted those pages and has to be able to ask whether
        // the route they came from wanted indexing (`FJS-502`). Draft and
        // noindex still apply — those are the actual decisions.
        indexable: routeNodes
          .filter(n => n.meta?.status !== 'draft')
          .filter(n => n.meta?.robots !== 'noindex')
          .filter(n => !n.meta?.redirect)
          .map(n => n.path),
        redirects: routeNodes
          .filter(n => n.meta?.redirect)
          .map(n => [n.path, n.meta.redirect]),
      }

      // Prerender before postbuild so the emitted HTML is on disk when
      // move404 / sitemap / speculation inspect the output directory.
      //
      // Gated on target:'static', which prerenders every route but `render: spa`
      // (`FJS-D2194`). An 'spa' build prerenders nothing.
      if ((config.target ?? 'spa') === 'static') {
        const { renderComponent } = await import('@frontierjs/mesa/render-component')

        // Static safety (FJS-081): a prerendered page is public, so the build
        // has to be able to say what data went into it. The schema came from
        // schemaPlugin earlier in this same build; the client is what lets the
        // build OBSERVE a load()'s reads via $tapQuery. Without the client a
        // route that reads data is refused rather than assumed safe — see
        // build/static-safety.js.
        const safetyDb = await resolveBuildDb(config, root)

        // The trap this target sets, named rather than left to be discovered:
        // a theme class on <body> shadows the one the switcher puts on <html>
        // for every token both of them define, so the page renders one theme
        // forever and nothing errors (`FJS-501`). Warned rather than rewritten
        // — the app wrote it, and an app with no switcher is entitled to it.
        const bakedOnBody = String(config.document?.bodyClass ?? '')
          .split(/\s+/).filter((c) => /^theme-/.test(c))
        if (config.theme && bakedOnBody.length) {
          console.warn(
            `\n  [Sierra] document.bodyClass carries ${bakedOnBody.join(', ')}, and this app ` +
            `configures a theme switcher.\n` +
            `    The switcher writes <html>, so a theme class on <body> wins for every token ` +
            `both define\n    and the switch changes nothing a visitor can see. Drop it — the ` +
            `theme block already\n    puts '${config.theme.default ?? 'system'}' on <html>.\n`
          )
        }

        // The document around the body: the app's own stylesheet, plus
        // whatever `index.html` puts on <body> (a theme class, in every app
        // in this repo). Neither reaches a built page any other way.
        const doc = {
          stylesheets: (sierraContext.cssAssets ?? [])
            .map((f) => (config.base ?? '/').replace(/\/$/, '') + '/' + f),
          base: config.base ?? '/',
          bodyClass: config.document?.bodyClass,
          bodyAttrs: config.document?.bodyAttrs,
          docHead:    config.document?.head,
          docBodyEnd: config.document?.bodyEnd,
          docMeta:    config.document?.meta,
          docLinks:   config.document?.links,
          docJsonLd:  config.document?.jsonLd,
          docPage:         config.document?.page,
          titleTemplate:   config.document?.titleTemplate,
          siteDescription: config.description,
          siteUrl:         config.siteUrl,
          htmlClass: resolveHtmlClass(config),
          lang:      config.document?.lang,
        }
        // Before the prerender, whose home page overwrites the file it reads.
        const entry = await clientEntryTags(outDir)

        const pre = await prerenderRoutes({
          tree, root,
          ...doc,
          // An alias the app or a package adds to Vite resolves in dev and in
          // the bundle, so the render resolves it too (`FJS-1551`).
          aliases: viteAliases,
          routesDir: config.routesDir ?? 'src/routes',
          outDir,
          renderComponent,
          // What the Vite transform does to a file, done to every file the
          // render reads from disk, with the options it compiles under — or a
          // page that works in dev fails here (`FJS-1491`).
          // And the one thing Vite does that the render cannot: an eager
          // `import.meta.glob` becomes the static imports it stands for. Both
          // move lines, so the stamps a preview carries are mapped back.
          transformSource: (source, file) => {
            const code = expandGlobs(prepareForCompile(source, file, sierraContext.autoImportMap) ?? '', file, root)
            return { code, locLines: locLines(source, code) }
          },
          // The prerender compiles outside the plugin, so it is told where a
          // stamped path is relative to; left out, a page names the builder's
          // home directory where the island beside it names `content/…`.
          compileOptions: {
            loc: config.preview === true,
            locRoot: root,
            ...(config.mesa ?? {}),
            ...(sierraContext.markdownLayouts ? { layouts: sierraContext.markdownLayouts } : {}),
          },
          schemaDefs:   sierraContext.schemaDefs,
          schemaModels: sierraContext.schemaModels,
          db:           safetyDb,
          // Islands are the only way a `target: 'static'` page can be
          // interactive — it ships no other script — so the marker pass is on
          // for this target rather than being another flag to find.
          // A flagged page is one tree adopted from its root, so it writes no
          // island markers: a `client:*` component inside it renders as part
          // of that tree.
          islands: config.islands !== false && config.hydratable !== true,
          hydratable: config.hydratable === true,
          // What one route may take before the build stops waiting rather than
          // hanging with nothing written and nothing said (`FJS-549`).
          ...(config.prerender?.timeout !== undefined ? { timeout: config.prerender.timeout } : {}),
          // Compile temp modules inside the app so a layout's bare imports
          // resolve from the app's node_modules, not Mesa's (mesa's docs/STATIC_RENDERING.md § tmpDir).
          tmpDir: resolve(root, 'node_modules/.sierra/render'),
          warn: (m) => console.warn(`  [Sierra] prerender: ${m}`),
        })

        if (pre.written.length > 0) {
          console.log(`\n  [Sierra] Prerendered ${pre.written.length} page(s):`)
          for (const f of pre.written) console.log(`    ✓ ${f}`)
        }
        if (pre.omitted?.length) {
          console.log(`\n  [Sierra] Not prerendered, by their frontmatter:`)
          for (const o of pre.omitted) console.log(`    · ${o.route} — ${o.reason}`)
        }
        // Routes that asked for the browser, and undeclared ones the build could
        // not prerender (`FJS-D2195`). Printed whether or not the safety table
        // is: an app with no schema has no table and still has routes that threw.
        const left = browserRoutes(routeNodes, pre.fallback)
        if (left.length) {
          const shells = await writeBrowserShells({
            routes: left, entry, outDir, doc, appSkipLink: appWritesSkipLink(root),
          })
          routeTable.rewrites = shells.rewrites
          console.log(`\n  [Sierra] Rendered in the browser:`)
          for (const s of shells.served) console.log(`    · ${s.route} — ${s.reason}\n        served by ${s.by}`)
        }

        // Print what the safety check proved. A rule whose passing case is
        // invisible is a rule people assume is not running.
        if (pre.safety?.report) {
          console.log(`\n  [Sierra] Static safety — what each page may publish:`)
          console.log(pre.safety.report)
        }

        // Beside the output and not in it: it names every column a page
        // filters on, which is the build's business and not a visitor's.
        if (pre.pageReads) {
          const file = resolve(outDir, '..', 'page-reads.json')
          await writeFile(file, JSON.stringify(pre.pageReads), 'utf8')
          console.log(`\n  [Sierra] What each page read → ${relative(root, file)} (affectedPages)`)
        }

        // Islands: bundle what the prerendered pages actually used, then put a
        // script tag on the pages that use them. A page with no island keeps
        // shipping zero JavaScript.
        if (pre.islands?.length) {
          // What is in `assets/` before the island build, so what it ADDED can
          // be taken back out if it fails.
          const assetsBefore = await listAssets(outDir)
          try {
            const { build: viteBuild } = await import('vite')
            const bundle = await buildIslandBundle({
              islands: pre.islands,
              root, outDir, base: config.base ?? '/',
              plugins: islandPlugins(),
              viteBuild,
              // A prerendered page never loads `virtual:sierra`, so this entry
              // is the only thing that can tell the browser what the app's
              // theme block says (`FJS-501`).
              theme: config.theme ?? null,
              analytics: config.analytics ?? null,
              prefix: storagePrefix(config, root),
            })
            if (bundle) {
              const touched = await injectIntoPages(outDir, islandPageSources(pre.islandPages, bundle.src))
              console.log(
                `\n  [Sierra] Islands: ${pre.islands.length} component(s) → ${bundle.fileName}` +
                `\n    mounted on ${touched.length} page(s): ${pre.islands.map(i => i.component).join(', ')}`
              )
            }
          } catch (err) {
            // THROWN, not logged. This used to be caught and continued on the
            // argument that the pages are correct and merely inert — and ten
            // lines below, the sibling failure (a static route that threw while
            // rendering) throws with the opposite argument written into its own
            // comment: *a deploy with a missing page and a green log*. For a
            // storefront whose buy button is an island, inert is a shop that
            // cannot take money, and CI reads the exit code and not the log. A
            // site that genuinely does not need islands already has the escape:
            // `islands: false`, which never reaches this branch (`FJS-821`).
            //
            // The wreckage goes with it. `emptyOutDir: false` is correct — the
            // main build's output is already there — but it also meant a failed
            // island build left orphan chunks in the PUBLISHED directory, one of
            // them still carrying an unresolvable bare specifier.
            await removeOrphanIslandChunks(outDir, assetsBefore)
            err.message =
              `[Sierra] Island bundling FAILED — the prerendered pages rendered, but ` +
              `their islands would not mount, so the site would ship inert.\n` +
              `    ${err.message}`
            throw err
          }
        }
        // Hydration: one entry per route wrapper, each adopting the page the
        // server rendered from that same wrapper. Thrown on failure for the
        // reason the island build is (`FJS-821`): the pages would ship inert.
        if (pre.hydrate?.length) {
          const assetsBefore = await listAssets(outDir)
          try {
            const { build: viteBuild } = await import('vite')
            const bundle = await buildHydrateBundle({
              routes: pre.hydrate,
              root, outDir, base: config.base ?? '/',
              plugins: islandPlugins({ hydratable: true }),
              viteBuild,
              theme: config.theme ?? null,
              analytics: config.analytics ?? null,
              prefix: storagePrefix(config, root),
            })
            const touched = await injectIntoPages(outDir, bundle.pages)
            console.log(
              `\n  [Sierra] Hydration: ${bundle.entries} route entr${bundle.entries === 1 ? 'y' : 'ies'}` +
              ` → adopted on ${touched.length} page(s)`
            )
          } catch (err) {
            await removeOrphanIslandChunks(outDir, assetsBefore)
            err.message =
              `[Sierra] Hydration bundling FAILED — the prerendered pages rendered, but ` +
              `nothing would adopt them, so the site would ship inert.\n` +
              `    ${err.message}`
            throw err
          }
        }
        // A page that TRIED and threw is a broken build, not a page that opted
        // out. Both landed in `skipped`, so a render failure printed one warning
        // line among the bundler's own and the build exited 0 — and, when it was
        // the only static route, went on to blame the frontmatter for a page
        // that plainly declares `render: static`. What ships from that is a
        // deploy with a missing page and a green log.
        const broke = pre.skipped.filter(s => /^(render failed|load\(\) threw|getStaticPaths\(\) threw|head\(\) threw|document\.page\(\) threw)/.test(s.reason))
        if (broke.length) {
          throw new Error(
            `[Sierra] ${broke.length} static route(s) failed to render:\n` +
            broke.map(s => `    ${s.route} — ${s.reason}`).join('\n')
          )
        }

        // Silence is how the static target failed before — it emitted nothing
        // and said nothing. If a static build produced no pages, say so.
        prerenderedUrls = pre.urls

        if (pre.written.length === 0) {
          console.warn(
            `\n  [Sierra] target:'static' produced no pages — every route says ` +
            `\`render: spa\`, is a draft or a redirect, or fell back above.`
          )
        }
      }

      const results = await runPostBuild(config, routeTable, outDir, root, prerenderedUrls)

      // Publish only what a page can reach. Runs after postbuild, so the copies
      // it makes (404.html) are roots like any other page. `static` only: an SPA
      // is served by its index.html and every chunk it lazy-loads is reachable
      // through the entry the moment the router asks for it.
      if ((config.target ?? 'spa') === 'static') {
        const pruned = await pruneUnreachable({ outDir })
        // A chunk is recorded by its path in the output and the prune names files
        // in assets/. An undeclared route the tree gave no reason to doubt, the
        // home page included, was left to the browser, and unminified chunks are
        // readable source once published (`FJS-799`).
        const own = new Set((sierraContext.jsChunks ?? []).map((f) => basename(f)))
        const reachable = pruned.kept.filter((f) => own.has(f))
        if (unminified && reachable.length) {
          await minifyKept(outDir, reachable)
          console.log(
            `\n  [Sierra] Minified ${reachable.length} script(s) after the build — built without a minifier, ` +
            `because every route looked static, and a page rendered in the browser loads them: ${reachable.join(', ')}`
          )
        }
        if (pruned.removed.length) {
          console.log(
            `\n  [Sierra] Published ${pruned.kept.length} script(s); ` +
            `removed ${pruned.removed.length} no page can reach ` +
            `(${(pruned.bytes / 1024).toFixed(0)} KB):`
          )
          for (const f of pruned.removed) console.log(`    · ${f}`)
          if (unminified && !reachable.length) console.log(`    (built without a minifier: every route is static, so no page could reach the main bundle)`)
        }
        reportShippedHints(sierraContext, pruned.kept, root)
      }

      if (results.length > 0) {
        console.log('\n  [Sierra] Post-build:')
        for (const r of results) {
          console.log(`    ✓ ${r}`)
        }
        console.log()
      }
    },
  }
}

/**
 * Load the Litestone client the static-safety check taps (FJS-081).
 *
 * Config `db` names a module. Which export holds the client is not worth a
 * second config key, so the conventional three are tried — default, `db`,
 * `client` — and a function export is called, which covers the common
 * `export default () => createClient(…)` factory.
 *
 * ABSENT and WRONG-SHAPED return null rather than throwing. A missing client
 * does NOT make the build pass: it makes reads unobservable, and an
 * unobservable route is refused by checkRoute unless it declares `publishes:`.
 * Failing there instead would report "cannot import db.js" for what is really
 * "this page might be leaking", which sends the reader to the wrong problem.
 *
 * **A module that THREW is the case that is not ambiguous, and it fails the
 * build** (`FJS-551`). It was on the same warn-and-continue path as the other
 * two for its whole life, so the one truthful error a build ever gets — the
 * schema parse error, the missing environment variable, whatever the app's own
 * module said on its way up — was written to stderr as a warning and then
 * buried under every downstream TDZ. The same separation `FJS-439` made for a
 * route whose render threw: *nothing to emit* and *broken* are two answers.
 */
/**
 * Vite's resolved aliases the render can apply: a string key naming a path on
 * disk. A RegExp key is Vite's own plumbing, and a replacement that is a
 * package name (`react` → `preact/compat`) is Node's to resolve as written.
 *
 * @param {Array<{ find: string|RegExp, replacement: string }>|Record<string,string>|undefined} alias
 * @returns {Record<string, string>}
 */
export function pathAliases(alias) {
  const entries = Array.isArray(alias)
    ? alias.map((a) => [a.find, a.replacement])
    : Object.entries(alias ?? {})
  const out = {}
  for (const [find, replacement] of entries) {
    if (typeof find === 'string' && typeof replacement === 'string' && isAbsolute(replacement)) {
      out[find] = replacement
    }
  }
  return out
}

async function resolveBuildDb(config, root) {
  if (!config?.db) return null

  const abs = isAbsolute(config.db) ? config.db : resolve(root, config.db)
  const res = await importAppModule(abs, { shared: true })

  if (!res.ok && res.reason === 'missing') {
    console.warn(`  [Sierra] static safety: config.db '${config.db}' not found — reads cannot be checked`)
    return null
  }

  if (!res.ok) throw new Error(
    `[Sierra] static safety: '${config.db}' threw while it was loading.\n` +
    `  ${explainModuleInitFailure(res.error?.message ?? String(res.error), config.db)}\n` +
    `  The build cannot observe what a page reads without this client, and a module that ` +
    `threw is not a module that is missing — fix it, or take it out of sierra.config.js.`
  )

  let candidate = res.module.default ?? res.module.db ?? res.module.client ?? null
  if (typeof candidate === 'function') candidate = await candidate()

  if (!candidate || typeof candidate.$tapQuery !== 'function') {
    console.warn(
      `  [Sierra] static safety: '${config.db}' does not export a Litestone client ` +
      `with $tapQuery — reads cannot be checked`
    )
    return null
  }
  return candidate
}

/**
 * The class a prerendered page carries on <html>.
 *
 * `document.htmlClass` if the app stated one, and otherwise the theme it
 * declared — because on this target the theme class has to be in the FILE. A
 * prerendered page's first paint happens with no JavaScript at all, and the
 * element is <html> because that is where the switcher and the injected
 * flash-prevention script both write (theme/index.js § why the element is not
 * a knob).
 *
 * Derived rather than asked for: an author who had to write the theme class
 * into their own document block would write it onto <body>, which is the one
 * place it silently does not work — see `wrapDocument`, and `FJS-501`.
 *
 * `default: 'system'` resolves to nothing here on purpose. Which of the pair a
 * visitor gets is a question only their browser can answer, and the injected
 * <head> script answers it before paint; baking either one would be a guess
 * that is wrong half the time and cached by a CDN.
 */
function resolveHtmlClass(config) {
  const stated = config.document?.htmlClass
  if (stated) return stated

  const dflt = config.theme?.default
  if (!dflt || dflt === 'system') return ''
  return dflt
}

function flattenTree(node) {
  return [node, ...(node.children ?? []).flatMap(flattenTree)]
}

// Named exports for unit testing
export { deepMerge as _deepMerge }
// The theme class a document built outside `vite build` carries on `<html>` —
// an MCP App view (`build/mcp-build.js`) is one such document, and it must say
// the same thing a prerendered page says.
export { resolveHtmlClass }

// What `connectApp({ schema })` takes, made on the server for the OTHER app's
// `db/schema.lite` — the same tables this build registers for its own.
export { generateSchemas } from './schema-plugin.js'
// The stub that keeps the device database's worker out of a bundle that did not
// ask for one — for a build that carries the Resource and is not sierra's own,
// which is an extension's (`@frontierjs/jetty`).
export { localDbPlugin } from './local-db-plugin.js'
// Which prerendered pages one write reaches, read from the build's
// `page-reads.json` (`FJS-D1262`).
export { affectedPages } from './page-reads.js'

/**
 * Filenames currently in the build's `assets/` directory.
 *
 * The island bundle is a SECOND Vite build into the same `outDir` with
 * `emptyOutDir: false`, so its output cannot be told from the main build's by
 * looking — only by comparing before and after.
 */
async function listAssets(outDir) {
  return new Set(await readdir(resolve(outDir, 'assets')).catch(() => []))
}

/** Remove what the island build added, after it failed. */
async function removeOrphanIslandChunks(outDir, before) {
  const after = await listAssets(outDir)
  for (const name of after) {
    if (before.has(name)) continue
    await rm(resolve(outDir, 'assets', name), { force: true }).catch(() => {})
  }
}

/**
 * Print the reactivity hints a static build held, for the modules a published
 * script contains, and count the rest (`FJS-D629`). The count is printed
 * because a rule whose passing case is invisible reads as a rule that is not
 * running.
 */
function reportShippedHints(sierraContext, kept, root) {
  const { shipped, withheld } = shippedHints(sierraContext, kept)
  if (shipped.length) {
    const n = shipped.reduce((sum, s) => sum + s.hints.length, 0)
    console.warn(`\n  [Sierra] ${n} reactivity hint(s) in code a published script runs:`)
    for (const { id, hints } of shipped) {
      console.warn(`    ${relative(root, id)}`)
      for (const h of hints) console.warn(`      [Mesa] ${h}`)
    }
  }
  if (withheld) {
    console.log(
      `\n  [Sierra] ${withheld} reactivity hint(s) not printed: no published script ` +
      `contains their component, so nothing re-renders it.`
    )
  }
}
