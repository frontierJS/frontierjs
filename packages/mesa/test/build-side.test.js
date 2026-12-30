// @vitest-environment node
/**
 * The build side of mesa: the modules `renderComponent` rewrites and runs, the
 * plain text and inlined CSS it hands an email, the Markdown compiler, the
 * drive helpers, source maps and the small helpers beside them. FJS-5112.
 */
import { describe, test, expect, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs'
import { execFileSync } from 'child_process'
import { tmpdir } from 'os'
import path from 'path'
import { renderComponent, renderFile } from '../src/render-component.js'
import { renderFailure } from '../src/render.js'
import { inlineCSS } from '../src/css-inliner.js'
import { compileMd } from '../src/compiler-md.js'
import { createNetwork, holderPattern } from '../src/drive.js'
import { buildSourceMap } from '../src/sourcemap.js'
import { htmlEntitiesToText } from '../src/entities.js'
import { virtualClock } from '../src/clock.js'
import { persisted } from '../src/browser/persisted.js'
import { setRenderEnvironment, isBrowserClient, isClient } from '../src/runtime.js'

const dirs = []
function files(entries, prefix = 'mesa-build-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  for (const [name, text] of Object.entries(entries)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
    writeFileSync(path.join(dir, name), text)
  }
  return dir
}
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const render = (source, dir, options = {}) =>
  renderComponent(source, { filename: path.join(dir, 'E.mesa'), ...options })

const N = { 'n.js': 'export const n = 7\nexport const m = 8\n' }

describe('import rewriting', () => {
  test('an import line in a comment or a template literal is text', async () => {
    const dir = files({})
    const source = "<script module>\n/*\nimport C from './Nope.mesa'\n*/\n</script>\n" +
      "<script>\nconst t = `\nimport x from './n.js'\n`\n</script>\n<p>{t}</p>"
    const { html } = await render(source, dir)
    expect(html).toContain("import x from './n.js'")
  })

  test('every spelling of a relative import is followed', async () => {
    const dir = files(N)
    const source = "<script module>\n// import {n} from './n.js'\n" +
      "import {n} from'./n.js'; import {m} from './n.js'\n" +
      "export { n as again } from './n.js'\n" +
      "const late = (await import('./n.js')).n\n" +
      '</script>\n<p>{n}{m}{late}</p>'
    const { html, exports } = await render(source, dir)
    expect(html).toContain('<p>787</p>')
    expect(exports.again).toBe(7)
  })

  // Node reads a specifier as a URL; the test runner's own loader does not, so
  // these run in a plain node process.
  const node = (file, options = {}) => execFileSync('node', ['--input-type=module', '-e',
    `const { renderFile } = await import(${JSON.stringify(new URL('../src/render-component.js', import.meta.url).href)})\n` +
    `console.log((await renderFile(${JSON.stringify(file)}, ${JSON.stringify(options)})).html)`,
  ], { encoding: 'utf8' })

  test('a directory holding # is still importable', () => {
    const dir = files({ ...N, 'E.mesa': "<script>\nimport {n} from './n.js'\n</script>\n<p>{n}</p>" }, 'mesa-c#x-')
    expect(node(path.join(dir, 'E.mesa'), { tmpDir: dir })).toContain('<p>7</p>')
  })

  test('a bare .mesa specifier resolves from the importing file under Node', () => {
    const dir = files({
      'node_modules/kit/package.json': '{ "name": "kit", "exports": { "./*": "./*" } }',
      'node_modules/kit/K.mesa': '<b>kit</b>',
      'E.mesa': "<script>\nimport K from 'kit/K.mesa'\n</script>\n<K />",
    })
    expect(node(path.join(dir, 'E.mesa'))).toContain('<b>kit</b>')
  })

  test('renderFile takes a relative cwd once', async () => {
    const dir = files({
      'sub/Kid.mesa': '<b>kid</b>',
      'sub/E.mesa': "<script>\nimport Kid from './Kid.mesa'\n</script>\n<Kid />",
    })
    const cwd = path.relative(process.cwd(), path.join(dir, 'sub'))
    expect((await renderFile('E.mesa', { cwd })).html).toContain('<b>kid</b>')
  })

  test('a throw is attributed to its file when tmpDir holds a space', async () => {
    const dir = files({}, 'mesa t mp-')
    const source = "<script>\nconst f = () => { throw new Error('boom') }\n</script>\n<p>{f()}</p>"
    await expect(render(source, dir, { tmpDir: dir })).rejects.toThrow(/E\.mesa threw during render/)
  })

  test('two loaded copies still let a signal end the process', () => {
    const entry = new URL('../src/render-component.js', import.meta.url).href
    const script =
      `const a = await import(${JSON.stringify(entry)})\n` +
      `const b = await import(${JSON.stringify(entry + '?two')})\n` +
      `await a.renderComponent('<p>a</p>'); await b.renderComponent('<p>b</p>')\n` +
      `setTimeout(() => console.log('survived'), 2000)\n` +
      `process.kill(process.pid, 'SIGTERM')\n`
    expect(() => execFileSync('node', ['--input-type=module', '-e', script], { stdio: 'pipe' }))
      .toThrow(expect.objectContaining({ signal: 'SIGTERM' }))
  })

  test('a component that throws null is still reported', () => {
    expect(renderFailure(null).message).toContain('null')
  })
})

