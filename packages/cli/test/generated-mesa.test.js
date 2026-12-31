/**
 * generated-mesa.test.js — what the generators WRITE must compile.
 *
 * A generator emits component source as a string inside a `.js` file, which
 * makes it the only Mesa in this repo that nothing ever compiles: the `*.mesa`
 * globs cannot see it, `fli check` grades files on disk that do not exist until
 * somebody runs the command, and the compiler is never handed it. So a change
 * to the language lands everywhere except here, and the first person to find out
 * is whoever scaffolds the next app.
 *
 * That is not hypothetical. `FJS-D132` moved every component in the repo onto
 * the `$` door and retired the bare spelling; these templates were still
 * emitting `import { $onDestroy } from '@frontierjs/mesa/runtime'` and
 * `$onDestroy(unsubscribe)` afterwards, and every suite was green.
 *
 * The compiler is imported by relative path because `@frontierjs/cli` does not
 * depend on mesa and must not — it scaffolds apps, and mesa is the app's peer,
 * not the CLI's. Repo tests import workspace source by path anyway, since bun
 * resolves a workspace dep to a copy rather than a symlink.
 */
import { test, expect, describe } from 'bun:test'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const { compileSource } = await import(resolve(HERE, '../../mesa/src/compiler.js'))
// acorn is mesa's dependency, not this package's — reached the same way the
// compiler itself is, by path, so the CLI gains no dependency for a test.
const { parse: parseJs } = await import(resolve(HERE, '../../mesa/node_modules/acorn/dist/acorn.mjs'))
const { listPage, createPage, editPage, resourceRoutePage, routeUrl } = await import(resolve(HERE, '../core/crud-templates.js'))
const { resourceFile } = await import(resolve(HERE, '../core/resource-template.js'))
const { homePage, isStarterHome } = await import(resolve(HERE, '../core/home-template.js'))
const { makeRouteModule } = await import(resolve(HERE, '../core/scaffold/web.js'))

// What `fli make:home` writes for two models, the people last.
const HOME_AREAS = [
  { model: 'Order', service: 'orders', href: '/orders/' },
  { model: 'User',  service: 'users',  href: '/users/' },
]
const home = homePage({ title: 'Shop "Front"', summary: 'Sells things.', areas: HOME_AREAS, register: true })

// The shape `fli make:scaffold` actually passes — see commands/make/scaffold.md.
// Two imports off one file: the default export is the model's default form,
// the named one is the accessor. Both, because the pages use both.
const imports  = [
  `import Order from '../../resources/Order.mesa'`,
  `import { orders } from '../../resources/Order.mesa'`,
]
const basePath = '/orders/'
const GENERATED = {
  // Two shapes of one page, because the column set is emitted differently for
  // each and only one of them is what a scaffold writes: the ranked default
  // asks the resource at runtime, and `only` bakes the names in.
  'make:scaffold — list page': listPage({
    title: 'Orders', heading: 'Orders', newLabel: 'New Order',
    basePath, imports, res: 'orders',
  }),
  'make:scaffold — list page with a pinned column set': listPage({
    title: 'Orders', heading: 'Orders', newLabel: 'New Order',
    basePath, imports, res: 'orders', only: ['reference', 'total'],
  }),
  // What `fli admin:generate` writes: the same page plus the gate notice, the
  // per-row delete, none of which the scaffold emits.
  'admin:generate — list page': listPage({
    title: 'Orders', heading: 'Orders', newLabel: 'New Order',
    basePath, imports, res: 'orders', gate: true, rowDelete: true,
  }),
  'make:scaffold — create page': createPage({
    title: 'New Order', heading: 'New Order', submitLabel: 'Create Order',
    backLabel: 'Back to list', basePath, imports, res: 'orders', form: 'Order',
  }),
  // The admin's create page gates on session.level and is handed no session
  // module of its own, so it is the one that shipped reading `session` unbound.
  'admin:generate — create page': createPage({
    title: 'New Order', heading: 'New Order', submitLabel: 'Create Order',
    backLabel: 'All orders', basePath, imports, res: 'orders', form: 'Order', gate: true,
  }),
  'make:scaffold — edit page': editPage({
    title: 'Order', heading: 'Order', submitLabel: 'Save',
    backLabel: 'All orders', deleteLabel: 'Delete', basePath, imports, res: 'orders', form: 'Order',
  }),
  // The admin's detail page: the gate notice and the child links, none of which the scaffold's edit page carries.
  'admin:generate — detail page': editPage({
    title: 'Order', heading: 'Order', submitLabel: 'Save',
    backLabel: 'All orders', deleteLabel: 'Delete', basePath, imports, res: 'orders', form: 'Order',
    gate: true,
    childRoutesImport: "import { childRoutes } from '../_routes.js'",
  }),
  'make:resource — resource file': resourceFile('Order', 'orders'),
  // admin:generate's: a kebab-cased service is a filename, never a binding.
  'admin:generate — resource file': resourceFile('ShippingMethod', 'shipping-methods', 'shippingMethods'),
  // `fli make:route <path> --resource Order`, one per shape the path can name.
  'make:route — list':   resourceRoutePage({ path: 'orders', model: 'Order', service: 'orders' }).content,
  'make:route — create': resourceRoutePage({ path: 'orders/create', model: 'Order', service: 'orders' }).content,
  'make:route — detail': resourceRoutePage({ path: 'orders/[id]', model: 'Order', service: 'orders' }).content,
  'make:home — home page': home,
  // `fli new`'s routes/_module.mesa, one per template branch: the Shell's
  // props and snippets differ between them.
  'new — route module, auth':         makeRouteModule('Shop', true, true),
  'new — route module, api, no auth': makeRouteModule('Shop', false, true),
  'new — route module, no api':       makeRouteModule('Shop', false, false),
}

