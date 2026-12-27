/*
 * content-build.mjs — a real `site-kit build` reads a site's settings, a
 * collection and a nested menu, all from Markdown.
 *
 * Each crosses the prerender, which compiles outside Vite: a settings key is
 * bound bare through the module site-kit writes, a collection through the
 * eager glob Sierra expands and `collection()`, a menu through `@content`.
 * test/content.mjs pins the pieces; only a build proves the render reaches them.
 * The site also names a preset whose `document` carries a body id and JSON-LD
 * while the site states its own `document.head`: the two merge key by key, and
 * a site's key never costs the preset's. Its public/ ships beneath the site's
 * own, and a path both have is the site's.
 * The site is written under test/ so it resolves @frontierjs/* the way a
 * workspace site does.
 *
 * Run: node test/content-build.mjs   (spawns bun, which the command needs)
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveSite } from '@frontierjs/sierra/site/serve'
import { headerUnder } from '@frontierjs/sierra/postbuild'
import { MEDIA_IMAGE_POLICY } from '../config/dist-root.js'
import { siteEditor, NO_JUNCTION } from '../config/editor.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SITE = join(ROOT, 'test', `.content-site-${process.pid}`)

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

try {
  write(join(SITE, 'content/settings/site.md'), ['---', 'company_name: Acme Cleaning', 'company_phone: (512) 694-1497', 'seo_title: Acme Home', '---', ''].join('\n'))
  write(join(SITE, 'content/menus/main.md'), [
    '---',
    'items:',
    '-',
    '  name: Services',
    '  link: /services/',
    '  items:',
    '  -',
    '    name: Deep Cleaning',
    '    link: /services/deep/',
    '---',
    '',
  ].join('\n'))
  write(join(SITE, 'content/collections/steps/2-book.md'), '---\ntitle: Book\n---\n\nPick a time.\n')
  write(join(SITE, 'content/collections/steps/1-call.md'), '---\ntitle: Call\n---\n\nRing us.\n')
  write(join(SITE, 'content/layouts/Steps.mesa'), [
    '<script module>',
    "  import { collection } from '@frontierjs/site-kit/collection'",
    "  import { frontmatter as menu } from '@content/menus/main.md'",
    "  const steps = collection(import.meta.glob('/content/collections/steps/*.md', { eager: true }))",
    '</script>',
    '',
    '<nav>',
    '  {#each menu.items as item}',
    '    <a href={item.link}>{item.name}</a>',
    '    {#each item.items as sub}<a href={sub.link}>{sub.name}</a>{/each}',
    '  {/each}',
    "  {#each menu.items.map((i) => ({ ...i, name: i.name + '!' })) as loud}<i>{loud.name}</i><s>{loud.link}</s>{/each}",
    '</nav>',
    '<slot />',
    '<ol>',
    '  {#each steps as { slug, frontmatter, Body }}',
    '    <li data-slug={slug}><b>{frontmatter.title}</b><Body /></li>',
    '  {/each}',
    '</ol>',
  ].join('\n'))
  write(join(SITE, 'node_modules/demo-preset/package.json'),
    JSON.stringify({ name: 'demo-preset', type: 'module', exports: { './preset': './preset.js' } }))
  write(join(SITE, 'node_modules/demo-preset/preset.js'), `export default ({ settings }) => ({
    sierra: { description: 'Site-wide words', document: { titleTemplate: '%s | Acme', bodyAttrs: { id: 'app' }, jsonLd: { '@type': 'Organization', name: settings.company_name } } },
  })`)
  write(join(SITE, 'node_modules/demo-preset/public/theme/mark.svg'), '<svg>preset</svg>')
  write(join(SITE, 'node_modules/demo-preset/public/shared.txt'), 'preset')
  write(join(SITE, 'content/public/shared.txt'), 'site')
  // FJS-D2466: media at /media/ and the settings' root files, beside public/.
  write(join(SITE, 'content/media/images/logo.png'), 'png bytes')
  write(join(SITE, 'content/settings/robots.txt'), 'User-agent: *\nAllow: /\n')
  write(join(SITE, 'content/settings/llms.txt'), '# Acme\n')
  write(join(SITE, 'content/settings/site.js'),
    `export default { preset: 'demo-preset', document: { head: '<meta name="site-own" content="1">' }, autoImport: { components: [${JSON.stringify(join(ROOT, 'src/site'))}] } }\n`)
  // A client's campaign links, as maid.tech's are written: no status, both slash forms.
  write(join(SITE, 'content/settings/_redirects'), '/cbf-live/ /?utm_source=cbf\n/cbf-live /?utm_source=cbf\n')
  write(join(SITE, 'content/settings/_headers'), '/*\n  X-Site-Own: 1\n')
  write(join(SITE, 'content/routes/old-reviews.md'), ['---', 'redirect: /reviews/', '---', ''].join('\n'))
  write(join(SITE, 'content/routes/index.md'), ['---', 'render: static', 'layout: Steps', '---', '', 'Welcome to {company_name}.', '', '[Call {company_phone}](tel:{company_phone})', ''].join('\n'))
  write(join(SITE, 'content/routes/reviews.md'),
    ['---', 'render: static', 'layout: Block', 'name: Testimonials', '---', '',
      "<script>import Block from '@frontierjs/site-kit/layouts/Block.mesa'</script>", '',
      '<Block name="Reviews">Kind words.</Block>', ''].join('\n'))

  // FJS-D2605: three search keys, one page overriding its folder's suffix.
  write(join(SITE, 'content/routes/areas/_module.md'), ['---', "seo_titleAll: ' - {company_name} Areas'", '---', '', '<slot />', ''].join('\n'))
  write(join(SITE, 'content/routes/areas/austin.md'),
    ['---', 'render: static', 'title: Austin', 'seo_title: Cleaning in Austin', 'seo_description: Call {company_phone} today', '---', '', '# Austin', ''].join('\n'))
  write(join(SITE, 'content/routes/areas/waco.md'),
    ['---', 'render: static', 'title: Waco', "seo_title: ''", "seo_titleAll: ''", '---', '', 'Waco.', ''].join('\n'))

  // A page drawn in the browser keeps the site's document (FJS-5006).
  write(join(SITE, 'content/routes/portal/[slug].md'),
    ['---', 'render: spa', 'title: Your portal', '---', '',
      '<script>let where = location.pathname</script>', '', '{where}', ''].join('\n'))

  // The search index and the two visitor islands, bound by autoImport the way a
  // preset places them. A bare import of the package's .mesa as an island is
  // not used: Sierra resolves an island specifier as a path (prerender.js).
  write(join(SITE, 'content/routes/guide.md'),
    ['---', 'render: static', 'title: Cleaning guide', '---', '',
      '<Search client:idle />', '<Toc client:idle />', '',
      'Intro about carpet shampooing.', '',
      '## Kitchens', '', 'Ovens are degreased.', '',
      '### Ovens', '', 'Racks soak overnight.', '',
      '## Bathrooms', '', 'Grout is brushed.', ''].join('\n'))
  write(join(SITE, 'content/routes/private.md'),
    ['---', 'render: static', 'robots: noindex', '---', '', '## Secret', '', 'Hidden zebra words.', ''].join('\n'))

  // SITE_EDITOR is set on both builds: a release ignores it, a preview carries the editor (FJS-D1357).
  const EDITOR = 'https://basecamp.test/sites/app-1/?draft=spring'
  const kit = (...extra) => spawnSync('bun', [join(ROOT, 'bin/site-kit.js'), 'build', SITE, ...extra],
    { encoding: 'utf8', env: { ...process.env, SITE_EDITOR: EDITOR } })
  const built = kit()
  check('the site builds', built.status === 0, `${built.stdout}\n${built.stderr}`.slice(-1200))
  if (built.status === 0) {
    const html = readFileSync(join(SITE, 'dist/index.html'), 'utf8')
    check('a settings key is bound bare in prose', /Welcome to Acme Cleaning\./.test(html), html.slice(0, 600))
    check('a setting in a link\'s address dials', /href="tel:\+15126941497"[^>]*>Call \(512\) 694-1497</.test(html), html.slice(0, 900))
    check('a nested menu reads from .md, the sub-item included',
      /<a href="\/services\/"[^>]*>Services<\/a>/.test(html) && /<a href="\/services\/deep\/"[^>]*>Deep Cleaning<\/a>/.test(html))
    const slugs = [...html.matchAll(/data-slug="([^"]+)"/g)].map((m) => m[1])
    check('a collection lists in file-name order', slugs.join() === '1-call,2-book', slugs.join())
    check("each item renders its front-matter and its body", /<b[^>]*>Call<\/b>[\s\S]*Ring us\./.test(html))
    const ld = html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)
    check("a preset's document jsonLd reaches the page from the site's settings",
      ld && JSON.parse(ld[1]).name === 'Acme Cleaning', ld?.[0])
    check("a site's own document.head keeps the preset's body id and JSON-LD",
      html.includes('<meta name="site-own" content="1">') && /<body[^>]* id="app"/.test(html) && !!ld)
    const read = (path) => { try { return readFileSync(join(SITE, 'dist', path), 'utf8') } catch { return null } }
    check("a preset's public/ file ships at its own path", read('theme/mark.svg') === '<svg>preset</svg>', read('theme/mark.svg'))
    check("a path in both public/ directories ships the site's file", read('shared.txt') === 'site', read('shared.txt'))
    check('content/media/ is copied to dist/media/', read('media/images/logo.png') === 'png bytes', read('media/images/logo.png'))
    check("content/settings/robots.txt and llms.txt land at the root of dist/",
      read('robots.txt') === 'User-agent: *\nAllow: /\n' && read('llms.txt') === '# Acme\n', `${read('robots.txt')} | ${read('llms.txt')}`)
    const headOf = (path) => (read(path) ?? '').split('</head>')[0]
    const austin = headOf('areas/austin/index.html')
    check("a page's seo_title and seo_description are its head, with its folder's suffix",
      austin.includes('<title>Cleaning in Austin - Acme Cleaning Areas</title>')
        && austin.includes('<meta name="description" content="Call (512) 694-1497 today">')
        && austin.includes('property="og:title" content="Cleaning in Austin - Acme Cleaning Areas"')
        && austin.includes('property="og:description" content="Call (512) 694-1497 today"'), austin)
    const waco = headOf('areas/waco/index.html')
    check('an empty seo_titleAll drops the suffix, and an empty seo_title is not a title',
      waco.includes('<title>Waco</title>') && waco.includes('content="Site-wide words"'), waco)
    check('a page with no title takes the site\'s seo_title', headOf('index.html').includes('<title>Acme Home | Acme</title>'), headOf('index.html'))
    // The settings file and a route's `redirect:` meet in one dist/_redirects,
    // and serveSite answers both, the way the host does.
    const rules = read('_redirects') ?? ''
    check("dist/_redirects holds the route's rule and the site's campaign links",
      /\/old-reviews\/\s+\/reviews\/\s+301/.test(rules) && rules.includes('/cbf-live/ /?utm_source=cbf'), rules)
    // An owner's SVG opened at its own address runs no script (FJS-D2595), and
    // the site's own _headers still reaches the host beside the rule.
    const headers = read('_headers') ?? ''
    check('dist/_headers sandboxes /media/images/ and keeps the site\'s own rules',
      headerUnder(headers, '/media/images/logo.svg', 'Content-Security-Policy') === MEDIA_IMAGE_POLICY
        && headerUnder(headers, '/media/files/menu.pdf', 'Content-Security-Policy') === null
        && headerUnder(headers, '/', 'X-Site-Own') === '1', headers)
    const origin = await serveSite({ dir: join(SITE, 'dist'), port: 0, host: '127.0.0.1' })
    try {
      const go = (path) => fetch(origin.url.replace(/\/$/, '') + path, { redirect: 'manual' })
      const campaign = await go('/cbf-live')
      check('a campaign link from content/settings/_redirects redirects',
        campaign.status === 302 && campaign.headers.get('location') === '/?utm_source=cbf',
        `${campaign.status} ${campaign.headers.get('location')}`)
      const moved = await go('/old-reviews/')
      const portal = await go('/portal/abc123/')
      const shell = await portal.text()
      const entry = shell.match(/<script type="module"[^>]* src="\/([^"]+)"/)?.[1]
      check('a `render: spa` route answers any address with the site\'s document and a client script that shipped',
        portal.status === 200 && shell.includes('<title>Your portal | Acme</title>')
          && shell.includes('<meta name="site-own" content="1">') && /<link rel="stylesheet" href="\/assets\//.test(shell)
          && (shell.match(/id="app"/g) ?? []).length === 1 && !!entry && read(entry) !== null, `${portal.status} ${shell}`)
      check('the build says how it is served', /\/portal\/:slug\/ — `render: spa`\s+served by portal\/_slug\/index\.html/.test(built.stdout), built.stdout.slice(-2500))
      check("a route's redirect: still redirects beside it",
        moved.status === 301 && moved.headers.get('location') === '/reviews/', `${moved.status} ${moved.headers.get('location')}`)
    } finally {
      await origin.close()
    }
    // A Band is 100vw, so a second one inside the first scrolled the page sideways (FJS-2716).
    const reviews = read('reviews/index.html') ?? read('reviews.html') ?? ''
    check('a Block in a Block layout\'s Markdown prerenders as an article, not a second Band',
      (reviews.match(/class="band/g) ?? []).length === 1 && /<article class="reviews"[^>]*>\s*Kind words\./.test(reviews),
      reviews.match(/<section class="band[\s\S]*?<\/section>/)?.[0] ?? reviews.slice(0, 600))
    check('a release carries no editor, whatever SITE_EDITOR says', !html.includes('fjs-editor') && read('assets/fjs-editor.js') === null)

    // The index: one entry per page a visitor may find (FJS-D2188).
    const index = JSON.parse(read('search.json') ?? 'null')
    const byUrl = Object.fromEntries((index ?? []).map((p) => [p.url, p]))
    check('the build writes search.json, a page per indexable route',
      Array.isArray(index) && ['/', '/reviews/', '/guide/'].every((u) => byUrl[u]), JSON.stringify(index)?.slice(0, 400))
    const guide = byUrl['/guide/']
    check("a page's entry holds its title, h2-h4 headings with ids, and its words",
      guide?.title === 'Cleaning guide | Acme'
        && guide.headings.map((h) => `${h.level}:${h.id}:${h.text}`).join() === '2:kitchens:Kitchens,3:ovens:Ovens,2:bathrooms:Bathrooms'
        && guide.text.includes('carpet shampooing') && guide.text.includes('Bathrooms Grout is brushed'),
      JSON.stringify(guide))
    check('a page with no <main> is indexed from its body, without its scripts',
      /Welcome to Acme Cleaning/.test(byUrl['/']?.text ?? '') && !/import Search|\bfunction\b/.test(guide?.text ?? ''), byUrl['/']?.text)
    check('the page a browser-rendered pattern is served with is no search result', !(index ?? []).some((p) => p.url.includes('/_')), JSON.stringify((index ?? []).map((p) => p.url)))
    check('a noindex page is left out of the index', !byUrl['/private/'] && !read('search.json')?.includes('zebra'))
    check('a redirect page and the 404 are left out', !byUrl['/old-reviews/'] && !(index ?? []).some((p) => /404/.test(p.url)))
    // Islands from the kit's own folder, not the site's src, reach the page and ship chunks.
    const guideHtml = read('guide/index.html') ?? ''
    check('Search and Toc from the kit folder are islands on the page',
      /mesa-island/.test(guideHtml) && /Search/.test(guideHtml) && /Toc/.test(guideHtml), guideHtml.slice(0, 400))

    const preview = kit('--preview')
    check('the site builds as a preview', preview.status === 0, `${preview.stdout}\n${preview.stderr}`.slice(-1200))
    const page = read('index.html') ?? ''
    check("a preview's page loads the editor, naming basecamp's page for the draft",
      page.includes(`<script type="module" src="/assets/fjs-editor.js" data-fjs-editor="${EDITOR.replace(/&/g, '&amp;')}"></script>`), page.slice(-400))
    // {company_name} is auto-imported through a script block Sierra writes into
    // the body, four lines the file does not have; the stamp still names line 6.
    check("a preview's prose names its own line of the .md, past an auto-import",
      /<p data-fjs-loc="content\/routes\/index\.md:6:1">Welcome/.test(page), page.match(/<p [^>]*>Welcome/)?.[0])
    // A value a block draws from a loaded file names that file's line, not the
    // block's (FJS-D1231), through a copy too; a copy that changed it does not.
    const stamp = (tag, text) => page.match(new RegExp(`<${tag}[^>]*data-fjs-loc="([^"]+)"[^>]*>${text}</${tag}>`))?.[1]
    check("a preview's menu link names its entry's line of the menu",
      stamp('a', 'Services') === 'content/menus/main.md:4:9' && stamp('a', 'Deep Cleaning') === 'content/menus/main.md:8:11',
      `${stamp('a', 'Services')} ${stamp('a', 'Deep Cleaning')}`)
    check("a preview's collection field names its item's own file",
      stamp('b', 'Call') === 'content/collections/steps/1-call.md:2:8', stamp('b', 'Call'))
    check('a copied entry keeps the line of a key it kept, and the template of one it changed',
      stamp('s', '/services/') === 'content/menus/main.md:5:9' && stamp('i', 'Services!')?.startsWith('content/layouts/Steps.mesa:'),
      `${stamp('s', '/services/')} ${stamp('i', 'Services!')}`)
    const editor = read('assets/fjs-editor.js') ?? ''
    const missing = [...editor.matchAll(/from\s*"\.\/([^"]+)"/g)].map((m) => m[1]).filter((f) => read(`assets/${f}`) === null)
    check('the editor ships with every chunk it imports', !!editor && missing.length === 0, missing.join(', ') || 'no editor')
  }

  // junction is an optional peer: a site that does not install it builds a
  // release, and a preview carrying the editor is refused by name, not by
  // Rollup failing to resolve an import inside handoff.js.
  {
    let said = null
    const emitted = []
    const ctx = {
      resolve: async () => null,
      error: (m) => { said = m; throw new Error(m) },
      emitFile: (f) => emitted.push(f),
    }
    await siteEditor().buildStart.call(ctx).catch(() => {})
    check('a preview with the editor and no junction is refused, naming the install',
      said === NO_JUNCTION && said.includes('bun add @frontierjs/junction') && emitted.length === 0, String(said))
  }
} finally {
  rmSync(SITE, { recursive: true, force: true })
}

if (failed.length) {
  console.log(`\n${failed.length} failed`)
  process.exit(1)
}