describe('plain text of an email', () => {
  const text = async (source) => (await render(source, files({}), { target: 'email' })).text

  test('a hidden block takes its nested elements with it', async () => {
    expect(await text('<div style="display:none"><div>PRE</div>LEAK</div><p>Body</p>')).toBe('Body')
  })

  test('a ">" in an attribute value is not the end of the tag', async () => {
    expect(await text('<p title="a > b">y</p><a title="a > b" href="/x">go</a>')).toBe('y\ngo (/x)')
  })
})

describe('inlined CSS', () => {
  const style = (html) => html.match(/style="([^"]*)"/)?.[1]

  test('text in an attribute selector and an escaped colon add no specificity', () => {
    expect(style(inlineCSS('<a href="#top" class="b c">x</a>', '.b.c{color:green} [href="#top"]{color:red}'))).toBe('color:green')
    expect(style(inlineCSS('<a class="md:p b">x</a>', '.md\\:p{color:red} .b{color:green}'))).toBe('color:green')
  })

  test('a ";" inside url() does not cut an inline style', () => {
    const out = inlineCSS('<p class="a" style="background:url(data:image/png;base64,AAAA)">x</p>', '.a{color:red}')
    expect(out).toContain('base64,AAAA)')
  })

  test('removeStyleTags: false keeps the tag', () => {
    const out = inlineCSS('<style>@media print{.a{color:blue}}.a{color:red}</style><p class="a">x</p>', '', { removeStyleTags: false })
    expect(out.match(/<style>/g)).toHaveLength(1)
    expect(style(out)).toBe('color:red')
  })

  test('an at-rule nested in another is preserved once', () => {
    const out = inlineCSS('<p class="a">x</p>', '@supports (display:grid){@media (max-width:600px){.a{color:red}}}')
    expect(out.match(/@media/g)).toHaveLength(1)
  })
})

describe('Markdown', () => {
  const compiled = async (source) => {
    const ctx = await compileMd(source)
    expect(ctx.analysis?.errors ?? []).toEqual([])
    return ctx
  }

  test('a tag in code is a sample, whatever its braces hold', async () => {
    const one = await compiled('Use `<Card a={x < y ? "<b>hi</b>" : 2} />` ok')
    expect(one.markdownHTML).not.toContain('<b>')
    const script = await compiled('`<Card a={"<script>alert(1)</script>"} />` ok')
    expect(script.markdownHTML).not.toContain('<script>')
    const lines = await compiled('use `<Card a={{\n  b: 1 }} />`')
    expect(lines.markdownHTML).not.toContain('::')
  })

  test('nested elements of one mesa: tag close in pairs', async () => {
    await compiled('<mesa:element this={"div"}>\n<mesa:element this={"p"}>\nx\n</mesa:element>\n</mesa:element>')
  })

  test('a frontmatter key no declaration can take is left off', async () => {
    const ctx = await compiled('---\nog-image: x.png\nclass: x\n"a b": 1\ntitle: A\n---\n# {title}')
    expect(ctx.frontmatter['og-image']).toBe('x.png')
  })
})

