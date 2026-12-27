/*
 * test/site-serve.test.js — the prerendered-site origin.
 *
 * `serveSite` exists because the three answers a static host gives for free are
 * the three a hand-rolled `createServer` in a test harness forgets, and then the
 * harness proves the site works under rules nothing in production applies. So
 * every case here is one of those answers, asked over a real socket against a
 * real directory.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { serveSite } from '../src/site/serve.js'
import { generateRedirects, parseRedirects } from '../src/postbuild/redirects.js'
import { generateHeaders, headerUnder, REVALIDATE } from '../src/postbuild/headers.js'

let DIR
let server

/** What `target: 'static'` emits: a directory per route, hashed assets beside. */
const FILES = {
  'index.html':                    '<h1>home</h1>',
  'about/index.html':              '<h1>about</h1>',
  'products/navy-tee/index.html':  '<h1>Navy Tee</h1>',
  'assets/index-A1b2C3d4.js':      'console.log(1)',
  'assets/style-99887766.css':     'body{}',
  // A real Vite name. The hash is base64url, so it may contain a `-`, and a
  // pattern that reads the hash as *no hyphens* calls this one unhashed.
  'assets/island-CatalogList-C_TQPJ-f.js': 'console.log(2)',
  // Not hashed, and eight characters of its name sit before the extension —
  // the shape that must NOT be cached for a year.
  'assets/my-file-name.js':        'console.log(3)',
  'robots.txt':                    'User-agent: *',
  // A binary a reader seeks into. A prerendered site carries podcast audio,
  // video and fonts, and every one of those is a range request.
  'media/clip.webp':               'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
  // A Luminous Heart image: `featured` is eight letters, the shape of a hash,
  // and the file is replaced at the same path (`FJS-2754`).
  'media/images/massage-featured.jpg': 'JPEG',
  '404.html':                      '<h1>no such page</h1>',
  // Big enough to be worth compressing — a real prerendered page is.
  'big/index.html':                '<h1>big</h1>' + '<p>lorem ipsum dolor sit amet</p>'.repeat(200),
}

const get = async (path, init) => fetch(`${server.url}${path}`, init)

