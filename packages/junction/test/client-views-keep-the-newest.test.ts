// A list, a record view and the shared entry each hear about a row from reads,
// pushes and mutations, answered in any order. Each keeps the newest.
import { test, expect, describe, afterEach } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'
import { EntryRegistry } from '../src/client/entries.ts'

interface Reply { body: unknown, status?: number }

const undo: Array<() => void> = []
afterEach(() => { while (undo.length) undo.pop()!() })

function stub(answer: (url: string) => Reply | Promise<Reply>): string[] {
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: unknown) => {
    const url = decodeURIComponent(String(input).replace('http://h', ''))
    calls.push(url)
    const reply = await answer(url)
    return Response.json(reply.body, { status: reply.status ?? 200 })
  }) as unknown as typeof fetch
  undo.push(() => { globalThis.fetch = original })
  return calls
}

const list = (data: unknown[], meta: Record<string, unknown> = {}): Reply => ({
  body: { kind: 'list', object: 'items', data, errors: [], total: data.length, limit: 20, offset: 0, ...meta },
})

const client = (opts: Record<string, unknown> = {}): any => {
  const c: any = createJunctionClient({ url: 'http://h', ...opts })
  undo.push(() => c.disconnect())
  return c
}
const items = (opts: Record<string, unknown> = {}): any => client().resource('items', { model: 'Item', ...opts })

function gate<T = Reply>() {
  let open!: (v: T) => void
  let refuse!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { open = res; refuse = rej })
  return { promise, open, refuse }
}

const refusal = (status: number) => Object.assign(new Error('refused'), { status })
const tick = (ms = 10) => new Promise(res => setTimeout(res, ms))
const ids = (r: any) => r.tether.get().map((x: any) => x.id)

describe('a read answered after the caller changed', () => {
  const loadAcross = async (change: boolean) => {
    const g = gate()
    stub(() => g.promise)
    const c = client({ token: 'a' })
    const r = c.resource('items')
    const loading = r.load()
    if (change) c.setToken(null)
    g.open(list([{ id: 1, secret: 'A' }]))
    await loading
    return { rows: r.tether.get(), entry: c.entries.peek('items', 1)?.get() ?? null }
  }

  test('is not written to the list or the entries', async () => {
    expect(await loadAcross(true)).toEqual({ rows: [], entry: null })
  })

  test('control: an unchanged caller gets the rows', async () => {
    expect((await loadAcross(false)).rows).toEqual([{ id: 1, secret: 'A' }])
  })

  test('more() is not appended either', async () => {
    const g = gate()
    stub(url => url.includes('after') ? g.promise : list([{ id: 1 }], { hasMore: true, endCursor: 'c1', total: undefined }))
    const c = client({ token: 'a' })
    const r = c.resource('items')
    await r.load()
    const growing = r.more()
    c.setToken(null)
    g.open(list([{ id: 2 }]))
    await growing
    expect(r.tether.get()).toEqual([])
  })

  const composedAcross = async (change: boolean, first: 'answered' | 'refused' = 'answered', next = refusal(403) as unknown) => {
    const g = gate<any>()
    let n = 0
    const load = () => {
      if (++n === 1) return g.promise
      return next instanceof Error ? Promise.reject(next) : Promise.resolve(next)
    }
    const c = client({ token: 'a' })
    const v = c.resource('items').record(1, { composed: true, load })
    if (change) c.setToken('other')
    if (first === 'answered') g.open({ id: 1, secret: 'of previous user' })
    else g.refuse(refusal(403))
    await v.ready
    return { row: v.get(), status: v.error()?.status ?? null }
  }

  test('does not stay in a composed view whose new caller is refused', async () => {
    expect(await composedAcross(true)).toEqual({ row: null, status: 403 })
  })

  test('refused for the previous caller, a composed view still reads as the new one', async () => {
    expect(await composedAcross(true, 'refused', { id: 1, own: true })).toEqual({ row: { id: 1, own: true }, status: null })
  })

  test('control: an unchanged caller keeps the composed row', async () => {
    expect(await composedAcross(false)).toEqual({ row: { id: 1, secret: 'of previous user' }, status: null })
  })
})