describe('drive helpers', () => {
  test('a holder pattern names one profile and no other', () => {
    const matches = (profile, holder) => new RegExp(holderPattern(profile)).test(`chrome --user-data-dir=${holder} --x`)
    expect(matches('/x/app', '/x/app')).toBe(true)
    expect(matches('/x/app', '/x/app-2')).toBe(false)
    expect(matches('/x/my+app[1]', '/x/my+app[1]')).toBe(true)
  })

  // A page and its CDP: the injected script and the evaluated bodies run in
  // one object standing for the page's globals.
  async function fakePage({ failSever = false } = {}) {
    class Socket {
      constructor() { this.readyState = 1; this.on = [] }
      addEventListener(_, fn) { this.on.push(fn) }
      close() { this.readyState = 3 }
    }
    const page = { WebSocket: Socket, navigator: { onLine: true } }
    const run = (body) => new Function('globalThis', 'navigator', 'WebSocket', body)(page, page.navigator, page.WebSocket)
    const net = await createNetwork({
      cmd: async (method, params) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') run(params.source)
        if (method === 'Network.emulateNetworkConditions') page.navigator.onLine = !params.offline
      },
      evaluate: async (body) => {
        if (failSever && body.includes('close(4000')) throw new Error('navigated')
        return run(body)
      },
    })
    return { page, net }
  }

  test('a subclass of WebSocket keeps its methods', async () => {
    const { page } = await fakePage()
    class Sub extends page.WebSocket { hello() { return 'hello' } }
    expect(new Sub('ws://x').hello()).toBe('hello')
  })

  test('waitOnline waits for a socket that was cut', async () => {
    const { page, net } = await fakePage()
    new page.WebSocket('ws://x')
    await net.withOffline(() => {})
    expect(await net.waitOnline({ tries: 1 })).toBe(false)
    new page.WebSocket('ws://x')
    expect(await net.waitOnline({ tries: 1 })).toBe(true)
  })

  test('withOffline restores the network when severing throws', async () => {
    const { page, net } = await fakePage({ failSever: true })
    await expect(net.withOffline(() => {})).rejects.toThrow('navigated')
    expect(page.navigator.onLine).toBe(true)
  })
})

describe('source maps', () => {
  const mapped = (source, generated) => buildSourceMap(source, generated, '/T.mesa')

  test('a name declared again by a later declarator or an export is not guessed', () => {
    const local = '  const count = a * 2'
    expect(mapped(`let a = 0, count = 1\n${local}x\n`, 'const $$sig_count = track(1)\n').mappings).toBe('')
    expect(mapped('export let count = 0\n  let count = total * 2\n', 'const $$sig_count = prop()\n').mappings).toBe('')
  })

  test('a name holding $ is mapped', () => {
    expect(mapped('let $x = 0\n', 'const $$sig_$x = track(0)\n')).not.toBeNull()
    expect(mapped('let y$ = 1\n', 'const $$sig_y$ = track(1)\n')).not.toBeNull()
  })
})

describe('small helpers', () => {
  test('an Object.prototype name is not a character reference', () => {
    expect(htmlEntitiesToText('&constructor; &toString;')).toBe('&constructor; &toString;')
  })

  test('settle runs the timers after one that throws', async () => {
    const clock = virtualClock(0)
    let ran = false
    clock.after(1, () => { throw new Error('boom') })
    clock.after(2, () => { ran = true })
    await expect(clock.settle()).rejects.toThrow('boom')
    expect(ran).toBe(true)
  })

  test('writing a value back after mutating what was read restores it', () => {
    const store = new Map()
    const before = { window: globalThis.window, localStorage: globalThis.localStorage }
    const env = [isBrowserClient(), isClient()]
    setRenderEnvironment(true, true)
    globalThis.localStorage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    }
    globalThis.window = { localStorage: globalThis.localStorage, addEventListener() {} }
    try {
      const p = persisted('pref', {})
      p.value = { a: 1 }
      p.value.a = 2
      p.value = { a: 1 }
      expect(p.value).toEqual({ a: 1 })
    } finally {
      Object.assign(globalThis, before)
      setRenderEnvironment(...env)
    }
  })
})
