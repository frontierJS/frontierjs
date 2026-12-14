/**
 * test/list-cache.test.js — what this screen last saw.
 *
 * Phase 3 of the Homestead work. The service worker makes the app OPEN with no
 * network; this makes it have something in it, because a working shell over
 * empty tables reads to a person as *the data is gone*.
 *
 * Three rules are under test and each one is a refusal:
 *
 *   · only a model that declared `@@sync` is kept — putting rows a gate let
 *     this caller read onto a disk outlives the session, so it is the app's
 *     word and never a default;
 *   · it answers on SILENCE and never on a refusal — a 403 means this caller
 *     may not read these rows now, and serving a copy taken when they could is
 *     the one thing a cache here must never do;
 *   · it does not speak while the network works, so the online path is
 *     unchanged.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest'
import { compileSource } from '../../mesa/src/compiler.js'
import * as runtime from '../../mesa/src/runtime.js'
import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const SIERRA_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

let ROWS = []
let finding = null
let _store = []
let _proxy

vi.mock('@frontierjs/sierra/resource', () => ({
  getClient: () => ({
    service: () => _proxy,
    on: () => () => {},
    callHeaders: () => ({}),
    resource: () => ({
      service: _proxy,
      tether: {
        get: () => _store,
        subscribe: (fn) => { fn(_store); return () => {} },
        set: (rows) => { _store = rows },
      },
      hasMore: () => false,
      stale: { get: () => 0, subscribe: (fn) => { fn(0); return () => {} }, reset: () => {} },
      load: async (q, d) => {
        if (finding) return finding(q, d)
        const r = await _proxy.find(q, d)
        _store = r?.data ?? []
        return _store
      },
    }),
  }),
}))

const { generateSchemas } = await import('../src/build/schema-plugin.js')
const { registerSchemas } = await import('../src/resource/schema-registry.js')
const { createResource, tetherOf }  = await import('../src/resource/resource.js')
const { listCache, listKey, _resetListCache } = await import('../src/resource/list-cache.js')

const SOURCE = `
model Sheet { id String @id @default(uuid())  name String  @@gate(0.0.0.0)  @@sync(server) }
model Plain { id Int    @id                   name String  @@gate(0.0.0.0) }
`

const offline = () => Promise.reject(new TypeError('Failed to fetch'))
const forbidden = () => Promise.reject(Object.assign(new Error('nope'), { status: 403 }))

beforeEach(async () => {
  _resetListCache()
  _store = []
  finding = null
  ROWS = [{ id: 'a', name: 'one' }, { id: 'b', name: 'two' }]
  _proxy = {
    find:    () => Promise.resolve({ data: ROWS, total: ROWS.length }),
    get:     () => Promise.resolve({}),
    create:  (d) => Promise.resolve({ ...d }),
    patch:   (id, d) => Promise.resolve(d),
    remove:  () => Promise.resolve({}),
    restore: () => Promise.resolve({}),
    invoke:  () => Promise.resolve({}),
    on: () => {}, call: () => Promise.resolve(),
  }

  const dir  = mkdtempSync(join(tmpdir(), 'sierra-listcache-'))
  const path = join(dir, 'schema.lite')
  writeFileSync(path, SOURCE)
  const g = await generateSchemas(path, () => {}, SIERRA_ROOT)
  registerSchemas(g.defs, g.models, g.updatePatch)
})

describe('the key is the question', () => {
  test('two filters are two lists', () => {
    expect(listKey('s', { a: 1 }, null)).not.toBe(listKey('s', { a: 2 }, null))
  })

  test('the same filter written in a different order is one list', () => {
    // Otherwise the cache holds two copies and each screen only ever reads its
    // own, which looks exactly like a cache that is not working.
    expect(listKey('s', { a: 1, b: 2 }, null)).toBe(listKey('s', { b: 2, a: 1 }, null))
  })
})

describe('a syncable model', () => {
  test('a load that cannot reach the server answers what it last saw', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    expect(await tetherOf(sheets).load({}, null)).toHaveLength(2)
    expect(sheets.cachedAt).toBe(null)

    finding = offline
    const again = await tetherOf(sheets).load({}, null)
    expect(again).toHaveLength(2)
    expect(again[0].name).toBe('one')
    // A number here is the screen's licence to say *as of then, from this
    // device* rather than pretending the rows are current.
    expect(typeof sheets.cachedAt).toBe('number')
  })

  test('the rows go into the same tether the live layer writes', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    await tetherOf(sheets).load({}, null)
    _store = []
    finding = offline
    await tetherOf(sheets).load({}, null)
    expect(_store).toHaveLength(2)
  })

  test('a REFUSAL is never answered from the cache', async () => {
    // 403 means this caller may not read these rows now. Serving a copy taken
    // when they could is the one thing this must never do.
    const sheets = createResource('sheets', { model: 'Sheet' })
    await tetherOf(sheets).load({}, null)
    finding = forbidden
    await expect(tetherOf(sheets).load({}, null)).rejects.toThrow(/nope/)
  })

  test('with nothing remembered the failure is the failure', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    finding = offline
    await expect(tetherOf(sheets).load({}, null)).rejects.toThrow(/Failed to fetch/)
  })

  test('a different query does not answer from another query\'s list', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    await tetherOf(sheets).load({ name: 'one' }, null)
    finding = offline
    await expect(tetherOf(sheets).load({ name: 'two' }, null)).rejects.toThrow(/Failed to fetch/)
  })
})

describe('a model that declared nothing', () => {
  test('is kept nowhere', async () => {
    const plains = createResource('plains', { model: 'Plain' })
    await tetherOf(plains).load({}, null)
    expect(listCache().list()).toEqual([])

    finding = offline
    await expect(tetherOf(plains).load({}, null)).rejects.toThrow(/Failed to fetch/)
  })
})

describe('a composed list', () => {
  // `composed` says the service's find answers more than the rows. It is not a
  // word about the basement, and it used to be one: its read skipped `load()`,
  // the only path that falls back, so the list read nothing offline (FJS-1281).
  test('offline, it answers what the device holds', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    // Warmed the way a device is: an ordinary list over the same question.
    sheets.tethered({ state: 'local' })
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0))

    _proxy.find = offline
    finding = offline
    const list = sheets.tethered({ state: 'local', composed: true })
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0))
    expect(list.error).toBe(null)
    expect(list.rows).toHaveLength(2)
    expect(typeof sheets.cachedAt).toBe('number')
  })

  test('a refusal still refuses', async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    await tetherOf(sheets).load({}, null)

    _proxy.find = forbidden
    finding = forbidden
    const list = sheets.tethered({ state: 'local', composed: true })
    for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0))
    expect(list.error?.status).toBe(403)
    expect(list.rows).toEqual([])
  })
})

describe('a row the device answered', () => {
  // `Sheet`'s key is `@id @default(uuid())`, which counts as caller-supplied,
  // so `save()` patches only an id this resource has seen. A row the device
  // answered was the server's once; counting only the server's answers queued
  // a post opened offline as a create, refused at replay by a service with no
  // `create` and a duplicate on one that has it (FJS-2254).
  test('saves as a patch, not a create', async () => {
    await tetherOf(createResource('sheets', { model: 'Sheet' })).load({}, null)

    // A reload, offline: a new resource whose only sight of the row is the
    // device's copy.
    const sheets = createResource('sheets', { model: 'Sheet' })
    finding = offline
    const [row] = await tetherOf(sheets).load({}, null)
    expect(typeof sheets.cachedAt).toBe('number')

    const sent = []
    _proxy.create = (d) => { sent.push('create'); return Promise.resolve(d) }
    _proxy.patch  = (id, d) => { sent.push('patch'); return Promise.resolve(d) }
    await sheets.save({ ...row, name: 'read' })
    expect(sent).toEqual(['patch'])
  })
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

test('a screen watching resource.cachedAt redraws when a load is answered from the device', async () => {
  await withDom(async () => {
    const sheets = createResource('sheets', { model: 'Sheet' })
    await tetherOf(sheets).load({}, null)
    const wrap = await mountWatching(`<script>
    import { sheets } from '@/resources/Sheet.mesa'
    $: sheets.cachedAt
  </script>
  <p>{sheets.cachedAt === null ? 'live' : 'from this device'}</p>`, { sheets })
    expect(wrap.textContent.trim()).toBe('live')

    finding = offline
    await tetherOf(sheets).load({}, null)
    await settleDom()
    expect(wrap.textContent.trim()).toBe('from this device')
  })
})
