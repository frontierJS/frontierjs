/**
 * test/prerender.test.js — the static-render emitter.
 *
 * `target: 'static'` accepted the config, threw a helpful error on an unknown
 * target, and then produced a plain SPA: one index.html, no prerendered route,
 * no warning. The declaration layer around it was real — `render: static`
 * frontmatter, `getStaticPaths()` companions, and a scanner check that fails
 * the build when a dynamic static route lacks one — but nothing consumed any
 * of it.
 *
 * These cover the pieces that decide what lands on disk.
 */

import { describe, test, expect } from 'vitest'
import { resolve, dirname, sep } from 'path'
import { fileURLToPath } from 'url'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs'

import {
  fillPath, outputFileFor, composeWrapper, layoutChainFor,
  pathsForRoute, wrapDocument, prerenderRoutes,
  applyTitleTemplate, pageHeadDefaults,
} from '../src/build/prerender.js'
import { tmpDir } from './tmp.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('fillPath', () => {
  test('substitutes a single param', () => {
    expect(fillPath('/blog/:slug/', { slug: 'hello' })).toBe('/blog/hello/')
  })

  test('substitutes several params', () => {
    expect(fillPath('/:a/x/:b/', { a: '1', b: '2' })).toBe('/1/x/2/')
  })

  test('throws when a param is missing rather than emitting a literal ":slug" path', () => {
    expect(() => fillPath('/blog/:slug/', {})).toThrow(/missing param 'slug'/)
  })

  test('leaves a static path alone', () => {
    expect(fillPath('/about/', {})).toBe('/about/')
  })

  // A param fills ONE path segment, and the filled path is joined onto outDir.
  // `getStaticPaths()` returns whatever a database column holds.

  test('a param that is a path is refused, naming the route and the value', () => {
    // `join` resolves `..` normally, so this wrote an HTML file outside the
    // build output — on the build machine's disk.
    expect(() => fillPath('/products/:slug/', { slug: '../../../../etc/cron.d/evil' }))
      .toThrow(/slug.*products.*etc\/cron\.d\/evil/s)
    expect(() => fillPath('/products/:slug/', { slug: 'a/b' })).toThrow(/not a segment/)
    expect(() => fillPath('/products/:slug/', { slug: '..' })).toThrow(/directory reference/)
  })

  test('an EMPTY param is refused, because it overwrites the parent page', () => {
    // The quiet half of the same defect: '' fills to /products//, which
    // collapses to products/index.html — the catalog's own page, replaced by
    // one product, build exit 0, a tick printed beside it. A nullable slug
    // column or an import that did not fill one is all it takes.
    expect(() => fillPath('/products/:slug/', { slug: '' })).toThrow(/empty/)
  })

  test('an ordinary slug still fills — including one with hyphens and unicode', () => {
    // The negative control: a check that refused every param satisfies the two
    // rows above and emits no catalog at all (`FJS-351`).
    expect(fillPath('/products/:slug/', { slug: 'navy-tee' })).toBe('/products/navy-tee/')
    expect(fillPath('/products/:slug/', { slug: 'caf\u00e9-au-lait' })).toBe('/products/caf\u00e9-au-lait/')
    expect(fillPath('/products/:id/', { id: 42 })).toBe('/products/42/')
  })
})

describe('outputFileFor', () => {
  test('maps a directory path to index.html', () => {
    expect(outputFileFor('/about/')).toBe('about/index.html')
  })

  test('maps root to the top-level index.html', () => {
    expect(outputFileFor('/')).toBe('index.html')
  })

  test('handles a nested path', () => {
    expect(outputFileFor('/blog/hello-world/')).toBe('blog/hello-world/index.html')
  })

  test('tolerates a missing trailing slash', () => {
    expect(outputFileFor('/about')).toBe('about/index.html')
  })
})

