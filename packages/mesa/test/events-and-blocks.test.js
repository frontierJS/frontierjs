// Event modifiers, component props and spreads, snippets and the each blocks.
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

async function load(src, name) {
  const ctx = await compileSource(src, { filename: `/x/${name}.mesa`, css: false, warning() {} })
  expect(ctx.analysis.errors).toEqual([])
  const file = path.join(process.cwd(), `_mesablocks_${process.pid}_${n++}.mjs`)
  writeFileSync(file, ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(process.cwd(), 'src/runtime.js')}'`))
  made.push(file)
  return file
}

async function withKid(kid, src) {
  const file = await load(kid, 'Kid')
  const line = `import Kid from '${file}';`
  return run(src.includes('<script>') ? src.replace('<script>', `<script>${line} `) : `<script>${line}</script>${src}`)
}

async function run(src) {
  const file = await load(src, 'T')
  const C = (await import('file://' + file)).default
  const host = document.body.appendChild(document.createElement('div'))
  mount(host.appendChild(document.createElement('span')), C, { props: {} })
  flushSync()
  return host
}
const click = (h, id = '#t') => { h.querySelector(id).click(); flushSync() }
const text = (h, sel = 'i') => h.querySelector(sel).textContent


const errors = async (src, opts = {}) => {
  const ctx = await compileSource(src, { filename: '/x/E.mesa', css: false, warning() {}, ...opts })
  return ctx.analysis.errors.join('\n')
}

describe('event modifiers', () => {
  it.each(['once|self', 'self|once', 'self|once|debounce(0)'])('does not spend %s on a filtered event', async (mods) => {
    const h = await run(`<script>let v=0</script><p id=p onclick|${mods}={() => v++}><b id=b>x</b></p><i>{v}</i>`)
    const settle = () => new Promise((r) => setTimeout(r, 10))
    click(h, '#b'); await settle()
    click(h, '#p'); await settle()
    click(h, '#p'); await settle(); flushSync()
    expect(text(h)).toBe('1')
  })

  it('reads a bare name as a reactive duration', async () => {
    const h = await run(`<script>let delay=0; let v=0</script><button id=t onclick|debounce(delay)={() => v++}>x</button><i>{v}{delay}</i>`)
    h.querySelector('#t').click()
    await new Promise((r) => setTimeout(r, 10)); flushSync()
    expect(text(h)).toBe('10')
  })

  it('refuses a duration with a unit', async () => {
    expect(await errors(`<input oninput|debounce(300ms)={() => {}}>`)).toMatch(/not a duration/)
  })

  const kid = `<script>export let onSave=null</script><button id=t onclick={() => onSave?.({ stopPropagation() {} }, 7)}>x</button>`
  it('hands a guarded callback prop every argument', async () => {
    const h = await withKid(kid, `<script>let log=''</script><Kid onSave|stopPropagation={(e, id) => log += id}/><i>{log}</i>`)
    click(h)
    expect(text(h)).toBe('7')
  })

  it('applies a modifier to a camelCase callback prop', async () => {
    const h = await withKid(kid, `<script>let v=0</script><Kid onSave|debounce(0)={() => v++}/><i>{v}</i>`)
    h.querySelector('#t').click()
    await new Promise((r) => setTimeout(r, 10)); flushSync()
    expect(text(h)).toBe('1')
  })
})

describe('component props', () => {
  it('refuses let:', async () => {
    expect(await errors(`<script>import Kid from './K.mesa'</script><Kid let:item><b>x</b></Kid>`)).toMatch(/no `let:`/)
  })

  const kid = `<script>export let x=0</script><b {class} {...$attributes}>{x}</b>`
  it('passes class in a spread through to {class}', async () => {
    const h = await withKid(kid, `<script>let r={class:'k', id:'z'}</script><Kid {...r}/>`)
    expect(h.querySelector('b').className).toContain('k')
    expect(h.querySelector('b').id).toBe('z')
  })

  it('lets the later of a prop and a spread win, as an element does', async () => {
    const h = await withKid(kid, `<script>let a=1; let o={x:2}</script><Kid x={a} {...o}/><Kid {...o} x={a}/><button id=t onclick={() => { a = 3; o = {x:4} }}>x</button>`)
    const read = () => [...h.querySelectorAll('b')].map((b) => b.textContent)
    expect(read()).toEqual(['2', '1'])
    click(h)
    expect(read()).toEqual(['4', '3'])
  })
})

describe('snippets', () => {
  const twice = '{#snippet r()}a{/snippet}{@render r()}'
  it.each([
    `<div>${twice}</div><div>${twice}</div>`,
    `${twice}<div>${twice}</div>`,
  ])('refuses one name declared twice across elements', async (src) => {
    expect(await errors(src)).toMatch(/declared twice/)
    expect(await errors(src, { target: 'server' })).toMatch(/declared twice/)
  })

  it('allows one name in two branches', async () => {
    expect(await errors(`<script>let a=true</script>{#if a}${twice}{:else}${twice}{/if}`)).toBe('')
  })

  it('finds a failed snippet declared in the element around a boundary', async () => {
    const h = await run(`<script>let n=0; const d = boom(n); function boom(v) { if (v) throw new Error('no'); return 'ok' }</script>
<main>{#snippet failed(e)}<u>{e.message}</u>{/snippet}<mesa:boundary><p>{d}</p></mesa:boundary></main><button id=t onclick={() => n++}>x</button>`)
    click(h)
    expect(h.querySelector('u')?.textContent).toBe('no')
  })

  it.each(['o.row(1)', 'f[0](1)', '(a ?? b)(1)'])('refuses {@render %s}', async (call) => {
    expect(await errors(`<script>let o={}, f=[], a, b</script>{@render ${call}}`)).toMatch(/takes a name/)
  })

  it('refuses a slot whose name a block around it binds', async () => {
    const src = `<script>let items=[1]</script>{#each items as item}<slot name="item">fb{item}</slot>{/each}`
    expect(await errors(src)).toMatch(/binds 'item'/)
    expect(await errors(src.replace('name="item"', 'name="cell"'))).toBe('')
  })
})

describe('{#each} and {#virtual each}', () => {
  it('refuses a write to a destructured name', async () => {
    await expect(errors(`<script>let rows=[{id:1}]</script>{#each rows as {id}}<button onclick={() => id = 5}>{id}</button>{/each}`)
      .then((e) => { if (e) throw new Error(e) })).rejects.toThrow(/id/)
  })

  it.each(['rows ?? []', 'rows || []'])('binds a row of %s', async (list) => {
    expect(await errors(`<script>export let rows=null</script>{#each ${list} as a}<input bind:value={a.n}>{/each}`)).toBe('')
  })

  it.each([
    ['height=20 (r.id)', /before the options/],
    ['(r) viewport={vp}', /CSS length/],
    ['(r) viewport=400', /CSS length/],
  ])('refuses %s', async (tail, message) => {
    await expect(compileSource(`<div>{#virtual each rows as r ${tail}}<p>x</p>{/virtual}</div>`)).rejects.toThrow(message)
  })

  it('answers a comparison in a handler from the write just made', async () => {
    const h = await run(`<script>let o={sel:0}; let hit='none'; let xs=[{id:1}]</script>
{#each xs as item (item.id)}<button id=t onclick={() => { o.sel = item.id; hit = (o?.sel === item.id) ? 'yes' : 'no' }} class:on={o.sel === item.id}>x</button>{/each}<i>{hit}</i>`)
    click(h)
    expect(text(h)).toBe('yes')
  })
})
