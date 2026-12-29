/**
 * `n++` ends its statement when the next line starts with `(` or `[` — a
 * postfix update cannot be called or indexed, so JavaScript inserts the
 * semicolon. The compiled form is a call, which can be, so the emit has to
 * keep the two statements apart.
 */
import { describe, it, expect } from 'vitest'
import { writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import { compileSource } from '../src/compiler.js'
import * as runtime from '../src/runtime.js'

let seq = 0

async function build(src) {
  const ctx = await compileSource(src, { filename: `/Hunt07_${seq}.mesa`, dev: false })
  if (ctx.analysis?.errors?.length) throw new Error(String(ctx.analysis.errors[0].message ?? ctx.analysis.errors[0]))
  const js = ctx.result.replace(/'@frontierjs\/mesa\/runtime'/g, `'./src/runtime.js'`)
  const file = path.join(process.cwd(), `_tmp_audit-07_${process.pid}_${seq++}.mjs`)
  writeFileSync(file, js)
  try { return (await import('file://' + file)).default }
  finally { try { unlinkSync(file) } catch {} }
}

/** Mount, click the button once, answer the error it threw (if any) and the text. */
async function click(src) {
  const Comp = await build(src)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const anchor = document.createComment('')
  host.appendChild(anchor)
  let error = null
  const onError = (e) => { error = e.error?.message ?? e.message; e.preventDefault?.() }
  window.addEventListener('error', onError)
  try {
    runtime.mount(anchor, Comp, {})
    runtime.flushSync()
    try { host.querySelector('button').click() } catch (e) { error = e.message }
    runtime.flushSync()
    return { error, text: host.querySelector('p').textContent }
  } finally {
    window.removeEventListener('error', onError)
    host.remove()
  }
}

const VIEW = `<p>{n}|{out}|{a}{b}</p>`
const LETS = `let n = 1\n  let out = ''\n  let a = 'a'\n  let b = 'b'`
const inScript = (body) => `<script>
  ${LETS}
  function f() {
    ${body}
  }
</script>
<button onclick={f}>go</button>
${VIEW}`
const inTemplate = (body) => `<script>
  ${LETS}
</script>
<button onclick={() => {
    ${body}
  }}>go</button>
${VIEW}`

const CASES = {
  'a line starting with [':          ['n++\n    [1, 2].forEach(x => { out += x })', '2|12|ab'],
  'a line starting with (':          [`n++\n    (() => { out = 'ran' })()`, '2|ran|ab'],
  'a destructuring swap':            ['n++\n    [a, b] = [b, a]', '2||ba'],
  'n-- and a comment between':       ['n-- // one less\n    [1, 2].forEach(x => { out += x })', '0|12|ab'],
  'an assignment ending in n++':     ['out = n++\n    [1, 2].forEach(x => { out += x })', '2|4|ab'],
}

describe.each([['script function', inScript], ['template handler', inTemplate]])('n++ in a %s', (_, wrap) => {
  it('control: the next line starts with a name, or a semicolon is written', async () => {
    expect(await click(wrap(`n++\n    out = 'ran'`))).toEqual({ error: null, text: '2|ran|ab' })
    expect(await click(wrap('n++;\n    [1, 2].forEach(x => { out += x })'))).toEqual({ error: null, text: '2|12|ab' })
  })

  it('control: a comment holding a bracket does not end an expression that goes on', async () => {
    expect(await click(wrap(`const t = [n++ // see (1)\n      , n++ /* [2] */ , 5]\n    out = t.join('')`))).toEqual({ error: null, text: '3|125|ab' })
  })

  it.each(Object.entries(CASES))('then %s runs both statements', async (_name, [body, text]) => {
    expect(await click(wrap(body))).toEqual({ error: null, text })
  })
})

it('n++ then a line starting with [, at the top level of the script', async () => {
  const src = (sep) => `<script>
  ${LETS}
  n++${sep}
  [1, 2].forEach(x => { out += x })
</script>
<button onclick={() => {}}>go</button>
${VIEW}`
  expect(await click(src(';'))).toEqual({ error: null, text: '2|12|ab' })
  expect(await click(src(''))).toEqual({ error: null, text: '2|12|ab' })
})
