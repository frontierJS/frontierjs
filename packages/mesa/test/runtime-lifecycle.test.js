/**
 * The signal runtime across a lifetime: what is torn down, what outlives a
 * destroy, and what a row, a proxy or a derived value holds after a change
 * (FJS-5112).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import * as R from '../src/runtime.js'

const { flushSync, createSignal, createEffect, createRoot, onCleanup } = R
const tick = async () => { await new Promise((r) => setTimeout(r, 20)); flushSync() }
const h = (html) => {
  const t = document.createElement('template')
  t.innerHTML = html
  return t.content
}
const row = (tag, read) => () => {
  const frag = h(`<${tag}></${tag}>`)
  const el = frag.firstChild
  createEffect(() => { el.textContent = read() })
  return frag
}
/** A container holding an anchor comment, in the document. */
const stage = (box = 'div') => {
  const host = document.body.appendChild(document.createElement(box))
  const anchor = host.appendChild(document.createComment('$'))
  return { host, anchor }
}
const texts = (host, sel) => [...host.querySelectorAll(sel)].map((e) => e.textContent)

afterEach(() => {
  document.body.innerHTML = ''
  document.head.innerHTML = ''
  vi.restoreAllMocks()
})

describe('disposal', () => {
  it('a cleanup that disposes its own node runs once', () => {
    let runs = 0
    const stop = createEffect(() => { onCleanup(() => { runs++; if (runs < 5) stop() }) })
    stop()
    expect(runs).toBe(1)
  })

  it('a memo whose child cleanup disposes two earlier siblings still recomputes', () => {
    const seen = []
    const [s, set] = createSignal(0)
    createRoot(() => {
      const m = R.createMemo(() => {
        const v = s()
        const a = createEffect(() => {})
        const b = createEffect(() => {})
        createEffect(() => { onCleanup(() => { a(); b() }) })
        return v
      })
      createEffect(() => seen.push(m()))
    })
    set(1)
    flushSync()
    expect(seen).toEqual([0, 1])
  })

  it('what an attachment creates on a detached element ends with its owner', async () => {
    const [g, setG] = createSignal(0)
    let runs = 0, cleaned = 0
    let dispose
    createRoot((d) => {
      dispose = d
      R.attach(document.createElement('div'), () => () => {
        createEffect(() => { g(); runs++ })
        onCleanup(() => cleaned++)
      })
    })
    await tick()
    dispose()
    setG(1)
    flushSync()
    expect([runs, cleaned]).toEqual([1, 1])
  })

  it('head content a block inserts after mount leaves on destroy', () => {
    const [on, setOn] = createSignal(false)
    let dispose
    createRoot((d) => {
      dispose = d
      const frag = h('<!---->')
      const at = frag.firstChild
      R.addToHead(frag)
      createEffect(() => { if (on()) at.before(document.createElement('meta')) })
    })
    setOn(true)
    flushSync()
    expect(document.head.querySelector('meta')).toBeTruthy()
    dispose()
    expect(document.head.childNodes.length).toBe(0)
  })

  it('a reactive mask pattern drops the listeners of the old one', () => {
    const input = document.body.appendChild(document.createElement('input'))
    const [p, setP] = createSignal('99')
    const [v, setV] = createSignal('')
    createEffect(() => { R.bindMask(input, v, setV, p()) })
    setP('9999')
    flushSync()
    for (const ch of '1234') {
      input.value += ch
      input.dispatchEvent(new Event('input'))
      flushSync()
    }
    expect(input.value).toBe('1234')
  })
})