beforeAll(async () => {
  DIR = mkdtempSync(join(tmpdir(), 'sierra-site-'))
  for (const [rel, body] of Object.entries(FILES)) {
    const full = join(DIR, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  server = await serveSite({ dir: DIR })
})

afterAll(async () => {
  await server?.close()
  rmSync(DIR, { recursive: true, force: true })
})

describe('the directory index', () => {
  test('a trailing-slash URL resolves to that directory index', async () => {
    // `trailingSlash: 'always'` emits about/index.html and every link says
    // `/about/`. A server that does not do this 404s every page but the root,
    // and the build looks broken when it is not.
    const res = await get('/about/')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('about')
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
  })

  test('the root is the root index', async () => {
    expect(await (await get('/')).text()).toContain('home')
  })

  test('a nested route resolves too', async () => {
    expect(await (await get('/products/navy-tee/')).text()).toContain('Navy Tee')
  })

  test('the same URL without its slash is the same page', async () => {
    // The commonest thing in a hand-typed or hand-written URL. A static host
    // redirects or serves the index; 404 is the one answer nobody expects.
    expect(await (await get('/about')).text()).toContain('about')
  })

  test('an exact file wins over treating its name as a directory', async () => {
    const res = await get('/robots.txt')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toMatch(/text\/plain/)
  })
})

describe('the cache answer', () => {
  test('HTML is revalidated — its URL is permanent and its bytes are a build artefact', async () => {
    const res = await get('/about/')
    expect(res.headers.get('cache-control')).toMatch(/max-age=0|no-cache|must-revalidate/)
    expect(res.headers.get('cache-control')).not.toMatch(/immutable/)
  })

  test('a hashed asset is immutable, because its name changes when it does', async () => {
    const res = await get('/assets/index-A1b2C3d4.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toMatch(/immutable/)
    expect(res.headers.get('content-type')).toMatch(/javascript/)
  })

  test('a hash containing a hyphen is still a hash', async () => {
    // Measured in `example`: the asset a build happened to put first in the
    // directory carried `C_TQPJ-f`, and the site served it must-revalidate.
    const res = await get('/assets/island-CatalogList-C_TQPJ-f.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toMatch(/immutable/)
  })

  test('a name that merely has hyphens in it is not', async () => {
    // The direction that costs something: a name wrongly called hashed is
    // cached for a year, and the only way back is to rename the file.
    const res = await get('/assets/my-file-name.js')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).not.toMatch(/immutable/)
  })

  test('a word shaped like a hash, outside assets/, is not', async () => {
    // Replacing this photo reached nobody who had loaded it: a year-long
    // immutable on a name that never changes.
    const res = await get('/media/images/massage-featured.jpg')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).not.toMatch(/immutable/)
  })

  test('a site rooted inside a directory named assets is not all hashed', async () => {
    // The question is where the file sits IN THE BUILD, so a disk path above
    // the root must not answer it.
    const parent = mkdtempSync(join(tmpdir(), 'sierra-site-root-'))
    const root   = join(parent, 'assets')
    mkdirSync(join(root, 'media'), { recursive: true })
    writeFileSync(join(root, 'media', 'hero-A1b2C3d4.jpg'), 'JPEG')
    const nested = await serveSite({ dir: root })
    try {
      const res = await fetch(`${nested.url}/media/hero-A1b2C3d4.jpg`)
      expect(res.status).toBe(200)
      expect(res.headers.get('cache-control')).not.toMatch(/immutable/)
    } finally {
      await nested.close()
      rmSync(parent, { recursive: true, force: true })
    }
  })

  test('getting the two backwards is the failure this pairs against', async () => {
    // Stated as one assertion so a change that makes both answers identical
    // fails here rather than in a browser a week later.
    const html  = (await get('/')).headers.get('cache-control')
    const asset = (await get('/assets/style-99887766.css')).headers.get('cache-control')
    expect(html).not.toBe(asset)
  })
})

describe('_headers, the cache rule as a host reads it', () => {
  // A host serving the files itself answers from `_headers`, never from
  // serveSite, so a drive passes on whatever the file says. Every file asked
  // both ways is the claim that they agree.
  let text
  beforeAll(async () => {
    await generateHeaders(DIR)
    text = readFileSync(join(DIR, '_headers'), 'utf8')
  })

  test('every file gets the answer serveSite sends', async () => {
    const paths = [...Object.keys(FILES).map(f => '/' + f), '/no-such-page/']
    const differ = []
    for (const p of paths) {
      const served = (await get(p)).headers.get('cache-control')
      const host   = headerUnder(text, p, 'Cache-Control')
      if (served !== host) differ.push(`${p}: served ${served}, host ${host}`)
    }
    expect(differ).toEqual([])
  })

  test('an unhashed name under assets/ is its own rule, after the splat', () => {
    expect(text).toContain('/assets/my-file-name.js\n  ! Cache-Control\n')
    expect(text.indexOf('/assets/*')).toBeLessThan(text.indexOf('/assets/my-file-name.js'))
  })

  test('a rule that did not detach would send both values joined', () => {
    // How Cloudflare reads two matches, asked of `wrangler dev`.
    const joined = '/*\n  Cache-Control: a\n/assets/*\n  Cache-Control: b\n'
    expect(headerUnder(joined, '/assets/x-AbCd1234.js', 'cache-control')).toBe('a, b')
  })

  test("the app's own file follows Sierra's rules verbatim", async () => {
    const root = mkdtempSync(join(tmpdir(), 'sierra-headers-'))
    writeFileSync(join(root, '_headers'), '/*\n  X-Frame-Options: DENY\n')
    expect(await generateHeaders(root)).toBe("_headers (1 rule from the cache rule, then the app's)")
    const out = readFileSync(join(root, '_headers'), 'utf8')
    expect(headerUnder(out, '/', 'X-Frame-Options')).toBe('DENY')
    expect(headerUnder(out, '/', 'Cache-Control')).toBe(REVALIDATE)
    rmSync(root, { recursive: true, force: true })
  })

  test('a preview build tells every path noindex, and a production build tells none', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sierra-headers-'))
    mkdirSync(join(root, 'assets'))
    writeFileSync(join(root, 'assets', 'index-A1b2C3d4.js'), '')
    expect(headerUnder(text, '/', 'X-Robots-Tag')).toBe(null)
    expect(await generateHeaders(root, { preview: true })).toBe('_headers (2 rules from the cache rule, noindex)')
    const out = readFileSync(join(root, '_headers'), 'utf8')
    for (const p of ['/', '/about/', '/assets/index-A1b2C3d4.js']) expect(headerUnder(out, p, 'X-Robots-Tag')).toBe('noindex')
    expect(headerUnder(out, '/assets/index-A1b2C3d4.js', 'Cache-Control')).toBe('public, max-age=31536000, immutable')
    rmSync(root, { recursive: true, force: true })
  })

  test("past Cloudflare's rule limit the build refuses, naming the files", async () => {
    const root = mkdtempSync(join(tmpdir(), 'sierra-headers-'))
    mkdirSync(join(root, 'assets'))
    writeFileSync(join(root, 'assets', 'index-A1b2C3d4.js'), '')
    for (let i = 0; i < 100; i++) writeFileSync(join(root, 'assets', `logo${i}.png`), '')
    await expect(generateHeaders(root)).rejects.toThrow(/100 unhashed files under assets\/ make 102 rules/)
    rmSync(root, { recursive: true, force: true })
  })
})

describe('the miss', () => {
  test("a miss gets the site's own 404 page, with a 404 status", async () => {
    // Both halves. A 404 page served with a 200 is a soft 404 — a crawler
    // indexes it, and every dead link becomes a page in the search results.
    const res = await get('/nope/')
    expect(res.status).toBe(404)
    expect(await res.text()).toContain('no such page')
    expect(res.headers.get('content-type')).toMatch(/text\/html/)
  })

  test('a site with no 404.html still answers 404, rather than hanging or 500ing', async () => {
    const bare = mkdtempSync(join(tmpdir(), 'sierra-site-bare-'))
    writeFileSync(join(bare, 'index.html'), '<h1>only</h1>')
    const s = await serveSite({ dir: bare })
    try {
      const res = await fetch(`${s.url}/missing/`)
      expect(res.status).toBe(404)
    } finally {
      await s.close()
      rmSync(bare, { recursive: true, force: true })
    }
  })
})

describe('what it refuses', () => {
  test('a path cannot walk out of the directory', async () => {
    // Served to the open internet by definition. `fetch` normalizes `..` out of
    // a URL, so the traversal is sent encoded — which is how it arrives in a
    // real attempt.
    const res = await fetch(`${server.url}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`)
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('root:')
  })

  test('a write verb is refused', async () => {
    const res = await get('/', { method: 'POST' })
    expect(res.status).toBe(405)
  })

  test('HEAD answers the headers and no body', async () => {
    const res = await get('/about/', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
    expect(res.headers.get('content-length')).toBe(String(FILES['about/index.html'].length))
  })

  test('a query string is not part of the path', async () => {
    expect((await get('/about/?utm_source=x')).status).toBe(200)
  })

  test('a URL that is not a URL is a 400, and the origin is still up (FJS-784)', async () => {
    // `decodeURIComponent('/%')` throws URIError. The decode sat outside any
    // try in an async handler, so one unauthenticated request was an unhandled
    // rejection — node exits the process on those, and a public origin went
    // down. The second assertion is the half that says the process survived; a
    // status-code-only test would miss it.
    expect((await get('/%')).status).toBe(400)
    expect((await get('/%zz')).status).toBe(400)
    expect((await get('/')).status).toBe(200)
  })

  test('a NUL byte is refused rather than truncating the path', async () => {
    // `/about/index.html\0.png` reaches the HTML through an extension check
    // that read `.png`.
    expect((await get('/about/index.html%00.png')).status).toBe(400)
  })
})

describe('a symlink out of the published directory (FJS-783)', () => {
  // `resolveFile` refused what a URL can SAY and never asked what the resolved
  // path IS. Junction settled this as `FJS-746` for its own static server;
  // `src/serve/served-path.js` is the rule, shared rather than copied.
  let ROOT, OUTSIDE, s

  beforeAll(async () => {
    OUTSIDE = mkdtempSync(join(tmpdir(), 'sierra-outside-'))
    writeFileSync(join(OUTSIDE, 'secret.txt'), 'OUTSIDE-SECRET')

    ROOT = mkdtempSync(join(tmpdir(), 'sierra-linked-'))
    mkdirSync(join(ROOT, 'assets'))
    writeFileSync(join(ROOT, 'index.html'), '<h1>home</h1>')
    writeFileSync(join(ROOT, 'assets', 'ordinary.txt'), 'ORDINARY')
    symlinkSync(join(OUTSIDE, 'secret.txt'), join(ROOT, 'assets', 'link.txt'))
    symlinkSync(OUTSIDE, join(ROOT, 'shared'))

    s = await serveSite({ dir: ROOT })
  })

  afterAll(async () => {
    await s?.close()
    rmSync(ROOT, { recursive: true, force: true })
    rmSync(OUTSIDE, { recursive: true, force: true })
  })

  test('a link to a file outside the root is not served', async () => {
    const res = await fetch(`${s.url}/assets/link.txt`)
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('OUTSIDE-SECRET')
  })

  test('a link to a DIRECTORY outside the root is not served either', async () => {
    const res = await fetch(`${s.url}/shared/secret.txt`)
    expect(res.status).toBe(404)
    expect(await res.text()).not.toContain('OUTSIDE-SECRET')
  })

  test('the ordinary file beside it is still served', async () => {
    // The negative control. A check that refused everything under `assets/`
    // would satisfy the two assertions above and break the site (`FJS-351`).
    const res = await fetch(`${s.url}/assets/ordinary.txt`)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ORDINARY')
    expect((await fetch(`${s.url}/`)).status).toBe(200)
  })

  test('a named directory IS published — the escape is declared, not global', async () => {
    // `dist/assets → /srv/shared/assets` is a real deployment. Refusing it with
    // no way to say otherwise is how a check like this gets turned off
    // wholesale, so the allowance is by name.
    const open = await serveSite({ dir: ROOT, allowOutside: [OUTSIDE] })
    try {
      const res = await fetch(`${open.url}/assets/link.txt`)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('OUTSIDE-SECRET')
    } finally {
      await open.close()
    }
  })
})

describe('what it does NOT send', () => {
  test('no CORS — this origin serves documents, not another origin’s resources', async () => {
    // Deliberate, and the opposite of the widget origin. A page's islands call
    // the API, and CORS is that server's answer to give. Sending `*` here would
    // be a header nobody needs, on the one surface a browser navigates to.
    const res = await get('/about/')
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  test('but it does refuse content sniffing', async () => {
    expect((await get('/about/')).headers.get('x-content-type-options')).toBe('nosniff')
  })
})

describe('a byte range', () => {
  // A static host answers these; this server did not, and did not say so. A
  // browser reading `Accept-Ranges` absent seeks by re-downloading, and a media
  // element that cannot seek at all is the visible symptom.

  test('the origin advertises ranges', async () => {
    expect((await get('/media/clip.webp')).headers.get('accept-ranges')).toBe('bytes')
  })

  test('a range answers 206 with those bytes and no others', async () => {
    const res = await get('/media/clip.webp', { headers: { range: 'bytes=3-7' } })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 3-7/26')
    expect(await res.text()).toBe('DEFGH')
  })

  test('an open-ended range runs to the end', async () => {
    const res = await get('/media/clip.webp', { headers: { range: 'bytes=23-' } })
    expect(res.status).toBe(206)
    expect(await res.text()).toBe('XYZ')
  })

  test('a suffix range is the LAST n bytes', async () => {
    const res = await get('/media/clip.webp', { headers: { range: 'bytes=-3' } })
    expect(await res.text()).toBe('XYZ')
  })

  test('a range past the end is 416, not a 200 with the whole file', async () => {
    const res = await get('/media/clip.webp', { headers: { range: 'bytes=99-200' } })
    expect(res.status).toBe(416)
    expect(res.headers.get('content-range')).toBe('bytes */26')
  })

  test('a header that is not a range is ignored, and the file comes back whole', async () => {
    // The negative control: a parser that treated anything unparseable as a
    // refusal would break every ordinary request for the same file.
    const res = await get('/media/clip.webp', { headers: { range: 'pages=1-2' } })
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ABCDEFGHIJKLMNOPQRSTUVWXYZ')
  })

  test('a request with no Range at all is still 200', async () => {
    const res = await get('/media/clip.webp')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('ABCDEFGHIJKLMNOPQRSTUVWXYZ')
  })
})

describe('a verb this origin does not serve', () => {
  test('a write verb is 405 CARRYING Allow', async () => {
    // `FJS-753`'s shape: a 405 that does not say what is allowed tells a caller
    // only that they were wrong.
    const res = await get('/about/', { method: 'POST' })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
  })

  test('an unclaimed OPTIONS is 204, not an error', async () => {
    const res = await get('/about/', { method: 'OPTIONS' })
    expect(res.status).toBe(204)
    expect(res.headers.get('allow')).toBe('GET, HEAD, OPTIONS')
  })

  test('…and GET and HEAD still work — the gate is not a refusal of everything', async () => {
    expect((await get('/about/')).status).toBe(200)
    expect((await get('/about/', { method: 'HEAD' })).status).toBe(200)
  })
})

describe('what travels compressed', () => {
  test('an HTML page is gzipped for a caller that asked', async () => {
    const res = await get('/big/', { headers: { 'accept-encoding': 'gzip' } })
    expect(res.headers.get('content-encoding')).toBe('gzip')
    expect(res.headers.get('vary')).toBe('Accept-Encoding')
    expect(await res.text()).toBe(FILES['big/index.html'])
  })

  test('and is sent whole to one that did not', async () => {
    const res = await get('/big/', { headers: { 'accept-encoding': 'identity' } })
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(await res.text()).toBe(FILES['big/index.html'])
  })

  test('a compressed answer carries no range header pair', async () => {
    // The two must not combine: a range's offsets are into the identity bytes,
    // so a compressed slice answers a different question from the one asked.
    const res = await get('/big/', {
      headers: { 'accept-encoding': 'gzip', range: 'bytes=0-9' },
    })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(await res.text()).toBe(FILES['big/index.html'].slice(0, 10))
  })
})

describe('the port it answers on', () => {
  test('asking for 0 gives a real port back, so parallel drives cannot collide', async () => {
    const s = await serveSite({ dir: DIR, port: 0 })
    try {
      expect(s.port).toBeGreaterThan(0)
      expect(s.url).toContain(String(s.port))
    } finally {
      await s.close()
    }
  })
})

describe('_redirects (FJS-2717)', () => {
  // A redirect route emits no page, so its line in `_redirects` is its only
  // answer. A server that serves the file answers 404 where the host answers
  // 301, and no drive can prove a redirect. The file is written by the build's
  // own emitter, so the reader is tested against what the writer produces.
  let ROOT, s

  beforeAll(async () => {
    ROOT = mkdtempSync(join(tmpdir(), 'sierra-redirects-'))
    mkdirSync(join(ROOT, 'new'))
    mkdirSync(join(ROOT, 'shadowed'))
    writeFileSync(join(ROOT, 'index.html'), '<h1>home</h1>')
    writeFileSync(join(ROOT, 'new', 'index.html'), '<h1>new</h1>')
    writeFileSync(join(ROOT, 'shadowed', 'index.html'), '<h1>stale</h1>')
    writeFileSync(join(ROOT, '_headers'), '/*\n  X-Frame-Options: DENY\n')
    writeFileSync(join(ROOT, '404.html'), '<h1>no such page</h1>')
    await generateRedirects([['/old/', '/new/'], ['/shadowed/', '/new/']], ROOT)
    s = await serveSite({ dir: ROOT })
  })

  afterAll(async () => {
    await s?.close()
    rmSync(ROOT, { recursive: true, force: true })
  })

  const hop = (path, init) => fetch(`${s.url}${path}`, { redirect: 'manual', ...init })

  test('a declared redirect answers 301 with its target', async () => {
    const res = await hop('/old/')
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe('/new/')
  })

  test('the path without its slash is the same rule, as it is the same page', async () => {
    expect((await hop('/old')).status).toBe(301)
  })

  test('the query string travels with it', async () => {
    const res = await hop('/old/?utm_source=x&b=2')
    expect(res.headers.get('location')).toBe('/new/?utm_source=x&b=2')
  })

  test('HEAD redirects too', async () => {
    expect((await hop('/old/', { method: 'HEAD' })).status).toBe(301)
  })

  test('a rule wins over a file at its path, as it does on the host', async () => {
    const res = await hop('/shadowed/')
    expect(res.status).toBe(301)
  })

  test('_redirects and _headers are configuration, never served', async () => {
    for (const path of ['/_redirects', '/_headers']) {
      const res = await hop(path)
      expect(res.status).toBe(404)
      const body = await res.text()
      expect(body).toContain('no such page')
      expect(body).not.toContain('/new/')
    }
  })

  test('a site with no _redirects serves as before', async () => {
    expect((await get('/about/')).status).toBe(200)
  })

  test('the compiled form honors it from the files map', async () => {
    const files = new Map([
      ['index.html', join(ROOT, 'index.html')],
      ['_redirects', join(ROOT, '_redirects')],
    ])
    const c = await serveSite({ files })
    try {
      const res = await fetch(`${c.url}/old/`, { redirect: 'manual' })
      expect(res.status).toBe(301)
      expect((await fetch(`${c.url}/_redirects`)).status).toBe(404)
    } finally {
      await c.close()
    }
  })
})

describe('a rebuild in place under a running server (FJS-3122)', () => {
  // Pages are resolved per request, so the rules must be too: a renamed post's
  // old address answered 404 until restart while its new one was already served.
  let root, s
  const hop = (path) => fetch(`${s.url}${path}`, { redirect: 'manual' })

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'sierra-redirects-rebuild-'))
    mkdirSync(join(root, 'a'))
    writeFileSync(join(root, 'a', 'index.html'), '<h1>a</h1>')
    s = await serveSite({ dir: root })
  })

  afterAll(async () => {
    await s?.close()
    rmSync(root, { recursive: true, force: true })
  })

  test('a _redirects written after start is followed', async () => {
    expect((await hop('/a/')).status).toBe(200)

    rmSync(join(root, 'a'), { recursive: true })
    mkdirSync(join(root, 'a-a'))
    writeFileSync(join(root, 'a-a', 'index.html'), '<h1>a-a</h1>')
    await generateRedirects([['/a/', '/a-a/']], root)

    const res = await hop('/a/')
    expect(res.status).toBe(301)
    expect(res.headers.get('location')).toBe('/a-a/')
  })

  test('a rewritten _redirects replaces the rules, and a removed one clears them', async () => {
    rmSync(join(root, '_redirects'))
    await generateRedirects([['/b/', '/a-a/']], root)
    utimesSync(join(root, '_redirects'), new Date(), new Date(Date.now() + 5000))
    expect((await hop('/a/')).status).toBe(404)
    expect((await hop('/b/')).status).toBe(301)

    rmSync(join(root, '_redirects'))
    expect((await hop('/b/')).status).toBe(404)
  })

  test('a rebuilt file with a rule it cannot answer keeps the previous rules', async () => {
    await generateRedirects([['/c/', '/a-a/']], root)
    expect((await hop('/c/')).status).toBe(301)
    writeFileSync(join(root, '_redirects'), '/c/  /a-a/  301\n/blog/*  /news/:splat  301\n')
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await hop('/c/')).status).toBe(301)
      expect(quiet).toHaveBeenCalledOnce()
      await hop('/c/')
      expect(quiet).toHaveBeenCalledOnce()
    } finally {
      quiet.mockRestore()
    }
  })
})

