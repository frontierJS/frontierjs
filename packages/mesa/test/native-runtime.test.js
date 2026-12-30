/**
 * The phone runtime's lists and controls against a stand-in engine (FJS-5111).
 * `test/native/run.mjs` is the drive on Lynx's own; this reaches a change that
 * needs only the tree the runtime writes.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { flushSync } from '../src/runtime.js'
import * as native from '../src/runtime-native.js'

const DIR = process.cwd()
let n = 0
const made = []
afterAll(() => { for (const file of made) unlinkSync(file) })

// A fake Lynx engine: enough PAPI for runtime-native.
function engine() {
  globalThis.__root = {}
  let id = 0
  const mk = (tag) => ({ tag, id: ++id, children: [], parent: null, attrs: {}, classes: '', on: {} })
  const drop = (c) => { if (c.parent) { c.parent.children.splice(c.parent.children.indexOf(c), 1); c.parent = null } }
  Object.assign(globalThis, {
    __CreatePage: () => mk('page'), __CreateView: () => mk('view'), __CreateText: () => mk('text'), __CreateImage: () => mk('image'),
    __CreateElement: (t) => mk(t), __CreateRawText: (s) => Object.assign(mk('raw'), { text: s }),
    __GetElementUniqueID: (e) => e.id, __GetParent: (e) => e.parent,
    __AppendElement: (p, c) => { drop(c); p.children.push(c); c.parent = p },
    __InsertElementBefore: (p, c, b) => { drop(c); p.children.splice(p.children.indexOf(b), 0, c); c.parent = p },
    __RemoveElement: (p, c) => drop(c),
    __SetAttribute: (e, k, v) => { e.attrs[k] = v; if (k === 'text') e.text = v },
    __SetClasses: (e, c) => { e.classes = c }, __AddInlineStyle: () => {}, __SetID: () => {}, __SetInlineStyles: (e, s) => { e.style = s },
    __AddEventListener: (e, name, fn) => { e.on[name] = fn; if (e.tag === 'page') globalThis.__root[name] = fn }, __FlushElementTree: () => {}, __InvokeUIMethod: () => {},
  })
}
const textOf = (el) => (el.text ?? '') + el.children.map(textOf).join('')
const find = (el, pred) => pred(el) ? el : el.children.map((c) => find(c, pred)).find(Boolean)

engine()
const tick = () => new Promise((r) => setTimeout(r, 5))

async function go(source) {
  const { result } = await compile(source, { target: 'native', filename: `/x/N${n}.mesa`, css: false, warning() {} })
  const file = path.join(DIR, `_native_${process.pid}_${n++}.mjs`)
  writeFileSync(file, result
    .replace(/'@frontierjs\/mesa\/runtime\/native'/g, `'${path.join(DIR, 'src/runtime-native.js')}'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`))
  made.push(file)
  const app = native.mount((await import('file://' + file)).default, { props: {} })
  flushSync()
  await tick()
  const page = app.root.el
  return {
    page,
    text: () => textOf(page),
    async tap(label) {
      const el = find(page, (e) => e.classes.includes('button') && textOf(e) === label)
      globalThis.__root.tap({ target: { uid: el.id }, detail: {} })
      flushSync()
      await tick()
    },
  }
}

describe('a row that moves', () => {
  const list = (show) => `<script>let rows=['a','b'], show=${show}</script>` +
    '<button onclick={() => show=!show}>T</button><button onclick={() => rows=[...rows].reverse()}>R</button>' +
    '{#each rows as r (r)}{#if show}<p>x{r}</p>{/if}<p>y{r}</p>{/each}'

  it('takes a block that opened since with it', async () => {
    const app = await go(list(false))
    await app.tap('T')
    expect(app.text()).toBe('TRxayaxbyb')
    await app.tap('R')
    expect(app.text()).toBe('TRxbybxaya')
  })

  it('does not bring back a block that closed', async () => {
    const app = await go(list(true))
    await app.tap('T')
    await app.tap('R')
    expect(app.text()).toBe('TRybya')
  })

  it('takes the rows of a list inside it', async () => {
    const app = await go("<script>let rows=['a','b'], sub=[1]</script>" +
      '<button onclick={() => sub=[1,2]}>T</button><button onclick={() => rows=[...rows].reverse()}>R</button>' +
      '{#each rows as r (r)}{#each sub as s (s)}<p>{r}{s}</p>{/each}<p>{r}.</p>{/each}')
    await app.tap('T')
    await app.tap('R')
    expect(app.text()).toBe('TRb1b2b.a1a2a.')
  })
})

it('a row changed in place is drawn again by `xs = xs`', async () => {
  const app = await go('<script>let xs=[{n:1}]</script><button onclick={() => { xs[0].n++; xs=xs }}>go</button>{#each xs as x}<p>{x.n}</p>{/each}')
  await app.tap('go')
  expect(app.text()).toBe('go2')
})

it('onchange alone hears a changed input', async () => {
  const app = await go("<script>let v='-'</script><input onchange={(e) => v=e.target.value}><p>{v}</p>")
  const input = find(app.page, (e) => e.tag === 'input')
  input.on.focus?.({})
  input.on.input?.({ detail: { value: 'abc' } })
  input.on.blur?.({})
  flushSync()
  expect(app.text()).toContain('abc')
})

describe('a disabled control', () => {
  const form = (attr) => `<script>let off=true, c=0, s=0, outer=0</script><div onclick={() => outer++}>` +
    `<form onsubmit={() => s++}><button ${attr} onclick={() => c++}>go</button></form></div>` +
    '<button onclick={() => off=!off}>T</button><p>{c}{s}{outer}</p>'

  it('takes no tap: no click, no submit, nothing on an ancestor', async () => {
    const app = await go(form('disabled={off}'))
    await app.tap('go')
    expect(app.text()).toBe('goT000')
    await app.tap('T')
    await app.tap('go')
    expect(app.text()).toBe('goT111')
  })

  it('a bare disabled attribute counts too', async () => {
    const app = await go(form('disabled'))
    await app.tap('go')
    expect(app.text()).toBe('goT000')
  })
})
