/**
 * The targets that are not the browser's DOM: the server string mode, the
 * node emitter a terminal and a phone share, the phone runtime against a
 * stand-in engine, and a stylesheet lowered for a phone (FJS-5112). The
 * terminal runtime's own rows are `test/terminal/specs/host-targets.spec.mjs`.
 */
// @vitest-environment happy-dom
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compile } from '../src/compiler.js'
import { flushSync } from '../src/runtime.js'
import { initRenderer, renderToHTML, renderToParts } from '../src/render.js'
import * as native from '../src/runtime-native.js'
import { lowerSheet } from '../src/native/sheet.js'
import { markupText } from '../src/runtime-terminal.js'

const DIR = process.cwd()
beforeAll(() => initRenderer())
let n = 0
const made = []
afterAll(() => { for (const file of made) try { unlinkSync(file) } catch {} })

const emit = async (source, target, extra = {}) =>
  (await compile(source, { target, filename: `/x/H${n}.mesa`, dev: false, css: false, warning() {}, ...extra })).result

async function build(source, target, extra = {}) {
  const js = (await emit(source, target, extra))
    .replace(/'@frontierjs\/mesa\/runtime\/(server|native)'/g, (_, t) => `'${path.join(DIR, `src/runtime-${t}.js`)}'`)
    .replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`)
  const file = path.join(DIR, `_hosts_${process.pid}_${n++}.mjs`)
  writeFileSync(file, js)
  made.push(file)
  return (await import('file://' + file)).default
}

async function page(source) {
  const Comp = await build(source, 'server')
  return renderToHTML(Comp, {}, { target: 'server' })
}
async function both(source) {
  const dom = await renderToHTML(await build(source))
  return { dom, str: await page(source) }
}

describe('the server string mode', () => {
  it('keeps a `$` and a `{` written apart as text', async () => {
    const { dom, str } = await both('<script>let n=1</script><p>$<!-- c -->&#123;x} {n}</p>')
    expect(str).toBe(dom)
  })

  it.each(['<div class>hi</div>', '<div style>hi</div>'])('compiles %s as the DOM path writes it', async (source) => {
    const { dom, str } = await both(source)
    expect(str).toBe(dom)
  })

  it('takes a class: that is off out of the written class', async () => {
    const { dom, str } = await both('<script>let v=false</script><div class="active x" class:active={v}>a</div>')
    expect(str).toBe(dom)
    expect(str).not.toContain('active')
  })

  it('waits on an {#await} inside <mesa:head>', async () => {
    const Comp = await build('<script>let p=Promise.resolve("T")</script><mesa:head>{#await p}{:then v}<title>{v}</title>{/await}</mesa:head><p>x</p>', 'server')
    const { head } = await renderToParts(Comp, {}, { target: 'server' })
    expect(head).toContain('<title>T</title>')
    expect(head).not.toContain('object')
  })

  it('keeps a <mesa:head> written inside another', async () => {
    const Comp = await build('<mesa:head><title>a</title><mesa:head><meta name="b"></mesa:head></mesa:head>', 'server')
    const { head } = await renderToParts(Comp, {}, { target: 'server' })
    expect(head).toContain('<title>a</title>')
    expect(head).toContain('<meta name="b">')
  })

  it('marks the live text of a row when a comment stands before it', async () => {
    const source = '<script>let xs=[1,2]</script>{#each xs as x}\n<!-- c -->\n{x}{/each}'
    const extra = { hydratable: true }
    const { html } = await renderToParts(await build(source, 'server', extra), {}, { target: 'server', hydratable: true })
    expect(html.match(/<!--m /g)).toHaveLength(2)
  })
})

describe('the node emitter', () => {
  const parses = (js) => acorn.parse(js, { ecmaVersion: 'latest', sourceType: 'module' })

  it.each(['terminal', 'native'])('gives each portal on %s its own scope', async (target) => {
    const js = await emit('<script>let n=1</script><mesa:portal>{@const x = n+1}<p>{x}</p></mesa:portal><mesa:portal>{@const x = n+2}<p>{x}</p></mesa:portal>', target)
    expect(() => parses(js)).not.toThrow()
  })

  it('writes the white space between elements in a <pre> whole', async () => {
    const js = await emit('<pre><b>a</b>\n <b>c</b></pre>', 'terminal')
    expect(js).toContain("text('\\n ')")
  })

  it('writes a bare text attribute as empty text', async () => {
    const js = await emit('<img alt src="x"><input placeholder>', 'terminal')
    expect(js).not.toMatch(/(alt|placeholder): true/)
  })

  it('collapses the spaces on both sides of a tag in {@html}', () => {
    expect(markupText('a <b> b</b>', false)).toBe('a b')
    expect(markupText('a&nbsp; b', false)).toBe('a\u00a0 b')
  })
})

// A fake Lynx engine: the tree the runtime writes, and nothing painted.
function engine() {
  let id = 0
  const root = {}
  const mk = (tag) => ({ tag, id: ++id, children: [], parent: null, classes: '' })
  const drop = (c) => { if (c.parent) { c.parent.children.splice(c.parent.children.indexOf(c), 1); c.parent = null } }
  Object.assign(globalThis, {
    __CreatePage: () => mk('page'), __CreateView: () => mk('view'), __CreateText: () => mk('text'), __CreateImage: () => mk('image'),
    __CreateElement: (t) => mk(t), __CreateRawText: (s) => Object.assign(mk('raw'), { text: s }),
    __GetElementUniqueID: (e) => e.id, __GetParent: (e) => e.parent,
    __AppendElement: (p, c) => { drop(c); p.children.push(c); c.parent = p },
    __InsertElementBefore: (p, c, b) => { drop(c); p.children.splice(p.children.indexOf(b), 0, c); c.parent = p },
    __RemoveElement: (p, c) => drop(c),
    __SetAttribute: () => {}, __SetClasses: (e, c) => { e.classes = c }, __AddInlineStyle: () => {}, __SetID: () => {}, __SetInlineStyles: () => {},
    __AddEventListener: (e, name, fn) => { if (e.tag === 'page') root[name] = fn }, __FlushElementTree: () => {}, __InvokeUIMethod: () => {},
  })
  return root
}
const find = (el, pred) => pred(el) ? el : el.children.map((c) => find(c, pred)).find(Boolean)

describe('the phone runtime', () => {
  const root = engine()
  const mount = async (source, props = {}) => {
    const app = native.mount(await build(source, 'native'), { props })
    flushSync()
    return app
  }

  it('adds a passed class to the written one', async () => {
    const app = await mount('<div class="btn" {class}>a</div>', { $class: 'mine' })
    const div = find(app.root.el, (e) => e.classes.includes('btn') || e.classes.includes('mine'))
    expect(div.classes.split(' ')).toEqual(expect.arrayContaining(['btn', 'mine']))
  })

  it.each([
    '<script>let t="checkbox"</script><input type={t}>',
    '<input {...{ type: "checkbox" }}>',
  ])('refuses a live input type it has no control for: %s', async (source) => {
    await expect(mount(source)).rejects.toThrow('has no native lowering')
  })

  it('does not run a once listener an earlier one removed, nor drop the last', () => {
    const node = native.element('div')
    const log = []
    const once = () => log.push('once')
    native.on(node, 'click', () => {
      const at = node.listeners.click.findIndex((l) => l.fn === once)
      if (at >= 0) node.listeners.click.splice(at, 1)
    }, {})
    native.on(node, 'click', once, { once: true })
    native.on(node, 'click', () => log.push('last'), {})
    const tap = () => root.tap({ target: { uid: node.el.id }, detail: {} })
    tap()
    tap()
    expect(log).toEqual(['last', 'last'])
  })
})

describe('a stylesheet lowered for a phone', () => {
  const lower = (css) => lowerSheet(css).css.replace(/\s+/g, ' ')
  const reg = (name, inherits, initial) => `@property ${name}{syntax:"*";inherits:${inherits};initial-value:${initial}}`

  it('passes no token from a sibling', () => {
    expect(lower('.a{--x:3px}:root{--x:1px}.a + .b{width:calc(var(--x) * 2)}')).toContain('calc(1px * 2)')
    expect(lower('.a{--x:3px}:root{--x:1px}.a ~ .b{width:calc(var(--x) * 2)}')).not.toContain('calc(3px * 2)')
  })

  it('reads a class the selector names on an ancestor as on', () => {
    const out = lower(`${reg('--density', true, 1)}.dense{--density:.8}.dense .x{--h:calc(var(--density) * 10px)}.x{height:var(--h)}`)
    expect(out).toMatch(/\.dense \.x ?\{ ?--h: ?calc\(\.8 \* 10px\)/)
    expect(out).not.toContain('.dense .dense')
  })

  it('writes two self axes on one element as one compound', () => {
    const out = lower(`${reg('--tone', false, 'blue')}${reg('--size', false, 1)}.primary{--tone:red}.big{--size:2}*{--pad:foo(var(--size),var(--tone))}.x{border:var(--pad)}`)
    expect(out).toMatch(/(\.primary\.big|\.big\.primary)/)
    expect(out).not.toMatch(/\.primary \.big|\.big \.primary/)
  })

  it('glues no `*` to another simple selector', () => {
    const out = lower('*:where(.q, p){color:red} p:is(*, .a){color:blue}')
    expect(out).not.toMatch(/\*[a-z_]|[a-z_]\*/i)
  })

  const color = (value) => lower(`.x{color:${value}}`)

  it('clamps an infinite lightness and a negative chroma', () => {
    expect(color('oklch(from #222 calc((0.6 - l) * infinity) 0 h)')).toContain('rgb(255, 255, 255)')
    const [, r, g, b] = color('oklch(from #888 l calc(c - 0.1) h)').match(/rgb\((\d+), (\d+), (\d+)\)/)
    expect([g, b]).toEqual([r, r])
  })

  it('goes around the hue circle the way color-mix names', () => {
    const mixed = (way) => color(`color-mix(in oklch ${way}, #f00, #00f)`)
    expect(mixed('longer hue')).not.toBe(mixed('shorter hue'))
    expect(mixed('shorter hue')).toBe(mixed(''))
  })

  it('keeps a quoted `)` inside :global()', async () => {
    const out = (await compile('<p>x</p><style>:global(a[title=")"]) { color: red }</style>', { filename: '/x/G.mesa', css: false })).css.result
    expect(out).toContain('a[title=")"]')
    expect(out).not.toContain('"])')
  })
})
