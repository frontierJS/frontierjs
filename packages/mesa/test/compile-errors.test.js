/**
 * compile-errors.test.js
 *
 * What an author is TOLD when a component does not compile.
 *
 * Three fail-opens met here (FJS-845, FJS-830, FJS-866). `analysis.errors` is
 * the only channel that fails a build, and until this the compiler reported it
 * before it was filled: parse-time errors were merged one line after the report
 * loop and every template-build error arrived long after it, so `config.warning`
 * saw a clean compile for a component the compiler had already refused.
 * `renderComponent` never read the list at all, so a prerender emitted the
 * broken markup and said nothing. And the most serious thing the compiler can
 * discover — this script does not parse — went to `warning` rather than to
 * `errors`, and traded the whole script for an empty program.
 *
 * Invariant 15: a clean compile is not proof of valid JS. Every case here is a
 * compile that reported success and emitted a module acorn refuses, or one that
 * emitted a component referencing names it had silently deleted.
 *
 * Run: npx vitest run compile-errors.test.js
 */

import { describe, it, expect } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { compile } from '../src/compiler.js'
import { renderComponent } from '../src/render-component.js'

/** Compile and collect both channels separately. */
async function cx(source, config = {}) {
  const warnings = []
  const ctx = await compile(source, {
    filename: 'Probe.mesa',
    warning: (w) => warnings.push(w.message ?? String(w)),
    ...config
  })
  return { ctx, warnings, errors: ctx.analysis?.errors ?? [] }
}

/** What the compile threw, as a string — '' when it did not. */
async function threw(source, config = {}) {
  try {
    await compile(source, { filename: 'Probe.mesa', warning: () => {}, ...config })
    return ''
  } catch (e) {
    return e.message
  }
}

// ─── FJS-845 · the report reaches the caller ─────────────────────────────────

describe('every collected error reaches the caller', () => {
  // Merged five lines AFTER the loop that reports it, so the callback was never
  // invoked and the Vite plugin re-reading the list was the entire safety net.
  it('reports a parse-time error, not only collects it', async () => {
    const { warnings, errors } = await cx('<b>{@attach foo}</b>')
    expect(errors.join('\n')).toMatch(/\{@attach\} is an element directive/)
    expect(warnings.join('\n')).toMatch(/\{@attach\} is an element directive/)
  })

  it('reports an unknown <mesa:*> element', async () => {
    const { warnings } = await cx('<mesa:frobnicate />')
    expect(warnings.join('\n')).toMatch(/<mesa:frobnicate> is not a Mesa element/)
  })

  // The template build runs long after the old report loop, so `bind:this` on a
  // non-`let`, `{@const}` with no assignment and `bind:group` on a non-variable
  // were collected into a list nobody read again.
  it('reports an error the template build finds', async () => {
    const { warnings } = await cx('<script>\nconst r = 1\n</script><b bind:this={r}></b>')
    expect(warnings.join('\n')).toMatch(/bind:this=\{r\} — 'r' must be a top-level let variable/)
  })

  it('reports {@const} with no assignment', async () => {
    const { warnings } = await cx('<script>\nlet xs = [1]\n</script>{#each xs as x}{@const y}{/each}')
    expect(warnings.join('\n')).toMatch(/\{@const\}: expected assignment form/)
  })
})

describe('renderComponent refuses a compile that collected errors', () => {
  // The prerender path read `ctx.result` and never `ctx.analysis.errors`, so a
  // component the compiler had refused was rendered and shipped.
  it('names the file and the error', async () => {
    let msg = ''
    try {
      await renderComponent('<b>{@attach foo}</b>', { filename: '/tmp/Attach.mesa' })
    } catch (e) { msg = e.message }
    expect(msg).toContain('/tmp/Attach.mesa')
    expect(msg).toMatch(/\{@attach\} is an element directive/)
  })

  it('still renders a clean component', async () => {
    const out = await renderComponent('<script>\nlet n = 1\n</script><b>{n}</b>', { filename: '/tmp/Ok.mesa' })
    expect(out.html).toContain('<b>1</b>')
  })

  // One throw for the whole tree. A prerender walks hundreds of components and
  // each error is independent, so failing at the first costs a rebuild per error.
  it('names every broken file in the tree, in one throw', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mesa-tree-'))
    await writeFile(path.join(dir, 'Child.mesa'), '<i>{@attach two}</i>\n')
    await writeFile(
      path.join(dir, 'Parent.mesa'),
      "<script>\nimport Child from './Child.mesa'\n</script><b>{@attach one}</b><Child />\n"
    )
    let msg = ''
    try {
      await renderComponent(null, { filename: path.join(dir, 'Parent.mesa') })
    } catch (e) { msg = e.message }
    expect(msg).toContain('Parent.mesa')
    expect(msg).toContain('Child.mesa')
    expect(msg).toContain('2 compile error(s) in 2 file(s)')
  })
})

// ─── FJS-830 · a script that is not JavaScript ───────────────────────────────

