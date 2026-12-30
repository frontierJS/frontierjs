/**
 * Where an expression ends, which binding a name is, and what a write becomes.
 *
 * Each row is ordinary markup that was refused, compiled to JavaScript that does
 * not parse, or wrote the wrong variable with nothing said (FJS-5107).
 */
import { describe, it, expect, afterEach } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import * as acorn from 'acorn'
import { compileSource, locFileOf } from '../src/compiler.js'
import { mount, flushSync } from '../src/runtime.js'

const DIR = process.cwd()
let n = 0
afterEach(() => { document.body.innerHTML = '' })

const sfc = (script, markup) => `<script>\n${script}\n</script>\n${markup}`

async function compiled(source, options) {
  const ctx = await compileSource(source, { filename: '/x/T.mesa', css: false, ...options })
  expect(ctx.analysis.errors).toEqual([])
  acorn.parse(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
  return ctx.result
}

async function refusal(source) {
  try {
    const ctx = await compileSource(source, { filename: '/x/T.mesa', css: false, warning() {} })
    return ctx.analysis.errors.map((e) => e.message ?? e).join('\n')
  } catch (e) { return e.message }
}

async function show(source, options) {
  const code = await compiled(source, options)
  const file = path.join(DIR, `_scanscope_${process.pid}_${n++}.mjs`)
  writeFileSync(file, code.replace(/'@frontierjs\/mesa\/runtime'/g, `'${path.join(DIR, 'src/runtime.js')}'`))
  const host = document.createElement('div')
  document.body.append(host)
  const anchor = host.appendChild(document.createElement('span'))
  try { mount(anchor, (await import('file://' + file)).default, { props: {} }) } finally { unlinkSync(file) }
  flushSync()
  return {
    q: (sel) => host.querySelector(sel),
    text: (sel) => host.querySelector(sel).textContent,
    click(sel = 'button') { host.querySelector(sel).click(); flushSync() },
  }
}

const shows = (rows) => it.each(rows)('%s', async (_, source, want) => {
  expect((await show(source)).text('p')).toBe(want)
})

describe('where {…} ends', () => {
  shows([
    ['a quote inside a nested template', sfc('let s=true', "<p>{`a ${s ? `it's` : ''}`}</p>"), "a it's"],
    ['a brace inside a nested template', sfc('let s=true', "<p>{`${s ? `}` : ''}`}</p>"), '}'],
    ['a quote inside a regex', sfc(`let s='a"b'`, `<p>{s.replace(/"/g, '')}</p>`), 'ab'],
    ['a brace inside a regex', sfc("let s='a}b'", "<p>{s.replace(/}/g, '')}</p>"), 'ab'],
    ['a slash inside a regex class', sfc("let s='a/b'", "<p>{s.replace(/[/}]/g, '')}</p>"), 'ab'],
    ['an apostrophe in a block comment', sfc("let s='q'", "<p>{/* don't */ s}</p>"), 'q'],
    ['two divisions are not a regex', sfc('let a=8, b=2', "<p>{a / b / b}{'}'}</p>"), '2}'],
  ])

  it('reads past an apostrophe in a line comment inside a handler', async () => {
    const c = await show(sfc("let s='q'", "<button onclick={() => {\n // don't }\n s = 'a' }}>{s}</button>"))
    c.click()
    expect(c.text('button')).toBe('a')
  })

  it.each([
    ['if', '{#if\n true}<p>1</p>{/if}'],
    ['else if', '{#if false}{:else if\n true}<p>1</p>{/if}'],
    ['each', '{#each\n [1] as x}<p>{x}</p>{/each}'],
    ['each, by a tab', '{#each\t[1] as x}<p>{x}</p>{/each}'],
    ['key', '{#key\n 1}<p>1</p>{/key}'],
    ['const', '{#if true}{@const\nd = 1}<p>{d}</p>{/if}'],
    ['render', '{#snippet s()}1{/snippet}<p>{@render\ns()}</p>'],
    ['html', "<p>{@html\n'1'}</p>"],
  ])('{#%s} may be followed by a line break', async (_, source) => {
    expect((await show(source)).text('p')).toBe('1')
  })

  it('splits {@render} arguments after a string that ends in a backslash', async () => {
    const c = await show("{#snippet r(a,b)}<p>{a}|{b}</p>{/snippet}{@render r('\\\\', 'z')}")
    expect(c.text('p')).toBe('\\|z')
  })
})

describe('attributes', () => {
  it.each([['a trailing backslash', 'C:\\dir\\'], ['two', 'a\\\\'], ['<>', 'a<>b']])(
    'a static value keeps %s', async (_, value) => {
      const c = await show(`<p title="${value}">x</p><i title="b">z</i>`)
      expect(c.q('p').getAttribute('title')).toBe(value)
      expect(c.q('i').getAttribute('title')).toBe('b')
    })

  it.each([['{ title }', 'let title="q"'], ['{ ...s }', 'let s={title:"q"}'], ['{\n  ...s\n}', 'let s={title:"q"}']])(
    '%s may have white space inside its braces', async (attr, script) => {
      expect((await show(sfc(script, `<p ${attr}>x</p>`))).q('p').getAttribute('title')).toBe('q')
    })

  it.each(['lang', 'type'])('<script %s> with no value is JavaScript', async (attr) => {
    expect((await show(`<script ${attr}>let a=1</script><p>{a}</p>`)).text('p')).toBe('1')
  })
})

describe('a write', () => {
  shows([
    ['takes the last value of a comma expression', sfc('let a=1, b=2\nfunction f(){ a = (b, 5) }\nf()', '<p>{a}-{b}</p>'), '5-2'],
    ['destructures the last value of one', sfc('let a=1, b=2, x=8\nfunction f(){ [a,b] = (x, [3,4]) }\nf()', '<p>{a}-{b}</p>'), '3-4'],
    ['destructures a local that shares a name with state', sfc('let a=1, b=2, pair=[1,2]\nfunction f(){ const pair=[3,4]; [a,b]=pair }\nf()', '<p>{a}{b}{pair[0]}</p>'), '341'],
    ['reads a default in a catch pattern', sfc("let fb='x', m=''\nfunction f(){ try{throw {}}catch({message=fb}){ m = message } }\nf()", '<p>{m}{fb}</p>'), 'xx'],
  ])

  it.each([
    ['a comma expression in a handler', 'let a=1, b=2', 'a = (b, 7)', '{a}', '7'],
    ['a for-of target', 'let a=1; let xs=[6,7]', 'for (a of xs) {}', '{a}', '7'],
    ['a for-of target the body reads', 'let a=1, t=0; let xs=[6,7]', 'for (a of xs) t += a', '{t}', '13'],
    ['a for-of pattern', 'let a=1, b=1; let xs=[[6,7]]', 'for ([a, b] of xs) {}', '{a}{b}', '67'],
    ['a for-in target', "let a=''; let o={k:1}", 'for (a in o) {}', '{a}', 'k'],
  ])('%s', async (_, script, body, read, want) => {
    const c = await show(sfc(script, `<button onclick={() => { ${body} }}>${read}</button>`))
    c.click()
    expect(c.text('button')).toBe(want)
  })

  it('awaits and yields inside a destructuring default', async () => {
    await compiled(sfc('let a=1\nasync function f(g){ [a = await g()] = [] }\nfunction* h(){ [a = yield 1] = [] }', '<p>{a}</p><button onclick={() => { f(() => 2); h() }}>x</button>'))
  })

  it('constructs a class held in state', async () => {
    const c = await show(sfc('class K { constructor(v){ this.v=v } }\nlet M=K, api={K}, m\nfunction f(){ m = [new M(1), new api.K(2)] }\nf()', '<p>{m[0].v}{m[1].v}</p><button onclick={() => { M = K; api = {K} }}>x</button>'))
    expect(c.text('p')).toBe('12')
  })

  it('reaches a let from a {@render} argument', async () => {
    const c = await show(sfc('let r=0', '{#snippet z(f)}<button onclick={f}>x</button>{/snippet}{@render z(() => { r++ })}<p>{r}</p>'))
    c.click()
    expect(c.text('p')).toBe('1')
  })

  it('to an {#each} index named like a let is refused, not sent to the let', async () => {
    const why = await refusal(sfc('let i=0; let xs=[5]', '<u>{i}</u>{#each xs as x, i}<button onclick={() => { i++ }}>{i}</button>{/each}'))
    expect(why).toMatch(/'i' .*cannot be assigned/s)
  })
})

describe('a local is not the top-level name', () => {
  shows([
    ['a rest binding', sfc('let rest=1\nfunction f(p){ const {a,...rest}=p; return rest }', '<p>{rest}{f({a:1,z:2}).z}</p>'), '12'],
    ['a const inside a callback, for the cycle check', sfc('let items=[1]\nconst total = items.reduce((s,i)=>{ const tax = i*2; return s+tax },0)\nconst tax = total*10', '<p>{total}-{tax}</p>'), '2-20'],
    ['a callback parameter, for the order check', sfc('let items=[{n:1}]\n$: t = items.map(row => row.n)\nconst row = 5', '<p>{t}-{row}</p>'), '1-5'],
    ['a snippet parameter, for {@render}', '{#snippet cell()}A{/snippet}{#snippet other()}B{/snippet}{#snippet wrap(cell)}<p>{@render cell()}</p>{/snippet}{@render wrap(other)}', 'B'],
    ['an {#each} item, for {@render}', '{#snippet cell()}A{/snippet}{#snippet other()}B{/snippet}{#each [other] as cell}<p>{@render cell()}</p>{/each}', 'B'],
  ])

  it('and a plain const holding a snippet can be rendered', async () => {
    const c = await show(sfc('const pick = (anchor) => anchor.before("made")', '<p>{@render pick()}</p>'))
    expect(c.text('p')).toBe('made')
  })
})

describe('an object literal holding import.meta', () => {
  it('still reads the state beside it', async () => {
    const js = await compiled(sfc('let count=3; const cfg = { mode: import.meta.url, count }', '<p>{cfg.count}{JSON.stringify({ a: import.meta.url, n: count })}</p><button onclick={() => count++}>x</button>'))
    expect(js).not.toMatch(/n: count\b/)
  })
})

describe('destructuring', () => {
  shows([
    ['a quoted key', sfc("let o={'a-b':10}\nconst {'a-b':x}=o", '<p>{x}</p>'), '10'],
    ['a numeric key', sfc('let o={0:1}\nconst {0:x}=o', '<p>{x}</p>'), '1'],
    ['a nested pattern with a default', sfc('let o={}\nconst {a:{b}={b:5}}=o', '<p>{b}</p>'), '5'],
    ['the same in an array', sfc('let o=[]\nconst [{b}={b:5}]=o', '<p>{b}</p>'), '5'],
    ['{@const} names that join to another name', sfc('let n={a:1,b:2}', '{#if true}{@const { a, b } = n}{@const a_b = n.a + 5}<p>{a}{b}{a_b}</p>{/if}'), '126'],
  ])

  it('two watched paths that differ by a dot and an underscore', async () => {
    const c = await show(sfc('let form={ user_id: 1, user: { id: 2 } }\nlet n=""\n$: form.user_id, () => { n += "a" }\n$: form.user.id, () => { n += "b" }',
      '<p>{n}</p><button onclick={() => { form.user.id = 9 }}>x</button>'))
    c.click()
    expect(c.text('p')).toBe('b')
  })

  it.each(['let', 'const'])('of an exported %s is refused by name', async (kind) => {
    expect(await refusal(sfc(`export ${kind} {a, b} = {a:1, b:2}`, '<p>{a}</p>'))).toMatch(new RegExp(`Write 'export ${kind} a', 'export ${kind} b'`))
  })
})

describe('names the component itself uses', () => {
  it('Map.mesa does not hide Map', async () => {
    const c = await show(sfc("const m = new Map([[1,'a']])", '<p>{m.get(1)}</p>'), { filename: '/x/Map.mesa' })
    expect(c.text('p')).toBe('a')
  })

  it.each([
    ['Image.mesa', 'let a=1', 'function Image('],
    ['Image.mesa', 'let a=new Image()', 'function Image_Component('],
  ])('%s with %s emits %s', async (file, script, want) => {
    expect(await compiled(sfc(script, '<p>{a}</p>'), { filename: '/x/' + file })).toContain(want)
  })

  it('a sibling folder that shares the root’s prefix is outside it', () => {
    expect(locFileOf({ filename: '/r/app-ui/C.mesa', locRoot: '/r/app' })).toBe('/r/app-ui/C.mesa')
    expect(locFileOf({ filename: '/r/app/src/C.mesa', locRoot: '/r/app/' })).toBe('src/C.mesa')
  })
})

describe('events that do not bubble', () => {
  it.each([['video', 'play'], ['video', 'ended'], ['x-y', 'my-event'], ['x-y', 'fjs:pick']])('<%s> on%s', async (tag, event) => {
    const c = await show(sfc('let hit=0', `<${tag} on${event}={() => hit++}></${tag}><p>{hit}</p>`))
    c.q(tag).dispatchEvent(new Event(event))
    flushSync()
    expect(c.text('p')).toBe('1')
  })
})

describe('what the template reads', () => {
  const AWAITED = "const user = await fetch('/u')"
  const FAILED = '{#snippet failed(e)}x{/snippet}'

  it.each([
    ['a spread', '<p {...user}>x</p>'],
    ['class:user', '<p class:user>x</p>'],
    ['a spread inside an array', '{#each [...user] as u}<p>{u}</p>{/each}'],
  ])('%s of an awaited const outside a boundary is refused', async (_, markup) => {
    expect(await refusal(sfc(AWAITED, markup))).toContain('UNHANDLED_FAILURE')
  })

  it.each([
    ['a word in a template string', 'user', '<p title={`Edit user ${n}`}>x</p>'],
    ['the block word {@html}', 'html', "{@html '<b>1</b>'}"],
  ])('%s is not a read', async (_, name, markup) => {
    await compiled(sfc(`const ${name} = await Promise.resolve({v:1}); let n = 1`, `${markup}<mesa:boundary>{${name}.v}${FAILED}</mesa:boundary><button onclick={() => n++}>x</button>`))
  })

  it.each([
    ['a spread', '<p {...user}>body</p>'],
    ['class:user', '<p class:user>body</p>'],
    ['a modifier argument', '<button onclick|debounce({user})={() => 1}>body</button>'],
  ])('a boundary waits on %s', async (_, markup) => {
    const watching = async (m) => (await compiled(sfc(AWAITED, `<mesa:boundary>${FAILED}${m}</mesa:boundary>`))).match(/boundaryBlock\([\s\S]*?\[([^\]]*)\]/)?.[1]
    expect(await watching(markup)).toBe(await watching('<p>{user}</p>'))
  })

  it.each([
    ['a comment naming a <style> tag', ''],
    ['a component whose name starts with Style', '<StyledBox />'],
  ])('%s does not hide the markup after it', async (_, extra) => {
    const js = await compiled(`<script>import StyledBox from './S.mesa'\nexport let a=1</script>${extra || '<!-- before the <style> block -->'}<p {...$attributes}>{a}</p><style>p{color:red}</style>`)
    expect(js).toMatch(/(?:const|let) \$attributes\b/)
  })
})

describe('refused rather than thrown at mount', () => {
  it.each([
    ['{...$user} is Svelte’s store', sfc('let user={id:1}', '<p {...$user}>x</p>'), /store subscription/],
    ['$.mounted inside a function', sfc('function f(){ const ready = $.mounted(async()=>{}) }', '<p>x</p>'), /gates the template/],
    ['a destructured $context read', sfc('const {a}=$context.k', '<p>{a}</p>'), /only as a whole top-level statement/],
  ])('%s', async (_, source, want) => { expect(await refusal(source)).toMatch(want) })
})
