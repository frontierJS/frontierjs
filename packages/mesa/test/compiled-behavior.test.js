/**
 * Components that compiled clean and then did the wrong thing on screen:
 * a value that froze, a write that went nowhere, a declaration in the wrong
 * order (FJS-5111).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import * as R from '../src/runtime.js'

const { mount, flushSync } = R
const DIR = process.cwd()
let n = 0
const made = []
afterEach(() => {
  document.body.innerHTML = ''
  for (const file of made.splice(0)) unlinkSync(file)
})

const tick = async () => { await new Promise((r) => setTimeout(r, 5)); flushSync() }
const sfc = (script, markup) => `<script>\n${script}\n</script>\n${markup}`

async function build(source, children = {}) {
  const ctx = await compileSource(source, { filename: `/x/T${n}.mesa`, css: false, warning() {} })
  expect(ctx.analysis.errors).toEqual([])
  let code = ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`)
  for (const [name, child] of Object.entries(children)) {
    code = code.replace(new RegExp(`(['"])\\./${name}\\.mesa\\1`, 'g'), `'${await build(child)}'`)
  }
  const file = path.join(DIR, `_behavior_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code)
  made.push(file)
  return file
}

async function show(source, { props = {}, children } = {}) {
  const Component = (await import('file://' + await build(source, children))).default
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), Component, { props })
  flushSync()
  return {
    host,
    q: (sel) => host.querySelector(sel),
    text: (sel) => host.querySelector(sel).textContent,
    async click(sel = 'button') { host.querySelector(sel).click(); flushSync(); await tick() },
    async type(value, sel = 'input') {
      const el = host.querySelector(sel)
      el.value = value
      el.dispatchEvent(new Event('input', { bubbles: true }))
      await tick()
    },
  }
}

async function refusal(source) {
  const ctx = await compileSource(source, { filename: '/x/T.mesa', css: false, warning() {} })
  return ctx.analysis.errors.map((e) => e.message ?? e).join('\n')
}

describe('a value that stayed at its first answer', () => {
  it('a computed key on a chain that ends in a call', async () => {
    const c = await show(sfc("const L={a:{t:' A '},b:{t:' B '}}; let k='a'", "<p>{L[k].t.trim()}</p><button onclick={() => k='b'}>s</button>"))
    await c.click()
    expect(c.text('p')).toBe('B')
  })

  it('a computed method that may be missing', async () => {
    const c = await show(sfc("let kind='a'\nconst table={a:()=>'A',b:()=>'B'}", "<p>{table[kind]?.()}|{table[kind]()}</p><button onclick={() => kind='b'}>g</button>"))
    await c.click()
    expect(c.text('p')).toBe('B|B')
  })

  it('a snippet written beside a {@const}', async () => {
    const c = await show(sfc('let n=1', '<button onclick={() => n++}>x</button>{#if n}{@const d = n*2}{#snippet s()}<b>{d}</b>{/snippet}{@render s()}<i>{d}</i>{/if}'))
    await c.click()
    expect([c.text('b'), c.text('i')]).toEqual(['4', '4'])
  })
})

describe('the order of a script', () => {
  it('an arrow does not pull up the variable it reads', async () => {
    const c = await show(sfc("let token='none'\nconst who=()=>user\ntoken='abc'\nlet user='u:'+token", '<p>{user}|{who()}</p>'))
    expect(c.text('p')).toBe('u:abc|u:abc')
  })

  it('one a declaration calls still has what it reads', async () => {
    const c = await show(sfc("const who=()=>user\nvar early=who()\nlet user='u'", '<p>{early}</p>'))
    expect(c.text('p')).toBe('u')
  })
})

describe('$: on a path and on a call', () => {
  it('a handler on a field of a derived const hears that field alone', async () => {
    const c = await show(sfc(
      "let users=[{name:'a',x:0}], log=''\nconst user=users[0]\n$: user.name, (now) => log = log + now + ';'",
      "<button id=same onclick={() => users=[{name:'a',x:1}]}>s</button><button id=new onclick={() => users=[{name:'b',x:1}]}>n</button><p>{log}</p>"))
    await c.click('#same')
    expect(c.text('p')).toBe('')
    await c.click('#new')
    expect(c.text('p')).toBe('b;')
  })

  it('an async handler does not turn the function into a promise', async () => {
    const c = await show(sfc('function total(){ return 3 }\n$: total(), async () => {}', '<p>{String(total())}</p>'))
    expect(c.text('p')).toBe('3')
  })

  it('two handlers on one function both run', async () => {
    const c = await show(sfc("let log=''\nfunction save(){}\n$: save(), () => log += 'A'\n$: save(), () => log += 'B'", '<button onclick={() => save()}>s</button><p>{log}</p>'))
    await c.click()
    expect([...c.text('p')].sort().join('')).toBe('AB')
  })
})

describe('bind:', () => {
  it('takes spaces inside the braces', async () => {
    const c = await show(sfc("let name='a'", '<input bind:value={ name }><b>{name}</b>'))
    await c.type('z')
    expect(c.text('b')).toBe('z')
  })

  it.each([
    ['an {#each} item', '{#each names as name}<input bind:value={name}>{/each}'],
    ['an item over a script `let` of the same name', '{#each names as other}<input bind:value={other}>{/each}'],
    ['a snippet parameter', "{#snippet s(name)}<input bind:value={name}>{/snippet}{@render s('a')}"],
    ['a {@const} that reads state', '{#if true}{@const name = names[0]}<input bind:value={name}>{/if}'],
    ['a {@const} that reads none', "{#if true}{@const name = 'a'}<input bind:value={name}>{/if}"],
  ])('refuses %s, which is a copy', async (_, markup) => {
    expect(await refusal(sfc("let names=['a','b'], other='OUT'", markup))).toMatch(/bound by the block around it/)
  })

  it('takes the place the item came from', async () => {
    const c = await show(sfc("let names=['a','b']", '{#each names as name, i}<input bind:value={names[i]}>{/each}<p>{names.join()}</p>'))
    await c.type('z')
    expect(c.text('p')).toBe('z,b')
  })

  it('a list a child changed in place reaches the parent', async () => {
    const c = await show(sfc("import Kid from './Kid.mesa'; let a=[1]", '<i>{a.length}</i><Kid bind:items={a}/>'),
      { children: { Kid: sfc('export let items=[]', '<button onclick={() => { items.push(1); items=items }}>{items.length}</button>') } })
    await c.click()
    expect([c.text('i'), c.text('button')]).toEqual(['2', '2'])
  })
})

describe('what is built, and when', () => {
  it('an inner callback keeps its own parameter in a key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const c = await show(sfc("let n=[{id:'o',tags:[{id:'t'}]},{id:'o',tags:[{id:'u'}]}]", '<p>{#each n as x (x.tags.map(x => x.id).join())}{x.id}{/each}</p>'))
    expect(c.text('p')).toBe('oo')
    expect(warn.mock.calls.flat().join()).not.toMatch(/duplicate key/i)
    warn.mockRestore()
  })

  it('a snippet named above its declaration under <mesa:mounted/>', async () => {
    const c = await show(sfc('const kind=(s)=>typeof s\nconst m=$.mounted(async()=>{})', '<mesa:mounted/>{#snippet row(a)}<b>{a}</b>{/snippet}<p>{kind(row)}</p>'))
    await tick()
    expect(c.text('p')).toBe('function')
  })

  it('a component whose root is an svg child is bound', async () => {
    const c = await show(sfc("export let d='M0'", '<path d={d}/>'), { props: { d: 'M1' } })
    expect(c.q('path').getAttribute('d')).toBe('M1')
  })

  it('a no-break or ideographic space is a character', async () => {
    const c = await show('<p>10\u00a0000\u3000km</p>')
    expect(c.text('p')).toBe('10\u00a0000\u3000km')
  })

  it.each([
    ['a settled value', '{#await v}{:then w}<Kid x={n}/>{/await}'],
    ['a pending promise', '{#await pending}<Kid x={n}/>{/await}'],
  ])('an {#await} branch over %s is updated, not rebuilt', async (_, markup) => {
    const c = await show(sfc("import Kid from './Kid.mesa'; let n=0, v=5; const pending=new Promise(()=>{})", `<button onclick={() => n++}>s</button>${markup}`),
      { children: { Kid: sfc('export let x', '<s>{x}</s>') } })
    await tick()
    const before = c.q('s')
    await c.click()
    expect(c.q('s')).toBe(before)
    expect(c.text('s')).toBe('1')
  })

  it('readonly={false} in a spread leaves the input writable', async () => {
    const c = await show(sfc("import Kid from './Kid.mesa'", '<input id=a {...{readonly:false}}><Kid readonly={false}/><input id=c {...{readonly:true}}>'),
      { children: { Kid: '<input id=b {...$attributes}>' } })
    expect(['#a', '#b', '#c'].map((id) => c.q(id).readOnly)).toEqual([false, false, true])
  })
})

describe('an input mask', () => {
  const masked = (pattern, initial = '') => {
    const el = document.body.appendChild(document.createElement('input'))
    let get, set
    R.createRoot(() => {
      ;[get, set] = R.createSignal(initial)
      R.bindMask(el, get, set, pattern)
    })
    flushSync()
    const type = (value) => { el.value = value; el.dispatchEvent(new Event('input')); flushSync() }
    return { el, get, type, write(v) { set(v); flushSync() } }
  }

  it.each(['5105551234', '4155551234', '1155551234'])('a digit in the pattern does not swallow one of %s', (digits) => {
    const m = masked('+1 (999) 999-9999', digits)
    const formatted = `+1 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`
    expect(m.el.value).toBe(formatted)
    m.type(formatted)
    expect(m.el.value).toBe(formatted)
  })

  it('typed one key at a time', () => {
    const m = masked('+1 (999) 999-9999')
    for (const key of '5115551234') m.type(m.el.value + key)
    expect(m.el.value).toBe('+1 (511) 555-1234')
    expect(m.get()).toBe('+1 (511) 555-1234')
  })

  it('follows a write from outside, and a clear', () => {
    const m = masked('99/99')
    m.write('1234')
    expect([m.el.value, m.get()]).toEqual(['12/34', '12/34'])
    m.write('')
    expect(m.el.value).toBe('')
  })

  it('leaves the box alone while a person deletes', () => {
    const m = masked('99/99', '1234')
    m.type('12/3')
    m.type('12/')
    expect(m.el.value).toBe('12/')
  })
})

describe('{#virtual each}', () => {
  const frame = async () => { await new Promise((r) => setTimeout(r, 60)); flushSync() }
  const ROWS = 'let rows=Array.from({length:1000},(_, i)=>i)'
  const view = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight') ?? Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight')
  const rect = Element.prototype.getBoundingClientRect
  afterEach(() => {
    delete HTMLElement.prototype.clientHeight
    if (view) Object.defineProperty(Element.prototype, 'clientHeight', view)
    Element.prototype.getBoundingClientRect = rect
  })
  const layout = (rowPx) => {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 800 })
    Element.prototype.getBoundingClientRect = function () {
      const top = this.isConnected ? [...this.parentElement.children].filter((e) => e.tagName === 'P').indexOf(this) * rowPx : 0
      const height = this.isConnected ? rowPx : 0
      return { top, height, bottom: top + height, left: 0, right: 0, width: 0 }
    }
  }

  it('a list that shrank under a scroll draws its last rows', async () => {
    layout(20)
    const c = await show(sfc(ROWS, '<button onclick={() => rows = rows.slice(0, 12)}>s</button><div style="overflow-y:auto">{#virtual each rows as r (r) height=20}<p>{r}</p>{/virtual}</div>'))
    await frame()
    const list = c.q('div')
    list.scrollTop = 10000
    list.dispatchEvent(new Event('scroll'))
    await frame()
    await c.click()
    expect(c.host.querySelectorAll('p').length).toBe(12)
    expect(list.firstElementChild.style.height).toBe('0px')
  })

  it('rows shorter than the first guess still fill the view', async () => {
    layout(20)
    const c = await show(sfc(ROWS, '<div style="overflow-y:auto">{#virtual each rows as r (r)}<p>{r}</p>{/virtual}</div>'))
    await frame()
    expect(c.host.querySelectorAll('p').length).toBeGreaterThanOrEqual(40)
  })
})
