// Compiler bugs from the 884-lead hunt: context destructuring, const-arrow
// watch handlers, scope beside :global, implied <tbody>, omitted snippet
// arguments and handlers picked by state.
import { describe, it, expect, afterEach, vi } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource, scopeCSS } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

const { mount, flushSync } = runtime

let n = 0
const made = []
afterEach(() => {
  document.body.innerHTML = ''
  for (const file of made.splice(0)) unlinkSync(file)
})

async function run(src) {
  const ctx = await compileSource(src, { filename: `/x/T${n}.mesa`, css: false, warning() {} })
  expect(ctx.analysis.errors).toEqual([])
  const file = path.join(process.cwd(), `_mesa884_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(process.cwd(), 'src/runtime.js')}'`))
  made.push(file)
  const C = (await import('file://' + file)).default
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), C, { props: {} })
  flushSync()
  return host
}
const click = (h, id = '#t') => { h.querySelector(id).click(); flushSync() }
const text = (h, sel = 'i') => h.querySelector(sel).textContent

describe('U080 destructuring $context', () => {
  it.each([
    'const { theme } = $context',
    'let { a, theme: t } = $context',
    'const { ...all } = $context',
    'let theme; ({ theme } = $context)',
    'function f() { const { theme } = $context; return theme }',
    'const { theme } = $.context',
  ])('refuses %s', async (s) => {
    await expect(compileSource(`<script>${s}</script><p>x</p>`)).rejects.toThrow(/cannot be destructured/)
  })

  it('allows the runtime object\'s own two methods', async () => {
    await expect(compileSource('<script>const { use, provide } = $context</script><p>x</p>')).resolves.toBeTruthy()
  })
})