describe('a <script> the compiler cannot read', () => {
  // `lang` decided how the block was READ and nothing checked the answer: a
  // non-JS block was read as raw text, handed to acorn, and traded for an empty
  // program on the first type annotation — so the template was compiled against
  // a script declaring nothing and the browser threw ReferenceError at mount.
  it('refuses lang="ts" by name', async () => {
    const msg = await threw('<script lang="ts">let n: number = 0</script><b>{n}</b>')
    expect(msg).toContain('lang="ts"')
    expect(msg).toMatch(/Mesa compiles JavaScript only/)
  })

  it('refuses type="application/ld+json" by name', async () => {
    const msg = await threw('<script type="application/ld+json">{"a":1}</script><b>x</b>')
    expect(msg).toContain('application/ld+json')
  })

  it('points type="module" at the spelling that works', async () => {
    const msg = await threw('<script type="module">let n = 1</script><b>{n}</b>')
    expect(msg).toContain('<script module>')
  })

  it('accepts the JavaScript spellings', async () => {
    expect(await threw('<script type="text/javascript">let n = 1</script><b>{n}</b>')).toBe('')
    expect(await threw('<script>let n = 1</script><b>{n}</b>')).toBe('')
  })

  // acorn names a position and nothing else, in a file whose author has no
  // reason to think the compiler was reading JavaScript at that offset.
  it('names the block and the line in the .mesa when the script does not parse', async () => {
    const msg = await threw('<b>x</b>\n<script>\nlet n = 0\nlet = 5\n</script>')
    expect(msg).toContain('<script> does not parse')
    expect(msg).toContain('Probe.mesa:4:1')
    expect(msg).not.toContain('(4:0)')
  })
})

// ─── FJS-866 · export forms an instance script does not have ─────────────────

describe('an instance <script> may not export a default', () => {
  // Neither form carries a declaration, so the check that names `export class`
  // walked past both and the statement was emitted VERBATIM inside the
  // component function, where acorn refuses it at a line the author never wrote.
  it('refuses export default by name', async () => {
    const { errors } = await cx('<script>\nexport default 1\nlet n = 0\n</script><b>{n}</b>')
    expect(errors.join('\n')).toContain("'export default'")
    expect(errors.join('\n')).toMatch(/exports only props \(`export let`, `const`, `var`\)/)
  })

  it('refuses export * by name', async () => {
    const { errors } = await cx("<script>\nexport * from './x.js'\nlet n = 0\n</script><b>{n}</b>")
    expect(errors.join('\n')).toContain("'export *'")
  })

  it('still allows export let and export function', async () => {
    const { errors } = await cx(
      '<script>\nexport let qty = 1\nexport function bump() { qty++ }\n</script><b>{qty}</b>'
    )
    expect(errors).toEqual([])
  })

  // The emitted module already carries `export default function <Component>`,
  // so a second one is a duplicate acorn refuses.
  it('refuses export default in a <script module> too', async () => {
    const msg = await threw('<script module>export default 1</script><b>x</b>')
    expect(msg).toMatch(/<script module> cannot 'export default'/)
  })

  it('still allows a named module export', async () => {
    expect(await threw('<script module>export const subject = "hi"</script><b>x</b>')).toBe('')
  })
})

// ─── bind: on an immutable local ─────────────────────────────────────────────

// The setter is emitted as `name = $$v` whatever the target is, so a bare
// `const` or an import compiled clean and threw `TypeError: Assignment to
// constant variable` on the first keystroke. Invariant 15's blind spot: an
// assignment to a const is a RUNTIME error, so the output parses and every
// compiler test that only asserts parseability passes.
describe('bind: on a local binding that cannot hold a write', () => {
  // Every refusal is paired with the legitimate shape one character away, or a
  // guard that refused every bind: would satisfy the whole describe.
  it('refuses a derived const and names the writable derived form', async () => {
    const { errors } = await cx(
      "<script>\nlet name = ''\nconst greeting = name ? 'Hi ' + name : 'Hi'\n</script><input bind:value={greeting} />"
    )
    expect(errors.join('\n')).toMatch(/cannot two-way bind: `const greeting` is derived/)
    expect(errors.join('\n')).toMatch(/\$: greeting = \.\.\./)
  })

  it('refuses a static const and names let', async () => {
    const { errors } = await cx("<script>\nconst g = 'hi'\n</script><input bind:value={g} />")
    expect(errors.join('\n')).toMatch(/`const g` cannot be reassigned\. Declare it `let`/)
  })

  // `var` is Mesa's opt-out from reactivity (RULE 13), so this one does not
  // throw either: the write lands and no reader re-runs. What is missing is the
  // model->DOM half, so `bind:` here means half of what it means one line away,
  // selected by a keyword the template cannot see.
  it('refuses a top-level var', async () => {
    const { errors } = await cx("<script>\nvar g = 'hi'\n</script><input bind:value={g} />")
    expect(errors.join('\n')).toMatch(/`var g` is outside the reactive graph/)
  })

  // Write-without-re-render is a real thing to want, and `let` is not the
  // answer to it — so the refusal names the road instead of only the rule.
  it('names the write-only road rather than only `let`', async () => {
    const { errors } = await cx("<script>\nvar g = 'hi'\n</script><input bind:value={g} />")
    expect(errors.join('\n')).toMatch(/oninput=\{e => \{ g = e\.target\.value \}\}/)
  })

  // Advice that fails when taken is worse than none: the shape the message
  // hands the author is compiled here, not merely quoted.
  it('and that road compiles, with the var still untracked', async () => {
    const { ctx, errors, warnings } = await cx(
      "<script>\nvar g = 'hi'\n</script><input oninput={e => { g = e.target.value }} />"
    )
    expect(errors).toEqual([])
    expect(warnings).toEqual([])
    // untrack() is what keeps the write from re-rendering — the whole point of
    // reaching for `var`, so a `let` slipped in here would pass the two above.
    expect(String(ctx.result)).toMatch(/untrack/)
  })

  it('refuses an imported binding', async () => {
    const { errors } = await cx("<script>\nimport { g } from './x.js'\n</script><input bind:value={g} />")
    expect(errors.join('\n')).toMatch(/`g` is an imported binding/)
  })

  // This one does not throw — a function declaration is assignable — so the
  // control goes dead in silence, which is the worse of the two failures.
  it('refuses a function declaration', async () => {
    const { errors } = await cx('<script>\nfunction g() {}\n</script><input bind:value={g} />')
    expect(errors.join('\n')).toMatch(/`g` is a function, not reactive state/)
  })

  it('refuses bind:checked and bind:value alike', async () => {
    const { errors } = await cx(
      "<script>\nconst g = true\n</script><input type=\"checkbox\" bind:checked={g} />"
    )
    expect(errors.join('\n')).toMatch(/bind:checked=\{g\} — cannot two-way bind/)
  })

  it('still binds a let', async () => {
    const { errors } = await cx("<script>\nlet g = 'hi'\n</script><input bind:value={g} />")
    expect(errors).toEqual([])
  })

  // The `$:` assignment form exists precisely so a control can override a
  // derived default (VISION §4.5) — refusing it would delete the feature.
  it('still binds a $: writable derived', async () => {
    const { errors } = await cx('<script>\nlet n = 1\n$: g = n * 2\n</script><input bind:value={g} />')
    expect(errors).toEqual([])
  })

  // Only a bare identifier is graded: a write THROUGH a const object is how
  // every form bound to a draft record works.
  it('still binds a member of a const object', async () => {
    const { errors } = await cx(
      "<script>\nconst draft = { a: '' }\n</script><input bind:value={draft.a} />"
    )
    expect(errors).toEqual([])
  })

  it('still binds a computed index on a const object', async () => {
    const { errors } = await cx(
      "<script>\nconst draft = { a: '' }\nlet key = 'a'\n</script><input bind:value={draft[key]} />"
    )
    expect(errors).toEqual([])
  })
})

