import { describe, test, expect } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'

type Row = { id: number; n?: string }

/** A resource over a stubbed list; a DELETE answers the removed row. */
async function loaded(rows: Row[], meta: Record<string, unknown> = {}, params: Record<string, unknown> = {}) {
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init: RequestInit = {}) => {
    const body = init.method === 'DELETE'
      ? rows[0]
      : { kind: 'list', object: 'items', data: rows, errors: [], total: rows.length, limit: 20, offset: 0, ...meta }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  const client: any = createJunctionClient({ url: 'http://h' })
  const r = client.resource('items', { model: 'Item' })
  await r.load({}, params)
  return {
    client, r,
    ids: (): number[] => r.tether.get().map((x: Row) => x.id),
    restore: () => { globalThis.fetch = original },
  }
}

function gate<T = unknown>() {
  let open!: (v: T) => void
  let refuse!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { open = res; refuse = rej })
  return { promise, open, refuse }
}

const two = [{ id: 1, n: 'a' }, { id: 2, n: 'b' }]

describe('a removal the server confirms', () => {
  test('leaves the row gone', async () => {
    const h = await loaded(two)
    try {
      await h.r.mutate(1, null, async () => h.r.service.remove(1))
      expect(h.ids()).toEqual([2])
      expect(h.r.total()).toBe(1)
      expect(h.r.record(1).get()).toBeNull()
    } finally { h.restore() }
  })

  test('stays gone and is counted once when the removed push lands first', async () => {
    const h = await loaded(two)
    try {
      await h.r.mutate(1, null, async () => { h.r.service._receive('removed', { id: 1 }); return { id: 1 } })
      expect(h.ids()).toEqual([2])
      expect(h.r.total()).toBe(1)
    } finally { h.restore() }
  })

  test('is counted once when the removed push lands after', async () => {
    const h = await loaded(two)
    try {
      await h.r.mutate(1, null, async () => ({ id: 1 }))
      h.r.service._receive('removed', { id: 1 })
      expect(h.ids()).toEqual([2])
      expect(h.r.total()).toBe(1)
    } finally { h.restore() }
  })

  test('leaves every list holding the row, by an id from a URL, and an open record', async () => {
    const h = await loaded(two)
    try {
      const other = h.client.resource('items', { model: 'Item' })
      await other.load()
      const view = h.r.record(1)
      const seen: unknown[] = []
      view.subscribe((v: unknown) => seen.push(v))
      await h.r.mutate('1', null, async () => ({ id: 1 }))
      expect(h.ids()).toEqual([2])
      expect(other.tether.get().map((x: Row) => x.id)).toEqual([2])
      expect(other.total()).toBe(1)
      expect(seen.at(-1)).toBeNull()
      expect(view.error()).toEqual({ status: 404, kind: 'not_found' })
    } finally { h.restore() }
  })

  test('without mutate() the same removal and push leave the row gone', async () => {
    const h = await loaded(two)
    try {
      await h.r.service.remove(1)
      h.r.service._receive('removed', { id: 1 })
      expect(h.ids()).toEqual([2])
    } finally { h.restore() }
  })
})

describe('a removal the server refuses', () => {
  /** Hide row 2 of three, do something, then refuse. */
  const refused = async (
    during: (h: Awaited<ReturnType<typeof loaded>>) => void,
    params: Record<string, unknown> = {}
  ) => {
    const h = await loaded([{ id: 1, n: 'a' }, { id: 2, n: 'b' }, { id: 3, n: 'c' }], {}, params)
    try {
      const g = gate()
      const done = h.r.mutate(2, null, () => g.promise)
      during(h)
      expect(h.ids()).not.toContain(2)
      g.refuse(new Error('403'))
      await done.catch(() => {})
      return { rows: h.r.tether.get() as Row[], total: h.r.total() }
    } finally { h.restore() }
  }

  test('brings the row back where it was', async () => {
    const out = await refused(() => {})
    expect(out.rows.map(x => x.id)).toEqual([1, 2, 3])
    expect(out.total).toBe(3)
  })

  test('brings the row back in place when a push arrived meanwhile', async () => {
    const out = await refused(h => h.r.service._receive('created', { id: 4 }))
    expect(out.rows.map(x => x.id)).toEqual([1, 2, 3, 4])
    expect(out.total).toBe(4)
  })

  test('brings it back with its latest pushed value, counted once', async () => {
    const out = await refused(h => h.r.service._receive('patched', { id: 2, n: 'new' }))
    expect(out.rows.map(x => x.n)).toEqual(['a', 'new', 'c'])
    expect(out.total).toBe(3)
  })

  test('brings it back where a pushed sort key puts it', async () => {
    const out = await refused(h => h.r.service._receive('patched', { id: 2, n: 'z' }), { orderBy: 'n' })
    expect(out.rows.map(x => x.id)).toEqual([1, 3, 2])
    expect(out.total).toBe(3)
  })

  test('does not bring back a row the server announced removed', async () => {
    const out = await refused(h => h.r.service._receive('removed', { id: 2 }))
    expect(out.rows.map(x => x.id)).toEqual([1, 3])
    expect(out.total).toBe(2)
  })
})
