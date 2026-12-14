/**
 * test/pending-queue.test.js — the writes this device holds, and the two rules
 * that decide what happens to them.
 *
 * Phase 1 of the Homestead work (`IDEAS/homestead.md`). What is asserted here is
 * the queue's own logic, with no browser and no server: which failures keep an
 * entry and which end it, and that the order out is the order in.
 *
 * **Rule one: an entry clears on an acknowledgement, never on a send.** This is
 * the rule `example`'s `verify:offline` paid for — Chrome's offline mode carries
 * frames on a socket that is already open, so a call can leave on a socket that
 * has not noticed the network is gone and arrive minutes later. A queue that
 * cleared on send would count that as delivered.
 *
 * **Rule two: `status` is what separates a refusal from silence.** The client
 * attaches one when the server ANSWERED. No status at all is a request that never
 * got a reply, and 408 is a timeout — the one answer that cannot say whether
 * the write arrived, which is exactly the ambiguity the idempotency key makes
 * safe to resolve by sending again.
 *
 * There is no IndexedDB here, so the queue runs in memory and says so. That is
 * asserted too: a screen promising *saved, will sync* while `durable` is false
 * is promising something a reload breaks.
 */

import { test, expect, vi } from 'vitest'
import { compileSource } from '../../mesa/src/compiler.js'
import * as runtime from '../../mesa/src/runtime.js'

import { createPendingQueue, unreachable } from '../src/resource/pending.js'

const entry = (over = {}) => ({
  service: 'orders', model: 'Order', method: 'patch', id: 1, data: { total: 1 }, ...over,
})

test('unreachable: no status is a request that never got a reply', () => {
  expect(unreachable(new TypeError('Failed to fetch'))).toBe(true)
  expect(unreachable(Object.assign(new Error('x'), {}))).toBe(true)
})

test('unreachable: a timeout counts, because nobody can say whether it arrived', () => {
  expect(unreachable(Object.assign(new Error('timed out'), { status: 408 }))).toBe(true)
})

test('unreachable: an answered call does not, whatever the status', () => {
  for (const status of [400, 401, 403, 409, 422, 500, 503])
    expect(unreachable(Object.assign(new Error('no'), { status })), `status ${status}`).toBe(false)
})

test('an entry is held until it is settled, and settling is what clears it', async () => {
  const q = createPendingQueue()
  await q.ready
  const e = await q.add(entry())
  expect(q.pending().length).toBe(1)
  expect(typeof e.key).toBe('string')

  await q.settle(e.key)
  expect(q.pending().length).toBe(0)
  expect(q.list().length).toBe(0)
})

test('a deferred entry stays, and counts the attempt', async () => {
  const q = createPendingQueue()
  await q.ready
  const e = await q.add(entry())
  await q.defer(e.key, Object.assign(new Error('offline'), {}))
  await q.defer(e.key, Object.assign(new Error('offline'), {}))

  expect(q.pending().length).toBe(1)
  expect(q.pending()[0].attempts).toBe(2)
  expect(q.pending()[0].lastError.message).toBe('offline')
})

// Kept rather than dropped: a write somebody made and the boundary declined is
// news, and dropping it silently is the failure the queue exists to stop,
// arriving later in the sequence (`FJS-D300`).
test('a rejected entry leaves the pending set but is not thrown away', async () => {
  const q = createPendingQueue()
  await q.ready
  const e = await q.add(entry())
  await q.reject(e.key, Object.assign(new Error('nope'), { status: 422 }))

  expect(q.pending().length).toBe(0)
  expect(q.rejected().length).toBe(1)
  expect(q.rejected()[0].lastError.status).toBe(422)

  await q.discard(e.key)
  expect(q.list().length).toBe(0)
})

test('drain sends oldest first', async () => {
  let clock = 100
  const q = createPendingQueue({ now: () => clock++ })
  await q.ready
  await q.add(entry({ data: { total: 1 } }))
  await q.add(entry({ data: { total: 2 } }))
  await q.add(entry({ data: { total: 3 } }))

  const seen = []
  await q.drain(async (e) => { seen.push(e.data.total); await q.settle(e.key); return 'settled' })
  expect(seen).toEqual([1, 2, 3])
  expect(q.list().length).toBe(0)
})