describe('answers about one row that arrive out of order', () => {
  const mutations = (order: 'ab' | 'ba') => {
    const e = new EntryRegistry().entry<any>('Post', 1)
    const a = e.overlay({ t: 'A' })
    const b = e.overlay({ t: 'B' })
    const steps = [() => a.settle({ id: 1, t: 'A', v: 1 }), () => b.settle({ id: 1, t: 'B', v: 2 })]
    if (order === 'ba') steps.reverse()
    for (const step of steps) step()
    return e.get()
  }

  // Two refreshes of one view: the first asked answers `older`, the second the newer row.
  const refreshes = async (reversed: boolean, older: unknown = { id: 1, n: 1 }) => {
    const gates = [gate<any>(), gate<any>(), gate<any>()] as const
    let n = 0
    const view = items().record(1, { load: () => gates[n++]!.promise })
    gates[0].open({ id: 1, n: 0 })
    await view.ready
    const first  = view.refresh()
    const second = view.refresh()
    const answerFirst = async () => {
      if (older instanceof Error) gates[1].refuse(older)
      else gates[1].open(older)
      await first
    }
    if (!reversed) await answerFirst()
    gates[2].open({ id: 1, n: 2 })
    await second
    if (reversed) await answerFirst()
    return { row: view.get(), error: view.error() }
  }

  test('two mutations keep the row of the one submitted last', () => {
    expect(mutations('ba')).toMatchObject({ v: 2 })
  })

  test('two re-reads keep the row of the one asked last', async () => {
    expect((await refreshes(true)).row).toEqual({ id: 1, n: 2 })
  })

  test('an older re-read refused late neither empties the view nor sets its error', async () => {
    expect(await refreshes(true, refusal(404))).toEqual({ row: { id: 1, n: 2 }, error: null })
  })

  test('control: answers in order keep the newer row', async () => {
    expect(mutations('ab')).toMatchObject({ v: 2 })
    expect((await refreshes(false)).row).toEqual({ id: 1, n: 2 })
  })

  test('a mutation asked for before a load keeps its row over the load\'s', async () => {
    const reads = gate()
    let n = 0
    stub(() => n++ === 0 ? list([{ id: 1, v: 1 }]) : reads.promise)
    const r = items()
    await r.load()
    const loading = r.load()
    await r.mutate(1, { v: 2 }, async () => ({ id: 1, v: 2 }))
    reads.open(list([{ id: 1, v: 1 }]))
    await loading
    expect(r.tether.get()).toEqual([{ id: 1, v: 2 }])
  })

  test('a patch answered after the row was announced removed does not restore it', () => {
    const reg = new EntryRegistry()
    const e = reg.entry<any>('Post', 1)
    e._write({ id: 1, v: 1 })
    const patch = e.overlay({ v: 2 })
    reg.markRemoved('Post', 1)
    patch.settle({ id: 1, v: 2 })
    expect(e._removed).toBe(true)
    expect(e.committed()).toEqual({ id: 1, v: 1 })
  })
})

describe('subscribing to an entry', () => {
  const seen = (pending: boolean) => {
    const e = new EntryRegistry().entry<any>('Post', 1)
    e._write({ id: 1, t: 'old' })
    if (pending) e.overlay({ t: 'new' })
    const got: unknown[] = []
    e.subscribe(v => got.push(v))
    return got
  }

  test('emits the view, a pending mutation folded in', () => {
    expect(seen(true)).toEqual([{ id: 1, t: 'new' }])
  })

  test('control: with nothing pending it emits the row', () => {
    expect(seen(false)).toEqual([{ id: 1, t: 'old' }])
  })
})