describe('composeWrapper', () => {
  test('renders the page directly when there is no layout', () => {
    const out = composeWrapper('/app/routes/index.mesa', [])
    expect(out).toContain('import Page from "/app/routes/index.mesa"')
    expect(out).toContain('<Page {data} />')
    expect(out).not.toContain('{#snippet')
  })

  // A `<slot />` layout and a `{@render children?.()}` layout both read the
  // `children` prop (`FJS-D668`), so element children would only repeat it.
  test('passes children as the prop alone', () => {
    const out = composeWrapper('/app/routes/index.mesa', ['/app/routes/_module.mesa'])
    expect(out).toContain('{#snippet s0()}')
    expect(out).toContain('<L0 children={s0} />')
    expect(out).not.toContain('{@render s0()}')
  })

  test('does not repeat the wrapped body', () => {
    const out = composeWrapper('/app/routes/index.mesa', ['/app/routes/_module.mesa'])
    expect(out.match(/<Page \{data\} \/>/g)).toHaveLength(1)
  })

  test('nests one snippet per layout, innermost declared first', () => {
    const out = composeWrapper('/app/routes/a/index.mesa', [
      '/app/routes/_module.mesa',
      '/app/routes/a/_module.mesa',
    ])
    expect(out).toContain('import L0 from "/app/routes/_module.mesa"')
    expect(out).toContain('import L1 from "/app/routes/a/_module.mesa"')
    // L1 (inner) wraps the page; L0 (outer) wraps L1.
    expect(out).toContain('<L0 children={s0} />')
    // s0's body references s1, so s1 must be declared first — the other order
    // compiles and then throws "s1 is not defined" at render time.
    expect(out.indexOf('{#snippet s1()}')).toBeLessThan(out.indexOf('{#snippet s0()}'))
    expect(out.indexOf('{#snippet s0()}')).toBeLessThan(out.indexOf('<L0 children={s0} />'))
  })

  test('declares the data prop the page receives', () => {
    expect(composeWrapper('/p.mesa', [])).toContain('export let data = null')
  })
})

describe('layoutChainFor', () => {
  function fixture() {
    const dir = tmpDir('sierra-layouts-')
    const routes = resolve(dir, 'src/routes')
    mkdirSync(resolve(routes, 'leads'), { recursive: true })
    writeFileSync(resolve(routes, '_module.mesa'), '<slot />')
    writeFileSync(resolve(routes, 'leads/_module.mesa'), '<slot />')
    writeFileSync(resolve(routes, 'leads/index.mesa'), '<h1>x</h1>')
    writeFileSync(resolve(routes, 'index.mesa'), '<h1>home</h1>')
    return routes
  }

  test('collects every layout up the tree, outermost first', () => {
    const routes = fixture()
    const chain = layoutChainFor(resolve(routes, 'leads/index.mesa'), routes)
    // The node's own `layout` field carries only the NEAREST layout; using it
    // alone would drop the root chrome from every nested prerendered page.
    expect(chain).toHaveLength(2)
    expect(chain[0]).toContain('routes/_module.mesa')
    expect(chain[1]).toContain('routes/leads/_module.mesa')
  })

  test('returns just the root layout for a top-level route', () => {
    const routes = fixture()
    expect(layoutChainFor(resolve(routes, 'index.mesa'), routes)).toHaveLength(1)
  })

  test('a _module.md is a layout, as the scanner classifies it (FJS-1902)', () => {
    const dir = tmpDir('sierra-md-layouts-')
    const routes = resolve(dir, 'content/pages')
    mkdirSync(resolve(routes, 'services'), { recursive: true })
    writeFileSync(resolve(routes, '_module.md'), '---\nlayout: Page\n---\n\n<slot />')
    writeFileSync(resolve(routes, 'services/_module.md'), '<slot />')
    writeFileSync(resolve(routes, 'services/index.md'), '# Services')
    const chain = layoutChainFor(resolve(routes, 'services/index.md'), routes)
    expect(chain).toHaveLength(2)
    expect(chain[0]).toMatch(/pages\/_module\.md$/)
    expect(chain[1]).toMatch(/pages\/services\/_module\.md$/)
  })

  test('a _module.md with no body wraps nothing (FJS-D1240)', () => {
    const dir = tmpDir('sierra-md-passthrough-')
    const routes = resolve(dir, 'content/routes')
    mkdirSync(resolve(routes, 'thank-you'), { recursive: true })
    writeFileSync(resolve(routes, '_module.md'), '<slot />')
    writeFileSync(resolve(routes, 'thank-you/_module.md'), '---\nrobots: noindex,nofollow\n---\n')
    writeFileSync(resolve(routes, 'thank-you/index.md'), 'Thank you.')
    const chain = layoutChainFor(resolve(routes, 'thank-you/index.md'), routes)
    expect(chain).toHaveLength(1)
    expect(chain[0]).toMatch(/routes\/_module\.md$/)
  })

  test('returns an empty chain when there are no layouts', () => {
    const dir = tmpDir('sierra-nolayout-')
    const routes = resolve(dir, 'src/routes')
    mkdirSync(routes, { recursive: true })
    writeFileSync(resolve(routes, 'index.mesa'), '<h1>x</h1>')
    expect(layoutChainFor(resolve(routes, 'index.mesa'), routes)).toEqual([])
  })
})

