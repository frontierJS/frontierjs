// The TextMate grammars — tokenized, not read.
//
// Run:  npm test  ·  node test/grammar.test.js
//
// A grammar has no compiler and no runtime: a rule that matches nothing colors
// nothing, which is the same picture as a file with nothing to color. Mesa's
// `script-block` began `(<)(script)(>)` and so matched only the bare tag, so
// every `<script module>` block fell through to the HTML element rule and the
// whole data half of every Resource file in a Sierra app — 117 of them here —
// rendered as plain text with `module` reported as a boolean attribute.
//
// So the assertions here are about the SCOPES a real file gets, and every one
// is paired with the shape one character away: a fix that put `source.js` on
// everything would look identical from an assertion that only asks about
// `<script module>`.



const path = require('path')
const fs   = require('fs')

const oniguruma = require('vscode-oniguruma')
const vsctm     = require('vscode-textmate')

const ROOT = path.resolve(__dirname, '..')

// `verify:package` points this at the UNPACKED .vsix, so the same assertions
// grade the artefact — a grammar `.vscodeignore` left out is a file the editor
// never loads and the working tree cannot see.
const SYNTAXES = process.env.FRONTIER_SYNTAXES || path.join(ROOT, 'syntaxes')
const GRAMMARS = {
  'source.mesa':      path.join(SYNTAXES, 'mesa.tmLanguage.json'),
  'source.litestone': path.join(SYNTAXES, 'litestone.tmLanguage.json')
}

let pass = 0, fail = 0, group = ''
const failures = []

function section(name) { group = name; console.log(`\n${name}`) }

