import { describe, test, expect } from 'bun:test'
import { extractFrontmatter, transformMarkdown, compileCli, extractSegments,
         stripFrontmatter, splitFrontmatter, compileCliWithMap } from '../core/compiler.js'
import { registerShim, rewriteStackString, _clearShims } from '../core/stack.js'
import { commandFiles, parseCommands } from '../core/command-parse.js'
import { declarationProblem } from '../core/flags.js'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

// Parse ESM the way the loader will — `new Function` cannot take import
// statements or top-level await, so it is not an oracle for this output.
const _transpiler = new Bun.Transpiler({ loader: 'js' })
const parseEsm = (src) => _transpiler.transformSync(src)

// ─── extractFrontmatter ───────────────────────────────────────────────────────

describe('extractFrontmatter', () => {

  test('parses simple string values', () => {
    const fm = extractFrontmatter(`---
title: hello:greet
description: A greeting command
alias: greet
---`)
    expect(fm.title).toBe('hello:greet')
    expect(fm.description).toBe('A greeting command')
    expect(fm.alias).toBe('greet')
  })

  test('coerces boolean true/false', () => {
    const fm = extractFrontmatter(`---
title: test:cmd
required: true
optional: false
---`)
    expect(fm.required).toBe(true)
    expect(fm.optional).toBe(false)
  })

  test('coerces numbers', () => {
    const fm = extractFrontmatter(`---
title: test:cmd
defaultValue: 3
port: 3141
---`)
    expect(fm.defaultValue).toBe(3)
    expect(fm.port).toBe(3141)
  })

  test('strips surrounding quotes from strings', () => {
    const fm = extractFrontmatter(`---
title: "hello:greet"
description: 'A quoted description'
---`)
    expect(fm.title).toBe('hello:greet')
    expect(fm.description).toBe('A quoted description')
  })

  test('parses inline array values (examples)', () => {
    const fm = extractFrontmatter(`---
title: test:cmd
examples:
  - fli test:cmd foo
  - fli test:cmd bar --dry
---`)
    expect(fm.examples).toEqual(['fli test:cmd foo', 'fli test:cmd bar --dry'])
  })

  test('parses args as array of objects', () => {
    const fm = extractFrontmatter(`---
title: test:cmd
args:
  -
    name: path
    description: The path
    required: true
  -
    name: method
    description: HTTP method
---`)
    expect(fm.args).toHaveLength(2)
    expect(fm.args[0].name).toBe('path')
    expect(fm.args[0].required).toBe(true)
    expect(fm.args[1].name).toBe('method')
    expect(fm.args[1].required).toBeUndefined()
  })

  test('parses flags as nested objects', () => {
    const fm = extractFrontmatter(`---
title: test:cmd
flags:
  dry:
    type: boolean
    char: d
    description: Dry run
    defaultValue: false
  count:
    type: number
    char: c
    defaultValue: 1
---`)
    expect(fm.flags.dry.type).toBe('boolean')
    expect(fm.flags.dry.char).toBe('d')
    expect(fm.flags.dry.defaultValue).toBe(false)
    expect(fm.flags.count.type).toBe('number')
    expect(fm.flags.count.defaultValue).toBe(1)
  })

  test('returns empty object if no frontmatter present', () => {
    expect(extractFrontmatter('just some markdown')).toEqual({})
  })

  test('returns empty object for empty frontmatter block', () => {
    expect(extractFrontmatter('---\n---')).toEqual({})
  })

})

// ─── transformMarkdown ────────────────────────────────────────────────────────

// ─── the frontmatter fence ────────────────────────────────────────────────────