describe('wrapDocument', () => {
  test('emits a complete document', () => {
    const out = wrapDocument('<h1>hi</h1>', { title: 'Page' })
    expect(out).toMatch(/^<!DOCTYPE html>/)
    expect(out).toContain('<title>Page</title>')
    expect(out).toContain('<h1>hi</h1>')
  })

  // FJS-4585: an inline <style> is refused by style-src 'self', which left a
  // prerendered page with no component CSS at all.
  test('links scoped CSS as a content-hashed sheet, and inlines none', () => {
    const sheets = new Map()
    const out = wrapDocument('<p></p>', { css: '.a{color:red}', base: '/app/', sheets })
    const href = out.match(/<link rel="stylesheet" href="\/app\/(assets\/page-[A-Za-z0-9_-]{8}\.css)">/)
    expect(href).not.toBeNull()
    expect(sheets.get(href[1])).toBe('.a{color:red}')
    expect(out).not.toContain('<style')
    expect(wrapDocument('<p></p>', { css: '.a{color:red}' })).toContain(href[1])
  })

  test('omits the page sheet when there is no CSS', () => {
    expect(wrapDocument('<p></p>', {})).not.toMatch(/<style|assets\/page-/)
  })

  test('a description is emitted as a meta tag, escaped', () => {
    const out = wrapDocument('', { description: 'Tees & mugs for "shippers"' })
    expect(out).toContain('<meta name="description" content="Tees &amp; mugs for &quot;shippers&quot;">')
  })

  test('no description means no tag at all', () => {
    // Not an empty one. `content=""` is a page telling a crawler it has no
    // description, which is worse than saying nothing and letting it read the
    // page.
    expect(wrapDocument('<p></p>', { title: 'x' })).not.toContain('name="description"')
  })

  test('a class goes on <html>, which is where the theme switcher writes (FJS-501)', () => {
    const out = wrapDocument('<p></p>', { htmlClass: 'theme-elite', lang: 'en' })
    expect(out).toContain('<html lang="en" class="theme-elite">')
  })

  test('<html> carries no class attribute when none was asked for', () => {
    expect(wrapDocument('<p></p>', {})).toContain('<html lang="en">')
  })

  test('the two classes are independent — <body> keeps its own', () => {
    // They are not alternatives. An app class belongs on <body>; the THEME has
    // to be on <html> or the switcher, which writes <html>, is shadowed for
    // every token both of them define.
    const out = wrapDocument('<p></p>', { htmlClass: 'theme-dark', bodyClass: 'app' })
    expect(out).toContain('class="theme-dark"')
    expect(out).toContain('<body class="app">')
  })

  test('escapes the title', () => {
    expect(wrapDocument('', { title: 'a<b>&"' })).toContain('<title>a&lt;b&gt;&amp;&quot;</title>')
  })

  // A prerendered page is assembled here, not by Vite's HTML transform, so the
  // app's own stylesheet had no way in: `target: 'static'` shipped pages
  // carrying every @frontierjs/css class name and none of the rules behind
  // them. The <body> class is the other half — a theme is one class on an
  // ancestor, and index.html is where the SPA states it.
  test('links the stylesheets the build emitted', () => {
    const out = wrapDocument('<p></p>', { stylesheets: ['/assets/style-abc.css'] })
    expect(out).toContain('<link rel="stylesheet" href="/assets/style-abc.css">')
  })

  test('app stylesheets come before the page\'s own scoped styles', () => {
    const out = wrapDocument('<p></p>', {
      stylesheets: ['/assets/style-abc.css'],
      styles: [{ id: 'mhash', css: '.a{color:red}' }],
    })
    expect(out.indexOf('style-abc.css')).toBeLessThan(out.indexOf('data-mesa-styles="mhash"'))
  })

  test('carries the configured body class', () => {
    expect(wrapDocument('<p></p>', { bodyClass: 'app theme-default' }))
      .toContain('<body class="app theme-default">')
  })

  test('a page with neither keeps a bare body and links only the shell sheet', () => {
    const out = wrapDocument('<p></p>', {})
    expect(out).toContain('<body>')
    expect(out.match(/<link[^>]*>/g)).toEqual([expect.stringMatching(/assets\/sierra-shell-/)])
  })

  // FJS-1539: the document held a title, a description and the stylesheets,
  // so og: tags, a canonical, JSON-LD and a site-wide script had no way in
  // short of rewriting the built HTML.
  describe('what reaches <head> and <body>', () => {
    const headOf = (out) => out.slice(out.indexOf('<head>'), out.indexOf('</head>'))

    test('meta and links are emitted as tags, every value escaped', () => {
      const out = wrapDocument('<p></p>', {
        meta: [{ property: 'og:title', content: 'Tees & "mugs"' }, { name: 'robots', content: 'noindex' }],
        links: [{ rel: 'canonical', href: 'https://x.test/a?b=1&c=2' }],
      })
      const head = headOf(out)
      expect(head).toContain('<meta property="og:title" content="Tees &amp; &quot;mugs&quot;">')
      expect(head).toContain('<meta name="robots" content="noindex">')
      expect(head).toContain('<link rel="canonical" href="https://x.test/a?b=1&amp;c=2">')
    })

    test('an attribute name that is not a name is refused, not written', () => {
      expect(() => wrapDocument('', { meta: [{ 'x onload=alert(1) y': 'z' }] })).toThrow(/attribute/)
    })

    test('jsonLd is a script that parses back, and cannot close itself', () => {
      const data = { '@context': 'https://schema.org', '@type': 'WebSite', name: '</script><b>x' }
      const head = headOf(wrapDocument('', { jsonLd: [data, { '@type': 'Thing' }] }))
      const bodies = [...head.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => m[1])
      expect(bodies).toHaveLength(2)
      expect(JSON.parse(bodies[0])).toEqual(data)
      expect(head).not.toContain('</script><b>')
    })

    test('scripts are a page\'s own, after bodyEnd, escaped and unable to close themselves (FJS-D2522)', () => {
      const out = wrapDocument('<p></p>', {
        bodyEnd: '<script src="/lead.js" defer></script>',
        scripts: [{ src: '/a.js?x=1&y="2"', async: true }, { text: 'var s = "</script><b>x"' }],
      })
      expect(out).toContain('<script src="/a.js?x=1&amp;y=&quot;2&quot;" async></script>')
      expect(out.indexOf('/a.js')).toBeGreaterThan(out.indexOf('/lead.js'))
      expect(out.indexOf('/a.js')).toBeLessThan(out.indexOf('</body>'))
      expect(out).toContain('var s = "<\\/script><b>x"')
      expect(() => wrapDocument('', { scripts: [{ 'x onload=alert(1) y': 'z' }] })).toThrow(/attribute/)
    })

    test('a single jsonLd object is one script', () => {
      const head = headOf(wrapDocument('', { jsonLd: { '@type': 'Thing' } }))
      expect(head.match(/application\/ld\+json/g)).toHaveLength(1)
    })

    test('head and bodyEnd are the app\'s own HTML, verbatim, in the right element', () => {
      const out = wrapDocument('<p></p>', {
        head: '<script async src="/gtm.js"></script>',
        bodyEnd: '<script src="/lead.js" defer></script>',
      })
      expect(headOf(out)).toContain('<script async src="/gtm.js"></script>')
      expect(out.indexOf('<script src="/lead.js" defer></script>')).toBeGreaterThan(out.indexOf('<p></p>'))
      expect(out.indexOf('/lead.js')).toBeLessThan(out.indexOf('</body>'))
    })

    test('bodyAttrs sit beside the body class', () => {
      expect(wrapDocument('', { bodyClass: 'app', bodyAttrs: { id: 'app' } })).toContain('<body class="app" id="app">')
    })

    test('a page with none of them is unchanged', () => {
      const out = wrapDocument('<p></p>', { title: 'x' })
      expect(out).not.toContain('ld+json')
      expect(out).toContain('<body>')
    })
  })
})

