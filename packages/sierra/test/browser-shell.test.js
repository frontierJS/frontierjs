/**
 * test/browser-shell.test.js — a static build publishes a route it did not
 * prerender (FJS-5006)
 *
 * Without a page of its own such a route answers 404 and its bundle is pruned.
 * A real build here, and serveSite reading the `_redirects` it wrote; whether
 * the bundle then draws the route is the browser drive's to prove.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdir, writeFile, readFile, readdir, rm } from 'fs/promises'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { build } from 'vite'
import { Window } from 'happy-dom'

import { createSierraViteConfig } from '../src/build/index.js'
import { shellTarget } from '../src/build/browser-shell.js'
import { generateRewrites, parseRedirects, matchRedirect } from '../src/postbuild/redirects.js'
import { serveSite } from '../src/site/serve.js'
import { tmpDir } from './tmp.js'

const TMP = join(dirname(fileURLToPath(import.meta.url)), 'tmp-browser-shell')

async function writeAll(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content, 'utf8')
  }
}

const app = {
  'index.html':
    '<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>t</title></head>\n' +
    '<body><div id="app"></div><script type="module" src="virtual:sierra"></script></body></html>\n',
  'src/routes/_module.mesa': '<main id="main"><slot /></main>\n',
  'src/routes/index.md': '---\ntitle: Home\n---\n\nHome.\n',
}

async function buildApp(name, files, config = {}) {
  const dir = join(TMP, name)
  const all = { ...app, ...files }
  if (files['src/routes/index.mesa']) delete all['src/routes/index.md']
  await writeAll(dir, all)
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await build({
      ...createSierraViteConfig({ target: 'static', routesDir: 'src/routes', outDir: 'dist', ...config }),
      root: dir, logLevel: 'silent',
    })
    return { dist: join(dir, 'dist'), logged: log.mock.calls.flat().join('\n') }
  } finally {
    log.mockRestore()
  }
}

async function pageAt(dist, file) {
  const doc = new Window().document
  doc.write(await readFile(join(dist, file), 'utf8'))
  return doc
}

beforeAll(() => rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
afterAll(() => rm(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

describe('where a shell goes', () => {
  test('a fixed route at its own URL, a pattern beside it, the catch-all as the 404', () => {
    expect(shellTarget({ path: '/portal/' })).toEqual({ file: 'portal/index.html', rewrites: [] })
    expect(shellTarget({ path: '/portal/:my-id/edit/' })).toEqual({
      file: 'portal/_my-id/edit/index.html',
      rewrites: [
        ['/portal/:p_my_id/edit', '/portal/_my-id/edit/'],
        ['/portal/:p_my_id/edit/', '/portal/_my-id/edit/'],
      ],
    })
    expect(shellTarget({ path: '/docs/*', params: ['rest'] }))
      .toEqual({ file: 'docs/_rest/index.html', rewrites: [['/docs/*', '/docs/_rest/']] })
    expect(shellTarget({ path: '/*', params: ['404'] })).toEqual({ file: '404.html', rewrites: [] })
  })
})

describe('a build with browser-rendered routes', () => {
  let out, site

  beforeAll(async () => {
    out = await buildApp('app', {
      'public/_redirects': '/old/  /  301\n/blog/*  /  302\n',
      'src/routes/live.mesa': '---\ntitle: Live\nrender: spa\n---\n<p>live</p>\n',
      'src/routes/live.meta.js': 'export async function load() { return { from: "spa-loader-marker" } }\n',
      'src/routes/portal/[slug].mesa': '---\ntitle: Portal\nrender: spa\n---\n<p>portal</p>\n',
      'src/routes/portal/help.md': '---\ntitle: Help\n---\n\nHelp.\n',
      'src/routes/throws.mesa': '---\ntitle: Throws\n---\n<script>\n  const w = window.nothing.here\n</script>\n<p>{w}</p>\n',
      'src/routes/data.mesa': '---\ntitle: Data\n---\n<p>data</p>\n',
      'src/routes/data.meta.js': 'export async function load() { return "built-loader-marker".missing() }\n',
      'src/routes/[...404].mesa': '---\ntitle: Lost\n---\n<p>lost</p>\n',
    }, { siteUrl: 'https://x.test', document: { titleTemplate: '%s | Acme' } })
    // The server's own reader parses _redirects, so a line it cannot answer fails here.
    await writeFile(join(out.dist, '_redirects'),
      (await readFile(join(out.dist, '_redirects'), 'utf8')).replace('/blog/*  /  302\n', ''))
    site = await serveSite({ dir: out.dist, host: '127.0.0.1' })
  }, 120_000)
  afterAll(() => site?.close())

  test('each shell loads an entry the prune kept, in the site\'s document', async () => {
    for (const [file, title] of [
      ['live/index.html', 'Live | Acme'], ['portal/_slug/index.html', 'Portal | Acme'],
      ['throws/index.html', 'Throws | Acme'], ['404.html', 'Lost | Acme'],
    ]) {
      const doc = await pageAt(out.dist, file)
      expect(doc.title).toBe(title)
      expect(doc.querySelector('#app')).not.toBeNull()
      expect(doc.querySelectorAll('.skip-link').length).toBe(1)
      const src = doc.querySelector('script[type=module]').getAttribute('src')
      expect(await readdir(join(out.dist, 'assets'))).toContain(src.split('/').pop())
    }
  })

  test('a pattern\'s shell claims no canonical address', async () => {
    const canonical = async (file) => (await pageAt(out.dist, file)).querySelector('link[rel=canonical]')?.getAttribute('href')
    expect(await canonical('live/index.html')).toBe('https://x.test/live/')
    expect(await canonical('portal/_slug/index.html')).toBeUndefined()
  })

  test('the pattern answers 200 with the shell, and a published page under it is itself', async () => {
    const title = async (path) => {
      const res = await fetch(site.url + path)
      return [res.status, /<title>([^<]*)/.exec(await res.text())?.[1]]
    }
    expect(await title('/portal/abc123/')).toEqual([200, 'Portal | Acme'])
    expect(await title('/portal/abc123')).toEqual([200, 'Portal | Acme'])
    expect(await title('/portal/help/')).toEqual([200, 'Help | Acme'])
    expect(await title('/live/')).toEqual([200, 'Live | Acme'])
    expect(await title('/nowhere/')).toEqual([404, 'Lost | Acme'])
    expect((await fetch(site.url + '/old/', { redirect: 'manual' })).status).toBe(301)
  })

  test('the build names every one, why, and what serves it', () => {
    expect(out.logged).toMatch(/· \/live\/ — `render: spa`\n\s+served by live\/index\.html/)
    expect(out.logged).toMatch(/· \/portal\/:slug\/ — `render: spa`\n\s+served by portal\/_slug\/index\.html, reached by/)
    expect(out.logged).toMatch(/· \/throws\/ — render failed/)
    expect(out.logged).toMatch(/· \/data\/ — load\(\) threw[\s\S]*?`data` is null/)
  })

  test('a bundle Vite minified is not reported as minified afterwards', () => {
    expect(out.logged).not.toContain('] Minified ')
  })

  test('only a route that wrote `render: spa` ships its load()', async () => {
    const files = (await readdir(join(out.dist, 'assets'))).filter((f) => f.endsWith('.js'))
    const code = (await Promise.all(files.map((f) => readFile(join(out.dist, 'assets', f), 'utf8')))).join('\n')
    expect(code).toContain('spa-loader-marker')
    expect(code).not.toContain('built-loader-marker')
  })
})

describe('a package with a Sierra of its own', () => {
  test('its imports reach the Sierra running the build, so there is one `page`', async () => {
    // Outside this package, whose own files resolve Sierra to itself anyway.
    const preset = tmpDir('sierra-preset-')
    await writeAll(preset, {
      'node_modules/@frontierjs/sierra/package.json':
        '{ "name": "@frontierjs/sierra", "type": "module", "exports": { "./router": "./router.js" } }',
      'node_modules/@frontierjs/sierra/router.js': 'export const page = { pathname: "second-sierra-marker" }\n',
      'where.js': 'import { page } from "@frontierjs/sierra/router"\nexport const where = () => `at:${page.pathname}`\n',
    })
    const { dist } = await buildApp('two-sierras', {
      'src/routes/live.mesa':
        `---\nrender: spa\n---\n<script>\n  import { where } from '${preset}/where.js'\n</script>\n<p>{where()}</p>\n`,
    })
    const files = (await readdir(join(dist, 'assets'))).filter((f) => f.endsWith('.js'))
    const code = (await Promise.all(files.map((f) => readFile(join(dist, 'assets', f), 'utf8')))).join('\n')
    expect(code).toContain('at:')
    expect(code).not.toContain('second-sierra-marker')
  }, 120_000)
})

describe('what the route tree does not predict', () => {
  test('a home page that throws is served by Vite\'s index.html, minified', async () => {
    const { dist, logged } = await buildApp('home', {
      'src/routes/index.mesa': '<script>\n  const w = window.nothing.here\n</script>\n<p>{w}</p>\n',
    })
    const doc = await pageAt(dist, 'index.html')
    expect(doc.title).toBe('t')
    const src = doc.querySelector('script[type=module]').getAttribute('src')
    expect((await readFile(join(dist, src), 'utf8')).split('\n').length).toBeLessThan(100)
    expect(logged).toMatch(/· \/ — render failed[\s\S]*served by index\.html/)
  }, 120_000)

  test('an undeclared route that throws keeps the bundle, minified', async () => {
    const { dist, logged } = await buildApp('surprise', {
      'src/routes/throws.mesa': '<script>\n  const w = window.nothing.here\n</script>\n<p>{w}</p>\n',
    })
    const src = (await pageAt(dist, 'throws/index.html')).querySelector('script[type=module]').getAttribute('src')
    const code = await readFile(join(dist, src), 'utf8')
    expect(code).not.toContain('//#region')
    expect(code.split('\n').length).toBeLessThan(100)
    expect(logged).toMatch(/Minified \d+ script\(s\) after the build/)
    expect(logged.split('\n').find((l) => l.includes('] Minified '))).toContain(src.split('/').pop())
    expect(logged).not.toContain('(built without a minifier')
  }, 120_000)

  test('a declared catch-all beside a 404 page is refused by name', async () => {
    await expect(buildApp('two-404s', {
      'src/routes/404.md': '---\ntitle: Gone\n---\n\nGone.\n',
      'src/routes/[...rest].mesa': '---\nrender: spa\n---\n<p>rest</p>\n',
    })).rejects.toThrow(/render: spa.*nowhere to publish it: 404/s)
  }, 120_000)

  test('an index.html that starts no client script is refused by name', async () => {
    await expect(buildApp('no-entry', {
      'index.html': '<!DOCTYPE html>\n<html><head><title>t</title></head><body></body></html>\n',
      'src/routes/live.mesa': '---\nrender: spa\n---\n<p>live</p>\n',
    })).rejects.toThrow(/\/live\/ is rendered in the browser.*no client script/s)
  }, 120_000)
})

describe('the lines in _redirects', () => {
  test('published paths first, then the pattern, both ahead of the app\'s own fallback', async () => {
    const dir = join(TMP, 'lines')
    await writeAll(dir, {
      '_redirects': '/old  /new  301\n/*  /home/  200\n',
      'robots.txt': '', 'about/index.html': '', '_page/index.html': '', 'deep/er/index.html': '',
    })
    await generateRewrites([['/:page', '/_page/'], ['/:page/', '/_page/']], dir)
    const text = await readFile(join(dir, '_redirects'), 'utf8')
    expect(text.split('\n').filter((l) => l.startsWith('/')).map((l) => l.replace(/\s+/g, ' '))).toEqual([
      '/old /new 301',
      '/about /about/ 200', '/about/ /about/ 200', '/robots.txt /robots.txt 200',
      '/:page /_page/ 200', '/:page/ /_page/ 200',
      '/* /home/ 200',
    ])
    const rules = parseRedirects(text)
    expect(matchRedirect(rules, '/about/').to).toBe('/about/')
    expect(matchRedirect(rules, '/x/').to).toBe('/_page/')
    expect(matchRedirect(rules, '/x/y').to).toBe('/home/')
  })

  test('a pattern the app states too is refused', async () => {
    const dir = join(TMP, 'twice')
    await writeAll(dir, { '_redirects': '/p/:id  /q/  200\n' })
    await expect(generateRewrites([['/p/:id', '/p/_id/']], dir)).rejects.toThrow('/p/:id')
  })

  const rules = (n, line) => Array.from({ length: n }, (_, i) => line(i)).join('\n') + '\n'
  const lineOf = { exact: (i) => `/old-${i}  /  301`, pattern: (i) => `/gone-${i}/*  /  301` }
  const route = [['/p/:id', '/p/_id/'], ['/p/:id/', '/p/_id/']]

  test('exact rules past what the host reads are refused, naming the route and the count', async () => {
    const dir = join(TMP, 'exact')
    // /p/help is two lines, one per spelling.
    await writeAll(dir, { '_redirects': rules(1998, lineOf.exact), 'p/help/index.html': '' })
    await expect(generateRewrites(route, dir)).resolves.toContain('2 published paths kept')

    const before = rules(1999, lineOf.exact)
    await writeAll(dir, { '_redirects': before })
    const other = [['/q/:id', '/q/_id/']]
    await expect(generateRewrites([...other, ...route], dir))
      .rejects.toThrow(/needs 2001 exact rules.*reads 2000\. \/p\/:id, .*\/p\/_id\/, covers 2 /)
    expect(await readFile(join(dir, '_redirects'), 'utf8')).toBe(before)
  })

  test('pattern rules past what the host reads are refused, counting the app\'s own', async () => {
    const dir = join(TMP, 'patterns')
    await writeAll(dir, { '_redirects': rules(98, lineOf.pattern) })
    await expect(generateRewrites(route, dir)).resolves.toContain('2 rewrites')

    // The host holds an exact line below a pattern to the pattern limit.
    await writeAll(dir, { '_redirects': rules(98, lineOf.pattern) + '/late  /  301\n' })
    await expect(generateRewrites(route, dir))
      .rejects.toThrow(/needs 101 pattern rules.*reads 100: 2 reach .* 99 are the app's own.*skip is \/late, in the app's own/)

    await writeAll(dir, { '_redirects': '' })
    const many = Array.from({ length: 51 }, (_, i) => [[`/r${i}/:id`, `/r${i}/_id/`], [`/r${i}/:id/`, `/r${i}/_id/`]]).flat()
    await expect(generateRewrites(many, dir)).rejects.toThrow(/needs 102 pattern rules.*skip is \/r50\/:id, the route served by \/r50\/_id\//)
  })
})