// ─── a `$:` assignment redeclared ────────────────────────────────────────────

// `$: name = expr` IS a declaration, and it is the only one JavaScript does not
// know about — acorn refuses `let x` twice at parse time, so this is the single
// duplicate binding that can reach the analyzer. Pass 1 walks `ast.body` in
// source order and only the `$:` side was guarded, so with the label FIRST the
// plain declaration overwrote the entry and the writable derived vanished with
// nothing said: a `bind:value` on it silently stopped being overridable.
describe('a name declared twice, once by $:', () => {
  it('refuses the declaration after the label', async () => {
    const { errors } = await cx(
      "<script>\nlet n = ''\n$: g = 'H' + n\nconst g = 'H' + n\n</script><p>{g}</p>"
    )
    expect(errors.join('\n')).toMatch(/'g' is already declared by '\$: g = \.\.\.'/)
  })

  it('refuses the label after the declaration', async () => {
    const { errors } = await cx(
      "<script>\nlet n = ''\nconst g = 'H' + n\n$: g = 'H' + n\n</script><p>{g}</p>"
    )
    expect(errors.join('\n')).toMatch(/'\$: g = \.\.\.' — 'g' is already declared/)
  })

  // `var` twice is legal JavaScript, so acorn lets it through — the label is
  // still a redeclaration.
  for (const kw of ['let', 'var', 'export let']) {
    it(`refuses \`${kw}\` after the label`, async () => {
      const { errors } = await cx(
        `<script>\nlet n = ''\n$: g = 'H' + n\n${kw} g = 'x'\n</script><p>{g}</p>`
      )
      expect(errors.join('\n')).toMatch(/'g' is already declared by/)
    })
  }

  // Destructuring reaches `vars` through a different writer, so the guard has
  // to sit on all four.
  it('refuses a destructured name that collides with the label', async () => {
    const { errors } = await cx(
      "<script>\nlet n = ''\n$: g = 'H' + n\nconst { g, h } = { g: 1, h: 2 }\n</script><p>{g}{h}</p>"
    )
    expect(errors.join('\n')).toMatch(/'g' is already declared by/)
  })

  it('refuses an array-destructured name that collides with the label', async () => {
    const { errors } = await cx(
      "<script>\nlet n = ''\n$: g = 'H' + n\nconst [g, h] = [1, 2]\n</script><p>{g}{h}</p>"
    )
    expect(errors.join('\n')).toMatch(/'g' is already declared by/)
  })

  it('leaves a label with no collision alone', async () => {
    const { errors } = await cx(
      "<script>\nlet n = ''\n$: g = 'H' + n\nconst { a, b } = { a: 1, b: 2 }\n</script><p>{g}{a}{b}</p>"
    )
    expect(errors).toEqual([])
  })
})

// ─── FJS-1109 · Svelte and React spellings refused by name ──────────────────

