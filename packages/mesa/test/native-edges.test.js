/**
 * The phone runtime against a stand-in engine, and the native stylesheet
 * lowering over small sheets.
 */
import { describe, it, expect, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { cssOffense } from '../src/native/css.js'
import { lowerSheet } from '../src/native/sheet.js'
import * as native from '../src/runtime-native.js'

const DIR = process.cwd()
const made = []
afterAll(() => { for (const file of made) unlinkSync(file) })

// Enough of Lynx's Element PAPI for runtime-native. A string, since the leak
// test runs it again in a process that has `gc()`.
const ENGINE = `
  let id = 0
  const mk = (tag) => ({ tag, id: ++id, children: [], parent: null, on: {} })
  const drop = (c) => { if (c.parent) { c.parent.children.splice(c.parent.children.indexOf(c), 1); c.parent = null } }
  Object.assign(globalThis, {
    __CreatePage: () => mk('page'), __CreateView: () => mk('view'), __CreateText: () => mk('text'), __CreateImage: () => mk('image'),
    __CreateElement: (t) => mk(t), __CreateRawText: () => mk('raw'),
    __GetElementUniqueID: (e) => e.id, __GetParent: (e) => e.parent,
    __AppendElement: (p, c) => { drop(c); p.children.push(c); c.parent = p },
    __InsertElementBefore: (p, c, b) => { drop(c); p.children.splice(p.children.indexOf(b), 0, c); c.parent = p },
    __RemoveElement: (p, c) => drop(c),
    __SetAttribute: () => {}, __SetClasses: () => {}, __AddInlineStyle: () => {}, __SetID: () => {}, __SetInlineStyles: () => {},
    __AddEventListener: (e, name, fn) => { e.on[name] = fn }, __FlushElementTree: () => {}, __InvokeUIMethod: () => {},
  })
`
new Function(ENGINE)()

function mount(build) {
  let root
  native.mount((r) => { root = r; build(r) })
  return root.el.parent
}
const el = (parent, tag, attrs) => { const node = native.element(tag, attrs); native.append(parent, node); return node }

describe('an event on a phone', () => {
  it('names the element, not the words in it, as its target', () => {
    let same, words
    const page = mount((r) => {
      const div = el(r, 'div')
      words = native.text('Hello')
      native.append(div, words)
      native.on(div, 'click', (e) => { same = e.target === e.currentTarget })
    })
    page.on.tap({ target: { uid: words.el.id }, detail: {} })
    expect(same).toBe(true)
  })

  it("reaches a form's oninput and onchange from a field with no listener", () => {
    const seen = []
    let field
    mount((r) => {
      const form = el(r, 'form')
      field = el(form, 'input', { value: 'a' })
      native.on(form, 'input', () => seen.push('input'))
      native.on(form, 'change', () => seen.push('change'))
    })
    field.el.on.focus({})
    field.el.on.input({ detail: { value: 'ab' } })
    field.el.on.blur({})
    expect(seen).toEqual(['input', 'change'])
  })

  it('reads what was typed from a field that only hears blur', () => {
    let got, field
    mount((r) => { field = el(r, 'input'); native.on(field, 'blur', (e) => { got = e.target.value }) })
    field.el.on.input({ detail: { value: 'abc' } })
    field.el.on.blur({})
    expect(got).toBe('abc')
  })
})

describe('markup painted as text', () => {
  it('breaks the line before a block that follows text', () => {
    expect(native.markupText('Items:<ul><li>a</li><li>b</li></ul>')).toBe('Items:\na\nb')
    expect(native.markupText('Hello<div>x</div>')).toBe('Hello\nx')
    expect(native.markupText('<p>a<br></p><p>b</p>')).toBe('a\nb')
  })
})

it('lets go of the nodes a closed block made', () => {
  const file = path.join(DIR, `_native_gc_${process.pid}.mjs`)
  writeFileSync(file, `${ENGINE}
    const native = await import('./src/runtime-native.js')
    const { createSignal, flushSync } = await import('./src/runtime.js')
    const [open, setOpen] = createSignal(false)
    const refs = []
    native.mount((root) => {
      const marker = native.marker()
      native.append(root, marker)
      native.ifBlock(marker, () => open() ? 0 : null, [() => {
        const div = native.element('div')
        const words = native.text('x')
        native.append(div, words)
        refs.push(new WeakRef(div), new WeakRef(words))
        return div
      }])
    })
    for (let i = 0; i < 20; i++) { setOpen(true); flushSync(); setOpen(false); flushSync() }
    await new Promise((r) => setTimeout(r, 10)); gc()
    await new Promise((r) => setTimeout(r, 10)); gc()
    console.log(refs.length, refs.filter((w) => w.deref()).length)
  `)
  made.push(file)
  const [all, alive] = execFileSync('node', ['--expose-gc', file], { encoding: 'utf8' }).trim().split(' ').map(Number)
  expect(all).toBe(40)
  // The engine may still hold the last pass.
  expect(alive).toBeLessThanOrEqual(2)
})

const css = (src) => lowerSheet(src).css

describe('a stylesheet lowered for a phone', () => {
  it('reads an escaped class name as one class', async () => {
    expect(cssOffense('.w-\\[10px\\]')).toBeNull()
    expect(cssOffense('.hover\\:lang')).toBeNull()
    expect(cssOffense('[dir=rtl] .a')).not.toBeNull()
    expect(css('.w-\\[10px\\]:active{width:10px}')).toBe('.w-\\[10px\\]:active{width:10px}\n')
    await expect(compile('<p class="w-[1px]">a</p><style>.w-\\[1px\\] { color: red }</style>', { target: 'native', filename: '/x/A.mesa', css: false, warning() {} })).resolves.toBeTruthy()
  })

  it('reads a comment in a selector as nothing', () => {
    expect(css('.a, /* the note */ .b{color:red}')).toBe('.a,.b{color:red}\n')
    expect(css('.a /* x, y */ .b{color:red}')).toMatch(/^\.a\s+\.b\{color:red\}\n$/)
  })

  it('writes a nested rule out as its own, and lowers it', () => {
    expect(css('.y{color:oklch(0.5 0.1 20); &:hover{opacity:1}}')).toMatch(/^\.y\{color:rgb\([^)]*\)\}\n\.y:hover\{opacity:1\}\n$/)
    expect(css('.a, .b{.dark &{top:0} & > span{top:1px}}')).toBe('.dark .a,.dark .b{top:0}\n.a > ._span,.b > ._span{top:1px}\n')
    const { css: out, dropped } = lowerSheet('.x{color:red;\n &:has(p){top:0}\n @media print{top:1px}}')
    expect(out).toBe('.x{color:red}\n')
    expect(dropped.map(d => d.what)).toEqual([':has', '@media'])
  })

  it('writes a declaration again where a narrower rule resets a token it reads in a function', () => {
    const out = css(':root{--bg:#00f} .btn{background:color-mix(in srgb, var(--bg), #000)} .btn.outlined{--bg:#fff}')
    expect(out).toContain('.btn{background:rgb(0, 0, 128)}')
    expect(out).toContain('.btn.outlined{background:rgb(128, 128, 128)}')
  })

  it('leaves a narrower rule its own declaration of the property', () => {
    const out = css(':root{--bg:#00f} .btn{background:color-mix(in srgb, var(--bg), #000)} .btn.on{background:red} .btn.on{--bg:#fff}')
    expect(out).not.toContain('rgb(128, 128, 128)')
  })

  it('says so when a token a function reads is set only on another selector', () => {
    const { dropped } = lowerSheet('.card{--accent:#f00} .title{color:color-mix(in srgb, var(--accent), #fff);margin:1px}')
    expect(dropped.map(d => d.what)).toContain('the token --accent, set only on another selector')
  })

  it("gives a registered property set to initial its initial value", () => {
    const out = css('@property --density{syntax:"<number>";inherits:true;initial-value:1}.regular{--density:initial}.dense{--density:.8}.x{height:calc(var(--density) * 10px)}')
    expect(out).toMatch(/\.regular\{--_v0:calc\(1 \* 10px\)\}/)
  })
})
