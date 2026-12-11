---
title: make:route
description: Scaffold a Mesa route — optionally wired to a Resource, with a co-located component
alias: mkroute
examples:
  - fli mkroute users/edit
  - fli mkroute users/[id]
  - fli mkroute invoices --resource Invoice
  - fli mkroute invoices/[id] --resource Invoice --component InvoiceCard --open
  - fli mkroute admin --layout
args:
  -
    name: path
    description: Route path relative to src/routes/ (e.g. users/edit or users/[id])
    required: true
flags:
  resource:
    char: r
    type: string
    description: Wire the page to the Resource for this model (PascalCase model name)
    defaultValue: ''
  component:
    char: c
    type: string
    description: Also create a named Mesa component in src/components/
    defaultValue: ''
  layout:
    char: l
    type: boolean
    description: Write _module.mesa — a layout wrapping this directory and everything under it — instead of a page
    defaultValue: false
  open:
    char: o
    type: boolean
    description: Open all created files in editor after scaffolding
    defaultValue: false
---

<script>
import { mkdirSync, writeFileSync, existsSync } from 'fs'
import { resolve, dirname, basename } from 'path'

const { frontmatterValue } = await import(resolve(global.fliRoot, 'core/compiler.js'))

// A literal closing script tag ends this block — core/compiler.js extracts it
// with a non-greedy match and does not care that the tag is inside a string.
const SC = '<' + '/script>'

const { servicePlural } = await import(resolve(global.fliRoot, 'core/resource-template.js'))

const toLabel = (name) => name
  .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  .replace(/[_-]/g, ' ')
  .replace(/\b\w/g, c => c.toUpperCase())
  .trim()

// ─── A plain page ─────────────────────────────────────────────────────────────
// Frontmatter is the route's meta: the scanner reads it into the route table and
// the router puts it on `page.meta`. `title` is the conventional key.

const makePage = (title, params) => {
  const head = params.length
    ? `  import { page } from '@frontierjs/sierra/router'\n\n` +
      `  // Params come from the filename. They are read once at setup because\n` +
      `  // navigating to a different one remounts the component.\n` +
      params.map(p => `  const ${p} = page.params.${p}`).join('\n') + '\n'
    : `  // Nothing imported yet. \`page\` from '@frontierjs/sierra/router' carries\n` +
      `  // params, meta and the matched route; a Resource carries the data.\n`

  const body = params.length
    ? params.map(p => `<p>${p}: {${p}}</p>`).join('\n')
    : '<p>New route.</p>'

  return `---
title: ${frontmatterValue(title)}
---
<script>
${head}${SC}

<h1>${title}</h1>

${body}
`
}

// ─── A page wired to a Resource ───────────────────────────────────────────────
// The list, create and detail pages `make:scaffold` writes, from the one module
// that writes them — which of the three is read off the path's last segment.

const { resourceRoutePage, routeUrl } = await import(resolve(global.fliRoot, 'core/crud-templates.js'))

// ─── A layout ─────────────────────────────────────────────────────────────────
// _module.mesa wraps this directory and everything under it. Layouts nest: this
// one composes inside any layout above it rather than replacing it.

const makeLayout = (title) => `---
title: ${frontmatterValue(title)}
---
<script>
  import { page, isActive } from '@frontierjs/sierra/router'

  // isActive() reads the route inside a call, which a template does not
  // follow: each link leads with the path, and this is the watch it needs.
  $: page.route
${SC}

<nav class="cluster">
  <a class="navlink" href="/" aria-current={(page.route, isActive('/', { exact: true })) ? 'page' : undefined}>Home</a>
</nav>

<main><slot /></main>
`

// ─── A co-located component ───────────────────────────────────────────────────

const makeComponent = (name) => `<script>
  // A component takes props with \`export let\`. The route scanner classifies a
  // PascalCase or _underscore-prefixed name as a component, not a page, so this
  // file can live beside the routes that use it.
  export let label = '${name}'
${SC}

<div class="wrap">{label}</div>

<style>
  .wrap { display: block }
</style>
`
</script>

Creates a page under `src/routes/`. The filename is the URL: `users/edit.mesa`
serves `/users/edit/` and `users/[id].mesa` serves `/users/:id/`. A name
starting with a capital letter or an underscore is classified as a **co-located
component** rather than a page — that is how a component lives beside the routes
that use it.

`--layout` writes `_module.mesa` instead: a layout wrapping this directory and
everything beneath it. Layouts nest rather than replace.

`--resource Invoice` wires the page to `src/resources/Invoice.mesa`, and the
path's last segment says which page it is — the same three `fli make:scaffold`
writes. `invoices/[id]` is the detail page, `invoices/create` the create page
rendering `<Invoice />` as its form, and anything else the list, written as
`invoices/index.mesa` so the other two can live beside it — and writing the list
writes `create.mesa` and `[id].mesa` there too, since its New button and its
rows link to them; one already present is kept. It does not write the
resource — `fli make:resource` owns that template, and this command tells you to
run it when the resource is missing.