describe('page head defaults', () => {
  test('the title template wraps a title and leaves an untitled page untitled', () => {
    expect(applyTitleTemplate('About', '%s | Acme')).toBe('About | Acme')
    // A title holding `$&` is text, not a replacement pattern.
    expect(applyTitleTemplate('Save $& more', '%s | Acme')).toBe('Save $& more | Acme')
    expect(applyTitleTemplate(undefined, '%s | Acme')).toBeUndefined()
    expect(applyTitleTemplate('About', '')).toBe('About')
  })

  test('derives canonical, og:* and twitter:card from the page', () => {
    const d = pageHeadDefaults({
      title: 'About | Acme', description: 'Who we are', image: '/img/team.jpg',
      urlPath: '/about-us/', siteUrl: 'https://acme.test/',
    })
    expect(d.links).toEqual([{ rel: 'canonical', href: 'https://acme.test/about-us/' }])
    expect(d.meta).toEqual([
      { property: 'og:title', content: 'About | Acme' },
      { property: 'og:description', content: 'Who we are' },
      { property: 'og:url', content: 'https://acme.test/about-us/' },
      { property: 'og:type', content: 'website' },
      { property: 'og:image', content: 'https://acme.test/img/team.jpg' },
      { name: 'twitter:card', content: 'summary_large_image' },
    ])
  })

  test('without siteUrl there is no canonical and no og:url', () => {
    const d = pageHeadDefaults({ title: 'About', urlPath: '/about/' })
    expect(d.links).toEqual([])
    expect(d.meta.map((m) => m.property ?? m.name)).toEqual(['og:title', 'og:type', 'twitter:card'])
    expect(d.meta.at(-1).content).toBe('summary')
  })

  test('a tag the app or the page already wrote is not written again', () => {
    const d = pageHeadDefaults({
      title: 'About', urlPath: '/about/', siteUrl: 'https://acme.test',
      meta: [{ property: 'og:title', content: 'Mine' }, { name: 'twitter:card', content: 'summary' }],
      links: [{ rel: 'canonical', href: 'https://elsewhere.test/about/' }],
    })
    expect(d.links).toEqual([])
    expect(d.meta.map((m) => m.property ?? m.name)).toEqual(['og:url', 'og:type'])
  })

  test('an absolute or protocol-relative image is left as written', () => {
    const at = (image) => pageHeadDefaults({ image, siteUrl: 'https://acme.test' })
      .meta.find((m) => m.property === 'og:image').content
    expect(at('https://cdn.test/a.jpg')).toBe('https://cdn.test/a.jpg')
    expect(at('//cdn.test/a.jpg')).toBe('//cdn.test/a.jpg')
  })
})

