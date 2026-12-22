/**
 * web/test/verify.mjs — drive the app in a real browser and assert what happened.
 *
 * Unit tests cannot settle the claims this example makes. "The form is
 * generated from the schema", "the delete button appears only for an admin",
 * "the notes column is absent rather than blank" are all statements about what
 * a browser ends up showing after a router, a compiler, a JSON Schema registry
 * and an HTTP round trip have all had their turn. So this clicks.
 *
 * Starts its own servers — the API on :7110 and vite on :7010, the test tier,
 * so it runs beside a dev server somebody else is holding 8010 with — and
 * stops them on every exit. A port that already answers is refused, not joined.
 *
 *   node web/test/verify.mjs
 *
 * Needs Chrome on PATH or $FRONTIER_CHROME, same as the css package's harness.
 * Exits non-zero and prints what differed.
 *
 * One harness trap: NEVER return a bare `null` from a probe. CDP serializes it
 * as {type:'object', subtype:'null'} with no `value` key at all, so it reads
 * back as `undefined` and an assertion expecting null fails for a reason that
 * has nothing to do with the page. Nulls nested inside an object survive, so
 * wrap: `return { hint: … }`.
 */

// What `fli prove` queues on: this checkout's ports and its dev database.
export const holds = ['ports', 'db']

import { PORTS, TEST_SINK_ENV } from './lib/preflight.mjs'
import { results, report } from './lib/report.mjs'
import { watchReloads } from './lib/reload.mjs'
import { keepTail, waitForServer } from './lib/serve.mjs'
import { openChrome, PAGE_AUDIT } from '../../../packages/mesa/src/drive.js'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

// A shop of its own, which under tenancy is a database of its own. A peer on
// the dev shop that reprices PRO or moves SUB-3001 between this drive's write
// and its read fails `planDetail.newWindowEmpty` for a change it never made
// (`FJS-4053`). The seed and both servers inherit it from the environment.
process.env.SHOP = 'verifydrive'

// The drive reprices PRO and changes SUB-3001's seats, which opens a window and
// issues an invoice on the seeded rows every run. Past fifty of either the
// pages stop listing the one it waits for, so the seed that stood them up puts
// them back (`FJS-1708`), on a pass and on a throw alike.
// stderr is piped, not ignored: a seed that fails under load is otherwise a bare
// "Command failed" that names neither the lock nor the table (`FJS-4041`).
const putSeedBack = () => execFileSync('bun', ['run', 'db/seed.ts'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] })

// Both servers on the test tier, so this runs beside a dev server somebody
// else is holding 8010/8110 with. Both are env-overridable.
const API_PORT = process.env.API_PORT ?? String(PORTS.apiTest)
const UI_PORT  = process.env.UI_PORT  ?? String(PORTS.uiTest)
const UI     = process.env.UI_URL  ?? `http://localhost:${UI_PORT}`
const API    = process.env.FRONTIER_API_URL ?? `http://localhost:${API_PORT}`

// ─── Servers ───────────────────────────────────────────────────────────────

const procs = []
// `detached` is what makes stopAll work. `npx vite` is a launcher: SIGTERM to
// the process this holds kills the launcher and leaves vite itself on the port,
// so the NEXT drive refuses it and says a dev server is running from an
// earlier run — which it is, and nothing said which run. Detached puts each
// server in its own process group, and stopAll signals the group.
function start(cmd, args, name, env) {
  const p = spawn(cmd, args, {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    env: { ...process.env, ...env },
  })
  p.stdout.on('data', () => {})
  p.stderr.on('data', d => { if (process.env.DEBUG) process.stderr.write(`[${name}] ${d}`) })
  procs.push(keepTail(p))
  return p
}
const stopAll = () => {
  for (const p of procs) {
    // The GROUP, negative pid. Falls back to the process itself where the
    // group is already gone, so a second call is not an error.
    try { process.kill(-p.pid, 'SIGTERM') } catch { try { p.kill('SIGTERM') } catch {} }
  }
}
process.on('exit', stopAll)
process.on('SIGINT', () => { stopAll(); process.exit(130) })

// Refuse a port that already answers rather than joining it. A dev server
// serves the code it STARTED with, so a leftover from an earlier run would be
// tested instead of this checkout — and it would pass, against the old build.
for (const [port, what] of [[API_PORT, 'the API'], [UI_PORT, 'the dev server']]) {
  let busy = false
  try { await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(500) }); busy = true } catch {}
  if (busy) {
    console.error(`port ${port} already answers — ${what} is still running from an earlier run.\n` +
                  `stop it first (\`bun run stop\`); this drive starts its own.`)
    process.exit(1)
  }
}

// Seeding is a step, not a boot side effect, so this drive takes it. Against an
// empty database every assertion below fails as "the row is not there", which
// reads as a regression in whatever was just changed.
putSeedBack()

const PORT_ENV = { API_PORT, UI_PORT, ...TEST_SINK_ENV }
const api = start('bun', ['run', 'api/index.ts'], 'api', PORT_ENV)
const web = start('npx', ['vite', '-c', 'web/config/vite.config.js'], 'web', PORT_ENV)

if (!await waitForServer(`${API}/api/health`, 'api', api)) { stopAll(); process.exit(1) }
if (!await waitForServer(UI, 'web', web))                  { stopAll(); process.exit(1) }

// A product minted per run, and the reason is a live hazard rather than
// tidiness: `Product.name` and `Product.slug` are both `@unique` and the model
// is `@@softDelete`, so a soft-deleted row KEEPS both values. A fixed pair makes
// this section pass exactly once per seed and then answer a 409 the drive does
// not check — the same shape `FJS-530` found in `verify:notify` and `FJS-546`
// found in three more. The slug is typed in CAPITALS below because the column is
// `@lower`; what gets stored is the lowercase form, and that is the assertion.
const P_RUN  = Math.random().toString(36).slice(2, 7)
const P_NAME = `CDP Tee ${P_RUN}`
const P_SLUG = `cdp-tee-${P_RUN}`

// ─── Reading the ledger from node ─────────────────────────────────────────
//
// `Order` and `Customer` read at level 1 with a row policy apiece, so the
// assertions below that check what LANDED — as opposed to what the screen
// shows — need a caller. They used to ask anonymously and be answered, which
// is the leak those gates closed: the catalog's `@@gate(0.4.4.5)` had been
// pasted onto the sales ledger.
let _staff = null
async function ledger(path) {
  _staff ??= (await (await fetch(`${API}/api/auth/login`, {
    method:  'POST',
    headers: { 'content-type': 'application/json' },
    body:    JSON.stringify({ email: 'alex@shop.test', password: 'correct-horse-battery' }),
  })).json())?.token
  return fetch(`${API}/api${path}`, { headers: { authorization: `Bearer ${_staff}` } })
}

// ─── CDP ──────────────────────────────────────────────────────────────────

const browser = await openChrome().catch((e) => { console.error(e.message); process.exit(1) })
const reload = watchReloads(browser)
const { cmd, evaluate } = browser

// The driver's own `errors` promote only a [Mesa] warning; this drive fails on
// every console error and warning, so it reads the events itself.
const consoleErrors = []
browser.on('Runtime.exceptionThrown', (p) =>
  consoleErrors.push('exception: ' + (p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text)))
browser.on('Runtime.consoleAPICalled', (p) => {
  if (['error', 'warning'].includes(p.type)) consoleErrors.push(p.type + ': ' + p.args.map(a => a.value ?? a.description ?? '').join(' '))
})

// Every screen this drive opened, graded once more at the end: the list is
// what the drive did, so a screen added above is audited without being named.
const visited = new Set()