describe('total and a row that is not on the page', () => {
  const patchedFiveTimes = async (id: number, orderBy?: string) => {
    stub(() => list([{ id: 1, n: 1 }], { limit: 1, total: 2 }))
    const r = items()
    await r.load({}, orderBy ? { limit: 1, orderBy } : { limit: 1 })
    for (let i = 0; i < 5; i++) r.service._receive('patched', { id, n: id })
    return r.total()
  }

  test('five patches of one row count it once', async () => {
    expect(await patchedFiveTimes(2)).toBe(3)
  })

  test('and once in an ordered list', async () => {
    expect(await patchedFiveTimes(2, 'n')).toBe(3)
  })

  test('two rows count twice, and a row trimmed off the page is not counted again', async () => {
    stub(() => list([{ id: 5, n: 5 }], { limit: 1, total: 2 }))
    const r = items()
    await r.load({}, { limit: 1, orderBy: 'n' })
    r.service._receive('created', { id: 3, n: 3 })
    r.service._receive('created', { id: 4, n: 4 })
    r.service._receive('patched', { id: 5, n: 5 })
    expect(ids(r)).toEqual([3])
    expect(r.total()).toBe(4)
  })

  test('control: patches of the row on the page leave total alone', async () => {
    expect(await patchedFiveTimes(1)).toBe(2)
  })
})

describe('a page that cannot say it is still the page', () => {
  const page = async () => {
    stub(() => list([{ id: 1, n: 1 }, { id: 2, n: 2 }], { limit: 2, total: 3 }))
    const r = items()
    await r.load({}, { limit: 2, orderBy: 'n' })
    return r
  }

  // The row behind the page may sort ahead of it now, which only the server knows.
  test('a patch that sorts a row to the end of a full page says one change is behind (FJS-5202)', async () => {
    const r = await page()
    r.service._receive('patched', { id: 1, n: 9 })
    expect(ids(r)).toEqual([2, 1])
    expect(r.stale.get()).toBe(1)
  })

  test('control: a patch that leaves the sort key alone, or moves a row off the edge, says nothing', async () => {
    const r = await page()
    r.service._receive('patched', { id: 2, n: 2, title: 'renamed' })
    r.service._receive('patched', { id: 1, n: 0 })
    expect(ids(r)).toEqual([1, 2])
    expect(r.stale.get()).toBe(0)
  })

  // It may have sat ahead of this page, and then every row here shifted by one.
  test('a later page counts a row it does not hold that a patch took out of the filter (FJS-5199)', async () => {
    stub(() => list([{ id: 5, s: 'open' }], { limit: 1, offset: 1, total: 3 }))
    const r = items({ match: (row: any, query: any) => row.s === query.s })
    await r.load({ s: 'open' }, { limit: 1, offset: 1 })
    r.service._receive('patched', { id: 9, s: 'done' })
    expect(ids(r)).toEqual([5])
    expect(r.stale.get()).toBe(1)
  })
})