describe('a mounted app', () => {
  const app = (container, component) => R.mount(container.appendChild(document.createElement('span')), component)

  it('find() sees only what it rendered', () => {
    const host = document.body.appendChild(document.createElement('div'))
    host.innerHTML = '<p class="x">outside</p>'
    const a = app(host, (anchor) => R.append(anchor, h('<div><p class="x">inside</p></div>')))
    expect(a.find('.x').textContent).toBe('inside')
    expect(a.find('.nothing')).toBe(null)
  })

  it('destroyed twice leaves a neighbor its clicks', () => {
    const host = document.body.appendChild(document.createElement('div'))
    let clicks = 0
    const button = (anchor) => {
      const frag = h('<button></button>')
      frag.firstChild.__click = () => clicks++
      R.$$delegate(['click'])
      R.append(anchor, frag)
    }
    const a = app(host, () => {})
    app(host, button)
    a.destroy()
    a.destroy()
    host.querySelector('button').click()
    expect(clicks).toBe(1)
  })

  it('keeps shared shadow styles while a second mount uses them', () => {
    const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' })
    const styled = () => R.addStyles('mesa-shared', '.a{color:red}')
    const a = R.mount(root.appendChild(document.createElement('span')), styled, { root })
    const b = R.mount(root.appendChild(document.createElement('span')), styled, { root })
    const count = () => root.adoptedStyleSheets.length + root.querySelectorAll('style').length
    a.destroy()
    expect(count()).toBe(1)
    b.destroy()
    expect(count()).toBe(0)
  })
})

describe('derived values and groups', () => {
  it('an override gives way when a dependency moves to the same value', () => {
    const [items, setItems] = createSignal(['a', 'b'])
    const [sel, setSel] = R.createWritableSignal(() => items()[0])
    setSel('b')
    flushSync()
    setItems(['a', 'c'])
    flushSync()
    expect(sel()).toBe('a')
  })

  it('an ordered watch group runs in declared order', async () => {
    const [query, setQuery] = createSignal('')
    const [page, setPage] = createSignal(1)
    const order = []
    R.orderedGroup([
      { deps: [query], handler: () => order.push('reset') },
      { deps: [page], handler: () => order.push('fetch') },
    ])
    order.length = 0
    setPage(2)
    setQuery('q')
    await tick()
    expect(order).toEqual(['reset', 'fetch'])
  })

  it('x++ on a string is arithmetic', () => {
    const s = R.track('5')
    const set = (v) => R.set(s, v)
    expect(R.postUpdate(s, set, 1)).toBe(5)
    expect(R.get(s)).toBe(6)
  })

  it('rest props hear a key swapped for another with an undefined value', () => {
    const { anchor } = stage()
    let rest
    createRoot(() => {
      R.push_component()
      rest = R.restProps({ 'data-a': undefined }, [])
      R.append(anchor, document.createTextNode(''))
      R.pop_component()
      R.registerComponentAnchor(anchor)
    })
    let keys
    createEffect(() => { keys = Object.keys(rest) })
    R.pushProps(anchor, { 'data-b': 'x' })
    flushSync()
    expect(keys).toEqual(['data-b'])
  })
})

describe('watch proxies', () => {
  it('store raw values through array mutators', () => {
    const state = { items: [{ a: 1 }] }
    const p = R.watchProxy(state)
    p.items.push(p.items[0])
    expect(state.items[1]).toBe(state.items[0])
  })

  it('clean every reference to an object assigned twice', () => {
    const state = { items: [{ a: 1 }], pair: null }
    const p = R.watchProxy(state)
    const r = { item: p.items[0] }
    p.pair = [r, r]
    expect(state.pair[1]).toBe(state.pair[0])
    expect(state.pair[1].item).toBe(state.items[0])
  })

  it('are idempotent below the root, and a watch there hears the store', () => {
    const p = R.watchProxy({ u: { a: 1 } })
    const u = p.u
    expect(R.watchProxy(u)).toBe(u)
    const [read] = R.watchPath(u, 'a')
    let runs = 0
    createEffect(() => { read(); runs++ })
    p.u.a = 2
    flushSync()
    expect(runs).toBe(2)
  })

  it('unproxy a nested proxy to a plain clone', () => {
    const state = { u: { a: 1 } }
    const plain = R.unproxy(R.watchProxy(state).u)
    expect(plain).toEqual({ a: 1 })
    expect(plain).not.toBe(state.u)
    expect(structuredClone(plain)).toEqual({ a: 1 })
  })
})