async function goto(path) {
  visited.add(path.replace(/[?#].*$/, ''))
  await cmd('Page.navigate', { url: UI + path })
  await evaluate(`
    if (document.readyState !== 'complete')
      await new Promise(r => window.addEventListener('load', r, { once: true }));
    return true;
  `)
  // The router mounts from a module script; #app has no children until it has.
  await evaluate(`return await waitFor(() => document.querySelector('#app .shell'))`)
    .catch(async () => {
      // waitFor is installed per-navigation below; on the very first call it is
      // not there yet, so fall back to an inline poll.
      await evaluate(`
        const t0 = Date.now();
        while (Date.now() - t0 < 8000) {
          if (document.querySelector('#app .shell')) return true;
          await new Promise(r => setTimeout(r, 40));
        }
        throw new Error('the app never mounted — #app .shell absent after 8s');
      `)
    })
  await installHelpers()
}

async function installHelpers() {
  await evaluate(`
    window.waitFor = async (fn, ms = 8000) => {
      const t0 = Date.now();
      for (;;) {
        const v = await fn();
        if (v) return v;
        if (Date.now() - t0 > ms) throw new Error('waitFor timed out: ' + fn);
        await new Promise(r => setTimeout(r, 40));
      }
    };
    // Wait for a list to STOP GROWING, not to start.
    //
    // A waitFor on a nonzero count resolves on the FIRST row, and a count
    // read from there is a legal answer to a question nobody asked: an {#each}
    // building ten rows passes through five. It cost a green verify run an hour
    // after the previous one — 5 of 10 products, once, unreproducibly, which
    // reads as a paging bug in the app.
    //
    // Stable across two consecutive polls rather than a fixed sleep: a sleep
    // long enough to be safe on a loaded machine is a sleep paid on every run.
    window.settled = async (sel, ms = 8000) => {
      const t0 = Date.now();
      let last = -1;
      for (;;) {
        const n = document.querySelectorAll(sel).length;
        if (n > 0 && n === last) return n;
        if (Date.now() - t0 > ms) throw new Error('settled timed out: ' + sel + ' (last ' + n + ')');
        last = n;
        await new Promise(r => setTimeout(r, 60));
      }
    };
    window.byText = (sel, text) =>
      [...document.querySelectorAll(sel)].find(el => el.textContent.trim().includes(text));
    return true;
  `)
}

/**
 * Sign in from the header and wait for the level badge.
 *
 * Waits for the badge OR the header's error alert, because the failure that
 * actually happens is a 429: auth rate-limits login to 10 per 15
 * minutes and this file signs in twice per run, so the sixth run in a quarter
 * hour is refused. Waiting only for the badge turns that into
 * "waitFor timed out: () => byText('header .badge', 'level')", which reads like
 * a broken app rather than a limiter doing its job.
 */
async function signIn(who, level) {
  // The alert on screen BEFORE the click, because there may legitimately be
  // one: signing in from a page a stranger could not read leaves that page's
  // own 401 showing, and a helper that treats any `.alert.danger` as a failed
  // sign-in reports "Authentication required" about a sign-in that worked.
  const stale = await evaluate(`
    return document.querySelector('.alert.danger')?.textContent.trim() ?? null;
  `)
  await evaluate(`
    byText('header button', 'Sign in (${who})').click();
    await waitFor(() => byText('header .badge', 'level')
      || (document.querySelector('.alert.danger')?.textContent.trim() ?? null)
         !== ${JSON.stringify(stale)});
    return true;
  `)
  const problem = await evaluate(`
    const now = document.querySelector('.alert.danger')?.textContent.trim() ?? null;
    return { alert: now === ${JSON.stringify(stale)} ? null : now };
  `)
  if (problem.alert) {
    // The message is the SERVER's now — junction's client keeps the body of a
    // refusal rather than replacing it with the status — so this matches the
    // limiter's own sentence as well as the old "HTTP 429".
    if (/429|rate limit/i.test(problem.alert)) {
      console.error(
        `\nSign-in was rate limited (HTTP 429).\n` +
        `Login allows 10 attempts per 15 minutes and this drive signs in twice per run,\n` +
        `so roughly 5 runs in a quarter hour. Wait, or restart the API to reset the window.`
      )
      throw new Error('rate limited')
    }
    throw new Error(`sign-in failed: ${problem.alert}`)
  }
  await evaluate(`await waitFor(() => byText('header .badge', 'level ${level}')); return true;`)
}

// ─── the drive ────────────────────────────────────────────────────────────

const { got, t } = results()

// The price this run raises the PRO plan to, minted below and read by the
// assertions at the bottom. Declared here because `expected` is built outside
// the try block that assigns them.
let repriceCents = null
let repriceShown = null

try {
  // 1 ─ signed out
  await goto('/')
  t('home.heading', await evaluate(`return document.querySelector('h1').textContent.trim()`))
  t('home.signedOutAlert', await evaluate(`return !!byText('.alert.info', 'Signed out')`))
  t('nav.links', await evaluate(`return [...document.querySelectorAll('header nav .navlink')].map(a => a.textContent.trim())`))
  t('nav.current', await evaluate(`return document.querySelector('header nav [aria-current="page"]').textContent.trim()`))

  // 2 ─ public reads work with no session
  await goto('/products/')
  t('products.rows', await evaluate(`return await settled('tbody tr');`))
  // A price on this screen is a RANGE over the family's variants, which is the
  // one number no COLUMN holds — it is `@from(ProductVariant, min/max: price)`
  // on Product, answered by SQLite on the row. The list used to load every
  // variant in the shop to compute it here, so this assertion proved it read
  // two services; it now proves a derived column survives the whole crossing —
  // subquery, service, wire, table cell.
  t('products.priceRange', await evaluate(`
    return [...document.querySelectorAll('tbody tr td')].some(td => /\\$\\d+\\.\\d\\d–\\$\\d+\\.\\d\\d/.test(td.textContent));
  `))
  // `barcode String? @unique` moved to ProductVariant with the rest of the
  // buyable columns, and no screen edits a variant yet — so the claim it
  // carried is asked of the API here rather than deleted. SQLite accepts any
  // number of NULLs in a UNIQUE column and rejects a second '', which is why
  // blankToNull exists; every seeded variant leaves it unset, so a NULL that
  // had become '' would fail on the second row and there would be no
  // catalog at all.
  //
  // Asked from NODE and not from inside the page. The page can only reach the
  // API through the dev server's proxy, and this same drive is run against the
  // BUILT site by verify-build.mjs, where the preview server serves dist/ and
  // proxies nothing — the app installs no CORS, so a cross-origin fetch from
  // the page is a `TypeError: Failed to fetch` that kills the run mid-way. The
  // drive has no such limit.
  t('products.manyNullBarcodes', await (async () => {
    const r = await (await fetch(`${API}/api/productVariants?$limit=200`)).json()
    return { nulls: r.data.filter(v => v.barcode === null).length,
             none:  r.data.every(v => v.barcode !== '') }
  })())

  // ─── Stale rows from a run that did not finish ──────────────────────────
  //
  // Step 8 creates ORD-CDP-1 through the form and step 10 deletes it. A run
  // that stopped in between leaves it behind, and the next run's create is
  // refused by `@unique` — the form stays put, the drive times out waiting for
  // a navigation, and it reports as *the create page is broken*. Every other
  // drive here sweeps its own references first; this one did not, because until
  // something went wrong in the middle it never had to.
  //
  // **Since `Order` declared `@@softDelete` the sweep has to look with
  // `$withDeleted` and RELEASE the value, not delete the row again.** A deleted
  // row keeps its `@unique` values — deliberately, or `restore()` would fail
  // whenever a stranger had taken the reference in the meantime — so step 10
  // now leaves ORD-CDP-1 held by a row no ordinary read returns, and a second
  // DELETE is a no-op against something already gone. Moving the value aside is
  // the documented way out of `SoftDeletedUniqueError`, and it is what makes
  // this drive repeatable rather than green-once-per-seed.
  for (const ref of ['ORD-CDP-1', 'ORD-LIVE-1']) {
    const stale = await (await ledger(`/orders?reference=${ref}&$withDeleted=true`)).json()
    for (const row of stale.data ?? []) {
      const freed = `${ref}-X${row.id}`.slice(0, 20)
      await fetch(`${API}/api/orders/${row.id}?$withDeleted=true`, {
        method:  'PATCH',
        headers: { authorization: `Bearer ${_staff}`, 'content-type': 'application/json' },
        body:    JSON.stringify({ reference: freed }),
      })
      // Live rows are then removed as before; an already-deleted one is done.
      if (!row.deletedAt) {
        await fetch(`${API}/api/orders/${row.id}`, {
          method: 'DELETE', headers: { authorization: `Bearer ${_staff}` },
        })
      }
    }
  }

  // 3 ─ a stranger reads no customers at all
  //
  // This used to assert the field-level policy from here — `notes` is
  // `@allow(read, auth().role == 'admin')`, so the column was ABSENT rather
  // than blank for an anonymous caller. That worked because `Customer` read at
  // level 0, which is the catalog's gate on the shop's address book. The
  // field policy is still asserted, twice, at level 4 and level 5 — where the
  // rows exist and the difference is the one the policy is about.
  await goto('/customers/')
  t('customers.anonSeesNothing', await evaluate(`
    await waitFor(() => document.querySelector('tbody'));
    return {
      rows: [...document.querySelectorAll('tbody tr td:first-child')]
              .filter(td => !td.hasAttribute('colspan')).length,
      told: !!document.querySelector('.alert.danger, [data-empty], .empty-state, tbody td[colspan]'),
    };
  `))

  // 4 ─ orders list, delete disabled below level 5
  await goto('/orders/')
  // The SEEDED orders, and not every row in the table.
  //
  // This drive shares one database with the others, and two of them create real
  // orders as their whole point — `verify:jobs` sweeps one, `verify:cart`
  // checks a basket out. An exact row count made running the drives in sequence
  // a failure in whichever one ran second, reported as a transition defect. What
  // these assertions are about is the three orders the seed writes and the moves
  // each one offers, so they say so: `ORD-100x` and nothing else.
  // The tab, on a client navigation. `title: Orders` is in this route's own
  // frontmatter, and until FJS-389 the SPA never read it — every route of this
  // app showed index.html's one string, so a bookmark and a screen reader both
  // named the app instead of the page. The static target has always written a
  // real <title>; this is the half that was missing.
  t('orders.title', await evaluate(`
    await waitFor(() => document.title === 'Orders');
    return document.title;
  `))

  // ─── Signed out, the ledger is not there at all ─────────────────────────
  //
  // This used to assert the AFFORDANCES a stranger sees — every move button
  // rendered disabled, delete disabled — over a table full of real orders. That
  // was only ever possible because `Order` read at level 0, which is the
  // catalog's gate pasted onto the sales ledger: every order in the shop was
  // answerable to `curl` with no token.
  //
  // The affordance assertions are still made, twice, at level 4 and level 5 —
  // which is where they belong, because `x-gate` is about what a signed-in
  // caller may do and a stranger is not a caller with fewer buttons. What a
  // stranger gets now is nothing, and the screen has to SAY so rather than
  // render an empty table that looks like a shop with no orders.
  t('orders.anonSeesNothing', await evaluate(`
    return {
      orders: [...document.querySelectorAll('tbody tr code')]
                .filter(c => /^ORD-/.test(c.textContent.trim())).length,
      told:   !!document.querySelector('.alert.danger, [data-empty], .empty-state, tbody tr td[colspan]'),
    };
  `))

  // …and everything below is a member of staff, because there is nothing to
  // read otherwise. Sign-in used to happen further down, which only worked
  // while a stranger could read the whole ledger.
  await signIn('admin', 5)
  t('signedIn.badge', await evaluate(`return byText('header .badge', 'level').textContent.trim()`))

  // ─── Creating a product ────────────────────────────────────────────────
  //
  // `Product` is `@@gate(0.4.4.5)` — read 0, create 4 — so any signed-in
  // member of staff may. It sits HERE, right after sign-in, rather than beside
  // the level-4 section further down, because everything below the order form
  // is downstream of `ORD-CDP-1` and a section that never runs asserts nothing
  // (`FJS-558`).
  //
  // The form names no field. Every control on it comes from db/schema.lite
  // through the same registry that drives the order form, so what is asserted
  // here is the GENERATION: the five writable columns are offered, and the nine
  // the server owns are not — `id`, `createdAt`, `deletedAt`, `version`, the two
  // relations and the four `@from` aggregates all reach the browser `readOnly`
  // and the control table has no control for one.
  await goto('/products/create/')
  t('productCreate.generatedFields', await evaluate(`
    await waitFor(() => document.querySelector('form [name]'));
    const named = [...document.querySelectorAll('form [name]')].map(e => e.name);
    return {
      writable: ['name','slug','description','brand','isActive'].filter(f => named.includes(f)),
      // A single list rather than a boolean, so a failure names the column that
      // leaked rather than saying 'false'.
      serverOwned: named.filter(n => ['id','createdAt','deletedAt','version','variantCount','priceFrom','priceTo','onHand'].includes(n)),
      // The enum reaches the browser as the select's options, not as text in
      // this file.
      brandOptions: [...document.querySelectorAll('form [name=brand] option')].map(o => o.value).filter(Boolean).length > 0,
    };
  `))

  t('productCreate.saves', await evaluate(`
    const set = (n, v) => {
      const el = document.querySelector('form [name=' + n + ']');
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement
                  : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement;
      Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, v);
      el.dispatchEvent(new Event('input',  { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('name', ${JSON.stringify(P_NAME)});
    set('slug', ${JSON.stringify(P_SLUG.toUpperCase())});
    set('description', 'Written by the CDP drive.');
    const brand = document.querySelector('form [name=brand]');
    set('brand', [...brand.options].map(o => o.value).find(Boolean));
    document.querySelector('form button[type=submit]').click();
    // The form navigates to the new row on success. Waiting for the URL rather
    // than for an absence of errors: a form that silently did nothing also has
    // no error on it.
    await waitFor(() => /^\\/products\\/\\d+\\/$/.test(location.pathname));
    return true;
  `))

  // Read back through the API, which is the only side that can say what was
  // STORED. `@lower` on the column means the capitals typed above are not what
  // is in the row, and nothing in the browser would show the difference.
  const madeProduct = await (async () => {
    const r = await (await fetch(`${API}/api/products?slug=${P_SLUG}`)).json()
    return (r.data ?? [])[0] ?? null
  })()
  t('productCreate.slugWasLowered', {
    found: !!madeProduct, slug: madeProduct?.slug ?? null, name: madeProduct?.name ?? null,
  })

  // Taken away again. The name and slug are per-run so nothing collides with the
  // next run either way — this is about the CATALOG, which is a demo people
  // look at: a drive that leaves a row behind every time fills it with rubbish.
  // Soft-deleted, like any other removal here, so the row keeps its @unique
  // values and stops appearing in a list.
  if (madeProduct) {
    await fetch(`${API}/api/products/${madeProduct.id}`, {
      method: 'DELETE', headers: { authorization: `Bearer ${_staff}` },
    })
  }


  // Re-opened, because signing in does not re-run a load() that already
  // answered — the anonymous one answered NOTHING, which is the correct answer
  // to the question it asked. A person does this by clicking Orders again.
  //
  // ASKED FOR, not assumed. The four assertions below read the three seeded
  // orders, and the list is a WINDOW: it is newest-first and twenty rows deep
  // (`FJS-558`), so which rows page one holds depends on how many orders the
  // shop has and on what this run has already created. A drive that reads
  // whatever page one happens to hold passes for a reason it did not state and
  // fails later for a reason that has nothing to do with the assertion. The
  // filter travels in the URL because the screen reads it (repo Invariant 10).
  await goto('/orders/?reference[contains]=ORD-100')

  t('orders.rows', await evaluate(`
    await settled('tbody tr');
    return [...document.querySelectorAll('tbody tr code')]
      .filter(c => /^ORD-100\\d$/.test(c.textContent.trim())).length;
  `))
  t('orders.statuses', await evaluate(`
    // Paired with the reference and sorted, for the reason in readMoves below.
    return [...document.querySelectorAll('tbody tr')]
      .map(tr => [tr.querySelector('code')?.textContent.trim(),
                  tr.querySelector('.pill')?.textContent.trim()])
      .filter(([ref]) => /^ORD-100\\d$/.test(ref ?? ''))
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([, status]) => status);
  `))

  // The Moves column is @@transitions read back through x-transitions — no list
  // of moves exists in the component. Read it as "name" or "name(disabled)" so
  // one assertion covers both which moves exist and which are offered.
  // NOTE the leading `(` on the same line as this backtick. Every use is
  // `return ${readMoves}`, and a `return` followed by a newline is a `return;`
  // — automatic semicolon insertion silently discards the value and the
  // assertion fails against `undefined` for a reason that has nothing to do
  // with the page.
  //
  // The Moves cell is found through its HEADER, not by position. It used to be
  // `td:nth-child(6)`, and adding a Tracking column ahead of it turned every
  // moves assertion into `[]` — which reads as "@@transitions stopped reaching
  // the browser", not as "the table grew a column". A drive should fail for the
  // reason it is testing.
  const readMoves = `(() => {
      // Counted in the header's own row: the placed-between DatePicker draws a
      // calendar header ahead of the table's, and an index taken across the
      // document points at a weekday.
      const head = [...document.querySelectorAll('thead th')]
        .find(th => th.textContent.trim() === 'Moves');
      const col = [...head.parentElement.children].indexOf(head) + 1;
      // Sorted by reference. The table declares no order, and verify:jobs
      // re-creates a seeded order it cancels -- which gives that row a new id
      // and moves it to the end. These assertions are about which moves each
      // order offers, not about what order the rows arrived in.
      return [...document.querySelectorAll('tbody tr')].map(tr => ({
        ref:    tr.querySelector('code')?.textContent.trim(),
        status: tr.querySelector('.pill')?.textContent.trim(),
        moves:  [...tr.querySelectorAll('td:nth-child(' + col + ') button')]
                  .map(b => b.textContent.trim() + (b.disabled ? '(disabled)' : '')),
      })).filter(r => /^ORD-100\\d$/.test(r.ref ?? ''))
        .sort((a, b) => a.ref.localeCompare(b.ref));
    })()`

  // 5 ─ the affordances, as an administrator
  t('moves.admin', await evaluate(`await settled('tbody tr'); return ${readMoves}`))

  // An illegal move is a client error, not a 500 — nothing leaves `shipped`.
  t('moves.illegalStatus', await evaluate(`
    const res = await fetch('/api/orders/3', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Service-Method': 'pay',
        authorization: 'Bearer ' + localStorage.getItem('shop_token'),
      },
      body: '{}',
    });
    const body = await res.json();
    return { status: res.status, title: body.title, kind: body.kind, retryable: body.retryable };
  `))

  t('orders.deleteEnabledAdmin', await evaluate(`
    await waitFor(() => [...document.querySelectorAll('tbody button.danger')].some(b => !b.disabled));
    return [...document.querySelectorAll('tbody button.danger')].every(b => !b.disabled);
  `))

  // 6 ─ the guarded column appears for an admin — same page, same code
  await goto('/customers/')
  t('customers.headersAdmin', await evaluate(`
    await waitFor(() => document.querySelectorAll('tbody tr').length);
    return [...document.querySelectorAll('thead th')].map(th => th.textContent.trim());
  `))
  // Found through its HEADER, the lesson readMoves already carries: this used
  // to be `td:nth-child(3)`, and the Orders column that makes `@keep` visible
  // moved Notes one to the right — which would have read as "the field policy
  // stopped working" rather than "the table grew a column".
  t('customers.notesValue', await evaluate(`
    const col = [...document.querySelectorAll('thead th')]
      .findIndex(th => th.textContent.trim() === 'Notes') + 1;
    if (!col) return null;
    return document.querySelector('tbody tr td:nth-child(' + col + ')')?.textContent.trim() ?? null;
  `))

  // …and the same column in the EDIT DRAWER, which is the half a table cannot
  // show. `notes` is `@allow(read, …)`, and the boundary enforces it by
  // STRIPPING the key — so for anybody but an admin the form holds no value and
  // an ordinary empty box saves that emptiness over the note. This drawer is
  // where that costs the most: it carries `autosave={1000}`, so nobody has to
  // press anything. The staff half is `customers.notesWithheldForStaff`.
  t('customers.notesEditableForAdmin', await evaluate(`
    await waitFor(() => document.querySelector('tbody tr button[data-edit]'));
    document.querySelector('tbody tr button[data-edit]').click();
    await waitFor(() => document.querySelector('[name="notes"]'));
    const el = document.querySelector('[name="notes"]');
    const g  = el.closest('.field-group') ?? el.parentElement;
    const out = { disabled: !!el.disabled, hidden: /hidden/i.test(g.textContent || ''), value: el.value };
    // Cancel rather than Escape: a dispatched KeyboardEvent is not trusted and
    // dismisses no <dialog>, so the drawer would stay open over the next screen.
    byText('button', 'Cancel').click();
    await waitFor(() => !document.querySelector('[name="notes"]'));
    return out;
  `))

  // 7 ─ the generated form
  await goto('/orders/create/')
  t('form.controls', await evaluate(`
    await waitFor(() => document.querySelectorAll('form .field-group').length);
    return [...document.querySelectorAll('form .field-group')].map(g => {
      const el = g.querySelector('.field, input');
      // A picker is a text input that ANNOUNCES itself as a combobox, so
      // reporting its type alone would call it a plain text box — which is the
      // one thing it is not.
      return g.querySelector('label span').textContent.trim() + ':' +
             (el.tagName === 'SELECT' ? 'select'
              : el.getAttribute('role') === 'combobox' ? 'combobox'
              : el.type);
    });
  `))
  // `status` is an `@@transitions` column: a create is born at its @default and
  // a move changes it, so the generated form offers no control for it
  // (`FJS-D470`) and `summary()` shows it read-only instead.
  t('form.noStatusControl', await evaluate(`
    return document.querySelectorAll('[name="status"]').length === 0;
  `))
  // A picker is a SEARCHABLE select (`FJS-459`), so its rows are listbox
  // options that exist while it is open — not `<option>` elements sitting in
  // the document. Opening it is part of the assertion.
  t('form.customerOptions', await evaluate(`
    document.querySelector('[name="customerId"]').focus();
    await waitFor(() => document.querySelectorAll('[role="option"]').length > 1);
    // The seeded two. A checkout in verify:cart makes a real customer, which is
    // that drive working — this one is asserting that the picker is built from
    // the relation at all.
    const rows = [...document.querySelectorAll('[role="option"]')].map(o => o.textContent.trim())
      .filter(x => x === 'Acme Corp' || x === 'Globex');
    document.querySelector('[name="customerId"]').blur();
    return rows;
  `))
  t('form.referenceMaxLength', await evaluate(`return document.querySelector('[name="reference"]').maxLength`))
  // Settings → Note template (FJS-1126). The prefs store reads localStorage at
  // import, so a full navigation is what picks the stored value up; the form is
  // then reloaded clean for the steps below.
  await evaluate(`
    const p = JSON.parse(localStorage.getItem('shop_prefs') ?? '{}');
    localStorage.setItem('shop_prefs', JSON.stringify({ ...p, noteTemplate: 'Gift wrap please' }));
    return true;
  `)
  await goto('/orders/create/')
  t('form.noteTemplate', await evaluate(`
    await waitFor(() => document.querySelector('[name="note"]'));
    return document.querySelector('[name="note"]').value;
  `))
  await evaluate(`
    const p = JSON.parse(localStorage.getItem('shop_prefs') ?? '{}');
    localStorage.setItem('shop_prefs', JSON.stringify({ ...p, noteTemplate: '' }));
    return true;
  `)
  await goto('/orders/create/')
  await evaluate(`return await waitFor(() => document.querySelector('[name="reference"]'))`)
  t('form.totalBox', await evaluate(`
    const el = document.querySelector('[name="total"]');
    return [el.type, el.inputMode, el.dataset.currency].join('/');
  `))

  // 7b ─ a relation key must arrive as null, not 0. `0` is a perfectly good
  // integer, so it passes coerce and validate and reaches SQLite as
  // FOREIGN KEY constraint failed / 500 — the required check never fires.
  t('form.customerStartsEmpty', await evaluate(`
    return document.querySelector('[name="customerId"]').value;
  `))

  // 7c ─ live validation. The rule is: on input an error may only be REMOVED.
  // Typing into an untouched field must not light up every other required one.
  const set = (sel, value) => `
    (() => {
      const el = document.querySelector(${JSON.stringify(sel)});
      const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`
  // Controls are selected by the NAME the schema gave them, not by an id the
  // page invented: <Form> generates its own field list now, so each control
  // makes its own unique id and there is no `f-<column>` convention to lean on.
  // The name is the better handle anyway — it is the thing the form routes a
  // message back to, and the thing the server sees.
  const hint = (sel) => `
    (() => {
      const g = document.querySelector(${JSON.stringify(sel)}).closest('.field-group');
      const h = g.querySelector('.field-hint.danger');
      return h ? h.textContent.trim() : null;
    })()`

  // Two characters into `reference` — too short, but nothing has been left yet.
  t('live.noErrorWhileTyping', await evaluate(`
    ${set('[name="reference"]', 'ab')};
    await new Promise(r => setTimeout(r, 60));
    return { reference: ${hint('[name="reference"]')}, customer: ${hint('[name="customerId"]')} };
  `))

  // Leave the field. NOW it may complain — and only it.
  t('live.errorOnLeave', await evaluate(`
    document.querySelector('[name="reference"]').dispatchEvent(new Event('blur'));
    await waitFor(() => ${hint('[name="reference"]')});
    return { reference: ${hint('[name="reference"]')}, customer: ${hint('[name="customerId"]')} };
  `))

  // Fix it. The message must go on the keystroke that fixes it — no blur needed.
  t('live.clearsOnInput', await evaluate(`
    ${set('[name="reference"]', 'abc')};
    await waitFor(() => ${hint('[name="reference"]')} === null);
    return { hint: ${hint('[name="reference"]')} };
  `))

  // Break it again: an already-revealed field may re-show. That is not
  // "adding on input" — the field is already speaking.
  t('live.reappearsOnceRevealed', await evaluate(`
    ${set('[name="reference"]', 'ab')};
    await waitFor(() => ${hint('[name="reference"]')});
    return { hint: ${hint('[name="reference"]')} };
  `))

  // Tabbing out of a field never typed in stays silent — submit reveals those.
  t('live.untypedStaysQuiet', await evaluate(`
    document.querySelector('[name="note"]').dispatchEvent(new Event('blur'));
    await new Promise(r => setTimeout(r, 60));
    return { hint: ${hint('[name="customerId"]')} };
  `))

  // Submit with the relation still unpicked: the browser must say so, by name,
  // rather than the server answering 500 FOREIGN KEY constraint failed.
  t('live.submitRevealsRelation', await evaluate(`
    ${set('[name="reference"]', 'ORD-LIVE-1')};
    byText('form button', 'Create order').click();
    await waitFor(() => ${hint('[name="customerId"]')});
    return { customer: ${hint('[name="customerId"]')}, stillOnForm: location.pathname };
  `))

  // 8 ─ fill it in and submit. Typing means dispatching the events Mesa binds to.
  await evaluate(`
    const set = (sel, value) => {
      const el = document.querySelector(sel);
      const proto = el.tagName === 'SELECT'
        ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('[name="reference"]', 'ord-cdp-1');
    set('[name="total"]', '42.5');
    // No status: a @@transitions column is written by its moves, so the form
    // leaves it out and the row is born at its @default, pending (FJS-1433).
    // Not set(): writing an input's value and firing an input event types into
    // the search box, it does not CHOOSE a row. A picker's value is the option
    // the person clicked, which is the whole difference between the label on
    // screen and the id that gets written.
    const cb = document.querySelector('[name="customerId"]');
    cb.focus();
    await waitFor(() => document.querySelectorAll('[role="option"]').length > 0);
    document.querySelectorAll('[role="option"]')[0].click();
    // note deliberately left blank — it must store NULL, not ''
    return true;
  `)
  await evaluate(`
    byText('form button', 'Create order').click();
    await waitFor(() => location.pathname === '/orders/');
    return true;
  `)
  t('afterSubmit.path', await evaluate(`return location.pathname`))
  t('afterSubmit.row', await evaluate(`
    await waitFor(() => byText('tbody tr', 'ORD-CDP-1'));
    const tds = [...byText('tbody tr', 'ORD-CDP-1').querySelectorAll('td')].map(td => td.textContent.trim());
    return tds.slice(0, 5);
  `))

  // 9 ─ what actually landed in the database, over the API rather than the DOM
  const created = await (await ledger('/orders?reference=ORD-CDP-1')).json()
  t('stored.record', (() => {
    const r = (created.data ?? [])[0]
    return r ? { reference: r.reference, total: r.total, note: r.note, status: r.status } : null
  })())

  // 9b ─ move the order this drive created, not a seeded one. Paying ORD-1001
  // would leave the database changed and the second run of this file would find
  // no `pay` button at all — a verification that only works once is not one.
  t('moves.afterPay', await evaluate(`
    // The column is counted in the header's OWN row: the placed-between
    // DatePicker draws a calendar header ahead of the table's, and an index
    // taken across the document points at a weekday.
    const head = [...document.querySelectorAll('thead th')]
      .find(th => th.textContent.trim() === 'Moves');
    const col = [...head.parentElement.children].indexOf(head) + 1;
    const row = () => byText('tbody tr', 'ORD-CDP-1');
    const moves = () => [...row().querySelectorAll('td:nth-child(' + col + ') button')];
    const before = moves().map(b => b.textContent.trim());
    moves().find(b => b.textContent.trim() === 'pay').click();
    await waitFor(() => row().querySelector('.pill').textContent.trim() === 'paid');
    return {
      before,
      after:  moves().map(b => b.textContent.trim()),
      status: row().querySelector('.pill').textContent.trim(),
    };
  `))

  // 9c ─ what the order was BILLED FOR, on the detail screen.
  //
  // ORD-1002 is a SEEDED order and is read by reference rather than by id: this
  // drive shares one database with the others and ids move. It has two lines on
  // purpose — a one-line order of one thing renders correctly whatever the
  // arithmetic does.
  const seeded = await (await ledger('/orders?reference=ORD-1002')).json()
  await goto(`/orders/${(seeded.data ?? [])[0]?.id}/`)
  t('order.items', await evaluate(`
    // Wait for the tab before clicking it. A goto() resolves on the ROUTE, and
    // the detail screen's tabs arrive with its first read — so an unguarded
    // click is a TypeError on undefined whenever the API is a beat slower than
    // the router, which reads as the tablist being broken.
    await waitFor(() => byText('[role="tab"]', 'Items'));
    byText('[role="tab"]', 'Items').click();
    await settled('#items-table tbody tr');
    return [...document.querySelectorAll('#items-table tbody tr')].map(tr =>
      [...tr.querySelectorAll('td')].map(td => td.textContent.trim()));
  `))

  // The lines add up to the SUBTOTAL, and the receipt adds up to the total —
  // two separate claims, and they became two the day shipping and tax arrived.
  // What the itemization explains is the goods; what the card was charged is the
  // goods plus a delivery, less a code, plus somebody else's tax.
  //
  // Every figure is read off the SCREEN and compared against a number with
  // different provenance. The footer deliberately does not re-add the rows above
  // it: a sum of what is on screen can never disagree with what is on screen.
  //
  // ORD-1002 carries a code and a delivery method precisely so this assertion
  // has all four lines to add up — a seeded order with none of them would make
  // the two claims one claim again.
  t('order.itemsSum', await evaluate(`
    const num = (sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const raw = el.textContent.replace(/[^0-9.\\-−]/g, '').replace('−', '-');
      return raw ? Number(raw) : 0;
    };
    const lines = [...document.querySelectorAll('#items-table [data-line-total]')]
      .map(td => Number(td.textContent.replace(/[^0-9.]/g, '')));
    const sum      = Number(lines.reduce((n, v) => n + v, 0).toFixed(2));
    const subtotal = num('#items-subtotal');
    const discount = Math.abs(num('#items-discount') ?? 0);
    const shipping = num('#items-shipping') ?? 0;
    const tax      = num('#items-tax') ?? 0;
    const total    = num('#items-order-total');
    return {
      sum, subtotal,
      // The breakdown, added up here and compared to the figure the shop
      // stored. Free delivery renders as a word, so the shipping line parses
      // to 0 — which is the number it is.
      addsUp: Math.abs(subtotal - discount + shipping + tax - total) < 0.005,
      // A code on the receipt means the line is drawn and the wording is on it.
      discounted: discount > 0,
    };
  `))

  // And the order this drive raised BY HAND has none. A line is written by
  // `carts.checkout` at the moment of sale and by nothing else — `OrderLine` is
  // @@gate(0.8.8.8) and the service declares find and get — so the empty state
  // here is the feature working rather than the feature missing, and the page
  // says which.
  const raised = await (await ledger('/orders?reference=ORD-CDP-1')).json()
  await goto(`/orders/${(raised.data ?? [])[0]?.id}/`)
  t('order.itemsHandRaised', await evaluate(`
    await waitFor(() => byText('[role="tab"]', 'Items'));
    byText('[role="tab"]', 'Items').click();
    await waitFor(() => document.querySelector('#no-items'));
    return !!document.querySelector('#no-items');
  `))

  // ── What the system owes, as a date ─────────────────────────────────────
  //
  // `abandon` is `@system`, so it is no button on this screen; the order's
  // `@@commitment` brings it back as the day it falls due. ORD-CDP-1 was paid
  // at 9b, so it owes nothing — asserted beside a seeded order that is still
  // pending, because *no date* is also what a screen that reads nothing shows.
  t('order.paidOwesNothing', await evaluate(`return document.querySelectorAll('[data-owed]').length;`))

  // The expectation is plain arithmetic over the stored row, and never the
  // function the screen calls — a date that is wrong the same way twice agrees
  // with itself.
  const pendingSeed = ((await (await ledger('/orders?reference=ORD-1001')).json()).data ?? [])[0]
  await goto(`/orders/${pendingSeed?.id}/`)
  t('order.owesTheAbandon', await (async () => {
    const want = pendingSeed ? new Date(Date.parse(pendingSeed.createdAt) + 14 * 864e5).toISOString() : null
    const shown = await evaluate(`
      await waitFor(() => document.querySelector('#order-actions'));
      await waitFor(() => document.querySelector('[data-owed="abandon"]')).catch(() => null);
      return document.querySelector('[data-owed="abandon"]')?.dataset.due ?? null;
    `)
    return { pending: pendingSeed?.status === 'pending', shown: shown != null, agrees: shown === want }
  })())

  // Back to the list, and waited for: the delete below reads a row without one.
  await goto('/orders/')
  await evaluate(`await waitFor(() => byText('tbody tr', 'ORD-CDP-1')); return true;`)

  // 10 ─ delete it again as admin, then sign out and confirm the affordance drops
  //
  // Two clicks, because Delete asks first. The trigger opens a
  // ConfirmationPopover portaled to <body> — so the confirm button is NOT in
  // the row, and a `row.querySelector` for it finds nothing.
  t('afterDelete.gone', await evaluate(`
    const row = byText('tbody tr', 'ORD-CDP-1');
    // By its text: a terminal move (cancel) is a danger button too, and it
    // comes first in the row, so the first danger button confirms a MOVE.
    [...row.querySelectorAll('button.danger')].find(b => b.textContent.trim() === 'Delete').click();
    await waitFor(() => document.querySelector('.popover button.danger'));
    document.querySelector('.popover button.danger').click();
    await waitFor(() => !byText('tbody tr', 'ORD-CDP-1'));
    return true;
  `))
  // ─── The recurring half ────────────────────────────────────────────────
  //
  // Three screens, and each asks something no other screen in this app can.
  //
  //   /plans/         a price that is a ROW WITH A LIFETIME, and the only form
  //                   in this app where a person types money that is not a
  //                   product price
  //   /subscriptions/ what a change mid-cycle DOES, and which document it wrote
  //   /invoices/      a composed read — a header and its lines — on a row that
  //                   moves from outside every browser
  //
  // Still at level 5, deliberately: `PlanVersion` is `@@gate(0.5.5.5)`, so
  // the level-4 section below would refuse the reprice for a reason that has
  // nothing to do with the form.
  await goto('/plans/')
  t('plans.rows', await evaluate(`return await settled('tbody tr[data-plan]');`))

  // `active` is what retires a plan and it is not a delete: the versions stay,
  // because every past subscription points at one. A retired plan is therefore
  // still IN this table and reads differently, which is the assertion.
  t('plans.retired', await evaluate(`
    const row = document.querySelector('tbody tr[data-code="LEGACY"]');
    return { present: !!row, active: row?.querySelector('[data-active]')?.dataset.active ?? null };
  `))

  // The `@money` crossing at rest: what the ROW holds is a whole number of minor
  // units and what the CELL says is an amount in dollars — and the two are
  // compared ARITHMETICALLY, off one element, which is the half this assertion
  // was missing.
  //
  // `formatted && differ` is satisfied by a cell rendering $1,299.00 for 1299
  // cents: it is formatted, the datum is an integer, and they differ. That is
  // the ×100 defect exactly, and the kit's own `<Cell>` shipped it — a stored
  // integer handed to `formatMoney`, which takes MAJOR units (`FJS-1051`). A
  // shape check cannot see a scale error, because both scales have the shape.
  //
  // So the claim is `shown × 100 === stored`. Still no fixed number, because
  // the section below moves this price every run.
  t('plans.moneyCell', await evaluate(`
    const cell  = document.querySelector('tbody tr[data-code="PRO"] [data-price]');
    const shown = cell.textContent.trim();
    const cents = Number(cell.dataset.price);
    // The digits a person reads, with the symbol and the thousands separator
    // taken off — so $1,299.00 parses as 1299 and is caught by the comparison
    // rather than by the shape.
    const read  = Number(shown.replace(/[^0-9.]/g, ''));
    return {
      integerCents: /^\\d+$/.test(cell.dataset.price),
      formatted:    /^\\$[\\d,]+\\.\\d\\d$/.test(shown),
      agree:        Math.round(read * 100) === cents,
    };
  `))

  // ── The money form ──────────────────────────────────────────────────────
  //
  // THE assertion this phase owes. `PlanVersion.price` is `@money(USD)`, so the
  // column holds cents; the box is in dollars because sierra's control table
  // answers the kit's `money` box off `x-money` on the rule. As an integer
  // spinner, and somebody raising a plan to thirty-one fifty types
  // 31.50, the form sends 31.5, and the shop charges thirty-one CENTS with
  // every screen agreeing (`FJS-582`).
  //
  // Nothing here rounds, divides or names a currency — that is the point. What
  // is typed is what a person types; what is checked is what the database
  // holds; the two are two orders of magnitude apart.
  //
  // The amount is MINTED PER RUN. `reprice` opens a new window every time it is
  // called, so a fixed price would fill the one table whose job is to record
  // change with rows recording none — and the assertions below would stop being
  // able to tell this run's window from the last one's (`FJS-530`).
  repriceCents = 3100 + Math.floor(Math.random() * 89) + 1
  repriceShown = '$' + (repriceCents / 100).toFixed(2)

  const proId = await (async () => {
    const r = await (await fetch(`${API}/api/plans?code=PRO`)).json()
    return r.data[0].id
  })()
  // The page lists the newest 50 windows, and every run of this drive opens
  // another. The seed leaves the subscriber on the OLDEST window, which drops
  // off that list after fifty runs, and `newWindowEmpty` then finds no holder
  // anywhere on screen (`FJS-2131`). Standing the subscriber on the window about
  // to close puts the holder on the newest closed one, always listed.
  {
    const sub  = (await (await ledger('/subscriptions?reference=SUB-3001')).json()).data[0]
    const open = (await (await ledger(`/planVersions?planId=${proId}&effectiveTo=null`)).json()).data[0]
    const res  = await fetch(`${API}/api/subscriptions/${sub.id}`, {
      method:  'PATCH',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${_staff}` },
      body:    JSON.stringify({ planVersionId: open.id }),
    })
    if (!res.ok) throw new Error(`could not stand SUB-3001 on the open window: ${res.status}`)
  }

  await goto(`/plans/${proId}/`)

  // Exactly one window is open — `@@unique([planId], where: effectiveTo == null)`
  // since `FJS-603`, where the tuple over `effectiveTo` was satisfied by every
  // open row there is. What this asserts is the SCREEN agreeing with it: the
  // constraint refuses a second open row and says nothing about what a reprice
  // renders.
  t('planDetail.openWindows', await evaluate(`
    await settled('tbody tr[data-version]');
    return [...document.querySelectorAll('tbody tr[data-version]')]
      .filter(r => r.dataset.open === 'true').length;
  `))

  t('planDetail.repriced', await evaluate(`
    const box = document.querySelector('form [name="price"]');
    box.value = '${(repriceCents / 100).toFixed(2)}';
    box.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#pv-save').click();
    await waitFor(() => document.querySelector('#pv-current')?.textContent.includes('${repriceShown}'));
    return document.querySelector('#pv-current').textContent.includes('${repriceShown}');
  `))

  // What the DATABASE holds, asked from node. A screen that formatted correctly
  // over a wrong stored value would pass the assertion above on its own.
  t('planDetail.storedCents', await (async () => {
    const r = await (await fetch(`${API}/api/plans/${proId}`)).json()
    return r.currentPrice
  })())

  // …and repricing moved NOBODY. A subscription names the `PlanVersion` it was
  // sold at, so the window just opened has no subscribers and an older one
  // still does. That is the whole of what effective dating buys, and it is
  // invisible in any shop with one price.
  t('planDetail.newWindowEmpty', await evaluate(`
    await waitFor(() => [...document.querySelectorAll('tbody tr[data-version]')]
      .some(r => r.dataset.open === 'true'
                 && r.querySelector('[data-price]').dataset.price === '${repriceCents}'));
    const rows = [...document.querySelectorAll('tbody tr[data-version]')];
    const open = rows.find(r => r.dataset.open === 'true');
    return {
      stillOne:      rows.filter(r => r.dataset.open === 'true').length,
      openHolders:   Number(open.querySelector('[data-holders]').dataset.holders),
      closedHolders: rows.filter(r => r.dataset.open !== 'true')
        .reduce((n, r) => n + Number(r.querySelector('[data-holders]').dataset.holders), 0) > 0,
    };
  `))

  // ── A change mid-cycle ──────────────────────────────────────────────────
  await goto('/subscriptions/')
  t('subs.rows', await evaluate(`return await settled('tbody tr[data-subscription]') > 0;`))

  // Through `ledger()`, because `Subscription` reads at 1: an anonymous fetch
  // answers an empty list with a 200, which reads as a shop with no
  // subscriptions rather than as a caller with no session.
  const subId = await (async () => {
    const r = await (await ledger('/subscriptions?reference=SUB-3001')).json()
    return r.data[0].id
  })()
  await goto(`/subscriptions/${subId}/`)

  // The subscriber is on a price the plan no longer sells at — true BECAUSE of
  // the reprice two sections up, so this is the same fact read from the other
  // end. It is the one thing a screen can say that a `Plan` row cannot.
  t('subDetail.priceMoved', await evaluate(`
    // TWO reads reach this: the version this subscriber was sold at, and the
    // plan's CURRENT price. They land about 25ms apart, and *the prices agree*
    // and *we have not finished asking* both render as an absent alert — so
    // waiting for the sold-at tile alone read the first while the second was
    // true, about one run in three (FJS-632).
    //
    // The page draws the undecided state now, so this waits for the comparison
    // to be DECIDED rather than for either half of it to arrive. The tile is
    // waited for too: until the subscription itself arrives the page draws
    // neither it nor the pending marker, so "no marker" was true at once and
    // the built preview, which loads later than dev, read a tile not yet drawn.
    await waitFor(() => document.querySelector('#sd-sold-at') && !document.querySelector('#sd-price-pending'));
    return {
      alert:     !!document.querySelector('#sd-price-moved'),
      notTheNew: !document.querySelector('#sd-sold-at').textContent.includes('${repriceShown}'),
      // The plan tile's fallback starts with '#'. Asserted alongside because
      // the alert being absent and the plan never arriving look the same, and
      // this is what tells them apart if it ever regresses.
      planLoaded: !(document.querySelector('#sd-plan')?.textContent ?? '').includes('#'),
    };
  `))

  // One more seat, mid-cycle. An upgrade owes money, so the document is an
  // INVOICE — and which document that is comes out of the schema rather than
  // out of a branch: `Invoice.subtotal` is `@gte(0)`, so a negative one cannot
  // exist and a downgrade has to be a credit note.
  t('subDetail.changePlan', await evaluate(`
    // The seat box is seeded from the row by that same second read, so an
    // increment taken before it lands counts up from an empty string — which
    // is a DOWNGRADE on a two-seat subscription and writes a credit note
    // instead of an invoice.
    await waitFor(() => document.querySelector('#cp-seats')?.value);
    // The page lists the newest 50 invoices, and a subscription run against
    // this drive for long enough has more: the row COUNT stops at 50 while a
    // new bill still pushes the oldest off, so the wait is for an id that was
    // not there (FJS-2909).
    const ids    = () => [...document.querySelectorAll('tbody tr[data-invoice]')].map(tr => tr.dataset.invoice);
    const before = new Set(ids());
    // The box is seeded from the row, so *one more seat* is read off the
    // control rather than off a tile whose markup this drive would then own.
    const seats  = document.querySelector('#cp-seats');
    seats.value  = String(Number(seats.value) + 1);
    seats.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('#cp-submit').click();
    await waitFor(() => ids().some(id => !before.has(id)));
    return ids().filter(id => !before.has(id)).length;
  `))

  // ── The document ────────────────────────────────────────────────────────
  //
  // `record(id, { composed: true })`. `invoices.get()` answers the header AND
  // its lines, and a node holds one shape — so an ordinary record view here
  // would show the document once and replace it with its header the first time
  // anything announced this invoice (`FJS-D161`).
  //
  // The identity is the assertion, twice: `total = subtotal + tax` is a
  // `@@check` SQLite holds against a migration, a seed and `asSystem()` alike,
  // and *the lines sum to the subtotal* is the half no `@@check` can see,
  // because it reads a child table. A screen showing one and not the other is
  // exactly how a document stops being checkable.
  // ── Stopping it, and changing your mind ─────────────────────────────────
  //
  // The one set of buttons in this app that `transitions(row, level)` cannot
  // answer for. All four of this model's declared moves are `@system`, so what
  // a person presses writes `isCancelingAtPeriodEnd` — a flag, not a state — and the
  // assertion that matters is what does NOT happen: the status stays `active`,
  // because the period has been paid for and ending it today would be the
  // forfeit the flag exists to prevent.
  t('subDetail.stopRenewing', await evaluate(`
    // Wait for the button to be ENABLED, not merely present. The change above
    // clears \`busy\` only after both re-reads settle, while the assertion that
    // preceded this one is satisfied by the first of them — so a click can land
    // on a disabled button, which is swallowed, and the popover below then
    // never appears. The failure surfaces as a timeout on the confirm button,
    // which names neither the button that was clicked nor the reason.
    await waitFor(() => document.querySelector('[data-stop]')?.disabled === false);
    document.querySelector('[data-stop]').click();
    await waitFor(() => document.querySelector('.popover button.danger'));
    document.querySelector('.popover button.danger').click();
    await waitFor(() => document.querySelector('#sd-stopping'));
    return {
      said:    !!document.querySelector('#sd-stopping'),
      ends:    document.querySelector('#sd-renews').textContent.includes('Ends'),
      status:  document.querySelector('#sd-status').textContent.includes('active'),
      canUndo: !!document.querySelector('[data-resume]'),
    };
  `))

  // And back. Nothing has moved in the machine, so there is nothing to undo —
  // which is the whole reason this is a column and not a fifth status.
  t('subDetail.resume', await evaluate(`
    document.querySelector('[data-resume]').click();
    await waitFor(() => !document.querySelector('#sd-stopping'));
    return {
      gone:     !document.querySelector('#sd-stopping'),
      renews:   document.querySelector('#sd-renews').textContent.includes('Renews'),
      canStop:  !!document.querySelector('[data-stop]'),
    };
  `))

  // ── Dunning, as dates ───────────────────────────────────────────────────
  //
  // `lapse` and `cancel` are this subscription's moves and are declared on
  // `Invoice` (`FJS-D362`): every issued invoice owes one of each on its own
  // terms, and the soonest is the one that will happen. The expectation is
  // worked out here from what the API holds — plain day arithmetic, and the
  // from-states written out as the oracle, because an expectation read off the
  // schema would agree with the screen for the same wrong reason.
  const plusDays = (day, n) => new Date(Date.parse(day + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10)
  const OWES = { 'subscription.lapse': ['graceDays', ['active']],
                 'subscription.cancel': ['dunningDays', ['trialing', 'active', 'pastDue']] }
  const owedFor = (status, bills) => Object.fromEntries(Object.entries(OWES).map(([name, [col, from]]) => [name,
    !from.includes(status) || !bills.length ? null
      : bills.map(b => plusDays(b.dueOn, b[col])).sort()[0]]))

  const subNow = await (await ledger(`/subscriptions/${subId}`)).json()
  // The page reads the newest 50 invoices of any status; asking for the issued
  // ones in the table's default order picks a different 50 once a subscription
  // has more than that (FJS-2909).
  const issued = ((await (await ledger(`/invoices?subscriptionId=${subId}&$orderBy=-issuedAt&$limit=50`)).json()).data ?? [])
    .filter(b => b.status === 'issued')
  t('subDetail.owedDates', await (async () => {
    const want  = owedFor(subNow.status, issued)
    const shown = await evaluate(`
      await settled('tbody tr[data-invoice]');
      const due = (name) => document.querySelector('[data-owed="' + name + '"]')?.dataset.due ?? null;
      return { 'subscription.lapse': due('subscription.lapse'), 'subscription.cancel': due('subscription.cancel') };
    `)
    return { owesSomething: Object.values(want).some(Boolean), agrees: JSON.stringify(shown) === JSON.stringify(want) }
  })())

  const invId = await evaluate(`
    return Number(document.querySelector('tbody tr[data-invoice]').dataset.invoice);
  `)
  await goto(`/invoices/${invId}/`)

  // The same two dates off ONE invoice, graded against the subscription it
  // bills — which the screen has to read, since the move is the subscription's.
  // And the invoice's own reminder, three days before it falls due, owed while
  // it is issued and not yet sent: the one move here made on this row.
  t('invoice.owedDates', await (async () => {
    const inv  = await (await ledger(`/invoices/${invId}`)).json()
    const want = {
      ...owedFor(subNow.status, inv.status === 'issued' ? [inv] : []),
      remind: inv.status === 'issued' && inv.isReminded === false ? plusDays(inv.dueOn, -3) : null,
    }
    const n    = Object.values(want).filter(Boolean).length
    const shown = await evaluate(`
      await waitFor(() => document.querySelector('#id-totals'));
      await waitFor(() => document.querySelectorAll('[data-owed]').length === ${n}).catch(() => null);
      const due = (name) => document.querySelector('[data-owed="' + name + '"]')?.dataset.due ?? null;
      return { 'subscription.lapse': due('subscription.lapse'), 'subscription.cancel': due('subscription.cancel'),
               remind: due('remind') };
    `)
    return { owesSomething: n > 0, agrees: JSON.stringify(shown) === JSON.stringify(want) }
  })())

  t('invoice.composed', await evaluate(`
    await waitFor(() => document.querySelector('#id-totals'));
    const lines = [...document.querySelectorAll('tbody tr[data-line] [data-amount]')]
      .map(td => Number(td.dataset.amount));
    const n = (key) => Number(document.querySelector('#id-totals [data-' + key + ']').dataset[key]);
    return {
      hasLines:    lines.length > 0,
      linesSum:    lines.reduce((a, b) => a + b, 0) === n('subtotal'),
      identity:    n('subtotal') + n('tax') === n('total'),
    };
  `))

  // ── The derived table ───────────────────────────────────────────────────
  //
  // `/invoices/` is the one list in this app whose columns, headers, filters
  // and cells all come out of `db/schema.lite` — `resource.columns()` ranks
  // them, `filters()` says what each one ASKS, and `<Cell>` renders each value
  // by the kind the schema declared. Nothing in the page names a field's type.
  //
  // It had no drive at all until it had one, which is the pattern this repo
  // keeps paying for: `Cell` and `FilterBar` shipped a money bug and four dead
  // handlers apiece, both in the two components nothing opened.
  await goto('/invoices/')

  // The money identity, asked ARITHMETICALLY. A `@money` column holds cents and
  // `formatMoney` takes major units, so handing it the stored integer renders
  // 1511 as $1,511.00 — wrong in the way that looks right, which is the only
  // way a number goes wrong quietly (`FJS-1051`). A shape check cannot see
  // that: both scales have the shape. So the stored value and the rendered one
  // are compared.
  t('invoicesList.derived', await evaluate(`
    await waitFor(() => document.querySelectorAll('tbody tr[data-invoice]').length);
    const tr    = document.querySelector('tbody tr[data-invoice]');
    const cell  = (n) => tr.querySelector('td[data-col=' + n + ']');
    const cents = Number(cell('total').dataset.value);
    const shown = cell('total').textContent.trim();
    const read  = Number(shown.replace(/[^0-9.]/g, ''));
    return {
      // Humanized from the column names and the relation, or taken from
      // @label. No list of headers exists in the page. Read off the rows' own
      // table: a day filter's calendar is a table too, mounted while closed.
      heads:      [...tr.closest('table').querySelectorAll('thead th')].map(th => th.textContent.trim()),
      integer:    Number.isInteger(cents) && cents > 0,
      formatted:  /^\\$[\\d,]+\\.\\d\\d$/.test(shown),
      agree:      Math.round(read * 100) === cents,
      // A registered display wins over the kit's own table -- FJS-D242 -- which
      // is what puts a tone on a status the schema cannot have an opinion about.
      statusPill: !!cell('status').querySelector('.pill'),
    };
  `))

  // No search box, and that is an ANSWER rather than an omission: `Invoice`
  // declares no `@@fts`, so the Data boundary refuses `$search` by name and a
  // box that 400s on every word is worse than none.
  //
  // Paired with the bar being FULL of other controls, or *the model refused a
  // search* cannot be told from *the bar rendered nothing* — which is what a
  // dead FilterBar looked like for its whole life (`FJS-1046`).
  t('invoicesList.searchRefused', await evaluate(`
    return {
      box:      !!document.querySelector('#i-filters input[type=search]'),
      controls: document.querySelectorAll('#i-filters input, #i-filters select').length > 0,
      said:     /declares no/.test(document.querySelector('#i-nosearch').textContent),
      omitted:  /Not shown:/.test(document.querySelector('#i-omitted')?.textContent ?? ''),
    };
  `))

  // ── The list's STATE, which is `resource.tethered()` and not the page ────────
  //
  // Every row above reads a page that has just loaded. These three MOVE it,
  // and they are the half a compiled page can get wrong while each row above
  // still passes: a binding frozen at setup renders the first answer correctly
  // and never another. The default order is `resources/Invoice.mesa`'s and
  // nothing on the URL states it, so a marked header is the resource file
  // reaching the table through the list. The click is `sort`, which NAVIGATES,
  // so the arrow moving and the rows reordering are the router, the load and
  // the render all answering. Back is the one move no code here makes.
  const invoiceOrder = `(() => ({
      url:     location.search,
      sorted:  [...document.querySelectorAll('thead th')]
                 .filter(th => th.getAttribute('aria-sort') && th.getAttribute('aria-sort') !== 'none')
                 .map(th => th.textContent.trim() + ':' + th.getAttribute('aria-sort')),
      numbers: [...document.querySelectorAll('tbody tr[data-invoice]')].map(tr => tr.dataset.number),
    }))()`

  const startOrder = await evaluate(`
    await settled('tbody tr[data-invoice]');
    return ${invoiceOrder};
  `)
  t('invoicesList.defaultOrder', { url: startOrder.url, sorted: startOrder.sorted })

  // The waits below REPORT rather than throw: a thrown wait halts the drive and
  // every assertion under it goes unrun, which reads as one failure (FJS-1082).
  t('invoicesList.sortNavigates', await evaluate(`
    const before = ${invoiceOrder}.numbers;
    byText('thead th button', 'Number').click();
    const ascending = (n) => n.length === before.length && n.join() === [...n].sort().join();
    await waitFor(() => ${invoiceOrder}.sorted[0] === 'Number:ascending' && ascending(${invoiceOrder}.numbers), 4000).catch(() => null);
    const o = ${invoiceOrder};
    return {
      navigated: o.url.includes('orderBy=number'),
      sorted:    o.sorted,
      ascending: ascending(o.numbers),
      moved:     o.numbers.join() !== before.join(),
    };
  `))

  // The header follows the URL and the rows follow the answer, so on a slow
  // load the header is back while the table still holds the Number order. The
  // wait is on the rows, or a list that never reloaded passes.
  t('invoicesList.backRestores', await evaluate(`
    const start    = ${JSON.stringify(startOrder.numbers)}.join();
    const restored = () => ${invoiceOrder}.numbers.join() === start;
    history.back();
    await waitFor(() => !location.search.includes('orderBy') && ${invoiceOrder}.sorted[0] === 'Issued At:descending' && restored(), 4000).catch(() => null);
    const o = ${invoiceOrder};
    return { url: o.url, sorted: o.sorted, restored: restored() };
  `))

  // The reader's chosen currency, which is the whole reason this app registers
  // a display for `money` at all: `@money(USD)` says what the column STORES and
  // a shop that stores dollars can still be read in euros, which no schema can
  // say. Asserted as a PAIR against the stored value — the string moves, the
  // cents do not — because a cell that simply re-rendered would satisfy half of
  // it and a cell that changed nothing would satisfy the other.
  const wasUSD = await evaluate(`
    const tr = document.querySelector('tbody tr[data-invoice]');
    const td = tr.querySelector('td[data-col=total]');
    return { id: tr.dataset.invoice, cents: td.dataset.value, shown: td.textContent.trim() };
  `)
  await evaluate(`
    const p = JSON.parse(localStorage.getItem('shop_prefs') ?? '{}');
    localStorage.setItem('shop_prefs', JSON.stringify({ ...p, currency: 'GBP' }));
    return true;
  `)
  await goto('/invoices/')
  t('invoicesList.currency', await evaluate(`
    const td = await waitFor(() => document.querySelector('tbody tr[data-invoice="${wasUSD.id}"] td[data-col=total]'));
    return {
      sameCents: td.dataset.value === ${JSON.stringify(wasUSD.cents)},
      moved:     td.textContent.trim() !== ${JSON.stringify(wasUSD.shown)},
      inPounds:  td.textContent.trim().startsWith('£'),
    };
  `))
  await evaluate(`
    const p = JSON.parse(localStorage.getItem('shop_prefs') ?? '{}');
    localStorage.setItem('shop_prefs', JSON.stringify({ ...p, currency: 'USD' }));
    return true;
  `)

  // Sign back in one level down: `refund` carries @gate(5) and every other move
  // carries none, so this is the assertion that the gate is PER MOVE and not the
  // model's. signOut() navigates to '/', so come back before reading the table —
  // the home page has a table too, and reading THAT reports no moves at all for
  // a reason that has nothing to do with the machine.
  await evaluate(`
    byText('header button', 'Sign out').click();
    await waitFor(() => byText('header button', 'Sign in (user)'));
    return true;
  `)
  await signIn('user', 4)

  // The field policy, from the side that can see the rows. `notes` is
  // `@allow(read, auth().role == 'admin')`, so a member of staff at level 4
  // gets the column ABSENT rather than blank — stripped by the Data boundary,
  // with nothing in the component saying so. Admin's side of the same
  // assertion is `customers.headersAdmin` above.
  await goto('/customers/')
  t('customers.headersUser', await evaluate(`
    await waitFor(() => document.querySelectorAll('tbody tr').length);
    return [...document.querySelectorAll('thead th')].map(th => th.textContent.trim());
  `))

  // The pair, and the one that is about the COMPONENT rather than the boundary.
  // Level 4 may update a customer (`@@gate(1.4.4.5)`), so the drawer opens and
  // the form declares `notes` like it does for everyone — the schema is the same
  // document for every caller, and only the ROW is policed. What arrived has no
  // `notes` key at all, so the control is locked and BADGED, because a disabled
  // empty box and an empty one are otherwise the same screen.
  t('customers.notesWithheldForStaff', await evaluate(`
    await waitFor(() => document.querySelector('tbody tr button[data-edit]'));
    document.querySelector('tbody tr button[data-edit]').click();
    await waitFor(() => document.querySelector('[name="notes"]'));
    const el = document.querySelector('[name="notes"]');
    const g  = el.closest('.field-group') ?? el.parentElement;
    const out = {
      disabled: !!el.disabled,
      hidden:   /hidden/i.test(g.textContent || ''),
      said:     /permission to view/i.test(g.textContent || ''),
      value:    el.value,
    };
    // Cancel rather than Escape: a dispatched KeyboardEvent is not trusted and
    // dismisses no <dialog>, so the drawer would stay open over the next screen.
    byText('button', 'Cancel').click();
    await waitFor(() => !document.querySelector('[name="notes"]'));
    return out;
  `))

  // The same filtered window `moves.admin` reads, for its reason (`FJS-558`):
  // page one is the newest twenty, every run of this drive adds an order, and
  // the seed does not remove them, so the oldest seeded order leaves page one
  // on the twenty-first and this read would lose ORD-1001 for nothing it asserts.
  await goto('/orders/?reference[contains]=ORD-100')
  t('moves.user', await evaluate(`
    await settled('tbody tr');
    await waitFor(() => byText('header .badge', 'level 4'));
    return ${readMoves};
  `))

  // ── Accessibility, on every screen the drive opened ─────────────────────
  // The page-level facts Sierra writes and the layout renders (`FJS-D836`):
  // lang, the skip link and where it lands, one <main>, named navs, one h1
  // and no skipped heading level. Graded after the heading has rendered, so
  // a screen whose title arrives with its data is read with it.
  const a11y = []
  for (const path of visited) {
    await goto(path)
    await evaluate(`return await waitFor(() => document.querySelector('h1'), 4000).catch(() => null)`)
    for (const issue of await evaluate(`return ${PAGE_AUDIT}`)) a11y.push(`${path}: ${issue}`)
  }
  t('a11y', a11y)

  // Signing out takes the ledger with it. This used to wait for every delete
  // button to be DISABLED, which a table with no rows in it satisfies without
  // deciding anything — `every()` over an empty list is true. What it says now
  // is that the rows are gone.
  t('signOut.ledgerGoes', await evaluate(`
    byText('header button', 'Sign out').click();
    await waitFor(() => byText('header button', 'Sign in (admin)'));
    await waitFor(() => [...document.querySelectorAll('tbody tr code')]
      .filter(c => /^ORD-/.test(c.textContent.trim())).length === 0);
    return true;
  `))

  t('consoleErrors', consoleErrors)
} catch (e) {
  await reload.settle()
  console.error('\nThe drive threw:', e.message)
  console.error('collected so far:', JSON.stringify(got, null, 2))
  console.error('console errors:', consoleErrors)
  await browser.close()
  putSeedBack()
  process.exit(1)
}

await browser.close()
putSeedBack()

// ─── assertions ───────────────────────────────────────────────────────────

const expected = {
  'home.heading':        'Kitchen sink',
  'home.signedOutAlert': true,
  'nav.links':           ['Home', 'Orders', 'New order', 'Products', 'Customers', 'Billing', 'Basket', 'Settings'],
  'nav.current':         'Home',

  // TEN, not thirteen: the page size is a preference set on /settings/, and the
  // catalog is now longer than one page of it.
  'products.rows':         10,
  'products.priceRange':   true,
  'products.manyNullBarcodes': { nulls: 43, none: true },

  'productCreate.generatedFields': {
    writable:     ['name', 'slug', 'description', 'brand', 'isActive'],
    serverOwned:  [],
    brandOptions: true,
  },
  'productCreate.saves':           true,
  'productCreate.slugWasLowered':  { found: true, slug: P_SLUG, name: P_NAME },

  // The whole point: for an anonymous caller the column is not in the table at
  // all, because it was not in the response at all.
  // A stranger reads no customers at all — the address book is not the
  // catalog, and the screen says so rather than showing an empty table.
  'customers.anonSeesNothing': { rows: 0, told: true },
  // The field policy, both sides. `notes` is @allow(read, role == 'admin'),
  // so the column is ABSENT at level 4 and present at 5 — stripped at the Data
  // boundary, with nothing in the component saying so.
  // `Orders` is a @from count and is what makes `orders Order[] @keep` visible:
  // a removed customer still reads its real number. `Actions` is present for
  // both, because Customer is @@gate(1.4.4.5) — update is 4, so a USER may
  // edit and only an ADMINISTRATOR may remove, and the buttons say which.
  'customers.headersUser':  ['Name', 'Email', 'Orders', 'Actions'],
  'customers.headersAdmin': ['Name', 'Email', 'Orders', 'Notes', 'Actions'],
  'customers.notesValue':   'Net-30. Always disputes shipping.',
  'customers.notesEditableForAdmin':  { disabled: false, hidden: false,
                                        value: 'Net-30. Always disputes shipping.' },
  'customers.notesWithheldForStaff':  { disabled: true,  hidden: true, said: true, value: '' },

  'orders.title':              'Orders',
  'orders.rows':               3,
  'orders.statuses':           ['pending', 'paid', 'shipped'],
  // Signed out there is no ledger to render affordances over — `Order` reads at
  // level 1 with a row policy, so a stranger gets none of it and the screen
  // says so rather than showing an empty table. The affordance assertions are
  // below, at level 4 and level 5, which is where `x-gate` means anything.
  // One row, and it is the empty state — not an order. What matters is that
  // the screen tells the reader, rather than rendering a table that looks like
  // a shop with no orders in it.
  'orders.anonSeesNothing': { orders: 0, told: true },
  'moves.admin': [
    { ref: 'ORD-1001', status: 'pending', moves: ['pay', 'cancel'] },
    { ref: 'ORD-1002', status: 'paid',    moves: ['ship', 'refund', 'cancel'] },
    { ref: 'ORD-1003', status: 'shipped', moves: [] },
  ],
  // Paying re-grades the row: `pending` offered pay+cancel, `paid` offers
  // ship+refund+cancel. Nothing in the component knows that — the buttons come
  // from x-transitions, evaluated against the row's new state.
  'moves.afterPay': {
    before: ['pay', 'cancel'],
    after:  ['ship', 'refund', 'cancel'],
    status: 'paid',
  },
  // A refusal and not a race: the same request never works, so nothing offers
  // to retry it. Litestone's class names the kind, which a 409 alone cannot.
  'moves.illegalStatus': { status: 409, title: 'Conflict', kind: 'refused', retryable: false },
  // Two lines, in the order they were written. Every cell is a COPY taken at
  // the moment of sale — editing the catalog does not move them.
  'order.items': [
    ['Junction Camp Mug — Coal · one', 'JCT-MUG-COL-ONE', '1', '$18.00', '$18.00'],
    ['Junction Cap — Parchment · one', 'JCT-CAP-PCH-ONE', '1', '$24.00', '$24.00'],
  ],
  // The lines are the goods; the total is what the card was charged. ORD-1002
  // has a code and a delivery method on it, so the two are deliberately not the
  // same number — `verify:money` is where the arithmetic itself is proved.
  'order.itemsSum':         { sum: 42, subtotal: 42, addsUp: true, discounted: true },
  'order.itemsHandRaised':  true,
  'order.paidOwesNothing':  0,
  'order.owesTheAbandon':   { pending: true, shown: true, agrees: true },

  'orders.deleteEnabledAdmin': true,
  'signedIn.badge':            'alex@shop.test · level 5',

  // Four controls, none of them named in the component: three from the model's
  // own fields, plus the relation picker. `id` and `createdAt` are not offered,
  // nor is `status`, which a move writes.
  //
  // The LABELS are schema-derived as of 2026-08-06, which is why they are no
  // longer the raw column names. The page used to pass `label={name}` to every
  // control and `label={fk.relation}` to the picker; now it passes neither, and
  // a control inside <Form> resolves its own from the field rule — `@label`
  // where the schema declares one, the title-cased column name otherwise.
  // `Customer` rather than `Customer Id` is the whole point of `@label`, and it
  // was previously unreachable: every control passed its own humanize() down
  // as an explicit label, so the schema's was shadowed and never seen.
  'form.controls': [
    // Customer is a `combobox`, not a `select`: a relation picker is a
    // searchable one, because the rows come from a service that caps them and
    // a native select cannot reach past the page it was handed (`FJS-459`).
    // Total is `@money`, so a text box in major units: a number input answers
    // an empty value for a decimal comma rather than refusing it (`FJS-D555`).
    'Reference:text', 'Total:text', 'Note:text', 'Customer:combobox',
  ],
  'form.noStatusControl':   true,
  'form.customerOptions':   ['Acme Corp', 'Globex'],
  'form.referenceMaxLength': 20,      // @length(3, 20)
  'form.noteTemplate':      'Gift wrap please',
  // `@money(USD)` gets the kit's money box: text, so `1,200` is read rather
  // than blanked, in the column's own currency. `@gte(0)` is judged on the
  // stored cents by validate() and the Data boundary, not by a native `min`.
  'form.totalBox':           'text/decimal/USD',

  // make() must not invent customer #0 for an unpicked relation.
  'form.customerStartsEmpty': '',

  // Live validation: input may only remove an error, never reveal one.
  'live.noErrorWhileTyping':    { reference: null, customer: null },
  // The sentence is authored once in db/schema.lite and said by the browser,
  // the client-side check and the API alike — see @length(3, 20, "…") there.
  'live.errorOnLeave':          { reference: 'A reference is 3 to 20 characters, like ORD-1001', customer: null },
  'live.clearsOnInput':         { hint: null },
  'live.reappearsOnceRevealed': { hint: 'A reference is 3 to 20 characters, like ORD-1001' },
  'live.untypedStaysQuiet':     { hint: null },
  // @required("…") on customerId. Before it, this read "customerId is required"
  // under a form label that says "customer".
  'live.submitRevealsRelation': { customer: 'Please select a customer from the list', stillOnForm: '/orders/create/' },

  'afterSubmit.path': '/orders/',
  // The list renders money and not the column: `total` is `@money(USD)`, so
  // what the row holds is 4250 and what a person may be shown is $42.50.
  'afterSubmit.row':  ['ORD-CDP-1', 'pending', '$42.50', '#1', '—'],

  // @upper uppercased it, the blank note stored as NULL rather than '', and
  // 42.5 typed into a box in DOLLARS was written down as 4250 CENTS — the
  // kit's `money` box, which sierra's table answers off `x-money` on the
  // column and not off its name.
  'stored.record': { reference: 'ORD-CDP-1', total: 4250, note: null, status: 'pending' },

  'afterDelete.gone':        true,
  // Level 4: everything except refund, which wants 5. The per-move gate.
  'moves.user': [
    { ref: 'ORD-1001', status: 'pending', moves: ['pay', 'cancel'] },
    { ref: 'ORD-1002', status: 'paid',    moves: ['ship', 'refund(disabled)', 'cancel'] },
    { ref: 'ORD-1003', status: 'shipped', moves: [] },
  ],
  // ── The recurring half ──────────────────────────────────────────────────
  //
  // Five plans, one of them retired: `isActive: false` is what takes a plan off
  // sale, and it is not a delete — the versions stay, because every past
  // subscription names one.
  'plans.rows':    5,
  'plans.retired': { present: true, active: 'false' },
  // What the row holds against what the cell says, compared as NUMBERS. The
  // `differ` this replaces was true of a cell rendering the stored cents as
  // dollars — a hundred times over, formatted, and different from the datum.
  'plans.moneyCell': { integerCents: true, formatted: true, agree: true },

  'planDetail.openWindows': 1,
  // Typed in dollars, stored in cents. The two assertions are the same fact
  // read from the screen and from the database — `storedCents` is filled in at
  // the bottom of the drive because the amount is minted per run.
  'planDetail.repriced':    true,
  'planDetail.storedCents': null,      // ← replaced below with repriceCents
  // A new window, nobody on it, and somebody still on an older one.
  'planDetail.newWindowEmpty': { stillOne: 1, openHolders: 0, closedHolders: true },

  'subs.rows': true,
  'subDetail.priceMoved': { alert: true, notTheNew: true, planLoaded: true },
  'subDetail.stopRenewing': { said: true, ends: true, status: true, canUndo: true },
  'subDetail.resume':       { gone: true, renews: true, canStop: true },
  'subDetail.owedDates':    { owesSomething: true, agrees: true },
  // Exactly one document, and it is an invoice: an upgrade owes money.
  'subDetail.changePlan': 1,
  'invoice.composed': { hasLines: true, linesSum: true, identity: true },
  'invoice.owedDates': { owesSomething: true, agrees: true },
  // Every one of these headers is derived: humanized from the column name, or
  // from the RELATION for a foreign key, or taken verbatim from an @label.
  'invoicesList.derived': {
    heads: ['Number', 'Status', 'Customer', 'Total', 'Issued At', 'Due On', ''],
    integer: true, formatted: true, agree: true, statusPill: true,
  },
  'invoicesList.searchRefused': { box: false, controls: true, said: true, omitted: true },
  'invoicesList.currency':      { sameCents: true, moved: true, inPounds: true },
  // Nothing on the URL, and the header still says descending by issue date:
  // the default is the resource file's.
  'invoicesList.defaultOrder':  { url: '', sorted: ['Issued At:descending'] },
  'invoicesList.sortNavigates': { navigated: true, sorted: ['Number:ascending'], ascending: true, moved: true },
  'invoicesList.backRestores':  { url: '', sorted: ['Issued At:descending'], restored: true },

  'a11y':                    [],
  'signOut.ledgerGoes':      true,
  'consoleErrors':           [],
}

// The one expectation that cannot be a literal: the price is minted per run so
// that a second run does not fill the price-history table with windows
// recording no change (`FJS-530`).
expected['planDetail.storedCents'] = repriceCents

process.exit(report(got, expected))