describe('stripFrontmatter', () => {

  test('a `---` inside a VALUE does not end the block', () => {
    // Five call sites carried `/^---[\s\S]*?---\s*/` by hand, which ends at the
    // first `---` anywhere — mid-line included. A description mentioning one
    // left the rest of the frontmatter, and its own closing fence, in the body,
    // while the meta parser's stricter regex read the file correctly. The two
    // halves disagreed about where the file began (FJS-066).
    const raw = '---\ntitle: x\ndescription: use --- as a divider\n---\n\n# Body\n'
    expect(stripFrontmatter(raw)).toBe('# Body\n')
    expect(extractFrontmatter(raw).description).toBe('use --- as a divider')
  })

  test('meta and body come from one split', () => {
    const { meta, body } = splitFrontmatter('---\ntitle: a:b\n---\n\nprose\n')
    expect(meta.title).toBe('a:b')
    expect(body).toBe('prose\n')
  })

  test('a setext heading is not a fence', () => {
    // `---` under a line of text is an h1 in markdown. It is not at position 0,
    // so it was already safe; the assertion is here so the stricter regex
    // cannot regress into matching it.
    const raw = 'Title\n---\n\nprose\n'
    expect(stripFrontmatter(raw)).toBe(raw)
  })

  test('a file with no frontmatter is returned whole', () => {
    expect(stripFrontmatter('# Just markdown\n')).toBe('# Just markdown\n')
  })

  test('blank lines after the closing fence go with it', () => {
    // The old strip ate them and the markdown walkers were written against a
    // body that starts at content.
    expect(stripFrontmatter('---\ntitle: x\n---\n\n\n\ncontent\n')).toBe('content\n')
  })

  test('reads a Buffer, the way the loader hands it over', () => {
    const buf = new TextEncoder().encode('---\ntitle: x\n---\n\nprose\n')
    expect(stripFrontmatter(buf)).toBe('prose\n')
  })
})

// ─── what the block means is the kit's ────────────────────────────────────────

