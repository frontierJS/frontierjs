/**
 * Valid components the compiler refused, emitted code that did not parse, or
 * compiled clean into a page that threw or showed the wrong thing (FJS-5112).
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileSource, mesaRollup, readSourceMarks } from '../src/compiler.js'
import { staticPath } from '../src/triggers.js'
import { initRenderer, renderToParts } from '../src/render.js'
import * as R from '../src/runtime.js'

const { mount, hydrate, flushSync } = R
const DIR = process.cwd()
let n = 0
const made = []
afterEach(() => {
  document.body.innerHTML = ''
  document.head.innerHTML = ''
  document.adoptedStyleSheets = []
  vi.restoreAllMocks()
  for (const file of made.splice(0)) unlinkSync(file)
})

const tick = async () => { await new Promise((r) => setTimeout(r, 5)); flushSync() }
const sfc = (script, markup) => `<script>\n${script}\n</script>\n${markup}`
const parses = (code) => acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'module' })

function toFile(code) {
  const file = path.join(DIR, `_edges_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code.replace(/(['"])@frontierjs\/mesa\/runtime\1/g, `'${path.join(DIR, 'src/runtime.js')}'`))
  made.push(file)
  return file
}

const compiled = (source, options) => compileSource(source, { filename: '/x/T.mesa', css: false, warning() {}, ...options })
const errorsOf = async (source, options) => (await compiled(source, options)).analysis.errors.map((e) => e.message ?? e).join('\n')
const warningsOf = async (source) => (await compiled(source)).analysis.warnings.join('\n')

async function load(source, { lib, ...options } = {}) {
  const ctx = await compiled(source, options)
  expect(ctx.analysis.errors).toEqual([])
  parses(ctx.result)
  const code = lib ? ctx.result.replace(/(['"])\.\/lib\1/g, `'${toFile(lib)}'`) : ctx.result
  return (await import('file://' + toFile(code))).default
}

async function show(source, { props = {}, ...options } = {}) {
  const Component = await load(source, options)
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), Component, { props })
  flushSync()
  return {
    host,
    q: (sel) => host.querySelector(sel),
    text: (sel) => (sel ? host.querySelector(sel) : host).textContent.trim(),
    async click(sel = 'button') { host.querySelector(sel).click(); flushSync(); await tick() },
  }
}

const shows = async (script, markup, text, options) => expect((await show(sfc(script, markup), options)).text()).toBe(text)

describe('the order a script is emitted in', () => {
  it('a prop default that reads what the script declares below it or beside it', async () => {
    await shows('export var base = 5\nexport let size = base * 2', '<p>{base}/{size}</p>', '5/10')
    await shows('class Foo { x = 3 }\nexport let f = new Foo()', '<p>{f.x}</p>', '3')
    await shows('let n = 7\nfunction mk() { return n + 1 }\nexport let id = mk()', '<p>{id}</p>', '8')
  })

  it('a watched path on an `export var`', () =>
    shows('export var store = { x: 1 }\n$: store.x', '<p>{store.x}</p>', '1'))

  it('a class built above the `let` its methods write', () =>
    shows('class Foo { inc() { count = count + 1 } }\nconst foo = new Foo()\nlet count = 4\nfunction bump() { foo.inc() }\nbump()', '<p>{count}</p>', '5'))

  it('a pattern `$:` above the `const` it takes apart', async () => {
    const source = sfc('$: ({ a } = o)\nconst o = { a: 1 }', '<p>{a}</p>')
    const errors = await errorsOf(source)
    if (!errors) expect((await show(source)).text()).toBe('1')
    else expect(errors).toMatch(/\bo\b/)
  })
})

describe('valid scripts', () => {
  it('a function held in a `let` and watched after its call', () =>
    shows('let ran = 0\nlet save = () => {}\n$: save(), () => { ran++ }\nsave()', '<p>x</p>', 'x'))

  it('a nested pattern with a default in `$:`', () =>
    shows('let o = {}\n$: ({ a: { b } = { b: 1 } } = o)', '<p>{b}</p>', '1'))

  const rec = 'function rec(i, o) { return { id: i, row: { id: i }, fire() { return o.cb() } } }'
  it('a callback in an initializer that reads the name being declared', async () => {
    await shows(`${rec}\nlet row = rec(1, { cb: () => row.id })`, '<p>{row.id}{row.fire()}</p>', '11')
    await shows(`let id = 1\n${rec}\nconst { row, fire } = rec(id, { cb: () => row.id })`, '<p>{row.id}{fire()}</p>', '11')
  })

  it('a deep watch on a destructured `let`', () =>
    shows('function get() { return { form: { a: 1 } } }\nlet { form } = get()\n$: form', '<p>{form.a}</p>', '1'))

  it('a callback that writes a `let`, inside an awaited call and a derived object', async () => {
    const c = await show(sfc('let n = 0\nconst d = await load((v) => { n = v })\nfunction load(cb) { cb(3); return Promise.resolve(1) }', '<p>{n}</p>'))
    await tick()
    expect(c.text('p')).toBe('3')
    const d = await show(sfc('let n = 0\nexport let k = 1\n$: api = { k, inc: () => { n++ } }', '<button onclick={() => api.inc()}>x</button><p>{n}{api.k}</p>'))
    await d.click()
    expect(d.text('p')).toBe('11')
  })

  it('a default inside a pattern with a computed key', () =>
    shows("let n = 3\nconst k = 'a'\nconst { [k]: v = n } = {}", '<p>{n}{v}</p>', '33'))

  it('a method written as `when()` in a timer\'s options', () =>
    shows('let gate = true, n = 0\n$.every(1000, () => { n++ }, { when() { return gate } })', '<p>{n}</p>', '0'))

  it('a comma expression in parentheses is one value', async () => {
    await shows('let a = (1, 2)\nexport let b = (1, 2)', '<p>{a}{b}</p>', '22')
    await shows("let n = 1, k = 'a', o = { a: (x) => 'A' + x }\nfunction f(...a) { return a.length + a.join('|') }",
      '<p>{f((n, k))} {o[(n, k)](1)}</p>', '1a A1')
  })

  it('a class and a function that only names it', () =>
    shows('const make = () => new Item()\nclass Item { static all = [make]; v = 1 }', '<p>{make().v}</p>', '1'))

  it('a local that shares a derived `const`\'s name', async () => {
    const f = (body) => errorsOf(sfc(`let items = [1, 2]\nconst total = items.length * 2\nfunction f(xs) { ${body} }`, '<p>{total}</p>'))
    expect(await f('if (xs) { let total = 0; for (const x of xs) total += x; return total }')).toBe('')
    expect(await f('for (let total = 0; total < 3; total++) {}')).toBe('')
    expect(await f('try { xs() } catch (total) { total = 1 }')).toBe('')
    expect(await f('if (xs) { let total = 0; total = 1 } total = 2')).toMatch(/derived 'const'/)
  })

  it('refuses a name the compiler owns, however it is declared', async () => {
    for (const name of ['$props', '__anchor', '$$runtime']) {
      const refused = async (script) => { try { return await errorsOf(sfc(script, '<p>x</p>')) } catch (e) { return e.message } }
      expect(await refused(`export function ${name}() {}`)).toContain(name)
      expect(await refused(`export var ${name} = 1`)).toContain(name)
    }
  })

  it('refuses a second default export, however it is spelled', async () => {
    for (const code of ['const x = 1\nexport { x as default }', "export { default } from './x.js'", "export * as default from './x.js'"])
      await expect(compiled(`<script module>${code}</script><p>a</p>`)).rejects.toThrow(/cannot 'export default'/)
  })
})

describe('<mesa:mounted>', () => {
  const settled = async (script, markup, props) => { const c = await show(sfc(script, markup), { props }); await tick(); return c.text() }

  it('reads `mount` when the function answers nothing', async () => {
    const page = '<mesa:mounted mount={ok} /><p>a</p>'
    expect(await settled('let ok = true\nconst m = $.mounted(async () => { ok = false })', page)).toBe('')
    expect(await settled('let ok = false\nconst m = $.mounted(async () => { ok = true })', page)).toBe('a')
  })

  it('stays closed for an unset or null `mount`', async () => {
    const page = '<mesa:mounted mount={hero} /><p>a</p>'
    expect(await settled('export let hero', page)).toBe('')
    expect(await settled('export let hero', page, { hero: null })).toBe('')
    expect(await settled('export let hero', page, { hero: 1 })).toBe('a')
  })
})

describe('<mesa:boundary> snippets', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})
  const boundary = (text) => `<mesa:boundary>{#snippet failed(e)}${text}{/snippet}<b>{boom()}</b></mesa:boundary>`
  const script = "export let q = false\nfunction boom() { throw new Error('x') }"

  it('two boundaries in one page each keep their own', async () => {
    quiet()
    const both = `{#if q}${boundary('F')}{:else}${boundary('N')}{/if}`
    await shows(script, both, 'N')
    await shows(script, both, 'F', { props: { q: true } })
    await shows(script, boundary('1') + boundary('2'), '12')
  })

  it('one written inside wins over the page\'s', async () => {
    quiet()
    await shows(script, `{#snippet failed(e)}page{/snippet}<div>${boundary('own')}</div>`, 'own')
  })
})

describe('a snippet a block draws', () => {
  it('is built once', async () => {
    globalThis.__log = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const script = "function hit(k) { __log.push(k); return k }\nfunction boom() { throw new Error('x') }"
    await shows(script, "<mesa:boundary>{#snippet failed(e)}<i {@attach () => { __log.push('attach') }}>{hit('text')}</i>{/snippet}<b>{boom()}</b></mesa:boundary>", 'text')
    await tick()
    expect(globalThis.__log).toEqual(['text', 'attach'])

    globalThis.__log = []
    const page = '<mesa:mounted />{#snippet pending()}<i>{hit("wait")}</i>{/snippet}<p>a</p>'
    await shows(`${script}\nconst m = $.mounted(() => new Promise(() => {}))`, page, 'wait')
    expect(globalThis.__log).toEqual(['wait'])
  })
})

describe('<mesa:head> and <mesa:element>', () => {
  it('keeps a CSS escape', async () => {
    const { result } = await compiled('<mesa:head><style>.y::before{content:"\\2014 `${a}"}</style></mesa:head><p>a</p>')
    const literal = /addHeadStyle\((`(?:[^`\\]|\\.)*`)\)/s.exec(result)[1]
    expect(new Function(`return ${literal}`)()).toBe('.y::before{content:"\\2014 `${a}"}')
  })

  it('takes a head with a comment, or only a style and whitespace, in it', async () => {
    await shows('', '<mesa:head><!-- none --></mesa:head><p>a</p>', 'a')
    await shows('', '<mesa:head> <style>p{a:b}</style></mesa:head><p>a</p>', 'a')
  })

  it('builds an SVG element inside an <svg>', async () => {
    const c = await show(sfc("let tag = 'circle'", '<svg><mesa:element this={tag} r="2"/></svg><button onclick={() => tag = \'rect\'}>x</button>'))
    expect(c.q('circle').namespaceURI).toBe('http://www.w3.org/2000/svg')
    await c.click()
    expect(c.q('svg').innerHTML).toMatch(/<rect r="2">/)
  })

  it('reads a quoted tag on every target', async () => {
    const source = sfc("let t = 'div'", '<mesa:element this="{t}">x</mesa:element>')
    expect((await show(source)).q('div').textContent).toBe('x')
    const { html } = await renderToParts(await load(source, { target: 'server' }), {}, { target: 'server' })
    expect(html).toContain('<div>x</div>')
  })
})

describe('blocks', () => {
  it('a default in a {@const} pattern reads the signal, and follows it', async () => {
    const c = await show(sfc('export let o = {}\nlet d = 7', '{@const { a = d } = o}<b>{a}</b><button onclick={() => d++}>x</button>'))
    expect(c.text('b')).toBe('7')
    await c.click()
    expect(c.text('b')).toBe('8')
    await shows('let n = [{ d: 4 }]\nconst m = {}', '{#each n as r}{@const { z = r.d } = m}{z}{/each}', '4')
  })

  it('a default in {:then} and {:catch}', async () => {
    const then = await show(sfc('export let p = Promise.resolve({})\nlet d = 7', '{#await p}w{:then { a = d }}<b>{a}</b>{/await}'))
    await tick()
    expect(then.text('b')).toBe('7')
    const failed = await show(sfc('export let p = Promise.reject({})\nlet d = 7', '{#await p}w{:catch { a = d }}<b>{a}</b>{/await}'))
    await tick()
    expect(failed.text('b')).toBe('7')
  })

  it('an {#each} with nothing in its body', () =>
    shows('let n = []', '{#each n as x}{:else}none{/each}', 'none'))

  it('a snippet bound by a {#virtual each} row', async () => {
    expect(await errorsOf(sfc('let cols = []', '<div>{#virtual each cols as { cell } height=48}{@render cell()}{/virtual}</div>'))).toBe('')
  })

  it('a comment kept beside text is a node of its own', async () => {
    const kept = { preserveComments: true }
    await shows('let n = 1', '<p>a<!-- in -->{n}</p>', 'a1', kept)
    await shows('let n = 1', '<p>a<!-- in --><b>{n}</b></p>', 'a1', kept)
    await shows("let n = 1\nlet s = 's'", '{n}<!-- d -->{s}', '1s', kept)
    expect((await show(sfc('let n = 1', '<p>a<!-- in -->{n}</p>'), kept)).host.innerHTML).toContain('<!-- in -->')
  })
})

describe('attributes', () => {
  it('a style value that starts and ends with a hole', async () => {
    const c = await show(sfc("let a = 1, b = '2px'", '<p style:margin="{a}px {b}">x</p>'))
    expect(c.q('p').style.margin).toBe('1px 2px')
  })

  it('a quoted value that runs over a line after a backtick', async () => {
    const c = await show(sfc('let a = 1, b = 2', '<p title={a} data-x="{\'`\' + a};\n width:{b}px" id={b}>x</p>'))
    expect(c.q('p').title).toBe('1')
    expect(c.q('p').id).toBe('2')
    expect(c.q('p').getAttribute('data-x')).toMatch(/^`1;\s+width:2px$/)
  })

  it('bind:this is null once the element is gone, and is still there for its teardown', async () => {
    globalThis.__seen = []
    const c = await show(sfc('let el, on = true\n$.onDestroy(() => __seen.push(el?.id))', "{#if on}<p id=\"e\" bind:this={el}></p>{/if}<i>{el ? 'y' : 'n'}</i><button onclick={() => on = !on}>x</button>"))
    expect(c.text('i')).toBe('y')
    await c.click()
    expect(c.text('i')).toBe('n')
    await c.click()
    expect(c.text('i')).toBe('y')

    const Component = await load(sfc('let el\n$.onDestroy(() => __seen.push(el?.id))', '<p id="gone" bind:this={el}></p>'))
    const host = document.body.appendChild(document.createElement('div'))
    const app = mount(host.appendChild(document.createElement('span')), Component, {})
    flushSync()
    ;(typeof app === 'function' ? app : app.destroy ?? app.unmount)()
    expect(globalThis.__seen).toEqual(['gone'])
  })

  it('bind:this keeps the element that took the variable over', async () => {
    const c = await show(sfc('let el, on = true', "{#if on}<p id=\"a\" bind:this={el}></p>{:else}<p id=\"b\" bind:this={el}></p>{/if}<i>{el?.id}</i><button onclick={() => on = !on}>x</button>"))
    await c.click()
    expect(c.text('i')).toBe('b')
  })

  it('a mask written as an expression follows what it reads', async () => {
    const c = await show(sfc("let v = '', t = 'visa'", "<input bind:value|mask({t === 'amex' ? '9999 999999 99999' : '9999 9999 9999 9999'})={v}><button onclick={() => t = 'amex'}>x</button>"))
    await c.click()
    const input = c.q('input')
    input.value = '378282246310005'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    expect(input.value).toBe('3782 822463 10005')
  })

  it('a component\'s debounced handler is read at each call on a node target', async () => {
    const { result } = await compiled(sfc('import C from "./C.mesa"\nlet f = () => 1, g = () => 2, n = 1', '<C onclick|debounce(100)={n > 1 ? f : g} />'), { target: 'terminal' })
    expect(result).toMatch(/debounce\(\(\.\.\.\$\$a\) => \(.*\$\$sig_n.*\)\?\.\(\.\.\.\$\$a\), 100\)/)
  })
})

describe('what a binding watches', () => {
  const lib = `import { track, get, set } from '@frontierjs/mesa/runtime'
    const sig = track(0)
    globalThis.__bump = () => set(sig, get(sig) + 1)
    export const mk = () => ({ get count() { return get(sig) }, fmt(v) { return this.count + ':' + v } })
    export const list = { a: undefined }`
  const counted = async (script) => {
    const c = await show(sfc(`import { mk } from './lib'\n${script}`, '<p>{X.here.count}</p>'), { lib })
    globalThis.__bump()
    flushSync()
    await tick()
    return c.text('p')
  }

  it('a handle that reached the object through a local or a parameter', async () => {
    expect(await counted('function b() { const p = mk(); return { here: p } }\nconst X = b()')).toBe('1')
    expect(await counted('function b(h) { return { here: h } }\nconst X = b(mk())')).toBe('1')
  })

  it('a path ends at the first computed key, not before it', () => {
    const at = (src) => staticPath(acorn.parseExpressionAt(src, 0, { ecmaVersion: 'latest' }))
    expect(at('a.b[i].c')).toEqual({ root: 'a', path: 'a.b', exact: false })
    expect(at("a.b['c'].d")).toEqual({ root: 'a', path: 'a.b.c.d', exact: true })
  })

  it('an optional chain keeps its short circuit, and a method its receiver', async () => {
    await shows("import { list } from './lib'", "<p>{((r) => r ?? 'none')(list.a?.b.c())}</p>", 'none', { lib })
    await shows("import { mk } from './lib'\nconst p = mk()", '<p>{(() => 1)() + (p.fmt ? p.fmt(p.count) : "")}</p>', '10:0', { lib })
  })
})

describe('what a warning says', () => {
  it('a mutation in a forEach callback, followed by `x = x`', async () => {
    const page = (body) => warningsOf(sfc(`let items = []\nfunction add(xs) { ${body} }`, '<button onclick={() => add([1])}>a</button>{#each items as i}{i}{/each}'))
    expect(await page('xs.forEach((x) => items.push(x)); items = items')).not.toContain('MUTATION_NOT_RENDERED')
    expect(await page('setTimeout(() => items.push(1)); items = items')).toContain('MUTATION_NOT_RENDERED')
  })

  it('a value the bare `style:` shorthand reads is read', async () => {
    const script = "export let id = 1\nconst backgroundColor = pick(id)\nfunction pick() { return 'red' }"
    expect(await warningsOf(sfc(script, '<p style:background-color>x</p>'))).not.toContain('backgroundColor')
    expect(await warningsOf(sfc(script, '<p style:color="red">x</p>'))).toContain('backgroundColor')
  })

  it('an unwatched import read inside {#await}', async () => {
    const script = "import { net } from './net.js'\nexport let p\n$: net.other"
    const plain = await warningsOf(sfc(script, '<p>{net.online}</p>'))
    const inside = await warningsOf(sfc(script, '{#await p}<i>{net.online}</i>{:then v}<p>{v}</p>{/await}'))
    expect(plain).toContain('net.online')
    expect(inside).toContain('net.online')
  })
})

describe('frontmatter, flags and files', () => {
  it('an empty block is frontmatter, and takes nothing after it', async () => {
    await shows('', '<p>hi</p>', 'hi')
    expect((await show('---\n---\n<p>hi</p>')).text()).toBe('hi')
    expect((await show('---\n---\n<p>hi</p>\n---\n<p>yo</p>')).host.querySelectorAll('p').length).toBe(2)
  })

  it('a source mark counts from the start of the file', async () => {
    const source = '---\ntitle: A long title\nrender: static\n---\n<script>let count = 1</script>\n<p>{count}</p>\n<i>{count + 1}</i>\n<button onclick={() => count++}>x</button>'
    const { result } = await compiled(source, { sourceMarks: true })
    const marks = readSourceMarks(result).map((m) => m.srcOffset)
    expect(marks).toContain(source.indexOf('{count}'))
    expect(marks).toContain(source.indexOf('{count + 1}'))
  })

  it('a handler inside a block is interactivity', async () => {
    const isStatic = async (markup) => (await compiled(sfc('const A = true\nconst p = 1', markup))).isStatic
    const button = '<button onclick={() => alert(1)}>x</button>'
    for (const markup of [`{#if A}${button}{/if}`, `{#if A}a{:else}${button}{/if}`, `{#each [1] as x}${button}{/each}`, `{#await p}w{:then v}${button}{/await}`])
      expect(await isStatic(markup), markup).toBe(false)
    expect(await isStatic('{#if A}<p>x</p>{/if}')).toBe(true)
  })

  it('a server render keeps a style value with a semicolon in it, and drops an empty directive', async () => {
    initRenderer()
    const source = sfc("let c = 'red', none = ''", `<div style="background: url(data:image/png;base64,AAA=)" style:color={c} style:margin={none}></div><p {...{ style: 'content: "a;b"; color: red' }}>x</p>`)
    for (const target of ['server', undefined]) {
      const { html } = await renderToParts(await load(source, { target }), {}, { target })
      expect(html).toContain('style="background: url(data:image/png;base64,AAA=); color: red;"')
      expect(html).toMatch(/content: (&quot;|&#34;)a;b\1; color: red;/)
    }
  })

  it('a page that is only text is adopted from the server\'s', async () => {
    for (const [source, text] of [['hello', 'hello'], [sfc("let q = 'a'", '{q}'), 'a'], [sfc('const q = 1', ''), '']]) {
      const Client = await load(source, { hydratable: true })
      const { html } = await renderToParts(await load(source, { target: 'server', hydratable: true }), {}, { target: 'server', hydratable: true })
      const root = document.body.appendChild(document.createElement('div'))
      root.innerHTML = html
      hydrate(root, Client)
      flushSync()
      expect(root.textContent.trim()).toBe(text)
      const fresh = document.body.appendChild(document.createElement('div'))
      mount(fresh.appendChild(document.createElement('span')), Client, {})
      expect(fresh.textContent.trim()).toBe(text)
    }
  })

  it('a row that opens with a comment is adopted, not redrawn', async () => {
    const source = sfc('let xs = [1, 2]\nlet n = 0', '{#each xs as x}\n<!-- c -->\n{x + n}{/each}')
    const { html } = await renderToParts(await load(source, { target: 'server', hydratable: true }), {}, { target: 'server', hydratable: true })
    const root = document.body.appendChild(document.createElement('div'))
    root.innerHTML = html
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const served = []
    while (walk.nextNode()) if (/\d/.test(walk.currentNode.data)) served.push(walk.currentNode)
    hydrate(root, await load(source, { hydratable: true }))
    flushSync()
    expect(served.map((t) => t.isConnected)).toEqual([true, true])
  })

  it('two files that differ by a slash keep two stylesheets', async () => {
    const plugin = mesaRollup({ css: false })
    const ids = []
    for (const [id, color] of [['/x/a/b.mesa', 'red'], ['/x/ab.mesa', 'blue']]) {
      const { code } = await plugin.transform(`<p class="a">x</p><style>.a{color:${color}}</style>`, id)
      ids.push([/import '([^']+\.css)'/.exec(code)[1], color])
    }
    for (const [id, color] of ids) expect(plugin.load(id)).toContain(color)
  })
})