describe('a record view of a removed row', () => {
  const opened = async (remove: boolean, answer: Reply = { status: 404, body: { message: 'gone' } }) => {
    const calls = stub(url => url.startsWith('/items/1') ? answer : list([{ id: 1, v: 1 }]))
    const r = items()
    await r.load()
    if (remove) r.service._receive('removed', { id: 1 })
    const view = r.record(1)
    const before = view.get()
    const row = await view.ready
    return { before, row, after: view.get(), gets: calls.filter(url => url.startsWith('/items/1')).length }
  }

  test('opened after the removal, asks the server and never shows the deleted row', async () => {
    expect(await opened(true)).toEqual({ before: null, row: null, after: null, gets: 1 })
  })

  test('opened after the removal, shows the row the server still answers', async () => {
    const live = { id: 1, v: 9 }
    expect(await opened(true, { body: live })).toEqual({ before: null, row: live, after: live, gets: 1 })
  })

  test('control: a live row is answered from the list with no request', async () => {
    const live = { id: 1, v: 1 }
    expect(await opened(false)).toEqual({ before: live, row: live, after: live, gets: 0 })
  })

  for (const composed of [false, true]) {
    test(`follows the row again once it is restored (composed: ${composed})`, async () => {
      let v = 1
      stub(() => ({ body: { id: 3, v } }))
      const r = items()
      const view = r.record(3, { composed })
      await view.ready
      r.service._receive('removed', { id: 3 })
      expect(view.get()).toBeNull()
      v = 2
      r.service._receive('restored', { id: 3, v: 2 })
      await tick()
      expect(view.get()).toEqual({ id: 3, v: 2 })
      expect(view.error()).toBeNull()
    })

    test(`shows it on a refresh the server answers (composed: ${composed})`, async () => {
      stub(() => ({ body: { id: 3, v: 1 } }))
      const r = items()
      const view = r.record(3, { composed })
      await view.ready
      r.service._receive('removed', { id: 3 })
      const heard: unknown[] = []
      view.subscribe((row: unknown) => heard.push(row))
      await view.refresh()
      expect(view.get()).toEqual({ id: 3, v: 1 })
      expect(heard).toEqual([null, { id: 3, v: 1 }])
    })

    test(`a read asked for before the removal does not bring it back (composed: ${composed})`, async () => {
      const g = gate()
      stub(() => g.promise)
      const r = items()
      const view = r.record(3, { composed })
      r.service._receive('removed', { id: 3 })
      g.open({ body: { id: 3, v: 1 } })
      await view.ready
      expect(view.get()).toBeNull()
    })
  }

  test('an unconfirmed patch does not bring it back', async () => {
    stub(() => ({ body: { id: 3, v: 1 } }))
    const r = items()
    const view = r.record(3)
    await view.ready
    r.service._receive('removed', { id: 3 })
    const g = gate<any>()
    const writing = r.mutate(3, { v: 2 }, () => g.promise).catch(() => {})
    expect(view.get()).toBeNull()
    g.refuse(refusal(404))
    await writing
    expect(view.get()).toBeNull()
  })
})

describe('pushes that arrive while a load is in flight', () => {
  const during = async (when: 'during' | 'after', answer: unknown[]) => {
    const g = gate()
    let n = 0
    const calls = stub(() => n++ === 0 ? list([{ id: 1, v: 1 }, { id: 2, v: 1 }]) : g.promise)
    const r = items()
    await r.load()
    const loading = r.load()
    const push = () => {
      r.service._receive('patched', { id: 1, v: 2 })
      r.service._receive('removed', { id: 2 })
      r.service._receive('created', { id: 3, v: 1 })
    }
    if (when === 'during') push()
    g.open(list(answer))
    await loading
    if (when === 'after') push()
    await tick()
    return { rows: r.tether.get(), total: r.total(), requests: calls.length }
  }
  const older  = [{ id: 1, v: 1 }, { id: 2, v: 1 }]
  const newest = [{ id: 1, v: 2 }, { id: 3, v: 1 }]
  const want   = { rows: newest, total: 2, requests: 2 }

  test('survive an answer the server read before them, with no second request', async () => {
    expect(await during('during', older)).toEqual(want)
  })

  test('change nothing in an answer the server read after them', async () => {
    expect(await during('during', newest)).toEqual(want)
  })

  test('control: pushes after the answer apply', async () => {
    expect(await during('after', older)).toEqual(want)
  })

  test('a row past the page is not counted on top of an answer that has more behind it', async () => {
    const g = gate()
    stub(() => g.promise)
    const r = items()
    const loading = r.load({}, { limit: 1, orderBy: 'n' })
    r.service._receive('created', { id: 2, n: 2 })
    g.open(list([{ id: 1, n: 1 }], { limit: 1, total: 2 }))
    await loading
    expect(ids(r)).toEqual([1])
    expect(r.total()).toBe(2)
    // The answer may have been read before the row was written, and then the
    // count is one short with nothing on the page to show it (FJS-5204).
    expect(r.stale.get()).toBe(1)
  })

  test('a row patched out of the new filter leaves the answer', async () => {
    const g = gate()
    stub(() => g.promise)
    const r = items({ match: (row: any, query: any) => row.s === query.s })
    const loading = r.load({ s: 'open' })
    r.service._receive('patched', { id: 1, s: 'done' })
    g.open(list([{ id: 1, s: 'open' }, { id: 2, s: 'open' }]))
    await loading
    expect(ids(r)).toEqual([2])
    expect(r.total()).toBe(1)
  })

  test('a row removed while more() is out is not appended', async () => {
    const g = gate()
    stub(url => url.includes('after') ? g.promise : list([{ id: 1 }], { hasMore: true, endCursor: 'c1', total: undefined }))
    const r = items()
    await r.load()
    const growing = r.more()
    r.service._receive('removed', { id: 2 })
    g.open(list([{ id: 2 }, { id: 3 }], { hasMore: false, total: undefined }))
    await growing
    expect(ids(r)).toEqual([1, 3])
  })
})

