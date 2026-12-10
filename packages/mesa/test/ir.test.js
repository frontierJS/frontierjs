/**
 * `lower(ctx)` — the IR a compile leaves on `ctx.ir`. Pins the tree for the
 * terminal contract's Counter fixture node for node, including the `loc`
 * strings; that a node with no lowering is NAMED rather than dropped; the
 * each-row accessor frame (`it` → `it()`, a destructured name → `$$pat1().a`,
 * the key with plain parameters); and a text with two bindings as one node.
 */
import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'

const quiet = { warning: () => {} }
const ir = async (source, filename) => (await compile(source, { ...quiet, filename })).ir

const stat = (value) => ({ kind: 'static', value })
const el = (tag, loc, children, extra = {}) => ({
  kind: 'element', tag, start: expect.any(Number), loc, attrs: [], handlers: [], directives: [], styles: [], classes: [], ref: null, attachments: [], binds: [], children, selfClosing: false, ...extra,
})
const text = (...parts) => ({ kind: 'text', start: expect.any(Number), live: expect.any(Boolean), parts, static: parts.every((p) => p.kind === 'static') })

const COUNTER = `<script>
  let count = 0
  let items = ['a', 'b']
  const inc = () => { count++; items = [...items, 'x' + count] }
</script>
<div class="box">
  <h1>Counter</h1>
  <p>Count: {count}</p>
  <button onclick={inc}>Add</button>
  {#if count > 2}
    <p>Many</p>
  {:else}
    <p>Few</p>
  {/if}
  <ul>
    {#each items as it, i (it)}
      <li>{i}: {it}</li>
    {/each}
  </ul>
</div>
`