describe('frontmatter is @frontierjs/toolbelt/frontmatter', () => {
  // fli's own reader read `- name: x` as the string `name: x`, kept ` # note`
  // as part of the value and took `"a" b` for a quoted string, so one `.md`
  // meant one thing to fli and another to sierra and mesa.
  test('a list of maps, a comment and a quoted value read as sierra and mesa read them', () => {
    const fm = extractFrontmatter('---\nargs:\n  - name: path\n    required: true\nalias: go # the short one\nq: "a: b"\n---\n')
    expect(fm).toEqual({ args: [{ name: 'path', required: true }], alias: 'go', q: 'a: b' })
  })

  test('a block outside the subset is refused, naming the file and the line', () => {
    let err = null
    try { extractFrontmatter('---\ntitle: x:y\ndescription: Fix: it\n---\n', 'x/y.md') } catch (e) { err = e }
    expect(err?.line).toBe(3)
    expect(err?.message).toMatch(/^x\/y\.md: frontmatter line 3: quote this value/)
  })

  test('`command-parses` reports a refused file rather than losing it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fli-fm-'))
    try {
      mkdirSync(join(dir, 'x'))
      writeFileSync(join(dir, 'x', 'bad.md'), '---\ntitle: x:bad\ndescription: Fix: it\n---\n\n```js\necho(1)\n```\n')
      writeFileSync(join(dir, 'x', 'good.md'), '---\ntitle: x:good\n---\n\n```js\necho(1)\n```\n')
      const { checked, problems } = parseCommands(dir)
      expect(checked).toBe(2)
      expect(problems).toEqual([{ file: join(dir, 'x', 'bad.md'), line: 3, message: expect.stringMatching(/^frontmatter quote this value/) }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('parseCommands on a machine with no node', () => {
  // The install page asks for Bun alone, and `fli check` runs this.
  test('bun parses instead, and names the author\'s line', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fli-no-node-'))
    try {
      const fence = '```'
      writeFileSync(join(dir, 'ok.md'),  `---\ntitle: x:ok\n---\n\n${fence}js\nif (!flag.dry) return\necho('hi')\n${fence}\n`)
      writeFileSync(join(dir, 'bad.md'), `---\ntitle: x:bad\n---\n\n${fence}js\nconst a = 1\nconst a = 2\n${fence}\n`)
      const { checked, problems } = parseCommands(dir, { node: 'no-such-node' })
      expect(checked).toBe(2)
      expect(problems).toEqual([{ file: join(dir, 'bad.md'), line: 7, message: expect.stringMatching(/"a" has already been declared/) }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ─── the line map ─────────────────────────────────────────────────────────────

describe('a frame in a command names the .md line its author wrote', () => {
  /*
   * The `sourceURL` pragma relabelled the PATH in a frame and left the LINE
   * alone, so Node reported `boom.md:15` for a throw on line 9 of an 11-line
   * file — authoritative-looking and non-existent — while Bun ignored the
   * pragma and named a temp shim that is deleted on exit. Bun ignores a source
   * map too, inline or linked. So fli maps the frames itself (`FJS-066`).
   */
  const md = (...lines) => lines.join('\n')
  const lineOf   = (src, needle) => src.split('\n').findIndex(l => l.includes(needle)) + 1
  const genLine  = (code, needle) => code.split('\n').findIndex(l => l.includes(needle)) + 1

  const maps = (src, needle) => {
    const { code, sourceLineOffset } = compileCliWithMap(src, '', 'x.md')
    return { got: genLine(code, needle) - sourceLineOffset, want: lineOf(src, needle) }
  }

  test('the offset holds for a plain command', () => {
    const src = md('---', 'title: a:b', '---', '', '```js', 'const MARK = 1', '```')
    const { got, want } = maps(src, 'const MARK')
    expect(got).toBe(want)
  })

  test('and does not move with the size of the frontmatter', () => {
    const src = md('---', 'title: a:b', 'description: d', 'alias: x', 'args:', '  -',
                   '    name: u', '---', '', '```js', 'const MARK = 1', '```')
    const { got, want } = maps(src, 'const MARK')
    expect(got).toBe(want)
  })

  test('or with prose, headings and a bash block above the throw', () => {
    const src = md('---', 'title: a:b', '---', '', '# Heading', '', '- a list item', '',
                   '```bash', 'echo hi', '```', '', 'Prose between.', '',
                   '```js', 'const MARK = 1', '```')
    const { got, want } = maps(src, 'const MARK')
    expect(got).toBe(want)
  })

  test('and it is ONE offset either side of a <script> block', () => {
    // The case that used to need two. The block's contents move to the top of
    // the generated file, so stripScriptBlocks leaves its height behind in
    // blank lines rather than cutting the lines and shifting everything below.
    const src = md('---', 'title: a:b', '---', '', '```js', 'const BEFORE = 1', '```', '',
                   '<script>', 'const h1 = () => 1', 'const h2 = () => 2', '</script>', '',
                   '```js', 'const AFTER = 2', '```')
    const before = maps(src, 'const BEFORE')
    const after  = maps(src, 'const AFTER')
    expect(before.got).toBe(before.want)
    expect(after.got).toBe(after.want)
  })

  test('stripScriptBlocks keeps the file the same height', () => {
    const src = md('---', 'title: a:b', '---', '', '<script>', 'const h = 1', '</script>', '', 'prose')
    const { code } = compileCliWithMap(src, '', 'x.md')
    // Nothing to assert about `code` here beyond it having been built; the
    // height is asserted through the offset above. This guards the emitted
    // module still parsing with the blank lines in it.
    expect(code).toContain('const h = 1')
  })

  test('locate names the head too — the module\'s lines and the lifted <script>', () => {
    // The offset is right for the body only. A <script> block moves to the top
    // and the namespace module is pasted above it, so those lines are found by
    // region: the module by its own line, the block by the .md line.
    const mod = 'const M1 = 1\nconst M2 = 2'
    const src = md('---', 'title: a:b', '---', '', 'Prose.', '',
                   '<script>', '', '  const S1 = 1', 'const S2 = 2', '</script>', '',
                   '```js', 'const B1 = 1', '```')
    const { code, locate } = compileCliWithMap(src, mod, 'x.md')
    expect(locate(genLine(code, 'const M2'))).toEqual({ in: 'module', line: 2 })
    expect(locate(genLine(code, 'const S1'))).toEqual({ in: 'script', line: lineOf(src, 'const S1') })
    expect(locate(genLine(code, 'const S2'))).toEqual({ in: 'script', line: lineOf(src, 'const S2') })
    expect(locate(genLine(code, 'const B1'))).toEqual({ in: 'body',   line: lineOf(src, 'const B1') })
    expect(locate(genLine(code, 'export const metadata'))).toBeNull()
  })

  test('no sourceURL pragma is emitted at all any more', () => {
    // It is what produced the confident wrong location on Node.
    const src = md('---', 'title: a:b', '---', '', '```js', 'const x = 1', '```')
    expect(compileCli(src, '', '/tmp/x.md')).not.toContain('sourceURL')
  })
})

describe('rewriteStackString', () => {
  test('rewrites a registered shim frame, as a path and as a file:// URL', () => {
    _clearShims()
    registerShim('/tmp/s/c_abc.mjs', '/app/cmd.md', 7)

    expect(rewriteStackString('    at boom (/tmp/s/c_abc.mjs:15:32)'))
      .toBe('    at boom (/app/cmd.md:8:32)')
    expect(rewriteStackString('    at boom (file:///tmp/s/c_abc.mjs:15:32)'))
      .toBe('    at boom (file:///app/cmd.md:8:32)')
    _clearShims()
  })

  test('leaves every other frame exactly as it was', () => {
    _clearShims()
    registerShim('/tmp/s/c_abc.mjs', '/app/cmd.md', 7)
    const other = '    at run (/home/user/fli/core/runtime.js:721:23)'
    expect(rewriteStackString(other)).toBe(other)
    _clearShims()
  })

  test('never maps below line 1', () => {
    // A frame in the generated PREAMBLE is above the body, so subtracting the
    // offset would give 0 or a negative line. Clamped rather than emitted.
    _clearShims()
    registerShim('/tmp/s/c_abc.mjs', '/app/cmd.md', 7)
    expect(rewriteStackString('    at (/tmp/s/c_abc.mjs:2:1)')).toBe('    at (/app/cmd.md:1:1)')
    _clearShims()
  })

  test('is a no-op with nothing registered', () => {
    _clearShims()
    const s = '    at boom (/tmp/s/c_abc.mjs:15:32)'
    expect(rewriteStackString(s)).toBe(s)
  })
})

describe('transformMarkdown', () => {

  test('comments out plain prose lines', () => {
    const result = transformMarkdown('---\ntitle: t\n---\nThis is prose.\n')
    expect(result).toContain('// This is prose.')
  })

  test('passes ```js block through as raw code', () => {
    const result = transformMarkdown(`---
title: t
---

\`\`\`js
const x = 1
echo(x)
\`\`\`
`)
    expect(result).toContain('const x = 1')
    expect(result).toContain('echo(x)')
    expect(result).not.toContain('```')
  })

  test('wraps ```bash blocks in the shell tag, await $`...`', () => {
    const result = transformMarkdown(`---
title: t
---

\`\`\`bash
git push origin main
\`\`\`
`)
    expect(result).toContain('await $`')
    expect(result).toContain('git push origin main')
    expect(result).toContain('`')
  })

  test('comments out non-js/bash fenced blocks', () => {
    const result = transformMarkdown(`---
title: t
---

\`\`\`yaml
key: value
\`\`\`
`)
    expect(result).toContain('// key: value')
  })

  test('strips frontmatter before transforming', () => {
    const result = transformMarkdown(`---
title: hello:greet
description: A command
---

\`\`\`js
echo('hi')
\`\`\`
`)
    // frontmatter fields should NOT appear as commented lines
    expect(result).not.toContain('// title: hello:greet')
    expect(result).toContain("echo('hi')")
  })

  test('an indented block in prose is prose — only a fence runs', () => {
    // Markdown's indented code block, and a list item's continuation, both used
    // to compile as JavaScript: an example of a status line broke its command.
    const result = transformMarkdown(`---
title: t
---

The status line:

    ● online  3 waiting

- first

  continued

\`\`\`js
echo(1)
\`\`\`
`)
    expect(result).toContain('//     ● online  3 waiting')
    expect(result).toContain('//   continued')
    expect(result).toContain('echo(1)')
  })

  test('does NOT strip <script> blocks — that is compileCli job', () => {
    // transformMarkdown is a lower-level fn; it sees the raw template.
    // Script stripping happens in compileCli before calling transformMarkdown.
    const result = transformMarkdown(`---
title: t
---

<script>
const x = 1
</script>

\`\`\`js
echo('main')
\`\`\`
`)
    // prose/script lines get commented out — that's correct behavior here
    expect(result).toContain('// <script>')
    expect(result).toContain("echo('main')")
  })

})

// ─── compileCli ───────────────────────────────────────────────────────────────

describe('compileCli', () => {

  test('produces valid ESM with metadata and run exports', () => {
    const src = compileCli(`---
title: test:hello
description: A test command
---

\`\`\`js
echo('hi')
\`\`\`
`)
    expect(src).toContain('export const metadata =')
    expect(src).toContain('export async function run($)')
    expect(src).toContain("import path from 'node:path'")
    expect(src).toContain("import fs from 'node:fs'")
    expect(src).not.toContain('zx')
  })

  test('metadata export contains correct title', () => {
    const src = compileCli(`---
title: test:hello
description: A test command
---
`)
    const match = src.match(/export const metadata = (.+)/)
    expect(match).toBeTruthy()
    const meta = JSON.parse(match[1])
    expect(meta.title).toBe('test:hello')
    expect(meta.description).toBe('A test command')
  })

  test('script block content appears at top level (not inside run)', () => {
    const src = compileCli(`---
title: test:cmd
---

<script>
const helper = () => 'helped'
</script>

\`\`\`js
echo(helper())
\`\`\`
`)
    const lines = src.split('\n')
    const helperLine  = lines.findIndex(l => l.includes("const helper = () => 'helped'"))
    const runLine     = lines.findIndex(l => l.includes('export async function run'))
    // helper must be defined BEFORE run()
    expect(helperLine).toBeGreaterThan(-1)
    expect(runLine).toBeGreaterThan(-1)
    expect(helperLine).toBeLessThan(runLine)
  })

  test('main block code appears inside run()', () => {
    const src = compileCli(`---
title: test:cmd
---

\`\`\`js
const result = doSomething()
\`\`\`
`)
    const lines = src.split('\n')
    const runLine    = lines.findIndex(l => l.includes('export async function run'))
    const resultLine = lines.findIndex(l => l.includes('const result = doSomething()'))
    expect(resultLine).toBeGreaterThan(runLine)
  })

  test('script block indented code does not leak into run() body', () => {
    // The real bug we fixed: indented lines inside <script> were being
    // picked up by transformMarkdown's tab-state and landing inside run()
    const src = compileCli(`---
title: test:cmd
---

<script>
const writeFile = (path, content) => {
  const parts = [
    '---',
    content,
    '---',
  ]
  return parts.join('\\n')
}
</script>

\`\`\`js
echo(writeFile('a', 'b'))
\`\`\`
`)
    const lines = src.split('\n')
    const runIdx = lines.findIndex(l => l.includes('export async function run'))
    const partsIdx = lines.findIndex(l => l.includes("const parts = ["))
    // parts must be BEFORE run() (inside writeFile helper, not leaked into run body)
    expect(partsIdx).toBeGreaterThan(-1)
    expect(partsIdx).toBeLessThan(runIdx)
  })

  test('script block imports are preserved at top level', () => {
    const src = compileCli(`---
title: test:cmd
---

<script>
import { readFileSync } from 'fs'
</script>

\`\`\`js
echo('hi')
\`\`\`
`)
    expect(src).toContain("import { readFileSync } from 'fs'")
    // Must appear before the run() function
    const lines = src.split('\n')
    const importLine = lines.findIndex(l => l.includes("import { readFileSync }"))
    const runLine    = lines.findIndex(l => l.includes('export async function run'))
    expect(importLine).toBeLessThan(runLine)
  })

})

// ─── echo context shadowing ──────────────────────────────────────────────────

describe('compileCli — echo context shadowing', () => {

  test('compiled run() prints through $.echo', async () => {
    const md = `---
title: test:echo
description: echo test
---

\`\`\`js
echo('hello from command')
\`\`\`
`
    const source = compileCli(md)

    // Write to a managed temp dir so we don't leave files at fliRoot.
    // .fli-tmp/<pid>/ is auto-created and swept by bin/fli.js — but that's
    // for runtime use, not tests. We just write here and unlink synchronously
    // before the test ends so nothing persists if the process exits abruptly.
    const { writeFileSync, unlinkSync, mkdirSync } = await import('fs')
    const { resolve, join } = await import('path')
    const { pathToFileURL } = await import('url')

    const tmpDir = resolve(global.fliRoot || '.', '.fli-tmp', `test-${process.pid}`)
    mkdirSync(tmpDir, { recursive: true })
    const tmp = join(tmpDir, `__echo_test_${Date.now()}.mjs`)
    writeFileSync(tmp, source)
    let mod
    try {
      mod = await import(pathToFileURL(tmp))
    } finally {
      try { unlinkSync(tmp) } catch {}
    }

    // echo is destructured from $ in the head; nothing global is consulted
    const captured = []
    const ctx = {
      echo:    (...args) => captured.push(args.join(' ')),
      flag:    {},
      arg:     {},
      log:     { info: () => {}, success: () => {}, warn: () => {}, error: () => {}, dry: () => {}, debug: () => {} },
      paths:   {},
      env:     {},
      exec:    () => {},
      execute: () => {},
      config:  {},
    }

    await mod.run(ctx)
    expect(captured.some(t => t.includes('hello from command'))).toBe(true)
  })

  test('compiled run() has no echo but the one $ carries', async () => {
    const md = `---
title: test:echo2
description: echo fallback test
---

\`\`\`js
echo('fallback echo')
\`\`\`
`
    const source = compileCli(md)

    const { writeFileSync: wf2, unlinkSync: ul2, mkdirSync: mk2 } = await import('fs')
    const { resolve: res2, join: join2 } = await import('path')
    const { pathToFileURL: p2url } = await import('url')

    const tmpDir2 = res2(global.fliRoot || '.', '.fli-tmp', `test-${process.pid}`)
    mk2(tmpDir2, { recursive: true })
    const tmp = join2(tmpDir2, `__echo_test2_${Date.now()}.mjs`)
    wf2(tmp, source)
    let mod
    try {
      mod = await import(p2url(tmp))
    } finally {
      try { ul2(tmp) } catch {}
    }

    // No global is consulted: a $ carrying no echo is a TypeError at the call,
    // which names the problem, rather than a print landing in the wrong run.
    const ctx = { echo: undefined, flag: {}, arg: {}, log: {}, paths: {}, env: {}, config: {} }
    await expect(mod.run(ctx)).rejects.toThrow(/echo is not a function/)
    expect(globalThis.echo).toBeUndefined()
  })

})

// ─── extractSegments ──────────────────────────────────────────────────────────

describe('extractSegments', () => {

  test('extracts script + single prose + single code block', () => {
    const out = extractSegments(`---
title: foo
---

<script>
const helper = () => 1
</script>

This is the prose.

\`\`\`js
log.info(helper())
\`\`\`
`)
    expect(out.script).toBe('const helper = () => 1')
    expect(out.segments).toHaveLength(2)
    expect(out.segments[0]).toEqual({ type: 'prose', content: 'This is the prose.' })
    expect(out.segments[1]).toEqual({ type: 'code', lang: 'js', content: 'log.info(helper())' })
  })

  test('an indented block is prose, as it is to the compiler', () => {
    const out = extractSegments(`---
title: t
---

The status line:

    ● online

\`\`\`js
echo(1)
\`\`\`
`)
    expect(out.segments.map(s => s.type)).toEqual(['prose', 'code'])
    expect(out.segments[0].content).toContain('● online')
  })

  test('preserves order of interleaved prose/code (literate style)', () => {
    const out = extractSegments(`---
title: literate
---

Intro paragraph.

\`\`\`js
const x = 1
\`\`\`

## A heading

More prose here.

\`\`\`js
const y = x + 1
\`\`\`

Final notes.
`)
    expect(out.segments).toHaveLength(5)
    expect(out.segments.map(s => s.type)).toEqual(['prose', 'code', 'prose', 'code', 'prose'])
    expect(out.segments[2].content).toContain('## A heading')
    expect(out.segments[2].content).toContain('More prose here.')
    expect(out.segments[4].content).toBe('Final notes.')
  })

  test('returns null script when none present', () => {
    const out = extractSegments(`---
title: no-script
---

Just prose.

\`\`\`js
log.info('hi')
\`\`\`
`)
    expect(out.script).toBeNull()
    expect(out.segments).toHaveLength(2)
  })

  test('handles pure prose with no code blocks', () => {
    const out = extractSegments(`---
title: pure-prose
---

Para 1.

Para 2.
`)
    expect(out.segments).toHaveLength(1)
    expect(out.segments[0].type).toBe('prose')
    expect(out.segments[0].content).toContain('Para 1.')
    expect(out.segments[0].content).toContain('Para 2.')
  })

  test('combines consecutive prose paragraphs into single segment', () => {
    const out = extractSegments(`---
title: x
---

Para 1.

Para 2.

\`\`\`js
log.info('go')
\`\`\`
`)
    expect(out.segments).toHaveLength(2)
    expect(out.segments[0].content).toContain('Para 1.')
    expect(out.segments[0].content).toContain('Para 2.')
  })

  test('detects bash language', () => {
    const out = extractSegments(`---
title: x
---

\`\`\`bash
ls -la
\`\`\`
`)
    expect(out.segments[0].lang).toBe('bash')
    expect(out.segments[0].content).toBe('ls -la')
  })

  test('drops empty prose between adjacent code blocks', () => {
    const out = extractSegments(`---
title: x
---

\`\`\`js
const a = 1
\`\`\`

\`\`\`js
const b = 2
\`\`\`
`)
    expect(out.segments).toHaveLength(2)
    expect(out.segments.every(s => s.type === 'code')).toBe(true)
  })

  test('captures unterminated code block at EOF', () => {
    const out = extractSegments(`---
title: x
---

\`\`\`js
const x = 1
// no closing fence
`)
    expect(out.segments).toHaveLength(1)
    expect(out.segments[0].type).toBe('code')
    expect(out.segments[0].content).toContain('const x = 1')
  })

  test('preserves HTML tags in prose verbatim', () => {
    const out = extractSegments(`---
title: x
---

Here is <RandomComponent /> embedded.
`)
    expect(out.segments[0].content).toContain('<RandomComponent />')
  })

  test('handles empty body', () => {
    const out = extractSegments(`---
title: empty
---
`)
    expect(out.script).toBeNull()
    expect(out.segments).toHaveLength(0)
  })

  test('handles tilde fences', () => {
    const out = extractSegments(`---
title: x
---

~~~js
log.info('tilde')
~~~
`)
    expect(out.segments).toHaveLength(1)
    expect(out.segments[0].type).toBe('code')
    expect(out.segments[0].lang).toBe('js')
  })

  test('full literate flow: script + 3 prose + 3 code blocks', () => {
    const out = extractSegments(`---
title: fli:update
---

<script>
const helper = () => 'h'
</script>

Update fli to the latest version.

\`\`\`js
const fliRoot = global.fliRoot
\`\`\`

## Pre-flight

This is a paragraph between blocks.

\`\`\`js
const dirty = $.git.status(fliRoot)
\`\`\`

## Final step

\`\`\`js
log.success('done')
\`\`\`
`)
    expect(out.script).toBe("const helper = () => 'h'")
    expect(out.segments).toHaveLength(6)
    expect(out.segments.map(s => s.type)).toEqual(
      ['prose', 'code', 'prose', 'code', 'prose', 'code']
    )
    expect(out.segments[2].content).toContain('## Pre-flight')
    expect(out.segments[1].content).toContain('global.fliRoot')
    expect(out.segments[3].content).toContain('git.status')
    expect(out.segments[5].content).toContain('log.success')
  })

})

// ─── Nested <script> in a generated file ──────────────────────────────────────

describe('script block extraction with nested tags', () => {

  // A scaffold command WRITES files that contain their own <script> tags — every
  // .mesa Resource does. A non-greedy match ended the command's script at the
  // first inner </script>, and the remainder was compiled as prose. The output
  // was broken JavaScript; eleven shipped commands were in that state.
  const NESTED = `---
title: test:nested
---

<script>
const makeResource = (name) => `+ '`' + `<script module>
export const \${name} = 1
</script>
`+ '`' + `
</script>

Prose after the block.

\`\`\`js
log.success(makeResource('x'))
\`\`\`
`

  test('the block runs to the LAST close tag, not the first', () => {
    const out = extractSegments(NESTED)
    expect(out.script).toContain('const makeResource')
    expect(out.script).toContain('<script module>')
    // The prose and the code fence must survive as segments, not be swallowed
    expect(out.segments.some(s => s.type === 'code' && s.content.includes('log.success'))).toBe(true)
  })

  test('compiles to parseable JavaScript', () => {
    const src = compileCli(NESTED, '', 'test/nested.md')
    expect(src).toContain('const makeResource')
    expect(() => parseEsm(src)).not.toThrow()
  })
})

// ─── A MENTIONED script tag is not a script block ─────────────────────────────
//
// project/view.md explains in a comment that it injects a <script> tag. That
// mid-sentence mention opened a second "block" with no close, so the strip loop
// deleted the rest of the file: the served project map compiled cleanly, parsed cleanly,
// built its map — and returned without ever starting its server.
// Truncated output still parses, so the shipped-command parse sweep cannot see
// this. Assert the tail survives.

describe('script tag mentioned after the script block', () => {
  const MENTIONS = `---
title: test:mentions
---

<script>
const helper = () => 1
</script>

\`\`\`js
// The viewer is compiled, so we inject a <script> tag at serve time.
const tag = '<scr' + 'ipt src="/x.js"></scr' + 'ipt>'
log.success(tag + helper())
\`\`\`
`

  test('code after the mention survives compilation', () => {
    const src = compileCli(MENTIONS, '', 'test/mentions.md')
    expect(src).toContain('const helper = () => 1')
    expect(src).toContain('log.success')
    expect(() => parseEsm(src)).not.toThrow()
  })

  test('the real block is still the one extracted', () => {
    const out = extractSegments(MENTIONS)
    expect(out.script).toBe('const helper = () => 1')
  })
})

// ─── Every shipped command compiles to parseable JS ───────────────────────────
//
// Repo invariant: a clean compile is not proof of valid JS, so this parses the
// output rather than merely producing it.

// Each is compiled WITH its namespace module, as the runtime loads it: the two
// scripts share a scope, so a name declared in both only fails as a pair.
// `core/command-parse.js` is the pairing, and `fli check` runs the same one.

describe('all shipped commands', () => {
  const COMMANDS = join(dirname(fileURLToPath(import.meta.url)), '..', 'commands')
  const entries  = commandFiles(COMMANDS)

  test('there are commands to check, and modules paired with them', () => {
    expect(entries.length).toBeGreaterThan(100)
    // Discovery that stopped pairing would pass every parse below.
    expect(entries.filter(e => e.module).length).toBeGreaterThan(50)
  })

  // `getConfig` refuses these on every run, so a broken one here is a command
  // that cannot start — and one nobody runs would ship that way.
  test('no shipped command declares a flag getConfig refuses', () => {
    const broken = entries.flatMap(({ file, template }) =>
      Object.entries(extractFrontmatter(template).flags || {})
        .map(([name, def]) => declarationProblem(name, def))
        .filter(Boolean)
        .map(p => `${file.slice(COMMANDS.length + 1)}: ${p}`))
    expect(broken).toEqual([])
  })

  for (const { file, template, module } of entries) {
    const rel = file.slice(COMMANDS.length + 1)
    test(`${rel} compiles to parseable JS`, () => {
      const out = compileCli(template, module?.script || '', file)
      expect(() => parseEsm(out)).not.toThrow()
    })
  }
})