A page never lands beside a directory of the same name, which is a route
conflict the build refuses: `users` becomes `users/index.mesa` when `users/`
exists, and a route under `users/` is refused, naming the move, when
`users.mesa` does.

```js
const created = []
const editor  = process.env.EDITOR || 'vi'

// ─── The route file ───────────────────────────────────────────────────────────

const raw  = arg.path.replace(/\.(mesa|md)$/, '').replace(/^\/+|\/+$/g, '')

const display = toLabel(basename(raw).replace(/^\[\.\.\./, '').replace(/^\[/, '').replace(/\]$/, ''))

// Params the scanner will pull out of this path — [id] and [...rest] alike.
const params = raw.split('/')
  .filter(seg => /^\[.+\]$/.test(seg))
  .map(seg => seg.replace(/^\[\.\.\./, '').replace(/^\[/, '').replace(/\]$/, ''))

const model   = flag.resource ? flag.resource.charAt(0).toUpperCase() + flag.resource.slice(1) : ''
const service = model ? servicePlural(model) : ''
const wired   = model && !flag.layout ? resourceRoutePage({ path: raw, model, service }) : null

if (wired?.error) {
  log.error(`${raw}: ${wired.error}`)
  return
}

// `x.mesa` beside `x/` is a route conflict the build refuses. A page whose
// directory already exists becomes its index; a file standing where this one
// needs a directory is the user's, so it is named rather than moved — moving
// it would break every relative import in it.
let file = wired ? resolve($.paths.webPages, wired.file)
         : flag.layout ? resolve($.paths.webPages, raw, '_module.mesa')
         : resolve($.paths.webPages, raw + '.mesa')

if (!wired && !flag.layout && existsSync(resolve($.paths.webPages, raw))) {
  file = resolve($.paths.webPages, raw, 'index.mesa')
}

const rel     = file.slice(resolve($.paths.webPages).length + 1).split(/[\\/]/)
const blocker = rel.slice(0, -1)
  .map((_, i) => rel.slice(0, i + 1).join('/') + '.mesa')
  .find(f => existsSync(resolve($.paths.webPages, f)))

if (blocker) {
  const dir = blocker.replace(/\.mesa$/, '')
  log.error(`${blocker} exists, and this route needs ${dir}/ — Sierra refuses both.`)
  echo(`    Move it to ${dir}/index.mesa (one more ../ on each relative import), then run this again.`)
  return
}

const content = wired       ? wired.content
              : flag.layout ? makeLayout(display)
              :               makePage(display, params)

if (flag.dry) {
  log.dry(`Would create route:     ${file}`)
} else if (existsSync(file)) {
  log.error(`${file} already exists — delete it or edit it directly`)
  return
} else {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, 'utf8')
  log.done(`Created route:     ${file}`)
  created.push(file)
}

// The list's New button links `<list>/create/` and each row `<list>/<id>/`;
// a list written alone made both a 404. A sibling someone already wrote is
// theirs and is kept.
if (wired?.kind === 'list') {
  const listPath = wired.file.replace(/\/index\.mesa$/, '')
  for (const leaf of ['create', '[id]']) {
    const sibling = resourceRoutePage({ path: `${listPath}/${leaf}`, model, service })
    const target  = resolve($.paths.webPages, sibling.file)
    if (flag.dry) log.dry(`Would create route:     ${target}`)
    else if (existsSync(target)) log.info(`${sibling.file} already exists — skipping`)
    else {
      writeFileSync(target, sibling.content, 'utf8')
      log.done(`Created route:     ${target}`)
      created.push(target)
    }
  }
}

// ─── Named component ──────────────────────────────────────────────────────────

if (flag.component) {
  const cname    = flag.component.replace(/\.mesa$/, '')
  const compPath = resolve($.paths.webComponents, cname + '.mesa')

  if (flag.dry) {
    log.dry(`Would create component: ${compPath}`)
  } else if (existsSync(compPath)) {
    log.info(`Component ${cname}.mesa already exists — skipping`)
  } else {
    mkdirSync(dirname(compPath), { recursive: true })
    writeFileSync(compPath, makeComponent(cname), 'utf8')
    log.done(`Created component: ${compPath}`)
    created.push(compPath)
  }
}

// ─── Report ───────────────────────────────────────────────────────────────────

echo('')

if (!flag.layout) {
  echo(chalk`  {dim URL:} {cyan ${routeUrl(rel.join('/'))}}`)
}

// The route imports the resource whether or not it exists; say so rather than
// letting the dev server be the one to mention it.
if (flag.resource && !existsSync(resolve($.paths.webResources, `${model}.mesa`))) {
  echo('')
  log.warn(`The page imports resources/${model}.mesa, which does not exist yet:`)
  echo(chalk.cyan(`    fli make:resource ${model}`))
}

echo('')
echo(chalk`  {dim A running dev server picks the new page up on its own; no restart needed.}`)
echo('')

if (flag.open && created.length && !flag.dry) {
  for (const f of created) $.exec({ command: `${editor} "${f}"` })
}
```