describe('a construct from another framework is refused by name', () => {
  it('refuses the one-line {#await p then v}', async () => {
    expect(await threw('<script>let p = Promise.resolve(1)</script>{#await p then v}<b>{v}</b>{/await}'))
      .toContain('one-line `then` form is not supported')
  })

  it('refuses JSX inside an expression', async () => {
    expect(await threw('<script>let ok = true</script>{ok && <b>x</b>}'))
      .toContain('JSX inside an expression is not supported')
    expect(await threw('<script>let ok = true</script>{ok ? <A/> : null}'))
      .toContain('JSX inside an expression')
  })

  it('leaves a comparison and a string holding a tag alone', async () => {
    expect(await threw('<script>let a = 1, b = 2</script><b>{a <b ? 1 : 2}</b>')).toBe('')
    expect(await threw("<script>let ok = true</script><b>{ok && '<b>'}</b>")).toBe('')
  })

  // An expression is emitted verbatim, so one that is not JavaScript compiled
  // clean and failed at import naming no file. The shape that found it: a
  // vendor's widget snippet with CSS in a data attribute (ksite's LeadForm.md).
  it('refuses an expression that is not JavaScript, in text and in an attribute', async () => {
    expect(await threw('<div data-styles="main { --x: 1; --y: 2;}"></div>'))
      .toContain('is not a JavaScript expression')
    expect(await threw('<p>{ --x: 1 }</p>')).toContain('is not a JavaScript expression')
    expect(await threw('<div data-x="{ a: 1 }"></div>')).toContain('is not a JavaScript expression')
  })

  // FJS-3659: a whole-brace value and every directive took the expression on trust.
  it('refuses an attribute or directive value that is not JavaScript', async () => {
    for (const src of [
      '<p class={a ==}></p>',
      '<button onclick={a ==}>x</button>',
      '<p class:on={a ==}></p>',
      '<input bind:value={a ==}>',
      '<p style:color={a ==}></p>',
      '<p use:foo={a ==}></p>',
      '<p {...a ==}></p>',
      '<p {@attach a ==}></p>'
    ]) expect(await threw(src), src).toContain('is not a JavaScript expression')
  })

  // FJS-3666: `{height}}` read as the shorthand attribute named `height}`.
  it('refuses a shorthand attribute that is not an identifier', async () => {
    for (const src of [
      '<script>let height = 1</script><div {height}}></div>',
      '<script>import Foo from "./Foo.mesa"\nlet height = 1</script><Foo {height}} />'
    ]) expect(await threw(src), src).toContain('is not a JavaScript expression')
  })

  // FJS-3661: a block head is emitted into the module like an attribute value.
  it('refuses a block head that is not JavaScript', async () => {
    for (const src of [
      '<script>let a = 1</script>{#if a ==}x{/if}',
      '<script>let a = 1</script>{#if a}x{:else if .kind}y{/if}',
      '<script>let a = 1</script>{#if a}x{:elif a ==}y{/if}',
      '<script>let a = [1]</script>{#each a as n n.id}{n}{/each}',
      '<script>let a = [1]</script>{#each a == as n}{n}{/each}',
      '<script>let a = [1]</script>{#each a as n (n.)}{n}{/each}',
      '<script>let a = 1</script>{#key a ==}x{/key}',
      '<script>let a = 1</script>{#await a ==}x{/await}',
      '<script>let a = {}</script>{@render a.?()}',
      '<script>let a = 1</script>{@html a ==}'
    ]) expect(await threw(src), src).toContain('is not JavaScript')
  })

  it('leaves well-formed block heads alone', async () => {
    for (const src of [
      '<script>let a = [1]</script>{#each a as n, i (n.id)}{n}{/each}',
      '<script>let a = [[1]]</script>{#each a as [x], i}{x}{/each}',
      '<script>let a = [{ k: 1 }]</script>{#each a as { k }}{k}{/each}',
      '<script>let a = 1</script>{#if a}x{:else if a > 1}y{:else}z{/if}',
      '<script>let a = Promise.resolve(1)</script>{#await a}p{:then v}{v}{:catch e}{e}{/await}',
      '<script>let a = Promise.resolve({ k: 1 })</script>{#await a}p{:then { k }}{k}{/await}',
      '<script>let a = () => 1</script>{@render a?.()}'
    ]) expect(await threw(src), src).toBe('')
  })

  it('leaves a sequence, an object literal and a template string alone', async () => {
    expect(await threw('<script>let a = 1</script><p>{(a, 2)}</p>')).toBe('')
    expect(await threw('<script>let a = 1</script><p>{JSON.stringify({ a })}</p>')).toBe('')
    expect(await threw('<script>let a = 1</script><p title={`x${a}`}>{a > 0 ? `y` : `z`}</p>')).toBe('')
    expect(await threw('<div data-styles="main &lbrace; --x: 1 }"></div>')).toBe('')
  })

  it('refuses assigning a derived const', async () => {
    const { errors } = await cx(
      '<script>let a = 1; const d = a * 2; function f() { d = 3 }</script><button onclick={f}>{d}</button>')
    expect(errors.join('\n')).toContain("'d' is a derived 'const'")
  })

  // FJS-3662: a template expression's write to a name read through a call
  // emitted `$$runtime.get(d) = 3` and compiled clean.
  it('refuses a template assignment to a derived const, an each item and a @const', async () => {
    const derived = '<script>let a = 1; const d = a * 2</script>'
    for (const src of [
      derived + '<button onclick={() => d = 3}>{d}</button>',
      derived + '<button onclick={() => { d += 3 }}>{d}</button>',
      derived + '<button onclick={() => d++}>{d}</button>',
      derived + '<button onclick={() => [d] = [3]}>{d}</button>',
      derived + '<button onclick={() => { for (d of [1]) {} }}>{d}</button>',
      '<script>let rows = [1]</script>{#each rows as r}<button onclick={() => r = 3}>{r}</button>{/each}',
      '<script>let a = 1</script>{@const w = a * 2}<button onclick={() => w = 3}>{w}</button>'
    ]) {
      const { errors } = await cx(src)
      expect(errors.join('\n'), src).toContain('cannot be assigned')
      expect(errors.join('\n'), src).toContain('read through a call')
    }
  })

  it('allows a template write to a local that shadows a derived const', async () => {
    const { errors } = await cx(
      '<script>let a = 1; const d = a * 2</script><button onclick={(d) => d = 3}>{d}</button>')
    expect(errors).toEqual([])
  })

  it('allows a local that shadows the derived', async () => {
    const { errors } = await cx(
      '<script>let a = 1; const d = a * 2; function f() { let d = 0; d = 3 }</script><button onclick={f}>{d}</button>')
    expect(errors).toEqual([])
  })

  // FJS-1570: a concise arrow returning a function has a `body.body` that is a
  // BlockStatement, not a statement list, and the shadow check threw on it.
  it('compiles a concise arrow that returns a function', async () => {
    const { errors } = await cx(
      '<script>let a = 1; const d = a * 2; const mk = (n) => () => { a = n }</script><button onclick={mk(2)}>{d}</button>')
    expect(errors).toEqual([])
  })
})