describe('a _redirects rule serveSite cannot answer is refused at start', () => {
  test('the exact-path shapes parse, status defaulting to 302 as on the host', () => {
    const rules = parseRedirects('# c\n\n/a/  /b/  301\n/c  https://x.test/d\n/a  /z/  308\n')
    expect(rules.get('/a')).toEqual({ to: '/b/', status: 301 })
    expect(rules.get('/c')).toEqual({ to: 'https://x.test/d', status: 302 })
  })

  test.each([
    ['/blog/*  /news/:splat  301',  'a splat'],
    ['/p/:slug  /q/:slug  301',     'a placeholder'],
    ['/a  https://x.test/b  200',   'a 200 rewrite to anything but one path'],
    ['/p/:slug  /q/:slug  200',     'a 200 rewrite to anything but one path'],
    ['/*  /index.html  200',        'a rewrite the host drops as a loop'],
    ['/a  /b  301!',                'status 301!'],
    ['/a  id=:id  /b  301',         'a query match'],
    ['https://x.test/a  /b  301',   'not a path'],
    ['/a',                          'no TO'],
  ])('%s', (line, why) => {
    expect(() => parseRedirects(line)).toThrow(why)
  })

  test('the refusal names the line, and the server never listens', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sierra-redirects-bad-'))
    writeFileSync(join(root, 'index.html'), '<h1>home</h1>')
    writeFileSync(join(root, '_redirects'), '/ok/  /new/  301\n/blog/*  /news/:splat  301\n')
    try {
      await expect(serveSite({ dir: root })).rejects.toThrow('_redirects line 2')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