describe('U096 $: path, constArrow', () => {
  const src = (decl) => `<script>let o={x:1}; let log=''\n${decl}\n$: o.x, h</script><button id=t onclick={() => o.x++}>+</button><i>{log}</i>`
  it.each([
    'const h = () => { log += "r" }',
    'const h = function () { log += "r" }',
    'function h() { log += "r" }',
  ])('runs the handler: %s', async (decl) => {
    const h = await run(src(decl))
    click(h)
    expect(text(h)).toBe('r')
  })

  it('still watches plain data as a second path', async () => {
    const { result } = await compileSource('<script>let a={x:1}; const b={y:2}\n$: a.x, b</script><p>{a.x}</p>')
    expect(result).not.toMatch(/b\(\)\s*\{|b\(\$\$/)
  })
})

describe('U131 the scope stays on the compounds beside :global', () => {
  it.each([
    ['.card :global(.badge)',        '.card.h .badge'],
    ['.card > :global(.badge) span', '.card > .badge span.h'],
    [':global(.dark) .card',         '.dark .card.h'],
    ['.card:global(.on)',            '.card.on.h'],
    [':global(.a .b)',               '.a .b'],
    [':global(.x) :global(.y)',      '.x .y'],
    ['.a .b :global(.c .d)',         '.a .b.h .c .d'],
    ['html :global(.badge)',         'html .badge'],
    // A state or an attribute on another component's element is still that element.
    [':global(.tab)[aria-selected="true"]', '.tab[aria-selected="true"]{'],
    [':global(.tab):not(.on)::after', '.tab:not(.on)::after{'],
    ['.card :global(.tab):hover',    '.card.h .tab:hover{'],
    [':global(dialog)::backdrop',    'dialog::backdrop{'],
    ['.body:has(:global(.x))',       '.body:has(.x).h'],
  ])('%s', (sel, out) => {
    expect(scopeCSS(`${sel}{color:red}`, 'h').replace(/\s*\{/g, '{')).toContain(out)
  })
})

describe('U156 a <tr> directly in a <table>', () => {
  const cases = {
    static:  '<tr><td>{n}</td></tr><tr><td>{m}</td></tr>',
    each:    '{#each [n, m] as r}<tr><td>{r}</td></tr>{/each}',
    ifBlock: '{#if n}<tr><td>{n}</td></tr>{:else}<tr><td>0</td></tr>{/if}\n  <tr><td>{m}</td></tr>',
    head:    '<thead><tr><th>{n}</th></tr></thead>\n  <tr><td>{m}</td></tr>',
  }
  it.each(Object.entries(cases))('%s: compiles the tree a browser parses', async (_, body) => {
    const h = await run(`<script>let n=1,m=2</script><table>${body}</table>`)
    expect(h.querySelector('table > tr')).toBeNull()
    expect(h.querySelector('table').textContent.replace(/\s/g, '')).toBe('12')
  })

  it.each(['server', 'js'])('%s output carries the tbody', async (target) => {
    const { result } = await compileSource('<table>{#each [1] as r}<tr><td>{r}</td></tr>{/each}</table>', { target: target === 'js' ? undefined : target })
    expect(result).toContain('<tbody>')
  })
})

describe('U158 {@render} with fewer arguments than declared', () => {
  it('reads the missing ones as undefined', async () => {
    const h = await run('{#snippet row(a, b)}<i>{a}-{b ?? "none"}</i>{/snippet}{@render row(1)}')
    expect(text(h)).toBe('1-none')
  })
})

describe('U224 after teardown', () => {
  it('a handler and a `$:` value answer the last event without a warning, a const still warns', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const got = []
    let handler, value, memo
    runtime.createRoot((dispose) => {
      handler = runtime.liveHandler(() => (v) => got.push(v))
      ;[value] = runtime.createWritableSignal(() => 7)
      memo = runtime.createMemo(() => 1)
      memo()
      dispose()
    })
    handler('last')
    expect([got, value()]).toEqual([['last'], 7])
    expect(warn).not.toHaveBeenCalled()
    memo()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('U224 a handler picked by state', () => {
  const base = `let on=false; let log=''; const save=()=>log+='s'; const edit=()=>log+='e'`
  const toggle = '<button id=f onclick={() => on=true}>f</button>'
  it.each([
    'onclick={on ? edit : save}',
    'onclick|self={on ? edit : save}',
    'onclick|capture={on ? edit : save}',
    'onclick|debounce(0)={on ? edit : save}',
    'onmouseenter={on ? edit : save}',
  ])('%s follows the state', async (attr) => {
    const h = await run(`<script>${base}</script>${toggle}<b id=t ${attr}>d</b><i>{log}</i>`)
    click(h, '#f')
    const event = attr.startsWith('onmouseenter') ? new Event('mouseenter') : new MouseEvent('click', { bubbles: true })
    h.querySelector('#t').dispatchEvent(event)
    await new Promise((r) => setTimeout(r, 5))
    flushSync()
    expect(text(h)).toBe('e')
  })

  it('follows beside a spread', async () => {
    const h = await run(`<script>${base}; const rest={title:'x'}</script>${toggle}<b id=t {...rest} onclick={on ? edit : save}>d</b><i>{log}</i>`)
    click(h, '#f'); click(h)
    expect(text(h)).toBe('e')
  })

  it('a factory call is made again only when its state moves', async () => {
    const h = await run(`<script>let n=1; const c={made:0}; let log=''
const make = (v) => { c.made++; return () => log += v + ':' + c.made + ' ' }</script>
<button id=f onclick={() => n=2}>f</button><b id=t onclick={make(n)}>d</b><i>{log}</i>`)
    click(h); click(h); click(h, '#f'); click(h)
    expect(text(h).trim()).toBe('1:1 1:1 2:2')
  })

  it.each(['onclick={save}', 'onclick={() => on ? edit() : save()}'])('%s costs nothing extra', async (attr) => {
    const { result } = await compileSource(`<script>${base}</script><button id=f onclick={() => on=true}></button><b ${attr}>d</b>`)
    expect(result).not.toContain('liveHandler')
  })
})

describe('U229 style: beside style=', () => {
  it.each([
    'style="top: {x}px; color: blue" style:color={c}',
    'style:color={c} style="top: {x}px; color: blue"',
    'style:color={c} style="color: blue"',
    'style:color={c} {...{ style: `color: blue; top: ${x}px` }}',
  ])('the directive wins, first and after an update: %s', async (attrs) => {
    const h = await run(`<script>let c='red'; let x=1</script><i ${attrs}>y</i><button id=t onclick={() => x++}>+</button>`)
    const color = () => h.querySelector('i').style.color
    expect(color()).toBe('red')
    click(h)
    expect(color()).toBe('red')
  })
})