describe('pathsForRoute', () => {
  const ROOT = resolve(__dirname, 'fixtures/static-site')

  test('a static route contributes exactly its own path', async () => {
    const out = await pathsForRoute({ path: '/about/', meta: {} }, ROOT)
    expect(out).toEqual([{ path: '/about/', params: {} }])
  })

  test('a dynamic route expands via getStaticPaths()', async () => {
    const out = await pathsForRoute({
      path: '/blog/:slug/',
      meta: { dynamic: true },
      companion: 'src/routes/blog/[slug].meta.js',
    }, ROOT)

    expect(out.map(p => p.path)).toEqual(['/blog/hello-world/', '/blog/second-post/'])
    expect(out[0].params).toEqual({ slug: 'hello-world' })
  })

  test('a dynamic route with no getStaticPaths yields nothing to emit', async () => {
    // scanner-plugin already fails the build for this; emitting a second,
    // worse error here would bury the useful one.
    const out = await pathsForRoute({
      path: '/blog/:tag/',
      meta: { dynamic: true },
      companion: 'src/routes/blog/[tag].meta.js',
    }, ROOT)
    expect(out).toEqual([])
  })
})

describe('prerenderRoutes — two pages, one file (FJS-822)', () => {

  // A scaffolded app rather than the committed fixture, because the whole
  // question is what getStaticPaths() returns and the fixture's is on disk.
  async function buildWith(slugs) {
    const root = tmpDir('sierra-dupe-')
    mkdirSync(resolve(root, 'src/routes/products/[slug]'), { recursive: true })
    writeFileSync(resolve(root, 'src/routes/products/[slug]/index.mesa'),
      `---\nrender: static\n---\n<script>export let data = null</script>\n<h1>{data?.slug ?? ''}</h1>\n`)
    writeFileSync(resolve(root, 'src/routes/products/[slug]/index.meta.js'),
      `export async function getStaticPaths() { return ${JSON.stringify(slugs.map(slug => ({ slug })))} }\n` +
      `export async function load({ params }) { return { slug: params.slug } }\n`)

    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: root })
    const warnings = []
    const res = await prerenderRoutes({
      tree, root, outDir: tmpDir('sierra-dupe-out-'), renderComponent,
      warn: m => warnings.push(m),
    })
    return { res, warnings }
  }

  // Refused rather than warned, and the message names both entries. A warning
  // scrolls past and the build still exits 0, so the losing page is absent from
  // the site with a log line as the only evidence.
  test('the same slug twice is refused, rather than one page silently replacing the other', async () => {
    await expect(buildWith(['a', 'a'])).rejects.toThrow(/named '\/products\/a\/' twice/)
  }, 30_000)

  test('a styled page links one hashed sheet written beside it, shared by every page with that CSS (FJS-4585)', async () => {
    const root = tmpDir('sierra-sheet-')
    mkdirSync(resolve(root, 'src/routes/products/[slug]'), { recursive: true })
    writeFileSync(resolve(root, 'src/routes/products/[slug]/index.mesa'),
      `---\nrender: static\n---\n<script>export let data = null</script>\n<h1>{data?.slug ?? ''}</h1>\n<style>h1 { color: rgb(1, 2, 3) }</style>\n`)
    writeFileSync(resolve(root, 'src/routes/products/[slug]/index.meta.js'),
      `export async function getStaticPaths() { return [{ slug: 'a' }, { slug: 'b' }] }\n` +
      `export async function load({ params }) { return { slug: params.slug } }\n`)
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const out = tmpDir('sierra-sheet-out-')
    await prerenderRoutes({ tree: await scan('src/routes', { cwd: root }), root, outDir: out, renderComponent })

    const pages = ['products/a/index.html', 'products/b/index.html'].map((f) => readFileSync(resolve(out, f), 'utf8'))
    const sheetOf = (html) => html.match(/<link rel="stylesheet" href="\/(assets\/page-[A-Za-z0-9_-]{8}\.css)" data-mesa-styles="(m[^"]+)">/)
    for (const html of pages) {
      expect(html).not.toMatch(/<style/)
      expect(html).toMatch(/<link rel="stylesheet" href="\/assets\/sierra-shell-[A-Za-z0-9_-]{8}\.css">/)
    }
    const [a, b] = pages.map(sheetOf)
    expect(a[1]).toBe(b[1])
    expect(readFileSync(resolve(out, a[1]), 'utf8')).toMatch(/color:\s*rgb\(1, 2, 3\)/)
  }, 30_000)

  test('two distinct slugs stay silent', async () => {
    // The negative control: a duplicate check that fired on every page would
    // satisfy the row above and make the warning worthless.
    const { res, warnings } = await buildWith(['a', 'b'])
    expect(warnings.join('\n')).not.toMatch(/both write|twice/)
    expect(res.written.sort()).toEqual(
      ['products/a/index.html', 'products/b/index.html'].map(p => p.split('/').join(sep)))
  }, 30_000)
})