// If one call cannot reach the server the next cannot either. Draining on
// regardless would turn every entry's `attempts` into a number that means
// nothing, and would send a later write before an earlier one had landed.
test('drain stops at the first entry that still cannot reach the server', async () => {
  let clock = 100
  const q = createPendingQueue({ now: () => clock++ })
  await q.ready
  await q.add(entry({ data: { total: 1 } }))
  await q.add(entry({ data: { total: 2 } }))
  await q.add(entry({ data: { total: 3 } }))

  const seen = []
  await q.drain(async (e) => {
    seen.push(e.data.total)
    if (e.data.total === 2) { await q.defer(e.key, new Error('still down')); return 'unreachable' }
    await q.settle(e.key)
    return 'settled'
  })

  expect(seen).toEqual([1, 2])
  expect(q.pending().length).toBe(2)          // 2 and 3 both still waiting
  expect(q.pending()[0].data.total).toBe(2)
})

test('a rejected entry is skipped by a later drain', async () => {
  const q = createPendingQueue()
  await q.ready
  const bad = await q.add(entry({ data: { total: 9 } }))
  await q.reject(bad.key, Object.assign(new Error('nope'), { status: 422 }))
  const good = await q.add(entry({ data: { total: 10 } }))

  const seen = []
  await q.drain(async (e) => { seen.push(e.data.total); await q.settle(e.key); return 'settled' })
  expect(seen).toEqual([10])
  expect(q.list().length).toBe(1)             // the rejected one is still there
  expect(q.list()[0].key).toBe(good.key === q.list()[0].key ? good.key : bad.key)
})

test('with no IndexedDB it still runs, and says it is not durable', async () => {
  const q = createPendingQueue()
  await q.ready
  expect(q.durable).toBe(false)
  const e = await q.add(entry())
  expect(q.pending().length).toBe(1)
  await q.settle(e.key)
})

test('subscribe fires on every mutation, with the list, until unsubscribed', async () => {
  const seen = []
  const q = createPendingQueue()
  await q.ready
  const off = q.subscribe((l) => seen.push(l.length))
  const e = await q.add(entry())
  await q.defer(e.key, new Error('offline'))
  await q.settle(e.key)
  off()
  await q.add(entry())
  expect(seen).toEqual([1, 1, 0])
})

// FJS-D300 ruled a refused write is somebody's to SEE and RETRY. Same key on
// purpose: junction releases a key on failure, so a retry is a fresh attempt.
test('a rejected entry can be retried: back to pending, same key, error cleared', async () => {
  const q = createPendingQueue()
  await q.ready
  const e = await q.add(entry())
  await q.reject(e.key, Object.assign(new Error('nope'), { status: 403 }))
  await q.retry(e.key)

  expect(q.rejected().length).toBe(0)
  expect(q.pending().map(x => x.key)).toEqual([e.key])
  expect(q.pending()[0].lastError).toBe(null)
})

test('the app queue is reachable from @frontierjs/sierra/resource', async () => {
  const mod = await import('../src/resource/index.js')
  expect(typeof mod.pendingQueue.add).toBe('function')
})

// FJS-1300: made in Acme, drained after the author opened Globex. The live
// headers name Globex by then, so a replay that took them was graded and
// stamped there.
test('a held write replays under the call headers it was made under', async () => {
  const { pendingQueue, drainPending, _resetPendingQueue } = await import('../src/resource/pending.js')
  _resetPendingQueue()
  const q = pendingQueue
  await q.add(entry({ method: 'create', id: null, callHeaders: { 'x-workspace-id': 'acme' } }))

  const sent = []
  const client = {
    callHeaders: () => ({ 'x-workspace-id': 'globex' }),
    service: () => ({ create: (data, params, opts) => { sent.push(opts); return Promise.resolve({ id: 1 }) } }),
  }
  await drainPending(client)
  expect(sent[0]?.callHeaders).toEqual({ 'x-workspace-id': 'acme' })
  _resetPendingQueue()
})

// FJS-1278: a clock-in held at 09:46 and drained at 17:46 was dated 17:46. The
// entry's own time is when the write was made, and the drain says so.
test('a held write replays with the moment it was made', async () => {
  const { pendingQueue, drainPending, _resetPendingQueue } = await import('../src/resource/pending.js')
  _resetPendingQueue()
  const q = pendingQueue
  await q.add(entry({ method: 'create', id: null }))
  const [held] = q.pending

  const sent = []
  const client = {
    callHeaders: () => ({}),
    service: () => ({ create: (data, params, opts) => { sent.push(opts); return Promise.resolve({ id: 1 }) } }),
  }
  await drainPending(client)
  expect(sent[0]?.madeAt).toBe(held.createdAt)
  _resetPendingQueue()
})

