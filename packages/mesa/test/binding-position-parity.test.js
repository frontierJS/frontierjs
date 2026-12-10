/**
 * FJS-1070 — one expression, every binding position, one verdict.
 *
 * `const list = users.tethered()` is not promoted, and must not be: `FJS-D212`
 * keeps the initializer eager, and `EXTERNAL_REACTIVITY.md` is why a call to an
 * IMPORT is not a door reactivity comes through on its own. What the call hands
 * BACK is a different fact — it may hold getters over signals — and the four
 * places a template can read `list.sortKey` disagreed about it:
 *
 *   <Table sortKey={list.sortKey} />   live — a prop is pushed from an effect
 *   {#each list.rows() as r}           live — a thunk, re-invoked per pass
 *   <span data-s={list.sortKey}>       FROZEN
 *   {list.sortKey}                     FROZEN — emitted outside any effect
 *
 * A page over that controller is half live: the table moves and the sentence
 * beside it does not, which reads as a data bug and sends the reader to the
 * service. The downgrade that froze the last two guessed from emitted TEXT and
 * answered by the SHAPE of the read.
 *
 * Under the rule (`FJS-D2372`) the verdict follows what is WRITTEN, the same in
 * every position: a property read off the handle is tracked, so `list.sortKey`
 * moves; a call is a boundary whose body is not tracked, so `list.rows()` does
 * not, since `list` never changes and the live read is inside the method. Live
 * state on a handle is a property.
 *
 * The claim is asserted as a PROPERTY over the positions rather than as one
 * expectation each, so a position added to the language fails here if it wires
 * only some of them.
 *
 * Two negative controls carry it, and both are the narrowing rather than the
 * fix. A binding is reached THROUGH an opaque value or it is nothing: a bare
 * `{titleId}` over `const titleId = uniqueId()` names a const that cannot move,
 * and marking it put twelve kit components in a render block for nothing. And
 * the initializer's VALUE is what decides, not what appears inside it —
 * `const shown = (v) => JSON.stringify(v)` is a function this script wrote, and
 * a blanket walk marked it because its BODY holds a call.
 */

import { describe, it, expect } from 'vitest'
import { compile } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

function execCompiled(code, mock = {}) {
  const names = [], values = []
  for (const m of code.matchAll(/^import\s+\{([^}]+)\}\s+from\s+'[^']+';$/gm))
    m[1].split(',').forEach((spec) => {
      const [orig, alias] = spec.split(/\s+as\s+/)
      names.push((alias || orig).trim()); values.push(mock[orig.trim()])
    })
  code = code.replace(/^import\s+.+?from\s+'[^']+';$/gm, '').trim()
    .replace(/^export default\s+/m, 'const __component = ')
  return new Function('$$runtime', ...names, code + '\nreturn __component')(runtime, ...values)
}

async function mount(src, mock) {
  const ctx = await compile(src, { debug: false, css: false })
  if (ctx.analysis.errors.length) throw new Error(ctx.analysis.errors[0])
  const Component = execCompiled(ctx.result, mock)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const anchor = document.createComment('')
  container.appendChild(anchor)
  runtime.createRoot(() => { Component(anchor, {}, null); runtime.registerComponentAnchor(anchor) })
  runtime.flushSync()
  return container
}

// A controller of the shape a plain module hands back: getters over a memo, and
// a method. Nothing here is declared to the compiler — that is the point.
function controller() {
  const [read, write] = runtime.createSignal('-')
  const api = {
    get sortKey() { return read() },
    rows: () => [{ n: read() }],
    move: (v) => { write(v); runtime.flushSync() },
  }
  return api
}