describe('prerenderRoutes', () => {
  const ROOT = resolve(__dirname, 'fixtures/static-site')

  // Every test below compiles real .mesa files through Mesa and renders them in
  // happy-dom, off disk. Vitest's 5s default is not a budget for that: the
  // suite runs files in parallel, and this one intermittently tipped over it
  // while passing comfortably in isolation.
  const REAL_RENDER_TIMEOUT = 30_000

  async function run(outDir) {
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    return prerenderRoutes({ tree, root: ROOT, outDir, renderComponent })
  }

  test('head() gives each emitted path its own title and description', async () => {
    // The reason it exists: frontmatter is static text, so without this every
    // page of a dynamic route shares one <title> — the single field a search
    // result is built from.
    const out = tmpDir('sierra-head-')
    await run(out)

    const first  = readFileSync(resolve(out, 'blog/hello-world/index.html'), 'utf8')
    const second = readFileSync(resolve(out, 'blog/second-post/index.html'), 'utf8')

    expect(first).toContain('<title>Read hello-world — the blog</title>')
    expect(second).toContain('<title>Read second-post — the blog</title>')
    expect(first).toContain('<meta name="description" content="Everything about hello-world.">')
    expect(first).not.toBe(second)
  }, REAL_RENDER_TIMEOUT)

  test('head() meta, links and jsonLd reach each page\'s <head> (FJS-1539)', async () => {
    const out = tmpDir('sierra-head-tags-')
    await run(out)
    const html = readFileSync(resolve(out, 'blog/second-post/index.html'), 'utf8')
    const head = html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    expect(head).toContain('<meta property="og:title" content="Read second-post">')
    expect(head).toContain('<link rel="canonical" href="https://x.test/blog/second-post/">')
    const ld = head.match(/<script type="application\/ld\+json">(.*?)<\/script>/)
    expect(JSON.parse(ld[1])).toEqual({ '@type': 'BlogPosting', headline: 'second-post' })
  }, REAL_RENDER_TIMEOUT)

  test('head() scripts reach that page alone, after the document bodyEnd (FJS-D2522)', async () => {
    const out = tmpDir('sierra-page-scripts-')
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    await prerenderRoutes({ tree, root: ROOT, outDir: out, renderComponent, docBodyEnd: '<script src="/lead.js" defer></script>' })
    const own = readFileSync(resolve(out, 'blog/second-post/index.html'), 'utf8')
    expect(own).toContain('<script src="/thanks.js" async></script>')
    expect(own).toContain("<script>gtag('event', 'conversion')</script>")
    expect(own.indexOf('/thanks.js')).toBeGreaterThan(own.indexOf('/lead.js'))
    expect(readFileSync(resolve(out, 'blog/hello-world/index.html'), 'utf8')).not.toContain('thanks.js')
  }, REAL_RENDER_TIMEOUT)

  test('document head, bodyEnd and bodyAttrs reach every page (FJS-1539)', async () => {
    const out = tmpDir('sierra-doc-')
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    await prerenderRoutes({
      tree, root: ROOT, outDir: out, renderComponent,
      docHead: '<meta name="theme-color" content="#fff">',
      docBodyEnd: '<script src="/lead.js" defer></script>',
      bodyAttrs: { id: 'app' },
    })
    const html = readFileSync(resolve(out, 'about/index.html'), 'utf8')
    expect(html).toContain('<meta name="theme-color" content="#fff">')
    expect(html).toContain('<body id="app">')
    expect(html.indexOf('/lead.js')).toBeLessThan(html.indexOf('</body>'))
  }, REAL_RENDER_TIMEOUT)

  test('document meta, links and jsonLd reach every page beside the page\'s own head()', async () => {
    const out = tmpDir('sierra-doc-tags-')
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    await prerenderRoutes({
      tree, root: ROOT, outDir: out, renderComponent,
      docMeta: [{ name: 'theme-color', content: '#fff' }],
      docLinks: [{ rel: 'icon', href: '/favicon.svg' }],
      docJsonLd: { '@type': 'WebSite', name: '</script>' },
    })
    const headOf = (file) => {
      const html = readFileSync(resolve(out, file), 'utf8')
      return html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    }
    const ldOf = (head) => [...head.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/g)]
      .map((m) => JSON.parse(m[1]))

    // /about/ has no companion, so everything in its head is the document's.
    const about = headOf('about/index.html')
    expect(about).toContain('<meta name="theme-color" content="#fff">')
    expect(about).toContain('<link rel="icon" href="/favicon.svg">')
    expect(ldOf(about)).toEqual([{ '@type': 'WebSite', name: '</script>' }])

    // /blog/second-post/ answers head() too: the document's tags come first
    // and neither side is dropped.
    const post = headOf('blog/second-post/index.html')
    expect(ldOf(post)).toEqual([
      { '@type': 'WebSite', name: '</script>' },
      { '@type': 'BlogPosting', headline: 'second-post' },
    ])
    expect(post).toContain('<link rel="icon" href="/favicon.svg">')
    expect(post).toContain('<link rel="canonical" href="https://x.test/blog/second-post/">')
  }, REAL_RENDER_TIMEOUT)

  test('a route with no head() keeps its frontmatter title', async () => {
    // The fallback is not the loser: a route whose pages genuinely share a
    // title says it once, and only a route that needs to vary writes the
    // function.
    const out = tmpDir('sierra-head-fm-')
    await run(out)
    // /about/ declares `title: About us` and has no companion at all.
    expect(readFileSync(resolve(out, 'about/index.html'), 'utf8'))
      .toContain('<title>About us</title>')
  }, REAL_RENDER_TIMEOUT)

  test('site defaults fill a page\'s head, and the page\'s own tags win', async () => {
    const out = tmpDir('sierra-head-defaults-')
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    await prerenderRoutes({
      tree, root: ROOT, outDir: out, renderComponent,
      titleTemplate: '%s | Acme', siteDescription: 'Acme makes things.', siteUrl: 'https://acme.test',
    })
    const headOf = (file) => {
      const html = readFileSync(resolve(out, file), 'utf8')
      return html.slice(html.indexOf('<head>'), html.indexOf('</head>'))
    }

    const about = headOf('about/index.html')
    expect(about).toContain('<title>About us | Acme</title>')
    expect(about).toContain('<meta name="description" content="Acme makes things.">')
    expect(about).toContain('<link rel="canonical" href="https://acme.test/about/">')
    expect(about).toContain('<meta property="og:title" content="About us | Acme">')
    expect(about).toContain('<meta property="og:url" content="https://acme.test/about/">')
    expect(about).toContain('<meta name="twitter:card" content="summary">')

    // head() names its own description, og:title and canonical.
    const post = headOf('blog/second-post/index.html')
    expect(post).toContain('<meta name="description" content="Everything about second-post.">')
    expect(post.match(/rel="canonical"/g)).toHaveLength(1)
    expect(post).toContain('<link rel="canonical" href="https://x.test/blog/second-post/">')
    expect(post.match(/property="og:title"/g)).toHaveLength(1)
    expect(post).toContain('<meta property="og:description" content="Everything about second-post.">')
  }, REAL_RENDER_TIMEOUT)

  test('document.page answers a head from frontmatter, under the route\'s own head()', async () => {
    const out = tmpDir('sierra-document-page-')
    const { renderComponent } = await import('@frontierjs/mesa/render-component')
    const { scan } = await import('../src/scanner/index.js')
    const tree = await scan('src/routes', { cwd: ROOT })
    const options = { tree, root: ROOT, outDir: out, renderComponent, titleTemplate: '%s | Acme' }
    await prerenderRoutes({
      ...options,
      docPage: ({ meta, url }) => ({
        title: `Search: ${meta.title ?? url}`, description: 'From the app', titleTemplate: '%s!',
        meta: [{ name: 'app-wide', content: '1' }],
      }),
    })
    const about = readFileSync(resolve(out, 'about/index.html'), 'utf8')
    expect(about).toContain('<title>Search: About us!</title>')
    expect(about).toContain('<meta property="og:title" content="Search: About us!">')
    expect(about).toContain('<meta name="description" content="From the app">')

    const post = readFileSync(resolve(out, 'blog/second-post/index.html'), 'utf8')
    expect(post).toContain('<meta name="description" content="Everything about second-post.">')
    expect(post).toContain('<meta name="app-wide" content="1">')
    expect(post.match(/property="og:title"/g)).toHaveLength(1)

    await expect(prerenderRoutes({ ...options, docPage: 'x' })).rejects.toThrow(/document\.page is a string/)
  }, REAL_RENDER_TIMEOUT)

  test('writes one file per enumerated path', async () => {
    const out = tmpDir('sierra-pre-')
    const res = await run(out)

    expect(res.written).toContain('blog/hello-world/index.html')
    expect(res.written).toContain('blog/second-post/index.html')
    expect(existsSync(resolve(out, 'blog/hello-world/index.html'))).toBe(true)
  }, REAL_RENDER_TIMEOUT)

  test('the emitted page carries data from load()', async () => {
    const out = tmpDir('sierra-pre-')
    await run(out)
    const html = readFileSync(resolve(out, 'blog/hello-world/index.html'), 'utf8')

    expect(html).toContain('Post: hello-world')
    expect(html).toMatch(/^<!DOCTYPE html>/)
  }, REAL_RENDER_TIMEOUT)

  test('a route that declares no render mode is emitted (FJS-D2194)', async () => {
    const out = tmpDir('sierra-pre-')
    const res = await run(out)
    // The fixture's '/' route declares no render mode.
    expect(res.written).toContain('index.html')
  }, REAL_RENDER_TIMEOUT)

  test('renders the page INSIDE its layout chain', async () => {
    // The regression this pins: the wrapper composed with the `children` prop
    // only, so a layout using Mesa's native <slot /> rendered with an empty
    // slot — the chrome appeared, the page vanished, and nothing errored. The
    // string assertions on composeWrapper could not see it, and this fixture
    // had no layout at all, so nothing did.
    const out = tmpDir('sierra-pre-')
    await run(out)
    const html = readFileSync(resolve(out, 'blog/hello-world/index.html'), 'utf8')

    expect(html).toContain('site-header')          // outer layout, native <slot />
    expect(html).toContain('blog-nav')             // inner layout, `children` prop
    expect(html).toContain('Post: hello-world')    // the page itself

    // …and nested in that order, page innermost.
    expect(html.indexOf('site-header')).toBeLessThan(html.indexOf('blog-nav'))
    expect(html.indexOf('blog-nav')).toBeLessThan(html.indexOf('Post: hello-world'))
  }, REAL_RENDER_TIMEOUT)

  test('renders the page exactly once when both protocols are supplied', async () => {
    const out = tmpDir('sierra-pre-')
    await run(out)
    const html = readFileSync(resolve(out, 'blog/hello-world/index.html'), 'utf8')
    expect(html.match(/Post: hello-world/g)).toHaveLength(1)
  }, REAL_RENDER_TIMEOUT)

  test('reports what it skipped instead of failing silently', async () => {
    const out = tmpDir('sierra-pre-')
    const res = await run(out)
    expect(res.skipped.some(s => /no paths to emit/.test(s.reason))).toBe(true)
  }, REAL_RENDER_TIMEOUT)
})