// ─── FJS-1495 · a tag that names nothing in scope ────────────────────────────

describe('a component tag must name a binding', () => {
  // It compiled to `Hero($$el0, …)` against an undeclared identifier. The dev
  // server shipped a ReferenceError at runtime and a prerender told the author
  // to guard a browser global with `typeof`, which ships the page with the block
  // silently missing.
  it('refuses <Hero /> with no import, naming the tag and both ways to bind it', async () => {
    const { errors } = await cx('<Hero />')
    const msg = errors.join('\n')
    expect(msg).toContain('<Hero>')
    expect(msg).toContain('import Hero from')
    expect(msg).toContain('autoImport')
  })

  it('names the tag nested in an element and inside a block', async () => {
    const { errors } = await cx('<script>let xs = [1]</script><main>{#if xs.length}<Card />{/if}</main>')
    expect(errors.join('\n')).toContain('<Card>')
  })

  it('names the root of a member tag', async () => {
    const { errors } = await cx('<Menu.Item />')
    expect(errors.join('\n')).toContain('<Menu.Item>')
  })

  it('accepts every way a name is bound', async () => {
    const bound = [
      "<script>import Hero from './Hero.mesa'</script><Hero />",
      "<script module>import Hero from './Hero.mesa'</script><Hero />",
      '<script module>export const Hero = () => {}</script><Hero />',
      '<script>const Hero = () => {}</script><Hero />',
      '<script>function Hero() {}</script><Hero />',
      '<script>let { Hero } = $.props()</script><Hero />',
      '<script>let xs = []</script>{#each xs as Item}<Item />{/each}',
      '<script>let xs = []</script>{#each xs as x, Idx}<Idx />{/each}',
      '{#snippet row(Cell)}<Cell />{/snippet}',
      '{#snippet Row()}<b>x</b>{/snippet}<Row />',
      '<script>let o = {}</script>{@const K = o.k}<K />',
      '<script>let p = 1</script>{#await p}a{:then V}<V />{/await}',
      "<script>import * as Kit from './kit.js'</script><Kit.Hero />",
    ]
    for (const src of bound) expect(await cx(src).then((r) => r.errors), src).toEqual([])
  })
})

// ─── FJS-4516 · a {@render} of a name nothing declares ───────────────────────

describe('a {@render} must name a binding', () => {
  // It compiled to `$$snippet_children?.()` against an undeclared identifier,
  // and the `?.` does not stop the ReferenceError: a layout without
  // `export let children` failed its prerender with a name the author never wrote.
  it('refuses {@render children?.()} with no declaration, naming both fixes', async () => {
    const { errors } = await cx('<main>{@render children?.()}</main>')
    const msg = errors.join('\n')
    expect(msg).toContain('{@render children')
    expect(msg).toContain('export let children = null')
    expect(msg).toContain('<slot />')
    expect(msg).toMatch(/Probe\.mesa:\d+:\d+$/)
  })

  it('accepts every way a rendered name is bound', async () => {
    const bound = [
      '<script>export let children = null</script>{@render children?.()}',
      '<script>let { children } = $.props()</script>{@render children?.()}',
      '{#snippet row()}<b>x</b>{/snippet}{@render row()}',
      '{@render row()}{#snippet row()}<b>x</b>{/snippet}',
      '{#if true}{#snippet row()}<b>x</b>{/snippet}{/if}{@render row()}',
      '{#snippet outer(cell)}{@render cell()}{/snippet}',
      '<script>let xs = []</script>{#each xs as s}{@render s()}{/each}',
      '<script>let o = {}</script>{@const f = o.f}{@render f?.()}',
      '<slot />',
    ]
    for (const src of bound) expect(await cx(src).then((r) => r.errors), src).toEqual([])
  })

  it('fails the render with the refusal, not a ReferenceError', async () => {
    let msg = ''
    try {
      await renderComponent('<main>{@render children?.()}</main>', { filename: '/tmp/Layout.mesa' })
    } catch (e) { msg = e.message }
    expect(msg).toContain('export let children = null')
    expect(msg).not.toContain('$$snippet_children')
  })
})

// FJS-3656: a refusal the author cannot find is half a refusal. Every one of
// these named no line; each now ends in `Probe.mesa:line:column`.
describe('a refusal names where it happened', () => {
  const POSITIONED = /Probe\.mesa:\d+:\d+$/
  const cases = {
    '{@attach} in text': 'a\n{@attach foo}',
    'unknown mesa: element': '<p>x</p>\n<mesa:frobnicate />',
    'bind:this on a non-let': '<script>const r = null</script>\n<div bind:this={r}></div>',
    'bad {@const}': '{#if true}\n{@const 5}\n{/if}',
    'script lang': '<script lang="ts">let a = 1</script>',
    'instance export default': '<script>\nexport default 1\n</script>',
    'module export default': '<script module>export default 1</script>',
    'bind to a derived const': '<script>let a = 1\nconst g = a * 2</script>\n<input bind:value={g} />',
    'derived const assigned': '<script>let a = 1\nconst d = a * 2\nd = 3</script>',
    'JSX in an expression': '<script>let ok = true</script>\n{ok && <b>x</b>}',
    'braces that are not JavaScript': '<p>\n{ a: 1 }</p>',
    'braces in an attribute': '<div data-x="{ a: 1 }"></div>',
  }
  for (const [name, source] of Object.entries(cases)) {
    it(name, async () => {
      const { errors, thrown } = await compile(source, { filename: 'Probe.mesa', warning: () => {} })
        .then((ctx) => ({ errors: ctx.analysis.errors, thrown: '' }), (e) => ({ errors: [], thrown: e.message }))
      const all = [...errors, thrown].filter(Boolean)
      expect(all.length, 'refused').toBeGreaterThan(0)
      for (const m of all) expect(m).toMatch(POSITIONED)
    })
  }
})