describe('more() while a load is in flight', () => {
  const paged = async (callMore: boolean) => {
    const g = gate()
    stub(url => {
      if (url.includes('after')) return list([{ id: 2, s: 'old' }], { hasMore: false, total: undefined })
      if (url.includes('s=new')) return g.promise
      return list([{ id: 1, s: 'old' }], { hasMore: true, endCursor: 'c1', total: undefined })
    })
    const r = items()
    await r.load({ s: 'old' })
    const loading = r.load({ s: 'new' })
    if (callMore) await r.more()
    g.open(list([{ id: 9, s: 'new' }], { hasMore: false, total: undefined }))
    await loading
    return ids(r)
  }

  test('does not discard the load of a different query', async () => {
    expect(await paged(true)).toEqual([9])
  })

  test('control: without more() the newer load wins', async () => {
    expect(await paged(false)).toEqual([9])
  })

  test('grows the window a re-ask of the same query answers', async () => {
    const g = gate()
    let firstPages = 0
    stub(url => {
      if (url.includes('after')) return list([{ id: 2 }], { hasMore: false, total: undefined })
      const page = (v: number) => list([{ id: 1, v }], { hasMore: true, endCursor: 'c1', total: undefined })
      return firstPages++ === 0 ? page(1) : g.promise.then(() => page(2))
    })
    const r = items()
    await r.load()
    r.service._receive('changed', { count: 1 })
    await tick()
    expect(firstPages).toBe(2)
    const growing = r.more()
    g.open(list([]))
    await growing
    expect(r.tether.get()).toEqual([{ id: 1, v: 2 }, { id: 2 }])
  })
})

describe('a disposed resource', () => {
  const pushedAfter = async (dispose: boolean) => {
    stub(() => list([{ id: 1, v: 1 }]))
    const c = client({ entryTtlMs: 1 })
    const r = c.resource('items', { model: 'Item' })
    await r.load()
    const seen: unknown[] = []
    r.tether.subscribe((rows: unknown) => seen.push(rows))
    if (dispose) r.dispose()
    const before = seen.length
    // Holds no row itself, so any hold left is the disposed list's.
    const other = c.resource('items', { model: 'Item', match: () => false })
    await other.load()
    other.dispose()
    c.entries.write('Item', { id: 1, v: 2 })
    c.entries.sweep(Date.now() + 1e9)
    return { moved: seen.length > before, held: c.entries.peek('Item', 1)?.held ?? false, rows: r.tether.get() }
  }

  test('stops moving, lets its entries go and keeps its rows', async () => {
    expect(await pushedAfter(true)).toEqual({ moved: false, held: false, rows: [{ id: 1, v: 1 }] })
  })

  test('control: a live one moves and holds', async () => {
    expect(await pushedAfter(false)).toEqual({ moved: true, held: true, rows: [{ id: 1, v: 2 }] })
  })
})
