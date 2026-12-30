/**
 * What a `$:` watch hands its handler, which awaited reads a boundary holds,
 * and the declaration and `$context` shapes that compiled to something else.
 *
 * Trap: each module is written to the package root so its runtime import
 * resolves, and removed after the run.
 */
// @vitest-environment happy-dom
import { describe, it, expect, afterAll, beforeEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileSource } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

const written = []
let n = 0

const build = (script, markup, options) =>
  compileSource(`<script>\n${script}\n</script>\n${markup}`, { filename: '/x/T.mesa', css: false, ...options })
const errorsOf = async (script, markup = '<p>x</p>') =>
  (await build(script, markup)).analysis.errors.map((e) => e.message ?? e)

async function show(script, markup, props = {}) {
  const { result, analysis } = await build(script, markup)
  expect(analysis.errors).toEqual([])
  acorn.parse(result, { ecmaVersion: 'latest', sourceType: 'module' })
  const file = path.join(process.cwd(), `_tmp_watchctx_${n++}.mjs`)
  writeFileSync(file, result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`))
  written.push(file)
  const Component = (await import('file://' + file)).default
  const host = document.body.appendChild(document.createElement('div'))
  const instance = mount(host.appendChild(document.createElement('span')), Component, { props })
  flushSync()
  return {
    text: () => host.textContent.trim(),
    async click(selector = 'button') {
      host.querySelector(selector).click()
      await settle()
    },
    destroy: () => instance.destroy(),
  }
}

const settle = async () => { flushSync(); await new Promise((r) => setTimeout(r, 5)); flushSync() }

afterAll(() => { for (const f of written) try { unlinkSync(f) } catch {} })
beforeEach(() => { document.body.innerHTML = ''; globalThis.__log = [] })

describe('a watched expression hands over its value', () => {
  it('passes the computed value and the one before it', async () => {
    const c = await show(`let n = 1\n$: n * 2, (v, p) => __log.push(v, p)`, '<button onclick={() => n++}>{n}</button>')
    expect(__log).toEqual([])
    await c.click()
    expect(__log).toEqual([4, 2])
  })

  it('passes a call and an indexed read', async () => {
    const c = await show(`let a = 1\nlet xs = [1, 2]\n$: Math.max(a, 3), (v) => __log.push('max', v)\n$: xs[0], (v) => __log.push('first', v)`,
      '<button onclick={() => { a = 5; xs = [7, 8] }}>{a}</button>')
    await c.click()
    expect(__log).toEqual(['max', 5, 'first', 7])
  })

  it('does not run when the expression comes to the same value', async () => {
    const c = await show(`let n = 1\n$: n > 2, (v) => __log.push(v)`, '<button onclick={() => n++}>{n}</button>')
    await c.click()
    expect(__log).toEqual([])
    await c.click()
    expect(__log).toEqual([true])
  })

  it('sits beside a path in a list', async () => {
    const c = await show(`let o = { a: 1 }\nlet n = 1\n$: (o.a, n + 1), ([a, m]) => __log.push(a, m)`, '<button onclick={() => { o.a = 5 }}>{n}</button>')
    await c.click()
    expect(__log).toEqual([5, 2])
  })

  it('refuses a dep that has no value', async () => {
    expect((await errorsOf(`let n = 1\n$: n = 2, () => {}`))[0]).toContain(`'n = 2' names none`)
    expect((await errorsOf(`let n = 1\n$: { n++, () => {} }`))[0]).toContain(`'n++' names none`)
  })
})

describe('a watch group', () => {
  it('hands each handler its value and the one before', async () => {
    const c = await show(`let y = 1\nlet z = 1\n$: {\n  y, (now, was) => __log.push(now, was)\n  y, z * 2, (now, was) => __log.push(now, was)\n}`,
      '<button onclick={() => y++}>{y}</button>')
    expect(__log).toEqual([])
    await c.click()
    await c.click()
    expect(__log).toEqual([2, 1, [2, 2], [1, 2], 3, 2, [3, 2], [2, 2]])
  })

  it('runs a handler\'s cleanup before its next run and on destroy', async () => {
    const c = await show(`let id = 0\n$: { id, () => { const i = id; $.onCleanup(() => __log.push('on' + i)); return () => __log.push('ret' + i) } }`,
      '<button onclick={() => id++}>{id}</button>')
    await c.click()
    expect(__log).toEqual([])
    await c.click()
    expect(__log.splice(0).sort()).toEqual(['on1', 'ret1'])
    c.destroy()
    expect(__log.sort()).toEqual(['on2', 'ret2'])
  })

  it('refuses a handler line beside ordinary code', async () => {
    const [error] = await errorsOf(`let id = 1, loads = 0, logs = 0\n$: { id, () => { loads = loads + 1 }\n logs = id }`)
    expect(error).toContain('the handler would never run')
    expect(await errorsOf(`let id = 1, logs = 0\n$: { id, id; logs = id }`)).toEqual([])
  })

  it('refuses an after-a-call line, which only the unbraced form has', async () => {
    expect((await errorsOf(`function save() {}\n$: { save(), () => {} }`))[0]).toContain(`'$: save(), () => …'`)
    expect(await errorsOf(`function save() {}\n$: save(), () => {}`)).toEqual([])
  })
})

describe('a watched path with an index', () => {
  it('is refused, naming the path that covers it', async () => {
    const [error] = await errorsOf(`let items = [{ n: 1 }]\n$: items[0].n`)
    expect(error).toContain(`'$: items[0].n' watches nothing`)
    expect(error).toContain(`Write '$: items'`)
  })

  it('renders through the path it names', async () => {
    const c = await show(`let items = [{ n: 1 }]\n$: items`, '<button onclick={() => { items[0].n = 5 }}>{items[0].n}</button>')
    await c.click()
    expect(c.text()).toBe('5')
  })
})

describe('destructured declarations', () => {
  it('takes an array pattern from any iterable, once', async () => {
    const c = await show(`function* count() { let i = 0; while (true) yield i++ }\nconst [a, b] = new Set([1, 2])\nconst [c, , d = 9] = count()\nconst s = new Map([['k', 'v']])\nconst [[k]] = s\nconst [x, y] = [7, 8].slice()`,
      '<p>{a}{b}-{c}{d}-{k}-{x}{y}</p>')
    expect(c.text()).toBe('12-02-k-78')
  })

  it('follows state through an iterable', async () => {
    const c = await show(`let n = 1\nconst [a, b] = new Set([n, 'z'])`, '<button onclick={() => n++}>{a}{b}</button>')
    await c.click()
    expect(c.text()).toBe('2z')
  })

  it('lets a callback in the initializer read a name the pattern binds', async () => {
    const c = await show(`function rec(i, o) { return { row: { id: i }, fire() { return o.cb() } } }\nconst { row, fire } = rec(1, { cb: () => row.id })`, '<p>{row.id}{fire()}</p>')
    expect(c.text()).toBe('11')
  })
})

describe('two consts that name each other', () => {
  const REC = 'function rec(i, o) { return { id: i, fire() { return o.cb() } } }\n'

  it('runs when one is only read in a callback', async () => {
    const c = await show(`${REC}const a = rec(1, { cb: () => b.id })\nconst b = rec(a.id + 1, {})`, '<p>{a.id}{b.id}{a.fire()}</p>')
    expect(c.text()).toBe('122')
  })

  it('stays live when both derive', async () => {
    const c = await show(`${REC}let n = 1\nconst a = rec(n, { cb: () => b.id })\nconst b = rec(a.id + 1, {})`, '<button onclick={() => n = 5}>{a.id}{b.id}{a.fire()}</button>')
    expect(c.text()).toBe('122')
    await c.click()
    expect(c.text()).toBe('566')
  })

  it('is still refused when the read happens at once', async () => {
    expect((await errorsOf(`let n = 1\nconst a = b + n\nconst b = a + 1`))[0]).toContain('Circular dependency')
    expect((await errorsOf(`let n = 1\nconst a = [n].map(() => b)\nconst b = a.length`))[0]).toContain('Circular dependency')
  })
})

describe('$context', () => {
  it('use and provide run inside a function', async () => {
    const c = await show(`let v = 'none'\nfunction go() { v = typeof $context.use('k') }`, '<button onclick={go}>{v}</button>')
    await c.click()
    expect(c.text()).toBe('object')
    expect(await errorsOf(`$.onMount(() => { $context.provide('k', () => 1) })`)).toEqual([])
  })

  it('a compiled key in a function is still refused', async () => {
    expect((await errorsOf(`const go = () => $context.theme`))[0]).toContain('must be at the top level')
  })

  it('refuses a key provided twice', async () => {
    expect((await errorsOf(`let a = 1\n$context.theme = a\n$context.theme = a + 1`))[0]).toContain(`'$context.theme' is provided twice`)
    expect(await errorsOf(`let a = 1\n$context.theme = a\n$context.other = a + 1`)).toEqual([])
  })

  it('refuses every spelling of a compiled read in markup', async () => {
    for (const read of ['$context?.theme', `$context['theme']`, '$context?.["theme"]', '$.context?.theme']) {
      await expect(build('let a = 1', `<p>{${read}}</p>`), read).rejects.toThrow(/'const theme = \$context\.theme'/)
    }
    await expect(build('let a = 1', '<p>{$context[a]}</p>')).rejects.toThrow(/\$context\.use\(key\)/)
    await expect(build('let a = 1', `<p>{typeof $context.use('k')}</p>`)).resolves.toBeTruthy()
  })
})

describe('an awaited const and the boundary around its reads', () => {
  const FAILED = '{#snippet failed(e, r)}x{/snippet}'
  const watched = async (script, body, options) =>
    (await build(`const user = await fetch('/u')\n${script}`, `<mesa:boundary>${FAILED}${body}</mesa:boundary>`, options))

  it('waits on a read made through a derived const or a function', async () => {
    const reads = {
      '{label}': 'const label = user.name',
      '{loud}': 'const label = user.name\nconst loud = label + "!"',
      '{label()}': 'function label() { return user.name }',
      '{outer()}': 'const inner = () => user.name\nfunction outer() { return inner() }',
      '{[1].map(() => label())}': 'function label() { return user.name }',
    }
    for (const [read, script] of Object.entries(reads)) {
      for (const target of [undefined, 'server']) {
        const { result, analysis } = await watched(script, `<p>${read}</p>`, { target })
        expect(analysis.errors, read).toEqual([])
        expect(result, `${read} ${target}`).toMatch(/boundaryBlock\([^\n]*\$\$async_user|\$\$states = \[\$\$async_user\]/)
      }
    }
  })

  it('does not wait for what only a handler calls', async () => {
    const { result } = await watched('function save() { return user.name }', '<button onclick={() => save()}>s</button>')
    expect(result).not.toMatch(/boundaryBlock\([^\n]*\$\$async_user/)
  })

  it('shows the content once the load lands', async () => {
    const c = await show(`const user = await Promise.resolve({ name: 'ada' })\nfunction label() { return user.name.toUpperCase() }`,
      `<mesa:boundary>{#snippet pending()}wait{/snippet}${FAILED}{label()}</mesa:boundary>`)
    expect(c.text()).toBe('wait')
    await settle()
    expect(c.text()).toBe('ADA')
  })

  it('does not count a name the template binds, a parameter or a key', async () => {
    const own = {
      each: '{#each users as user, i (user.id)}<p>{user.name}</p>{/each}',
      pattern: '{#each users as { user }}<p>{user}</p>{/each}',
      // biome-ignore lint/suspicious/noThenProperty: a `then` here names a template, not a thenable
      then: '{#await load()}w{:then user}{user}{:catch user}{user}{/await}',
      const: '{#if users}{@const user = users[0]}{user}{/if}',
      snippet: '{#snippet row(user)}{user.name}{/snippet}{@render row(users[0])}',
      parameter: '<p>{users.map((user) => user.name).join()}</p>',
      key: '<p title={JSON.stringify({ user: 1 })}>a</p>',
    }
    for (const [name, markup] of Object.entries(own)) {
      const { analysis } = await build(`const user = await fetch('/u')\nlet users = []\nfunction load() {}`,
        `${markup}<mesa:boundary>${FAILED}{user}</mesa:boundary>`)
      expect(analysis.errors, name).toEqual([])
    }
  })

  it('still counts a read beside one', async () => {
    const reads = ['{#each user as u}{u}{/each}', '{#each users as u}{user.name}{/each}', '{#each users as user}{user}{:else}{user}{/each}',
      '{#each users as { a = user }}{a}{/each}', '{#if a}x{:else if user}y{/if}', '<p title={JSON.stringify({ user })}>a</p>', '{users.map((u) => user)}',
      '{#if a}{@const x = user}{x}{/if}', '<p {...user}>a</p>']
    for (const markup of reads) {
      const errors = await errorsOf(`const user = await fetch('/u')\nlet users = [], a = 0`, markup)
      expect(errors.some((e) => /ASYNC_OUTSIDE_LOADING_BOUNDARY/.test(e)), markup).toBe(true)
    }
  })

  it('refuses a read in the boundary\'s own pending or failed snippet', async () => {
    for (const snippet of ['pending()', 'failed(e)']) {
      const errors = await errorsOf(`const user = await fetch('/u')`,
        `<mesa:boundary>{user.name}${snippet === 'pending()' ? FAILED : ''}{#snippet ${snippet}}{user.name}{/snippet}</mesa:boundary>`)
      expect(errors.join(), snippet).toContain(`'pending' or 'failed' snippet reads 'user'`)
    }
    const top = `{#snippet pending()}{user.name}{/snippet}<mesa:boundary>${FAILED}{user.name}</mesa:boundary>`
    expect((await errorsOf(`const user = await fetch('/u')`, top)).join()).toContain(`snippet reads 'user'`)
  })

  it('allows it where an outer boundary holds the value, or the wait is read', async () => {
    const inner = `<mesa:boundary>${FAILED}{#snippet pending()}{user.name}{/snippet}{user}</mesa:boundary>`
    expect(await errorsOf(`const user = await fetch('/u')`, `<mesa:boundary>${FAILED}<p>${inner}</p></mesa:boundary>`)).toEqual([])
    expect(await errorsOf(`const user = await fetch('/u')\nconst busy = $async.user.loading`, inner)).toEqual([])
  })
})