// ─── FJS-3667 · a quote inside an attribute name ─────────────────────────────

describe('an attribute name holding a quote is refused', () => {
  // `style:padding="6rem"` minus its `=` read as the name `style:padding"6rem`
  // and emitted `bindStyle(el, 'padding"6rem', () => (padding"6rem))`.
  for (const [name, source] of Object.entries({
    'style directive': '<div style:padding"6rem 3rem"></div>',
    'plain attribute': '<div class"a b"></div>',
    'component attribute': '<script>import C from "./C.mesa"</script>\n<C label"x" />',
  })) {
    it(name, async () => {
      const { errors, thrown } = await compile(source, { filename: 'Probe.mesa', warning: () => {} })
        .then((ctx) => ({ errors: ctx.analysis.errors, thrown: '' }), (e) => ({ errors: [], thrown: e.message }))
      expect([...errors, thrown].join('\n')).toMatch(/attribute name .* quote/)
    })
  }

  it('leaves a quote inside a braced or parenthesized name alone', async () => {
    const { errors } = await cx('<script>let o = {}</script>\n<div {...{ a: "b" }} x-on:click.foo(a, "b")="o"></div>')
    expect(errors.join('\n')).not.toMatch(/quote/)
  })
})

// FJS-3926: a name a <script module> reads at load, declared nowhere, passed
// every gate and blanked the route at runtime.
describe('<script module> reads an unbound name at load', () => {
  const wrap = (body, extra = '') => `<script module>\n${body}\n</script>\n${extra}<p>x</p>`

  it('refuses a bare undeclared read by name', async () => {
    const { errors } = await cx(wrap('export const matchGroups = {}\nconst resource = groups'))
    expect(errors.join('\n')).toMatch(/'groups' is read when <script module> loads/)
  })

  it('leaves declared names, globals, typeof guards, function bodies and instance imports alone', async () => {
    const { errors } = await cx(wrap(
      [
        'export const a = 1',
        'const b = a + Math.max(1, 2)',
        'const w = typeof window !== "undefined" ? window.location : null',
        'const ls = typeof missing',
        'const { c, d = b } = { c: 1 }',
        'const o = { key: a, [b]: 2, shorthand: c }',
        'export function f(x) { return x + notYetKnown }',
        'const g = () => alsoLater',
        'for (const i of [1]) { void i }',
        'try { void a } catch (e) { void e }',
        'export { b as renamed }',
        'const fromInstance = Imported',
      ].join('\n'),
      '<script>import Imported from "./Imported.mesa"</script>\n'
    ))
    expect(errors.join('\n')).not.toMatch(/script module/)
  })
})

describe('$.inspect anywhere but a top-level statement', () => {
  // Only a top-level `$.inspect(...)` statement is rewritten into a tracking
  // effect and stripped when debug is off. One inside a function compiled to a
  // bare `$inspect(...)` call, so a debug-off build threw a ReferenceError the
  // first time the function ran (FJS-4300).
  const src = (body) => `<script>\nlet n = 0\n${body}\n</script>\n<p>{n}</p>`

  it('refuses one inside a function', async () => {
    const { errors } = await cx(src('function f() { $.inspect(n) }'))
    expect(errors.join('\n')).toMatch(/'\$\.inspect' is declared at the top level of <script>/)
  })

  it('refuses one inside a block or used as a value', async () => {
    expect((await cx(src('if (n) { $.inspect(n) }'))).errors.join('\n')).toMatch(/'\$\.inspect' is declared/)
    expect((await cx(src('const i = $.inspect(n)'))).errors.join('\n')).toMatch(/'\$\.inspect' is declared/)
  })

  it('accepts the two top-level forms', async () => {
    const { errors } = await cx(src('$.inspect(n)\n$.inspect(n).with(console.trace)'))
    expect(errors.join('\n')).not.toMatch(/inspect/)
  })
})

// ─── what a model trained on Svelte writes ───────────────────────────────────