function ok(name, condition, detail = '') {
  if (condition) { pass++; console.log(`  ok    ${name}`) }
  else {
    fail++
    failures.push(`${group} › ${name}${detail ? `\n        ${detail}` : ''}`)
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`)
  }
}

async function makeRegistry() {
  const wasm = fs.readFileSync(
    path.join(ROOT, 'node_modules', 'vscode-oniguruma', 'release', 'onig.wasm')
  )
  await oniguruma.loadWASM(wasm.buffer)
  return new vsctm.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (s) => new oniguruma.OnigScanner(s),
      createOnigString:  (s) => new oniguruma.OnigString(s)
    }),
    // VS Code supplies `source.js` and `source.css`; here they are empty stubs.
    // They cannot be left unresolved: a block whose `patterns` is nothing BUT
    // an unresolvable include is dropped whole, so `<style>` would report as
    // broken for a reason that exists only in this harness. Empty is enough —
    // what these assertions read is the block's own `contentName` and the mesa
    // rules beside the include, never JavaScript's own scopes.
    //
    // Each carries one rule that opens on `/*TRAP*/` and never closes: VS Code's
    // own JS grammar does exactly that on `a ? b?.() : c`, and a block that
    // closes only when the embedded grammar lets it go swallowed the rest of
    // the file, `<style>` included.
    loadGrammar: async (scope) => {
      const file = GRAMMARS[scope]
      if (file) return vsctm.parseRawGrammar(fs.readFileSync(file, 'utf8'), file)
      if (scope === 'source.js' || scope === 'source.css') {
        return { scopeName: scope, patterns: [{ name: 'meta.trap.stub', begin: '/\\*TRAP\\*/', end: '(?!)' }] }
      }
      if (scope === 'source.yaml') return { scopeName: scope, patterns: [] }
      return null
    }
  })
}

/** Every token of `src`, flattened: { text, scopes, line }. */
function tokenize(grammar, src) {
  const out = []
  let rules = vsctm.INITIAL
  src.split('\n').forEach((text, i) => {
    const r = grammar.tokenizeLine(text, rules)
    rules = r.ruleStack
    for (const t of r.tokens) {
      out.push({ text: text.slice(t.startIndex, t.endIndex), scopes: t.scopes, line: i + 1 })
    }
  })
  return out
}

/** The scopes on the first token whose text contains `needle`. */
function scopesOf(tokens, needle) {
  const t = tokens.find(t => t.text.includes(needle))
  return t ? t.scopes : []
}

async function main() {
  const registry = await makeRegistry()
  const mesa     = await registry.loadGrammar('source.mesa')

  // ── <script module> — the shape that was invisible ────────────────────────

  section('mesa: a script block takes attributes')

  const forms = [
    ['<script>',                  'bare'],
    ['<script module>',           'module'],
    ['<script context="module">', 'context="module"'],
    ["<script lang='js'>",        "lang='js'"]
  ]
  for (const [open, label] of forms) {
    const src = `${open}\n  const x = 1\n</script>\n`
    const tk  = tokenize(mesa, src)
    ok(`${label}: the body is embedded JS`,
      scopesOf(tk, 'const').includes('source.js.embedded.mesa'),
      scopesOf(tk, 'const').join(' ') || '(no scopes)')
    ok(`${label}: the tag is a script tag`,
      scopesOf(tk, 'script').includes('entity.name.tag.html'))
  }

  // `module` says WHEN the block runs, which is the one thing about a Resource
  // file's data half a reader has to see. Paired with `defer`, an attribute
  // that means nothing here, or a rule marking every word would pass too.
  {
    const tk = tokenize(mesa, '<script module>\nconst x = 1\n</script>\n')
    ok('module is marked as the keyword it is',
      scopesOf(tk, 'module').includes('keyword.control.script-module.mesa'),
      scopesOf(tk, 'module').join(' '))
  }
  {
    const tk = tokenize(mesa, '<script defer>\nconst x = 1\n</script>\n')
    ok('an ordinary attribute is not marked as module',
      !scopesOf(tk, 'defer').includes('keyword.control.script-module.mesa'),
      scopesOf(tk, 'defer').join(' '))
  }

  // The negative control for the open-tag regex: `[^>]*` must not let the rule
  // swallow a tag that merely STARTS with the word.
  {
    const tk = tokenize(mesa, '<scripture>\nconst x = 1\n</scripture>\n')
    ok('<scripture> is not a script block',
      !scopesOf(tk, 'const').includes('source.js.embedded.mesa'),
      scopesOf(tk, 'const').join(' '))
  }

  // ── Frontmatter ───────────────────────────────────────────────────────────
  //
  // A `---` block at the top of a component is route metadata, read as a YAML
  // subset with real nesting, so it is an embedded language and not a slab of
  // punctuation. Both parsers anchor at the START of the file, so the negative
  // controls are the rule: a `---` further down is markup, not a second block.

  section('mesa: frontmatter is embedded YAML')
  {
    const src = '---\ntitle: Users\nrender: static\n---\n<script module>\nconst x = 1\n</script>\n'
    const tk  = tokenize(mesa, src)
    ok('the body is embedded frontmatter',
      scopesOf(tk, 'title').includes('meta.embedded.block.frontmatter'),
      scopesOf(tk, 'title').join(' ') || '(no scopes)')
    ok('the fence is punctuation',
      scopesOf(tk, '---').includes('punctuation.definition.frontmatter.begin.mesa'),
      scopesOf(tk, '---').join(' '))
    // The block must CLOSE. A rule whose end never matches swallows the rest of
    // the file, which is the same picture as no highlighting at all.
    ok('the script block after it still opens',
      scopesOf(tk, 'const').includes('source.js.embedded.mesa'),
      scopesOf(tk, 'const').join(' '))
  }
  {
    // `\A` is the document's first line in vscode-textmate, and both the Mesa
    // compiler and Sierra's scanner anchor at position 0 too.
    const tk = tokenize(mesa, '<h1>hi</h1>\n---\ntitle: nope\n---\n')
    ok('a --- further down is not frontmatter',
      !scopesOf(tk, 'title').includes('meta.embedded.block.frontmatter'),
      scopesOf(tk, 'title').join(' '))
  }
  {
    // Neither parser accepts four dashes, so neither may the grammar.
    const tk = tokenize(mesa, '----\ntitle: nope\n----\n')
    ok('four dashes do not open a block',
      !scopesOf(tk, 'title').includes('meta.embedded.block.frontmatter'),
      scopesOf(tk, 'title').join(' '))
  }

  section('mesa: a style block takes attributes')
  for (const open of ['<style>', '<style global>']) {
    const tk = tokenize(mesa, `${open}\n  .a { color: red }\n</style>\n`)
    ok(`${open}: the body is embedded CSS`,
      scopesOf(tk, '.a').includes('source.css.embedded.mesa'),
      scopesOf(tk, '.a').join(' ') || '(no scopes)')
  }

  // ── A block closes whatever its embedded grammar left open ────────────────

  section('mesa: a block closes even when the embedded grammar does not')
  {
    const tk = tokenize(mesa, '<script>\n  const x = /*TRAP*/ 1\n</script>\n<style>\n  .a { color: red }\n</style>\n<p>after</p>\n')
    ok('the trap did open (the stub is live)',
      scopesOf(tk, '/*TRAP*/').includes('meta.trap.stub'))
    const close = tk.find(t => t.line === 3 && t.text === 'script')?.scopes ?? []
    ok('</script> is the close tag, not script body',
      close.includes('entity.name.tag.html') && !close.includes('source.js.embedded.mesa'),
      close.join(' ') || '(no token)')
    ok('the style block after it is CSS',
      scopesOf(tk, '.a').includes('source.css.embedded.mesa') && !scopesOf(tk, '.a').includes('meta.script.mesa'),
      scopesOf(tk, '.a').join(' '))
  }
  {
    const tk = tokenize(mesa, '<style>\n  .a { /*TRAP*/\n</style>\n<p>after</p>\n')
    ok('markup after a trapped style block is not CSS',
      !scopesOf(tk, 'after').includes('source.css.embedded.mesa'),
      scopesOf(tk, 'after').join(' '))
  }
  // One-line blocks are matched whole: the `while` that rescues a multi-line
  // block is only checked at a line start, so it would never see this close.
  {
    const tk = tokenize(mesa, '<script>export let data = null</script>\n<p>after</p>\n')
    ok('a one-line script body is JS',
      scopesOf(tk, 'export').includes('source.js.embedded.mesa'),
      scopesOf(tk, 'export').join(' ') || '(no scopes)')
    ok('markup after a one-line script is not JS',
      !scopesOf(tk, 'after').includes('source.js.embedded.mesa'),
      scopesOf(tk, 'after').join(' '))
  }
  {
    const tk = tokenize(mesa, '<style>button { color: red }</style>\n<p>after</p>\n')
    ok('a one-line style body is CSS',
      scopesOf(tk, 'button').includes('source.css.embedded.mesa'),
      scopesOf(tk, 'button').join(' ') || '(no scopes)')
    ok('markup after a one-line style is not CSS',
      !scopesOf(tk, 'after').includes('source.css.embedded.mesa'),
      scopesOf(tk, 'after').join(' '))
  }

  // ── The mesa annotations, which only fire inside a script block ───────────
  //
  // These live under `script-block.patterns`, so they were unreachable in a
  // module block for the same reason the JS was. Asserting one of each proves
  // the include still resolves through the new begin.

  section('mesa: the annotations reach a module block')
  {
    const tk = tokenize(mesa, '<script module>\nexport const users = 1\n</script>\n')
    ok('export const is an immutable prop',
      scopesOf(tk, 'users').includes('variable.other.immutable.prop.mesa'),
      scopesOf(tk, 'users').join(' '))
  }
  {
    const tk = tokenize(mesa, '<script>\nlet count = 0\n</script>\n')
    ok('let is a reactive signal',
      scopesOf(tk, 'count').includes('variable.other.reactive.mesa'),
      scopesOf(tk, 'count').join(' '))
  }

  // ── Directive values ──────────────────────────────────────────────────────
  //
  // A directive matched its whole value in one regex, `\{[^}]*\}`, so
  // style:w={`calc(${sz} * 2)`} ended at the brace of `${sz}`, left the rest
  // unscoped and the closing brace unpaired. The value is now handed to
  // source.js the way attr={expr} is; the stub cannot nest, so what is asserted
  // is that it IS embedded JS, paired with the quoted shapes that are not.

  section('mesa: a directive value is embedded JS')
  for (const attr of ['style:width={w}', 'class:on={a}', 'bind:value={v}', 'onclick|once={go}']) {
    const tk = tokenize(mesa, `<div ${attr} title="t"></div>\n`)
    const value = tk.find(t => t.text === attr.slice(attr.indexOf('{') + 1, -1))
    ok(`${attr}: the value is embedded JS`,
      value && value.scopes.includes('source.js.embedded.mesa'),
      value ? value.scopes.join(' ') : 'no token')
    ok(`${attr}: the next attribute is still an attribute`,
      scopesOf(tk, 'title').includes('entity.other.attribute-name.html'),
      scopesOf(tk, 'title').join(' '))
  }
  {
    const tk = tokenize(mesa, `<svg style:--icon-size="0.6em" style:color='red' aria-hidden="true"/>\n`)
    ok('a custom property is a style directive',
      scopesOf(tk, '--icon-size').includes('entity.other.attribute-name.style-directive.mesa'),
      scopesOf(tk, '--icon-size').join(' '))
    for (const [text, scope] of [['0.6em', 'string.quoted.double.html'], ["'red'", 'string.quoted.single.html'], ['true', 'string.quoted.double.html']]) {
      ok(`${text} is a string, not JS`,
        scopesOf(tk, text).includes(scope) && !scopesOf(tk, text).includes('source.js.embedded.mesa'),
        scopesOf(tk, text).join(' '))
    }
  }

  // ── Prose that reads like a directive ─────────────────────────────────────
  //
  // `one`, `once` and `only` match the event rule, so a directive is a
  // directive only inside a tag. Paired with a real one on a wrapped tag.

  section('mesa: a directive is only read inside a tag')
  {
    const tk = tokenize(mesa, '<p>\n  states each fact once, in one place\n</p>\n<button\n  onclick={go}\n>x</button>\n')
    const prose = tk.filter(t => t.line === 2)
    ok('prose carries no directive scope',
      prose.every(t => t.scopes.length === 1),
      prose.map(t => `${t.text}: ${t.scopes.join(' ')}`).join(' | '))
    ok('an event on its own line of a tag is still a directive',
      scopesOf(tk, 'click').includes('entity.other.attribute-name.event.mesa'),
      scopesOf(tk, 'click').join(' '))
  }

  // ── Every real .mesa file in the workspace ────────────────────────────────
  //
  // The corpus is the assertion the hand-written cases cannot make: the defect
  // was found by looking at one file, and nothing here had ever looked at all
  // of them. A file whose script body carries no JS scope is one the editor
  // renders as plain text.

  section('mesa: every .mesa file in the workspace')
  const WS = path.resolve(ROOT, '..', '..')
  const files = []
  ;(function walk(dir) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'dist' || e.name === 'out') continue
      const p = path.join(dir, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.name.endsWith('.mesa')) files.push(p)
    }
  })(WS)

  ok('the corpus was found', files.length > 100, `${files.length} files`)

  // Every script block of every file, not every file: most of these carry a
  // `<script module>` AND a plain `<script>`, so a per-file check is answered
  // by whichever one still works and reports green with half the grammar gone.
  const unlit = []
  for (const file of files) {
    const src   = fs.readFileSync(file, 'utf8')
    const lines = src.split('\n')
    const tk    = tokenize(mesa, src)
    lines.forEach((line, i) => {
      if (!/^\s*<script[^>]*>\s*$/.test(line)) return
      let n = i + 1
      while (n < lines.length && !lines[n].trim()) n++
      if (n >= lines.length || /^\s*<\/script>/.test(lines[n])) return   // an empty block
      const body = tk.filter(t => t.line === n + 1 && t.text.trim())
      if (!body.some(t => t.scopes.includes('source.js.embedded.mesa'))) {
        unlit.push(`${path.relative(WS, file)}:${i + 1} ${line.trim()}`)
      }
    })
  }
  ok('no file has an unhighlighted script block', unlit.length === 0,
    unlit.slice(0, 10).join('\n        ') + (unlit.length > 10 ? `\n        … ${unlit.length - 10} more` : ''))

  // ── Litestone, so the second grammar is not unread ────────────────────────

  section('litestone: the schema language')
  const lite = await registry.loadGrammar('source.litestone')
  {
    const tk = tokenize(lite, 'model Lead {\n  id String @id\n}\n')
    ok('model is a keyword',
      scopesOf(tk, 'model').some(s => s.startsWith('keyword') || s.startsWith('storage')),
      scopesOf(tk, 'model').join(' '))
    ok('@id is an attribute',
      scopesOf(tk, '@id').some(s => s.includes('attribute') || s.startsWith('entity') || s.startsWith('storage')),
      scopesOf(tk, '@id').join(' '))
  }

  // A model body ends at the first `}`, so a brace inside a quoted default
  // closed the model and every field below it rendered as plain text. Paired
  // with the same field after an unquoted default.
  for (const [dflt, label] of [['"{}"', 'a brace in a string'], ['false', 'no brace']]) {
    const tk = tokenize(lite, `model Secret {\n  data String @default(${dflt})\n  isVerified Boolean\n}\n`)
    ok(`${label}: the next field is still a field`,
      scopesOf(tk, 'isVerified').includes('variable.other.field.litestone'),
      scopesOf(tk, 'isVerified').join(' '))
    ok(`${label}: the next field's type is still a type`,
      scopesOf(tk, 'Boolean').includes('support.type.litestone'),
      scopesOf(tk, 'Boolean').join(' '))
  }

  // The attribute rules were lists of names, so every word litestone added
  // after them — @@mirror, @@tenant, @local, @system — rendered as plain text.
  // Paired with @@expr, which must still open its string, and a field name
  // that only LOOKS like an attribute word.
  {
    const tk = tokenize(lite, 'model Person {\n  externalId String @unique\n  note String @local\n  mirror String\n  @@mirror(key: externalId)\n  @@gate(4.8.8.8)\n}\n')
    for (const word of ['@@mirror', '@@gate', '@local', '@unique']) {
      ok(`${word} is an attribute`,
        scopesOf(tk, word).some(s => s.startsWith('entity.other.attribute-name')),
        scopesOf(tk, word).join(' '))
    }
    const field = tk.find(t => t.text === 'mirror' && t.line === 4)
    ok('a field named mirror is a field, not an attribute',
      field && field.scopes.includes('variable.other.field.litestone'),
      field ? field.scopes.join(' ') : 'no token')
  }
  // The top-level rules were a list too, and it held five of the catalog's
  // thirteen words, so every type, view, trait and extend rendered as plain
  // text. The catalog's own example of each word is the corpus. Paired with a
  // field whose NAME is one of those words, which must stay a field.
  {
    const { TOP_LEVEL } = require(path.join(ROOT, 'out', 'litestone', 'catalog-bundle.js'))
    for (const { word, example } of TOP_LEVEL) {
      const tk = tokenize(lite, example)
      ok(`${word} opens with a keyword`,
        scopesOf(tk, word).some(s => s.startsWith('keyword')),
        scopesOf(tk, word).join(' '))
    }
    const tk = tokenize(lite, 'model Change {\n  type String\n  view Int\n}\n')
    for (const word of ['type', 'view']) {
      ok(`a field named ${word} is a field`,
        scopesOf(tk, word).includes('variable.other.field.litestone'),
        scopesOf(tk, word).join(' '))
    }
  }
  // An enum body was one any-word rule, so `label` in `@label` and every word
  // of its string rendered as a member. Paired with a bare member, and a brace
  // in the label that closed the enum while strings were not read there.
  {
    const tk = tokenize(lite, 'enum Channel {\n  google_ads @label("Google {Ads}")\n  bing\n}\n')
    ok('@label in an enum is an attribute',
      scopesOf(tk, '@label').some(s => s.startsWith('entity.other.attribute-name')),
      scopesOf(tk, '@label').join(' '))
    ok('the label is a string',
      scopesOf(tk, 'Google').includes('string.quoted.double.litestone'),
      scopesOf(tk, 'Google').join(' '))
    for (const word of ['google_ads', 'bing']) {
      ok(`${word} is a member`,
        scopesOf(tk, word).includes('variable.other.enummember.litestone'),
        scopesOf(tk, word).join(' '))
    }
  }
  {
    const tk = tokenize(lite, 'function discounted(price: Integer) {\n  @@expr("{price} * 2")\n}\n')
    ok('@@expr still opens its string',
      scopesOf(tk, '{price} * 2').includes('string.regexp.litestone'),
      scopesOf(tk, '{price} * 2').join(' '))
  }

  console.log(`\n${'─'.repeat(60)}`)
  console.log(`  ${pass} passed, ${fail} failed`)
  if (failures.length) {
    console.log('\nFailures:')
    failures.forEach(f => console.log(`  ✗ ${f}`))
  }
  process.exit(fail ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