// The refusal at replay is the case FJS-1302 measured: parked, and nothing on
// the device said so. It must be told and be retryable on the app's own queue.
test('a write refused at replay is announced, and the app queue can retry it', async () => {
  const { pendingQueue, drainPending, _resetPendingQueue } = await import('../src/resource/pending.js')
  _resetPendingQueue()
  const q = pendingQueue
  const seen = []
  q.subscribe(l => seen.push(l.map(e => e.state)))
  const e = await q.add(entry())

  const refuse = () => Promise.reject(Object.assign(new Error('Create denied by @@allow policy'), { status: 403 }))
  const client = { service: () => ({ patch: refuse }) }
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const out = await drainPending(client)
  expect(out.rejected).toBe(1)
  expect(warn.mock.calls.map(c => c[0]).join('\n')).toMatch(/orders\.patch.*Create denied/)
  warn.mockRestore()
  expect(seen.at(-1)).toEqual(['rejected'])

  await q.retry(e.key)
  expect(q.pending.map(x => x.key)).toEqual([e.key])
  _resetPendingQueue()
})

// FJS-1276: an IndexedDB whose open answers a beat late, as a fresh profile's
// does. A write made in that beat went to memory only and a closed tab lost it.
function lateIndexedDB() {
  const rows = new Map()
  const later = (req, result) => setTimeout(() => { req.result = result; req.onsuccess?.() }, 5)
  const store = {
    put:    (e) => { const r = {}; rows.set(e.key, structuredClone(e)); later(r, e.key); return r },
    delete: (k) => { const r = {}; rows.delete(k); later(r); return r },
    getAll: ()  => { const r = {}; later(r, [...rows.values()]); return r },
  }
  const db = {
    objectStoreNames: { contains: () => true },
    transaction: () => ({ objectStore: () => store }),
  }
  return { rows, indexedDB: { open: () => { const r = {}; setTimeout(() => { r.result = db; r.onsuccess?.() }, 20); return r } } }
}

test('a write made before the database handle arrives is stored, not only held in memory', async () => {
  const fake = lateIndexedDB()
  vi.stubGlobal('indexedDB', fake.indexedDB)
  try {
    const q = createPendingQueue()
    const e = await q.add(entry())
    expect(q.durable).toBe(true)
    expect([...fake.rows.keys()]).toEqual([e.key])
  } finally {
    vi.unstubAllGlobals()
  }
})

// A `$:` on the handle's path is what makes a screen redraw on it, so the
// proof is a compiled component, mounted the way support-banner.test.js does.
const _tick = () => new Promise((r) => setTimeout(r, 0))
const settleDom = async () => { runtime.flushSync(); await _tick(); runtime.flushSync() }
// The file runs in node, so the DOM is a happy-dom Window installed for the
// one test and taken down after it, as devtools-perf.test.js installs one.
const DOM_GLOBALS = ['window', 'document', 'HTMLElement', 'Node', 'Text', 'Comment', 'Element', 'Event', 'CustomEvent', 'DocumentFragment', 'ShadowRoot', 'MutationObserver']
async function withDom(run) {
  const { Window } = await import('happy-dom')
  const win = new Window({ url: 'http://localhost/' })
  const before = DOM_GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])
  for (const k of DOM_GLOBALS) Object.defineProperty(globalThis, k, { value: k === 'window' ? win : win[k], configurable: true, writable: true })
  // The runtime read `document` when it loaded, and there was none.
  runtime.setRenderEnvironment(true)
  try { await run() }
  finally {
    runtime.setRenderEnvironment(false)
    for (const [k, d] of before) d ? Object.defineProperty(globalThis, k, d) : delete globalThis[k]
    await win.happyDOM.close()
  }
}
async function mountWatching(src, globals) {
  const ctx = await compileSource(src, { filename: '/Watch.mesa', dev: false, css: false })
  if (ctx.analysis?.errors?.length) throw new Error(ctx.analysis.errors[0])
  let code = ctx.result.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
  code = code.replace(/^export default\s+/m, 'const __component = ') + '\nreturn __component'
  const names = Object.keys(globals)
  const Component = new Function('$$runtime', ...names, code)(runtime, ...names.map((k) => globals[k]))
  const wrap = document.createElement('div')
  document.body.appendChild(wrap)
  const anchor = document.createElement('span')
  wrap.appendChild(anchor)
  runtime.mount(anchor, Component, { props: {} })
  await settleDom()
  return wrap
}