describe('rows', () => {
  const list = (rows, make) => {
    const { host, anchor } = stage()
    const [get, set] = createSignal(rows)
    createRoot(() => R.$$eachBlock(anchor, 0, get, (r) => r.id, make))
    return { host, set: (v) => { set(v); flushSync() } }
  }
  const make = (item) => {
    if (item().bad) throw new Error('bad row')
    return row('b', () => item().id)()
  }
  const r = (id, bad) => ({ id, bad })

  it('that throw on the first render are not rendered twice later', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { host, set } = list([], make)
    set([r('a'), r('x', true)])
    set([r('a'), r('b')])
    expect(texts(host, 'b')).toEqual(['a', 'b'])
    set([])
    expect(texts(host, 'b')).toEqual([])
  })

  it('that throw during an update do not lose rows afterwards', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { host, set } = list([r('a'), r('b')], make)
    set([r('c', true), r('b')])
    set([r('a'), r('b')])
    set([r('b'), r('a')])
    expect(texts(host, 'b')).toEqual(['b', 'a'])
  })

  it('built from outer state do not subscribe the whole list to it', () => {
    const [n, setN] = createSignal(0)
    let lists = 0
    const { anchor } = stage()
    const rows = [{ id: 1 }]
    createRoot(() => R.$$eachBlock(anchor, 0, () => { lists++; return rows }, (x) => x.id, () => {
      n()
      return h('<b></b>')
    }))
    setN(1)
    flushSync()
    expect(lists).toBe(1)
  })

  const virtual = (rows, make) => {
    const { host } = stage()
    const box = host.appendChild(document.createElement('div'))
    const [get, set] = createSignal(rows)
    createRoot(() => R.$$virtualEach(box, get, (x) => x.id, make, { height: 20 }))
    return { box, set: (v, force) => { set(v, force); flushSync() } }
  }

  it('of a virtual list take content a block added with them', () => {
    const [open, setOpen] = createSignal(false)
    const rows = [{ id: 'a' }, { id: 'b' }]
    const { box, set } = virtual(rows, (item) => {
      const frag = h('<!---->')
      const at = frag.firstChild
      createEffect(() => {
        if (!open()) return
        const p = document.createElement('p')
        p.textContent = item().id
        at.before(p)
      })
      return frag
    })
    setOpen(true)
    flushSync()
    set([rows[1], rows[0]])
    expect(texts(box, 'p')).toEqual(['b', 'a'])
    set([rows[1]])
    expect(texts(box, 'p')).toEqual(['b'])
  })

  it('of a virtual list redraw on rows = rows', () => {
    const rows = [{ id: 1, t: 'a' }]
    const { box, set } = virtual(rows, (item) => row('b', () => item().t)())
    rows[0].t = 'x'
    set(rows, true)
    expect(texts(box, 'b')).toEqual(['x'])
  })
})

describe('elements and gates', () => {
  it('$.mounted answering false builds none of the gated content', async () => {
    const { anchor } = stage()
    let built = 0
    createRoot(() => R.mountedBlock(anchor, () => Promise.resolve(false), null, () => { built++; return h('<p></p>') }, null))
    await tick()
    expect(built).toBe(0)
  })

  it('a dynamic element inside svg is made in the svg namespace', () => {
    const proto = () => R.svgToFragment('<mesa-dynamic-element r="1"></mesa-dynamic-element>')
    const el = R.dynamicElement(() => 'circle', proto)()
    expect(el.namespaceURI).toBe('http://www.w3.org/2000/svg')
    expect([el.localName, el.getAttribute('r')]).toEqual(['circle', '1'])
  })

  it('a custom element property follows its value back from an object', () => {
    customElements.define('lifecycle-data', class extends HTMLElement {
      constructor() { super(); this._data = undefined }
      get data() { return this._data }
      set data(v) { this._data = v }
    })
    const el = document.body.appendChild(document.createElement('lifecycle-data'))
    R.set_attribute(el, 'data', { a: 1 })
    R.set_attribute(el, 'data', null)
    expect(el.data).toBe(null)
    R.set_attribute(el, 'data', { a: 1 })
    R.set_attribute(el, 'data', 's')
    expect(el.data).toBe('s')
  })
})