describe('what the generators write', () => {
  for (const [what, source] of Object.entries(GENERATED)) {
    test(`${what} compiles`, async () => {
      const ctx = await compileSource(source, { filename: 'Generated.mesa', css: false, debug: false })
      expect(ctx.analysis.errors, what).toEqual([])
    })

    // Invariant 15: a clean compile is not proof of valid JS.
    test(`${what} emits JavaScript that parses`, async () => {
      const ctx = await compileSource(source, { filename: 'Generated.mesa', css: false, debug: false })
      expect(() => parseJs(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' }), what).not.toThrow()
    })
  }

  // A free name compiles: `session.level` in an admin create page with no
  // import of it passed every test above and threw on the page's first render.
  test('a generated page that reads session imports it', () => {
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!/(?<![\w$.])session\./.test(source)) continue
      expect(source, `${what} reads session and never imports it`).toMatch(/import \{[^}]*\bsession\b[^}]*\} from/)
    }
  })

  // Every command that writes a Resource writes its default form, which is what
  // a create or an edit page renders. A Resource with no markup half drew every
  // admin edit page with no field and no Save.
  test('every generated resource file carries the default form', () => {
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!what.endsWith('resource file')) continue
      expect(source, what).toContain('<Form {resource}')
    }
  })

  // The specific regression, named so it cannot come back quietly.
  //
  // Which spellings are retired is READ OFF THE COMPILER, never restated here:
  // `FJS-D135` gave the five data bags a bare spelling back, and a hand-kept
  // copy of the list would have failed this suite for four of them while the
  // compiler happily accepted all four. The list that matters is DOOR_MEMBERS
  // minus SUGAR_MEMBERS, which is what the compiler itself computes.
  test('no generator emits a bare spelling the compiler refuses', async () => {
    const { readFileSync } = await import('node:fs')
    const src = readFileSync(resolve(HERE, '../../mesa/src/compiler.js'), 'utf8')
    const names = (decl) =>
      src.match(new RegExp(`const ${decl} = \\[([\\s\\S]*?)\\]`))[1]
        .match(/'(\w+)'/g).map((x) => x.slice(1, -1))
    const refused = names('DOOR_MEMBERS').filter((m) => !names('SUGAR_MEMBERS').includes(m))
    expect(refused.length, 'read no names off the compiler').toBeGreaterThan(0)

    const BARE = new RegExp(String.raw`(?<![\w$])\$(${refused.join('|')})\b`)
    for (const [what, source] of Object.entries(GENERATED)) {
      const hit = source.match(BARE)
      expect(hit?.[0] ?? null, `${what} still writes ${hit?.[0]}`).toBeNull()
    }
  })

  // A sort a page can SET and cannot SHOW is the shape that passes every test
  // asking what the table renders. <Table> derives the next direction from the
  // ordering it was handed, so a page that reports a sort without stating the
  // current one has a header that never reverses and an aria-sort stuck at
  // none — and the rows are correct the whole time, because the boundary got
  // the directive.
  test('a generated table that offers a sort states the current one', () => {
    let offered = 0
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!source.includes('onsort=')) continue
      offered++
      // The SAME directives the load sends, read off the list and never held
      // locally: a pair kept in the page disagrees with the load on the first Back.
      expect(source, `${what} takes a sort and never marks it`).toContain('orderBy={list.directives.orderBy}')
      // And it parses nothing: reading the three legal shapes is <Table>'s, off
      // one owner, because three pages did it by hand and disagreed (FJS-1077).
      expect(source, `${what} parses the orderBy itself`).not.toContain('.replace(/^-/')
    }
    expect(offered, 'no generated page offers a sort at all').toBeGreaterThan(0)
  })

  // `columns()` answers in two halves and the second one is a promise the
  // generated comment makes in words: every column the table left out, named
  // with its reason, so a column added to the schema that does not appear is
  // answerable without reading the page. A page that destructures it and never
  // renders it makes that promise and does not keep it.
  test('a generated page renders every list it asks columns() for', () => {
    let asked = 0
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!/omitted\s*=\s*ranked\.omitted/.test(source)) continue
      asked++
      expect(source, `${what} asks for omitted and never renders it`).toContain('omitted.length')
    }
    expect(asked, 'no generated page asks for the omitted half').toBeGreaterThan(0)
  })

  // A filter bar is handed BOTH halves of the URL's query, because the router
  // splits them (Invariant 10) and the bar is what puts them back together. A
  // page that passes the filters alone hands the bar a query with no sort and no
  // page size in it -- and gets one back the same way, so the first keystroke in
  // a filter box drops the sort a header just set. Nothing refuses it: the bar
  // renders, the rows are correct, and only the sort quietly disappears.
  //
  // This replaces a tripwire asserting that `const urlQuery` compiled to a
  // derivation (`FJS-1065`). The const is gone -- the bar reads `page.query` and
  // `page.directives` as props, which are pushed from an effect -- so the hazard
  // is removed rather than guarded, and what is left to protect is the pairing.
  test('a generated page hands a filter bar both halves of the query', () => {
    let handed = 0
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!source.includes('<FilterBar')) continue
      handed++
      const at  = source.indexOf('<FilterBar')
      const tag = source.slice(at, source.indexOf('/>', at))
      expect(tag, `${what} hands the bar no filters`).toContain('value={list.query}')
      expect(tag, `${what} hands the bar no directives, so a filter drops the sort`)
        .toContain('directives={list.directives}')
    }
    expect(handed, 'no generated page renders a filter bar at all').toBeGreaterThan(0)
  })

  // Nothing between <main class="screen"> and a page's components carries a
  // vertical gap, so flat siblings put the filter bar flush on the table. A
  // .stack spaces its children, and so does a .container (cards.css), which
  // the create and edit pages use to hold a form to a readable width.
  // window.confirm is a native dialog no theme reaches, and the kit's other
  // form, data-confirm, answers only under a ConfirmProvider the layout may not
  // mount -- where it is absent, the click deletes without asking.
  test('a generated delete asks through ConfirmationPopover', () => {
    let asked = 0
    for (const [what, source] of Object.entries(GENERATED)) {
      const code = source.replace(/\/\/.*$/gm, '')
      expect(code, `${what} calls window.confirm`).not.toMatch(/\bconfirm\(/)
      if (!/>Delete<\/Button>|deleteLabel|>Delete</.test(source)) continue
      if (!source.includes('service.remove(')) continue
      asked++
      expect(source, `${what} deletes without asking`).toContain('<ConfirmationPopover')
      expect(source, `${what} names the popover it renders`).toContain("from '@frontierjs/ui/components/overlay/ConfirmationPopover.mesa'")
    }
    expect(asked, 'no generated page deletes at all').toBeGreaterThan(0)
  })

  test('a generated page wraps its markup in one block that spaces its children', () => {
    for (const [what, source] of Object.entries(GENERATED)) {
      if (!source.includes('<SectionHeader')) continue
      const markup = source.slice(source.lastIndexOf('</script>') + 9).trim()
      expect(/^<div class="(stack|container narrow)">/.test(markup), `${what} has no .stack or .container around its body`).toBe(true)
      expect(markup.endsWith('</div>'), `${what} closes its .stack early`).toBe(true)
    }
  })

  // A list page is a consumer of resource.tethered() and wires none of it itself.
  // The hand-wired shape failed in silence twice: without the bare $: watch the
  // load ran once and every filter and sort was a control that did nothing, and
  // with it a generated page restated the store, the load and the URL round-trip
  // per model. And the window: more() was built, keyset and correct, and no page
  // called it, so every list stopped at the server's page size with nothing
  // saying there were more rows.
  test('a generated list page reads its state through tethered() and offers the window', () => {
    let lists = 0
    for (const [what, source] of Object.entries(GENERATED)) {
      // The home page's table is five rows of one model, not a list page: it
      // has no URL state and no window to offer.
      if (!source.includes('<Table') || what.startsWith('make:home')) continue
      lists++
      expect(source, `${what} does not use tethered()`).toMatch(/const list = \w+\.tethered\(/)
      expect(source, `${what} still wires a load by hand`).not.toMatch(/\$:\s*page\.query/)
      expect(source, `${what} still subscribes to the tether by hand`).not.toContain('useTether(')
      expect(source, `${what} never offers more rows`).toContain('{#if list.hasMore}')
    }
    expect(lists, 'no generated page renders a table at all').toBeGreaterThan(0)
  })
})