describe('lower()', () => {
  it('lowers the Counter fixture to the contract tree', async () => {
    const tree = await ir(COUNTER, 'Counter.mesa')
    expect(tree).toEqual({
      kind: 'root',
      diagnostics: [],
      islands: false,
      children: [
        el('div', 'Counter.mesa:6:1', [
          el('h1', 'Counter.mesa:7:3', [text(stat('Counter'))]),
          el('p', 'Counter.mesa:8:3', [
            text(stat('Count: '), {
              kind: 'binding', to: 'text',
              expr: { raw: 'count', code: '$$runtime.get($$sig_count)', reads: ['count'], live: true },
            }),
          ]),
          el('button', 'Counter.mesa:9:3', [text(stat('Add'))], {
            handlers: [{
              event: 'click', modifiers: [], loc: 'Counter.mesa:9:11',
              expr: { raw: 'inc', code: 'inc', reads: [] },
            }],
          }),
          {
            kind: 'if',
            start: expect.any(Number),
            loc: 'Counter.mesa:10:3',
            branches: [{
              test: { raw: 'count > 2', code: '$$runtime.get($$sig_count) > 2', reads: ['count'], live: true },
              children: [text(stat('\n    ')), el('p', 'Counter.mesa:11:5', [text(stat('Many'))]), text(stat('\n  '))],
            }],
            else: [text(stat('\n    ')), el('p', 'Counter.mesa:13:5', [text(stat('Few'))]), text(stat('\n  '))],
          },
          el('ul', 'Counter.mesa:15:3', [{
            kind: 'each',
            start: expect.any(Number),
            loc: 'Counter.mesa:16:5',
            items: { raw: 'items', code: '$$runtime.get($$sig_items)', reads: ['items'], live: true },
            item: { name: 'it' },
            index: 'i',
            key: { raw: 'it', code: 'it', reads: [] },
            lifts: [],
            children: [
              text(stat('\n      ')),
              el('li', 'Counter.mesa:17:7', [
                text(
                  { kind: 'binding', to: 'text', expr: { raw: 'i', code: 'i()', reads: ['i'], live: true } },
                  stat(': '),
                  { kind: 'binding', to: 'text', expr: { raw: 'it', code: 'it()', reads: ['it'], live: true } },
                ),
              ]),
              text(stat('\n    ')),
            ],
            else: null,
          }]),
        ], { attrs: [{ name: 'class', value: 'box', at: 130 }] }),
      ],
    })
  })

  it('lowers {#await} and names a dynamic <component> as unlowered, with its position', async () => {
    const tree = await ir(`<script>
  import Foo from './Foo.mesa'
  let p = Promise.resolve(1)
</script>
{#await p}
  <p>wait</p>
{:then v}
  <p>{v}</p>
{/await}
<component this={Foo} />
`, 'U.mesa')
    expect(tree.children).toEqual([
      expect.objectContaining({
        kind: 'await', loc: 'U.mesa:5:1', value: expect.objectContaining({ raw: 'p' }),
        pending: expect.arrayContaining([expect.objectContaining({ kind: 'element', tag: 'p' })]),
        // biome-ignore lint/suspicious/noThenProperty: a `then` here is a field of the IR node, not a thenable
        then: { param: 'v', children: expect.arrayContaining([expect.objectContaining({ kind: 'element', tag: 'p' })]) },
        catch: null,
      }),
      { kind: 'unlowered', what: 'component', loc: 'U.mesa:10:1', node: expect.objectContaining({ name: 'component' }) },
    ])
  })

  it('lowers <mesa:window> to a global node carrying its handlers, modifiers applied', async () => {
    const tree = await ir(`<script>
  let n = 0
</script>
<mesa:window onkeydown|preventDefault={() => n++} />
`, 'W.mesa')
    const [global] = tree.children.filter((c) => c.kind !== 'text')
    expect(global).toMatchObject({ kind: 'global', target: 'window', loc: 'W.mesa:4:1', directives: [] })
    expect(global.handlers).toHaveLength(1)
    expect(global.handlers[0]).toMatchObject({ event: 'keydown', modifiers: [{ name: 'preventDefault' }] })
    expect(global.handlers[0].expr.code).toMatch(/preventDefault\(\)/)
  })

  it('lowers <mesa:portal> to a portal node holding its children and reading `to`', async () => {
    const tree = await ir(`<script>
  let host = null
</script>
<mesa:portal to={host}><p>in</p></mesa:portal>
<mesa:portal><p>body</p></mesa:portal>
`, 'P.mesa')
    const [aimed, bare] = tree.children.filter((c) => c.kind === 'portal')
    expect(aimed).toMatchObject({ kind: 'portal', loc: 'P.mesa:4:1', to: { raw: 'host' } })
    expect(aimed.children.map((c) => c.tag)).toEqual(['p'])
    expect(bare.to).toBe(null)
  })

  it('lowers <mesa:boundary> with the awaits its body reads and the snippet each branch calls', async () => {
    const tree = await ir(`<script>
  const a = await Promise.resolve(1)
  const b = await Promise.resolve(2)
</script>
<mesa:boundary>
  {#snippet pending()}<p>wait</p>{/snippet}
  <p>{a}</p>
</mesa:boundary>
<mesa:boundary><i>{b}</i></mesa:boundary>
<mesa:boundary><i>none</i></mesa:boundary>
{#snippet failed(error, reset)}<em>{error.message}</em>{/snippet}
`, 'B.mesa')
    const [one, two, three] = tree.children.filter((c) => c.kind === 'boundary')
    expect(one).toMatchObject({ kind: 'boundary', loc: 'B.mesa:5:1', states: ['$$async_a'], pending: '$$snippet_pending', failed: '$$snippet_failed' })
    expect(one.children.map((c) => c.kind)).toContain('snippet')
    expect(two).toMatchObject({ states: ['$$async_b'], pending: null, failed: '$$snippet_failed' })
    expect(three).toMatchObject({ states: [], pending: null, failed: '$$snippet_failed' })
    expect(three.children.map((c) => c.tag)).toEqual(['i'])
  })

  it('lowers <mesa:head> to its markup and the raw text of each <style> child', async () => {
    const tree = await ir(`<mesa:head><title>T</title><style>b { color: red }</style></mesa:head>\n`, 'H.mesa')
    const [head] = tree.children.filter((c) => c.kind === 'head')
    expect(head).toMatchObject({ kind: 'head', loc: 'H.mesa:1:1', styles: ['b { color: red }'] })
    expect(head.children.map((c) => c.tag)).toEqual(['title'])
  })

  it('lowers {@html} to an html node reading its expression', async () => {
    const tree = await ir(`<script>
  let markup = '<b>x</b>'
</script>
<pre>{@html markup}</pre>
`, 'H.mesa')
    const [pre] = tree.children.filter((c) => c.kind === 'element')
    expect(pre.children).toEqual([
      { kind: 'html', start: 50, loc: 'H.mesa:4:6', value: expect.objectContaining({ raw: 'markup' }) },
    ])
    expect(pre.children[0].value.code).not.toBe('markup')
  })

  it('lowers a component call: props, binds, refusals, slots as snippets', async () => {
    const tree = await ir(`<script>
  import Card from './Card.mesa'
  let n = 0
</script>
<Card title="A" count={n} flag class="x" label="n is {n}" onpick={() => n++} bind:open={n} onclose|once={() => {}} client:load>
  <!-- not content -->
  <p>{n}</p>
  <b slot="actions">go</b>
  {#if n}<i slot="aside">a</i>{/if}
  {#snippet row(r)}<p>{r}</p>{/snippet}
</Card>
<slot name="tail"><p>none</p></slot>
`, 'C.mesa')
    const [card, slot] = tree.children.filter((c) => c.kind !== 'text')
    expect(card).toMatchObject({ kind: 'component', name: 'Card', call: 'Card', loc: 'C.mesa:5:1' })
    expect(card.props.map((p) => [p.name, typeof p.value === 'object' ? p.value.expr.code : p.value])).toEqual([
      ['title', 'A'],
      ['count', '$$runtime.get($$sig_n)'],
      ['flag', true],
      ['$class', 'x'],
      ['label', '`n is ${$$runtime.get($$sig_n)}`'],
      ['onpick', '() => $$runtime.postUpdate($$sig_n, $$set_n, +1)'],
      ['open', '$$runtime.get($$sig_n)'],
    ])
    // bind: is the prop down plus the setter the child's changes come back through.
    expect(card.binds).toEqual([{ name: 'open', setter: '$$set_n' }])
    expect(card.ref).toBe(null)
    // Refused for every target by componentAttributes: reported, never passed.
    expect(tree.diagnostics).toEqual([expect.stringMatching(/^<Card onclose\|once> -- 'once' is an addEventListener option.* — C\.mesa:5:1$/)])
    // Every slot is a snippet with no arguments by now, the default one
    // `children` (`FJS-D668`): one projection for every target.
    expect(card.snippets.map((s) => [s.name, s.params])).toEqual([['row', ['r']], ['actions', []], ['aside', []], ['children', []]])
    const [, actions, aside, children] = card.snippets
    expect(children.children.map((c) => c.kind === 'element' ? c.tag : c.kind)).toEqual(['comment', 'p'])
    expect(actions.children[0]).toMatchObject({ kind: 'element', tag: 'b', attrs: [] })
    expect(aside.children[0]).toMatchObject({ kind: 'if' })
    expect(aside.children[0].branches[0].children[0]).toMatchObject({ tag: 'i', attrs: [] })
    expect(card.snippets[0]).toMatchObject({ kind: 'snippet', name: 'row', varName: null })
    // A <slot> with a fallback is the if a caller's snippet decides.
    expect(slot).toMatchObject({ kind: 'if', else: [expect.objectContaining({ tag: 'p' })] })
    expect(slot.branches[0].children[0]).toMatchObject({ kind: 'render' })
  })

  it('lowers a destructuring each with an index under the row frame', async () => {
    const tree = await ir(`<script>
  let rows = [[1, 2]]
</script>
<ul>
  {#each rows as [a, b], i (a)}
    <li>{a}{i}</li>
  {/each}
</ul>
`, 'E.mesa')
    expect(tree.children).toEqual([
      el('ul', 'E.mesa:4:1', [{
        kind: 'each',
        start: expect.any(Number),
        loc: 'E.mesa:5:3',
        items: { raw: 'rows', code: '$$runtime.get($$sig_rows)', reads: ['rows'], live: true },
        item: { pattern: '[a, b]', names: ['a', 'b'], fn: '$$pat1' },
        index: 'i',
        key: { raw: 'a', code: 'a', reads: [] },
        lifts: [],
        children: [
          text(stat('\n    ')),
          el('li', 'E.mesa:6:5', [
            text(
              { kind: 'binding', to: 'text', expr: { raw: 'a', code: '$$pat1().a', reads: ['a'], live: true } },
              { kind: 'binding', to: 'text', expr: { raw: 'i', code: 'i()', reads: ['i'], live: true } },
            ),
          ]),
          text(stat('\n  ')),
        ],
        else: null,
      }]),
    ])
  })

  it('keeps a text with two bindings as one node of four parts', async () => {
    const tree = await ir(`<script>
  let a = 1, b = 2
</script>
<p>{a} and {b}!</p>
`, 'T.mesa')
    expect(tree.children).toEqual([
      el('p', 'T.mesa:4:1', [
        text(
          { kind: 'binding', to: 'text', expr: { raw: 'a', code: '$$runtime.get($$sig_a)', reads: ['a'], live: true } },
          stat(' and '),
          { kind: 'binding', to: 'text', expr: { raw: 'b', code: '$$runtime.get($$sig_b)', reads: ['b'], live: true } },
          stat('!'),
        ),
      ]),
    ])
  })

  it('lowers style: in its three spellings, apart from the attributes', async () => {
    const tree = await ir(`<script>
  let fontSize = 2, w = 3
</script>
<p style:font-size style:gap={w} style:width="{w}ch" class="x">t</p>
`, 'S.mesa')
    const p = tree.children[0]
    expect(p.attrs).toEqual([{ name: 'class', value: 'x', at: 98 }])
    expect(p.directives).toEqual([])
    expect(p.styles).toEqual([
      { prop: 'font-size', loc: 'S.mesa:4:4', at: 48, expr: { raw: 'fontSize', code: '$$runtime.get($$sig_fontSize)', reads: ['fontSize'], live: true } },
      { prop: 'gap', loc: 'S.mesa:4:20', at: 64, expr: { raw: 'w', code: '$$runtime.get($$sig_w)', reads: ['w'], live: true } },
      { prop: 'width', loc: 'S.mesa:4:34', at: 78, expr: { raw: '{w}ch', code: '`${$$runtime.get($$sig_w)}ch`', reads: ['w'], live: true } },
    ])
  })

  it('lowers class: bare and as an expression, apart from the directives', async () => {
    const tree = await ir(`<script>
  let on = true, n = 1
</script>
<p class:on class:wide={n > 1} class="x">t</p>
`, 'C.mesa')
    const p = tree.children[0]
    expect(p.attrs).toEqual([{ name: 'class', value: 'x', at: 73 }])
    expect(p.directives).toEqual([])
    expect(p.classes).toEqual([
      { name: 'on', loc: 'C.mesa:4:4', at: 45, expr: { raw: 'on', code: '$$runtime.get($$sig_on)', reads: ['on'], live: true } },
      { name: 'wide', loc: 'C.mesa:4:13', at: 54, expr: { raw: 'n > 1', code: '$$runtime.get($$sig_n) > 1', reads: ['n'], live: true } },
    ])
  })

  it('leaves the DOM compile where it found it', async () => {
    // Lowering enters the each frame and bumps the same counters the DOM
    // builder numbers `$$pat1` by; the DOM output must still start at 1.
    const ctx = await compile(`<script>
  let rows = [[1, 2]]
</script>
{#each rows as [a, b]}<i>{a}</i>{/each}
`, quiet)
    expect(ctx.result).toContain('const $$pat1 = () => {')
    expect(ctx.result).not.toContain('$$pat2')
  })

  it('closes a {@const} with its block, before the DOM builder reads the same names', async () => {
    const ctx = await compile(`<script>
  let n = 1
  const x = 'outer'
</script>
<p>{x}</p>
{#if n}{@const x = n * 2}<b>{x}</b>{/if}
`, quiet)
    const branch = ctx.ir.children.find((c) => c.kind === 'if').branches[0].children
    expect(branch[0]).toEqual({
      kind: 'const',
      loc: '<mesa>:6:8',
      names: ['x'],
      value: { raw: 'n * 2', code: '$$runtime.get($$sig_n) * 2', reads: ['n'] },
      lines: ['const $$_const_x = $$runtime.createMemo(() => ($$runtime.get($$sig_n) * 2));', 'const x = $$_const_x();'],
    })
    expect(branch[1].children[0].parts[0].expr.code).toBe('$$_const_x()')
    // The <p> before the block is built after lower() ran over the whole tree.
    expect(ctx.result.match(/\$\$_const_x\(\)/g)).toHaveLength(2)
  })

  it('carries a row comparison lifted out of the row', async () => {
    const tree = await ir(`<script>
  let rows = [{ id: 1 }]
  let sel = 1
</script>
{#each rows as r}<i>{r.id === sel}</i>{/each}
`, 'L.mesa')
    expect(tree.children[0].lifts).toEqual([['$$runtime.get($$sig_sel)', '$$sel1']])
  })
})