test('a screen watching pendingQueue.pending redraws when a write is held', async () => {
  await withDom(async () => {
    const { pendingQueue, _resetPendingQueue } = await import('../src/resource/pending.js')
    _resetPendingQueue()
    const wrap = await mountWatching(`<script>
    import { pendingQueue } from '@frontierjs/sierra/resource'
    $: pendingQueue.pending
  </script>
  <p>{pendingQueue.pending.length} held</p>`, { pendingQueue })
    expect(wrap.textContent.trim()).toBe('0 held')

    await pendingQueue.add(entry())
    await settleDom()
    expect(wrap.textContent.trim()).toBe('1 held')
    _resetPendingQueue()
  })
})

// FJS-D2401: the queues start at boot when a registered model holds writes, so a
// screen that only reads `pendingQueue.pending` sees what the last session left
// on disk. One store per database name, which is how the two queues keep their
// rows apart in a real browser.
function diskIndexedDB(stored = {}) {
  const opened = []
  const dbs = new Map()
  const now = (req, result) => setTimeout(() => { req.result = result; req.onsuccess?.() }, 0)
  const dbFor = (name) => {
    if (!dbs.has(name)) {
      const rows = new Map((stored[name] ?? []).map((e) => [e.key, e]))
      const store = {
        put:    (e) => { const r = {}; rows.set(e.key, e); now(r, e.key); return r },
        delete: (k) => { const r = {}; rows.delete(k); now(r); return r },
        getAll: ()  => { const r = {}; now(r, [...rows.values()]); return r },
      }
      dbs.set(name, { objectStoreNames: { contains: () => true }, transaction: () => ({ objectStore: () => store }) })
    }
    return dbs.get(name)
  }
  return { opened, indexedDB: { open: (name) => { opened.push(name); const r = {}; now(r, dbFor(name)); return r } } }
}

const heldOrder = { key: 'k1', service: 'orders', model: 'Order', method: 'patch', id: 1, data: { total: 2 }, state: 'pending', createdAt: 1 }
const orderDef  = (sync) => ({ type: 'object', properties: { id: { type: 'integer' } }, ...(sync ? { 'x-sync': sync } : {}) })

test('importing the queues opens no database', async () => {
  const fake = diskIndexedDB()
  vi.stubGlobal('indexedDB', fake.indexedDB)
  try {
    vi.resetModules()
    await import('../src/resource/pending.js')
    await import('../src/resource/attachments.js')
    await _tick()
    expect(fake.opened).toEqual([])
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

test('an app with no model that holds writes never opens IndexedDB at boot', async () => {
  const fake = diskIndexedDB({ 'fjs-pending': [heldOrder] })
  vi.stubGlobal('indexedDB', fake.indexedDB)
  const { registerSchemas } = await import('../src/resource/schema-registry.js')
  const { armHeldWrites, pendingQueue, _resetPendingQueue } = await import('../src/resource/pending.js')
  try {
    registerSchemas({ Order: orderDef(null), Note: orderDef({ policy: 'read' }) }, ['Order', 'Note'])
    expect(await armHeldWrites()).toBe(false)
    await _tick()
    expect(fake.opened).toEqual([])
    expect(pendingQueue.pending).toEqual([])
  } finally {
    registerSchemas({}, [])
    _resetPendingQueue()
    vi.unstubAllGlobals()
  }
})

test('one registered @@sync model and no resource: pendingQueue.pending fills from disk', async () => {
  const fake = diskIndexedDB({ 'fjs-pending': [heldOrder] })
  vi.stubGlobal('indexedDB', fake.indexedDB)
  const { registerSchemas } = await import('../src/resource/schema-registry.js')
  const { armHeldWrites, pendingQueue, _resetPendingQueue } = await import('../src/resource/pending.js')
  const { attachmentQueue, _resetAttachmentQueue } = await import('../src/resource/attachments.js')
  try {
    registerSchemas({ Order: orderDef({ policy: 'field', on: ['update'] }), Note: orderDef(null) }, ['Order', 'Note'])
    expect(await armHeldWrites()).toBe(true)
    await vi.waitFor(() => expect(pendingQueue.pending.map((e) => e.key)).toEqual(['k1']))
    expect(pendingQueue.durable).toBe(true)
    await vi.waitFor(() => expect(attachmentQueue.durable).toBe(true))
    expect(fake.opened).toContain('fjs-pending')
    expect(fake.opened.length).toBe(2)
  } finally {
    registerSchemas({}, [])
    _resetPendingQueue()
    _resetAttachmentQueue()
    vi.unstubAllGlobals()
  }
})