// A model under `@@transitions` changes state by a MOVE, and the generated pages
// had no way to take one: no button anywhere, while the form offered the state
// column as a select of every member (`FJS-1433`). The buttons are read off the
// schema when the page runs, so a template that named a move, a state or the
// column would be a page frozen at the moment it was written.
describe('the moves a row may make', () => {
  const pages = Object.entries(GENERATED).filter(([what]) => /list|edit|detail/.test(what) && !/resource file/.test(what))

  test('every list and detail page draws one button per move, from transitions() at runtime', () => {
    expect(pages.length).toBeGreaterThan(4)
    for (const [what, source] of pages) {
      expect(source, `${what} does not ask the resource for the moves`).toMatch(/\.transitions\(rec, level\)/)
      expect(source, `${what} offers a @system move a browser can never make`).toContain('.filter(t => !t.system)')
      expect(source, `${what} has no button per move`).toMatch(/\{#each movesOf\(record, session\.level\) as t \(t\.name\)\}/)
      expect(source, `${what} does not call the move by its name`).toContain('.service.invoke(t.name, key)')
      expect(source, `${what} labels a button with the identifier`).toContain('>{t.label}</Button>')
    }
  })

  test('a move shows at once and is put back on a refusal, and the refusal is said', () => {
    for (const [what, source] of pages) {
      expect(source, `${what} does not move the row's node`).toContain('.mutate(key, { [t.field]: t.to }')
      expect(source, `${what} swallows a refused move`).toMatch(/catch \(e\) \{ (error|failed) = e\.message \}/)
    }
  })

  test('a page with no session of its own grades against sierra\'s, and watches it once', () => {
    for (const [what, source] of pages) {
      const own = source.includes("from '../../session.js'")
      expect(source.includes("import { session } from '@frontierjs/sierra/resource'"), what).toBe(!own)
      expect(source.match(/^\s*\$: session\.level$/gm)?.length, `${what} watches the level ${source.match(/^\s*\$: session\.level$/gm)?.length} times`).toBe(1)
    }
  })

  // The page cannot read api/src/services, so it drew Save and Delete on a
  // service that offered neither, and both answered 405 on click (`FJS-4666`).
  // Each button sits under the resource's own offers(op); asked of a service
  // whose `methods:` is find, get, create, neither condition holds.
  //
  // And under can(): a signed-in USER was offered Delete on a model whose gate
  // wants OWNER, confirmed it, and was answered with a refusal (`FJS-5044`).
  test('a detail page draws Save and Delete only where the service offers the call and the gate allows it', () => {
    const service = (methods, need) => ({ offers: (op) => methods.includes(op), can: (op, level) => level >= need[op] })
    const all  = ['find', 'get', 'create', 'patch', 'remove']
    const need = { update: 4, delete: 6 }
    const drawn = (cond, orders, level) => new Function('orders', 'session', `return ${cond}`)(orders, { level })
    for (const [what, source] of pages.filter(([w]) => /edit|detail/.test(w))) {
      const actions = source.match(/\{#snippet actions\(\)\}([\s\S]*?)\{\/snippet\}\s*<\/Order>/)?.[1] ?? ''
      const guard = (button) => {
        const at = actions.indexOf(button)
        const open = [...actions.slice(0, at).matchAll(/\{#if ([^}]+)\}/g)].at(-1)
        const closed = open && actions.slice(open.index, at).includes('{/if}')
        return open && !closed ? open[1] : null
      }
      const save = guard('<Button type="submit">')
      const del  = guard('<ConfirmationPopover')
      expect(save, `${what} draws Save unguarded`).toBeTruthy()
      expect(del,  `${what} draws Delete unguarded`).toBeTruthy()
      for (const cond of [save, del])
        expect(drawn(cond, service(['find', 'get', 'create'], need), 6), `${what} not offered: ${cond}`).toBe(false)
      const at = level => [save, del].map(cond => drawn(cond, service(all, need), level))
      expect(at(0), `${what} as a visitor`).toEqual([false, false])
      expect(at(4), `${what} as a user`).toEqual([true, false])
      expect(at(6), `${what} as an owner`).toEqual([true, true])
    }
  })

  test('no generated file cites a framework issue, ruling or invariant', () => {
    for (const [what, source] of Object.entries(GENERATED))
      expect(source.match(/FJS-D?\d+|\binvariant \d+/i)?.[0] ?? null, what).toBe(null)
  })

  // Every model has these three and they say little about one row, so the
  // resource file leaves them out where its owner can see and undo it. The
  // page's "Not shown" line is for a column nobody chose to leave out.
  test('a resource leaves id and the timestamps out of its lists, and the page does not report them', () => {
    expect(GENERATED['make:resource — resource file']).toContain("columns: { except: ['id', 'createdAt', 'updatedAt'] }")
    const line = GENERATED['make:scaffold — list page'].match(/omitted = (ranked.*)\n/)[1]
    const omitted = new Function('ranked', `return ${line}`)({ omitted: [
      { name: 'id', reason: 'excluded by the caller' },
      { name: 'updatedAt', reason: 'excluded, but no such field on this model' },
      { name: 'notes', reason: 'beyond the 6-column limit (ranked rest)' },
    ] })
    expect(omitted.map(o => o.name)).toEqual(['notes'])
  })

  // A list opened to visitors through publicRoutes offered them New, and the
  // create behind it wants a sign-in (the admin's list disables it instead).
  test('a scaffolded list draws New only where the service offers create and the gate allows it', () => {
    for (const what of ['make:scaffold — list page', 'make:route — list']) {
      const cond = GENERATED[what].match(/\{#if ([^}]+)\}\s*<Button href="\/orders\/create\/">/)?.[1]
      expect(cond, `${what} draws New unguarded`).toBeTruthy()
      const drawn = (methods, level) => new Function('orders', 'session', `return ${cond}`)(
        { offers: op => methods.includes(op), can: (op, l) => l >= { create: 4 }[op] }, { level })
      expect(drawn(['find', 'create'], 0), `${what} as a visitor`).toBe(false)
      expect(drawn(['find', 'create'], 4), `${what} as a user`).toBe(true)
      expect(drawn(['find'], 4), `${what} not offered`).toBe(false)
    }
  })

  // A visitor's socket is closed until a page needs it, so the dot told
  // somebody on a working app that it was Offline.
  test('the auth shell draws the connection dot for a signed-in caller only', () => {
    const shell = GENERATED['new — route module, auth']
    const member = shell.match(/\{#if session\.user\}([\s\S]*?)\{:else\}/)[1]
    expect(shell.match(/<Dot /g).length).toBe(1)
    expect(member).toContain('<Dot ')
  })

  test('a detail page with no moves draws no empty cluster', () => {
    for (const [what, source] of pages.filter(([w]) => /edit|detail/.test(w))) {
      expect(source, what).toContain('{#if record && movesOf(record, session.level).length}')
    }
  })

  // The heading read 'Zone 3f2a9c…' on every generated detail page of a model
  // keyed by uuid, though the model said which column names it (maidtech 7d).
  test('a detail page is headed by the row\'s name where the model names one, and its delete says it', () => {
    for (const [what, source] of pages.filter(([w]) => /edit|detail/.test(w))) {
      expect(source, what).toMatch(/const name = \(record && \w+\.labelSource !== 'fallback' && record\[\w+\.labelField\]\) \|\| null/)
      expect(source, what).toMatch(/<SectionHeader title=\{name \?\? '[^']+ ' \+ id\}/)
      expect(source, what).toContain("<ConfirmationPopover title={'Delete ' + (name ?? id) + '?'}")
    }
  })

  test('the template names no move, state or column', () => {
    for (const [what, source] of pages) {
      expect(source, what).not.toMatch(/invoke\('/)
      // `.status` as a property is the HTTP status on record().error, not a column.
      expect(source, what).not.toMatch(/(?<!\.)\bstatus\b/)
    }
  })
})

// `fli make:route --resource` wrote ONE page for every path — a list under a
// detail route's heading, no form on a create route, a runtime import that does
// not exist, and a list file beside the directory its own next example creates
// (`FJS-1261`).
describe('make:route --resource', () => {
  const route = (path) => resourceRoutePage({ path, model: 'Order', service: 'orders' })

  test('the path names which of the three pages it writes', () => {
    expect(route('orders').kind).toBe('list')
    expect(route('orders/create').kind).toBe('create')
    expect(route('orders/[id]').kind).toBe('detail')
    const [list, create, detail] = ['orders', 'orders/create', 'orders/[id]'].map((p) => route(p).content)
    expect(new Set([list, create, detail]).size).toBe(3)
    expect(detail).toContain('page.params.id')
    expect(create).toContain('<Order')
    expect(list).toContain('columns()')
  })

  test('a list lands as index.mesa, so the detail and create routes can sit beside it', () => {
    expect(route('orders').file).toBe('orders/index.mesa')
    expect(route('orders/index').file).toBe('orders/index.mesa')
    expect(route('orders/[id]').file).toBe('orders/[id].mesa')
    expect(route('admin/orders').file).toBe('admin/orders/index.mesa')
  })

  // `make:route tasks/inbox/index` printed /tasks/inbox/index/ for a file that
  // serves /tasks/inbox/ (`FJS-2017`).
  test('the URL printed is the one the file is served at', () => {
    expect(routeUrl('tasks/inbox/index')).toBe('/tasks/inbox/')
    expect(routeUrl('tasks/inbox/index.mesa')).toBe('/tasks/inbox/')
    expect(routeUrl('index')).toBe('/')
    expect(routeUrl('users/[id]')).toBe('/users/:id/')
    expect(routeUrl('docs/[...rest]')).toBe('/docs/*/')
    expect(routeUrl('searchIndexes/index.mesa')).toBe('/searchindexes/')
    expect(routeUrl(route('tasks/inbox/index').file)).toBe('/tasks/inbox/')
  })

  test('each import reaches src/resources from where the file lands', () => {
    expect(route('orders').content).toContain(`from '../../resources/Order.mesa'`)
    expect(route('admin/orders/[id]').content).toContain(`from '../../../resources/Order.mesa'`)
    expect(route('admin/orders/[id]').content).toContain(`href="/admin/orders/"`)
  })

  test('a detail route keyed by anything but [id] is refused, not written with an undefined id', () => {
    expect(route('orders/[slug]').error).toContain('[id]')
  })

  // Sierra's scanner serves `routes/searchIndexes/` at /searchindexes/, so a
  // two-word model's every New, Open and Back link landed on the 404 (`FJS-1821`).
  test('a link names the URL the scanner serves its directory at, not the directory', () => {
    const page = (path) => resourceRoutePage({ path, model: 'SearchIndex', service: 'searchIndexes' })
    expect(page('searchIndexes').file).toBe('searchIndexes/index.mesa')
    expect(page('searchIndexes').content).toContain(`href="/searchindexes/create/"`)
    expect(page('searchIndexes/create').content).toContain(`href="/searchindexes/"`)
    expect(page('Admin/searchIndexes/[id]').content).toContain(`href="/admin/searchindexes/"`)
    for (const p of ['searchIndexes', 'searchIndexes/create', 'searchIndexes/[id]']) {
      expect(page(p).content, p).not.toContain('/searchIndexes/')
    }
  })
})

describe('make:home', () => {
  test('replaces the tour fli new writes and nothing else', () => {
    expect(isStarterHome('  // ─── the tour ──────────\n')).toBe(true)
    expect(isStarterHome(home)).toBe(false)
  })

  test('imports each area\'s own Resource and links its list page', () => {
    expect(home).toContain("import { orders } from '@/resources/Order.mesa'")
    expect(home).toContain("{ resource: orders, href: '/orders/', label: \"Orders\", one: \"Order\" }")
  })

  test('the title and summary are JS strings, so a quote in either cannot break the page', () => {
    expect(home).toContain('const title   = "Shop \\"Front\\""')
    expect(home).toContain('const summary = "Sells things."')
  })

  test('the template names no state, field or column: the machine is read off the Resource', () => {
    expect(home).toContain('rule?.transitions')
    expect(home).toContain('.columns()')
    expect(home).toContain("replace(/^\\w/, c => c.toUpperCase())")
    expect(home).not.toMatch(/status|createdAt: /)
  })

  test('the register link is offered only where the app has the page', () => {
    expect(home).toContain('href="/register/"')
    expect(homePage({ title: 'X', areas: HOME_AREAS })).not.toContain('href="/register/"')
  })
})

// FJS-2874. On an @@extensible model the schema cannot name one workspace's
// custom fields; the resource learns them from `declaredFields()`, and
// `columns()` / `filters()` name none before it has answered. A list that asks
// once at setup therefore shows no custom column and no custom filter, ever.
// And the column a declared key becomes is named `fields.<key>`, a path into
// the Json column, so a cell read as `record[c.name]` is undefined even once
// the column exists.
describe('a generated list on an @@extensible model', () => {
  const lists = Object.entries(GENERATED).filter(([, s]) => s.includes('.columns('))
    .filter(([what]) => what.includes('list page'))

  test('asks again once declaredFields() has answered', () => {
    expect(lists.length).toBeGreaterThan(0)
    for (const [what, source] of lists) {
      const at = source.indexOf('declaredFields()')
      expect(at, `${what} never awaits declaredFields()`).toBeGreaterThan(-1)
      // The ask has to sit in a function the answer re-runs, never once at setup.
      expect(source, `${what} asks columns() once at setup`).not.toMatch(/^\s*const \{ columns: cols/m)
      expect(source, `${what} asks filters() once at setup`).not.toMatch(/^\s*const \{ filters, search \}/m)
    }
  })

  test('reads a cell by the path its column names', () => {
    for (const [what, source] of lists) {
      expect(source, `${what} reads a cell by flat name`).not.toContain('record[c.name]')
    }
  })
})

// FJS-2876. The detail page's facts and the home page's recent table read the
// same ranked columns a list does, and so meet the same two faults: the
// ranking is asked once at setup, before declaredFields() has answered, and a
// declared key is a column named `fields.<key>`, which no flat record[name]
// reaches.
describe('a generated detail page and home page on an @@extensible model', () => {
  const pages = Object.entries(GENERATED)
    .filter(([what]) => what.includes('edit page') || what.includes('detail page') || what.startsWith('make:home'))

  test('asks again once declaredFields() has answered', () => {
    expect(pages.length).toBeGreaterThan(0)
    for (const [what, source] of pages) {
      expect(source, `${what} never awaits declaredFields()`).toContain('declaredFields()')
      expect(source, `${what} asks summary() once at setup`).not.toMatch(/^\s*const \{ columns: facts \}/m)
      expect(source, `${what} asks columns() once at setup`).not.toMatch(/^ {2}const (read|shown|columns)\b/m)
    }
  })

  test('reads a cell by the path its column names', () => {
    for (const [what, source] of pages) {
      expect(source, `${what} reads a cell by flat name`).not.toContain('record[c.name]')
    }
  })
})

// FJS-2970: make:component and make:resource are command files, so their
// output is not importable. Read the source: neither may tell a developer Sierra
// has no `@/` alias (appAliasPlugin provides it), and the component template
// styles with the css package's own button, not a raw hex (Invariant 13).
describe('make:component / make:resource text', async () => {
  const { readFileSync } = await import('node:fs')
  const read = (f) => readFileSync(resolve(HERE, '../commands/make', f), 'utf8')

  test('neither command says Sierra has no @/ alias', () => {
    for (const f of ['component.md', 'resource.md']) {
      expect(read(f), f).not.toMatch(/no\s+`?@\/`?\s+alias|resolves no\s+`?@\/`?/)
    }
  })

  test('the component template writes onclick and no raw color', () => {
    const src = read('component.md')
    expect(src).not.toContain('on:click')
    expect(src).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
  })
})