describe('a value that came out of a call reads the same in every position (FJS-1070)', () => {
  // A property read off the handle: tracked.
  const READS = {
    'text':      '<p>{list.sortKey}</p>',
    'attribute': '<span data-s={list.sortKey}>x</span>',
  }
  // A method call on the handle: a boundary, and the handle never changes.
  const CALLS = {
    'each thunk':     '{#each list.rows() as r}<i>{r.n}</i>{/each}',
    'method in text': '<b>{list.rows()[0].n}</b>',
  }

  async function moved(markup) {
    const api = controller()
    const el = await mount(
      `<script>\n  import { users } from './r.js'\n  const list = users.tethered()\n</script>\n${markup}`,
      { users: { tethered: () => api } }
    )
    const shown = () => el.textContent + '|' + (el.querySelector('[data-s]')?.getAttribute('data-s') ?? '')
    const before = shown()
    api.move('total')
    return [before, shown()]
  }

  for (const [what, markup] of Object.entries(READS)) {
    it(`${what} moves when the controller does`, async () => {
      const [before, after] = await moved(markup)
      expect(before).not.toBe(after)
      expect(after).toContain('total')
    })
  }

  for (const [what, markup] of Object.entries(CALLS)) {
    it(`${what} does not re-run: the call's body is not tracked`, async () => {
      const [before, after] = await moved(markup)
      expect(after).toBe(before)
      expect(after).not.toContain('total')
    })
  }

  it('the destructured half is the same fact', async () => {
    const api = controller()
    const el = await mount(
      `<script>\n  import { users } from './r.js'\n  const { rows } = users.tethered()\n</script>\n<p>{rows()[0].n}</p>`,
      { users: { tethered: () => api } }
    )
    expect(el.textContent).toContain('-')
    api.move('total')
    expect(el.textContent).not.toContain('total')
  })
})

describe('what the narrowing leaves alone', () => {
  // A const bound to a call's result cannot itself move, so reading the NAME is
  // a one-time write. Twelve kit components are `const id = props.id ?? uniqueId()`.
  it('a bare read of the name stays a one-time write', async () => {
    const ctx = await compile(
      `<script>\n  import { uniqueId } from './u.js'\n  const titleId = uniqueId()\n</script>\n<h2 id={titleId}>t</h2>`,
      { debug: false, css: false }
    )
    const code = String(ctx.result)
    expect(code).toMatch(/set_attribute\([^,]+, 'id', titleId\)/)
    expect(code).not.toMatch(/render\(\(__prev\)[\s\S]*'id'/)
  })

  // The initializer's VALUE decides, not what appears inside it.
  it('a function this script wrote is not an opaque value', async () => {
    const ctx = await compile(
      `<script>\n  const shown = (v) => JSON.stringify(v)\n  const item = { a: 1 }\n</script>\n<p>{shown(item.a)}</p>`,
      { debug: false, css: false }
    )
    expect(ctx.analysis.opaqueValues).not.toContain('shown')
  })

  it('but the value a call handed back is one', async () => {
    const ctx = await compile(
      `<script>\n  import { users } from './r.js'\n  const { get: rows } = users.record(1)\n  const list = users.record(2).view\n  const plain = { a: 1 }\n</script>\n<p>{rows()}{list.x}{plain.a}</p>`,
      { debug: false, css: false }
    )
    expect(ctx.analysis.opaqueValues).toContain('rows')
    expect(ctx.analysis.opaqueValues).toContain('list')
    expect(ctx.analysis.opaqueValues).not.toContain('plain')
  })
})

// The template half of FJS-1439: the helper's spelling decided whether
// `{label('n')}` over `let n` ever moved (FJS-4637). Under the rule
// (`FJS-D2372`) a call is a boundary, so no spelling moves on a read the
// expression does not name, and every spelling agrees.
describe('a template call to a local function holds still however the function is spelled (FJS-4637)', () => {
  const SPELLINGS = {
    'declaration, no args':   ['function label() { return "n" + n }', 'label()'],
    'arrow const, with args': ['const label = (p) => p + n', "label('n')"],
    'declaration, with args': ['function label(p) { return p + n }', "label('n')"],
    'exported declaration':   ['export function label(p) { return p + n }', "label('n')"],
  }
  for (const [what, [decl, call]] of Object.entries(SPELLINGS)) {
    // happy-dom has no delegation root, so a prop push is the write.
    it(`${what}: text and attribute`, async () => {
      const el = await mount(
        `<script>\n  export let n = 0\n  ${decl}\n</script>\n<p data-l={${call}}>{${call}}</p>`
      )
      expect(el.querySelector('p').textContent).toBe('n0')
      const anchor = [...el.childNodes].find((c) => c.nodeType === 8)
      runtime.pushProps(anchor, { n: 5 })
      runtime.flushSync()
      expect(el.querySelector('p').textContent).toBe('n0')
      expect(el.querySelector('p').getAttribute('data-l')).toBe('n0')
    })
  }
})