describe('Svelte spellings are refused by name, with the Mesa one', () => {
  // Each compiled clean: a rune threw `$state is not defined` at mount, a
  // `<svelte:window>` rendered a literal element, and `transition:fade` was an
  // attribute that did nothing.
  it('refuses each Svelte 5 rune and names the Mesa form', async () => {
    const say = (s) => threw(`<script>\n${s}\n</script>\n<p>x</p>`)
    expect(await say('let n = $state(0)')).toMatch(/'\$state' is a Svelte 5 rune.*let count = 0/)
    expect(await say('let n = $state.raw([])')).toMatch(/'\$state' is a Svelte 5 rune/)
    expect(await say('let a = 1\nlet d = $derived(a * 2)')).toMatch(/'\$derived'.*top-level 'const' is derived/)
    expect(await say('let a = 1\nlet d = $derived.by(() => a)')).toMatch(/'\$derived' is a Svelte 5 rune/)
    expect(await say('$effect(() => {})')).toMatch(/'\$effect'.*'\$:' block/)
    expect(await say('let { label } = $props()')).toMatch(/'\$props\(\)'.*export let label/)
    expect(await say('let { v = $bindable(0) } = $props()')).toMatch(/Svelte 5 rune/)
  })

  it("leaves Mesa's own $props bag alone — only the call is Svelte", async () => {
    expect(await threw('<script>\nexport let label = ""\nconst all = $props\n</script>\n<p>{$props.label}</p>')).toBe('')
  })

  it('leaves a rune name the author declared alone', async () => {
    expect(await threw('<script>\nconst $state = (x) => x\nlet n = $state(0)\n</script>\n<p>{n}</p>')).toBe('')
  })

  it('refuses <svelte:*> and names the <mesa:*> element where there is one', async () => {
    expect(await threw('<svelte:window onkeydown={() => 1} />')).toMatch(/<svelte:window> is Svelte.*Write <mesa:window>/)
    expect(await threw('<svelte:element this="a">x</svelte:element>')).toMatch(/Write <mesa:element>/)
    expect(await threw('<svelte:self />')).toMatch(/render it by name/)
    expect(await threw('<svelte:options runes />')).toMatch(/no component options/)
  })

  it('refuses transition:, in:, out:, animate: and use: and names {@attach}', async () => {
    expect(await threw('<p transition:fade>x</p>')).toMatch(/'transition:fade' is a Svelte directive.*\{@attach \$\.fade\(…\)\}/)
    expect(await threw('<p in:fly={{ y: 8 }}>x</p>')).toMatch(/\{@attach \$\.fly\(…\)\}/)
    expect(await threw('<p out:scale>x</p>')).toMatch(/\$\.fade\(…\).*\$\.slide\(…\).*\$\.fly\(…\)/)
    expect(await threw('<script>\nfunction tip(el) {}\n</script>\n<p use:tip>x</p>')).toMatch(/\{@attach tip\}/)
  })

  it('accepts a namespaced attribute that is not a directive', async () => {
    expect(await threw('<svg><use xlink:href="#a" /></svg>')).toBe('')
  })
})

describe('an in-place change the screen never shows warns (RULE 43)', () => {
  const mutation = (ws) => ws.filter((w) => w.includes('MUTATION_NOT_RENDERED'))
  const btn = (script, handler, shown) =>
    `<script>\nlet items = []\nlet o = { n: 1 }\n${script}\n</script>\n<button onclick={${handler}}>go</button>\n<p>${shown}</p>`

  it('warns on a push to a rendered array, from a function or an inline handler', async () => {
    const fromFn = await cx(btn('function add() { items.push(1) }', 'add', '{items.length}'))
    expect(mutation(fromFn.warnings)).toHaveLength(1)
    expect(mutation(fromFn.warnings)[0]).toMatch(/changes 'items' in place with '\.push\(\)'.*items = \[\.\.\.items, …\].*items = items.*\$: items/)
    const inline = await cx(btn('', '() => items.push(1)', '{items.length}'))
    expect(mutation(inline.warnings)).toHaveLength(1)
  })

  it('warns on a write to a field the template reads', async () => {
    const { warnings } = await cx(btn('function add() { o.n++ }', 'add', '{o.n}'))
    expect(mutation(warnings)).toHaveLength(1)
    expect(mutation(warnings)[0]).toMatch(/'add' writes 'o\.n'.*o = \{ \.\.\.o, … \}.*o = o.*\$: o/)
  })

  it('stays quiet where the change does notify, or nothing shows it', async () => {
    const quiet = async (script, handler = 'add', shown = '{items.length} {o.n}') =>
      mutation((await cx(btn(script, handler, shown))).warnings)
    expect(await quiet('function add() { items.push(1); items = items }')).toEqual([])
    expect(await quiet('function touch() { items = items }\nfunction add() { items.push(1); touch() }')).toEqual([])
    expect(await quiet('$: items\nfunction add() { items.push(1) }')).toEqual([])
    expect(await quiet('function add(items) { items.push(1) }')).toEqual([])
    expect(await quiet('items.push(1)\nfunction add() {}')).toEqual([])
    expect(await quiet('function add() { o.hidden = true }')).toEqual([])
    expect(await quiet('function add() { items.push(1) }', 'add', 'nothing')).toEqual([])
  })

  // FJS-D2510: main's check warned any write under a path the template reads;
  // the one owner warns only a binding that reads the written field.
  it('stays quiet on a write to a field no binding reads, under a path one does', async () => {
    const tabs = `<script>\nlet tabs = [{ reads: 1, unread: true }]\nlet at = 0\nfunction show() { tabs[at].unread = false }\n</script>\n<p>{tabs[at].reads}</p><button onclick={show}>go</button>`
    expect(mutation((await cx(tabs)).warnings)).toEqual([])
  })

  it('stays quiet on a bind:this ref and on a method that is not the array one', async () => {
    const ref = '<script>\nlet el = null\nfunction go() { el.scrollTop = 0 }\n</script>\n<div bind:this={el}>{el?.scrollTop}</div><button onclick={go}>go</button>'
    expect(mutation((await cx(ref)).warnings)).toEqual([])
    const catalog = '<script>\nexport let fields = null\nfunction go() { fields.fill("x") }\n</script>\n<p>{fields}</p><button onclick={go}>go</button>'
    expect(mutation((await cx(catalog)).warnings)).toEqual([])
  })
})

describe("Vue, React and Svelte-store spellings are refused by name", () => {
  // `v-if` and `className` rendered as attributes that did nothing, `:title="x"`
  // failed as "Wrong expression: x", and `$user` threw at mount.
  it("refuses a Vue binding and names Mesa's", async () => {
    expect(await threw('<script>\nlet x = 1\n</script>\n<p :title="x">x</p>')).toMatch(/':title="x"' is Vue's binding\. Write title=\{x\}/)
    expect(await threw('<script>\nlet x = 1\n</script>\n<p v-if="x">x</p>')).toMatch(/'v-if' is a Vue directive.*\{#if x\}…\{\/if\}/)
    expect(await threw('<script>\nlet items = []\n</script>\n<li v-for="i in items">x</li>')).toMatch(/\{#each items as item/)
    expect(await threw('<script>\nlet v = ""\n</script>\n<input v-model="v" />')).toMatch(/bind:value=\{v\}/)
    expect(await threw('<script>\nfunction go() {}\n</script>\n<p v-on:click="go">x</p>')).toMatch(/onclick=\{go\}/)
  })

  it("leaves Mesa's own :attr={x} and valueless :class alone", async () => {
    expect(await threw('<p :class>x</p>')).not.toMatch(/Vue/)
    expect(await threw('<script>\nlet on = false\n</script>\n<input type="checkbox" :checked={on}>')).toBe('')
  })

  it("refuses React's spellings on an element, and leaves a component's props alone", async () => {
    expect(await threw('<p className="x">x</p>')).toMatch(/'className' is React's spelling.*Write class=/)
    expect(await threw('<label htmlFor="a">x</label>')).toMatch(/Write for=/)
    expect(await threw('<script>\nfunction go() {}\n</script>\n<button onClick={go}>x</button>')).toMatch(/'onClick' is React's spelling.*onclick=/)
    expect(await threw('<script>\nimport B from "./B.mesa"\n</script>\n<B className="x" onClick={() => 1} />')).toBe('')
  })

  it('refuses a $store read and says how Mesa reads the object', async () => {
    expect(await threw('<script>\nimport { user } from "./store.js"\n</script>\n<p>{$user.name}</p>')).toMatch(/'\$user' is Svelte's store subscription in the template.*\$: user/)
    expect(await threw('<script>\nimport { user } from "./store.js"\nconst n = $user.name\n</script>\n<p>{n}</p>')).toMatch(/'\$user' is Svelte's store subscription/)
    expect(await threw('<script>\nlet count = 0\n</script>\n<p>{$count}</p>')).toMatch(/Read 'count' itself/)
  })

  it("leaves Mesa's data members and a declared $name alone", async () => {
    expect(await threw('<script>\nexport let attributes = 1\n</script>\n<p {...$attributes}>{$props.x}</p>')).toBe('')
    expect(await threw('<script>\nlet el = null\nconst $el = 1\n</script>\n<p>{$el}</p>')).toBe('')
  })
})

describe('a controlled input writing its own field', () => {
  const mutation = (ws) => ws.filter((w) => w.includes('MUTATION_NOT_RENDERED'))
  const input = `<input value={draft.name} oninput={(e) => draft.name = e.target.value} />`

  it('stays quiet when the input is the only reader of the field', async () => {
    const { warnings } = await cx(`<script>\nlet draft = { name: '' }\n</script>\n${input}`)
    expect(mutation(warnings)).toEqual([])
  })

  it('warns when something else reads the field and will go stale', async () => {
    const { warnings } = await cx(`<script>\nlet draft = { name: '' }\n</script>\n${input}\n<h1>{draft.name}</h1>`)
    expect(mutation(warnings)).toHaveLength(1)
    expect(mutation(warnings)[0]).toMatch(/MUTATION_NOT_RENDERED: \{draft\.name\} will not re-run when an 'oninput' handler writes 'draft\.name'/)
  })
})

describe('what the mutation warning does not mistake for a stale screen', () => {
  const mutation = (ws) => ws.filter((w) => w.includes('MUTATION_NOT_RENDERED'))

  it('a local of the same name declared in an inner block', async () => {
    const src = `<script>\nlet sent = null\nfunction go() { try { const sent = {}; sent.to = 1 } catch {} }\n</script>\n<p>{sent?.to}</p><button onclick={go}>go</button>`
    expect(mutation((await cx(src)).warnings)).toEqual([])
  })

  it('a call to a local helper that reassigns, when another helper shares its name', async () => {
    const src = `<script>
let a = { n: 1 }
let b = { n: 1 }
function one() { const touch = () => { a = { ...a } }; const on = () => { a.n = 2; touch() }; on() }
function two() { const touch = () => { b = { ...b } }; touch() }
</script>
<p>{a.n} {b.n}</p><button onclick={one}>1</button><button onclick={two}>2</button>`
    expect(mutation((await cx(src)).warnings)).toEqual([])
  })
})

// A row component binding `line.quantity` redrew its own amount while the
// parent's subtotal over `lines` stayed stale (FJS-4752).
describe("a bind: into a field of a prop writes the parent's object in place", () => {
  const mutation = (ws) => ws.filter((w) => w.includes('MUTATION_NOT_RENDERED'))

  it('warns, naming the prop and both ways out', async () => {
    const src = `<script>\nexport let line\n</script>\n<input bind:value={line.quantity}><input bind:value={line.price}>`
    const found = mutation((await cx(src)).warnings)
    expect(found).toHaveLength(1)
    expect(found[0]).toMatch(/bind:value=\{line\.quantity\} writes a field of the prop 'line'/)
    expect(found[0]).toMatch(/Watch it deeply where it is owned/)
    expect(found[0]).toMatch(/callback/)
  })

  it('stays quiet for a whole prop, a local object and bind:this', async () => {
    const whole = `<script>\nexport let value = ''\n</script>\n<input bind:value={value}>`
    const local = `<script>\nlet draft = { n: '' }\n</script>\n<input bind:value={draft.n}>`
    const ref = `<script>\nexport let host\nlet el\n</script>\n<div bind:this={el}></div>`
    for (const src of [whole, local, ref]) expect(mutation((await cx(src)).warnings)).toEqual([])
  })
})
