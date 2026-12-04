/*
 * status.mjs — the site status page: absent from a plain build, written into a
 * `--preview` build at /site-status/ with every route, its status and the old
 * page's counting, served by `site-kit dev`, and a site route at that address
 * stopping the build by name.
 *
 * The site is written under test/ so it resolves @frontierjs/* the way a
 * workspace site does.
 *
 * Run: bun test/status.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { siteKit } from '../config/vite.js'
import { STATUS_KEY, NOTES_KEY, statusOf } from '../src/status/keys.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SITE = join(ROOT, 'test', `.status-site-${process.pid}`)

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}
const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}
const route = (path, fm, body = 'Words.') =>
  write(join(SITE, 'content/routes', path), ['---', 'render: static', ...fm, '---', '', body, ''].join('\n'))
const kit = (...extra) => spawnSync('bun', [join(ROOT, 'bin/site-kit.js'), 'build', SITE, ...extra], { encoding: 'utf8' })
const DIST = join(SITE, 'dist')
const PAGE = join(DIST, 'site-status/index.html')

try {
  check('a status matches its label case-blind; missing or unknown is N/A',
    statusOf('Completed') === 'completed' && statusOf('BLOCKED') === 'blocked' && statusOf(404) === '404' &&
    statusOf('n/a') === 'na' && statusOf(undefined) === 'na' && statusOf('Done') === 'na')

  write(join(SITE, 'content/settings/site.js'), `export default { siteUrl: 'https://acme.test' }\n`)
  write(join(SITE, 'content/settings/site.md'), '---\ncompany_name: Acme\n---\n')
  route('index.md', ['title: Home', `${STATUS_KEY}: Completed`])
  route('about.md', ['title: About us', `${STATUS_KEY}: Started`, `${NOTES_KEY}: Waiting on the team photo`])
  route('(company)/team.md', ['title: Our team', `${STATUS_KEY}: Blocked`, `${NOTES_KEY}: Client has not sent bios`])
  route('services/index.md', ['title: Services'])
  route('services/deep-clean.md', ['title: Deep clean', `${STATUS_KEY}: completed`])
  route('gone.md', ['title: Gone', `${STATUS_KEY}: 404`])
  route('odd.md', ['title: Odd', `${STATUS_KEY}: Whatever`])
  route('fresh.md', ['title: Fresh', `${STATUS_KEY}: New`])
  route('_module.md', [], '<slot />')

  // ─── a plain build carries no page ────────────────────────────────────────
  {
    const r = kit()
    check('the plain build succeeds', r.status === 0, r.stderr.slice(-800))
    check('a plain build writes no site-status/', !existsSync(join(DIST, 'site-status')))
    const sitemap = existsSync(join(DIST, 'sitemap.xml')) ? readFileSync(join(DIST, 'sitemap.xml'), 'utf8') : ''
    check('a plain sitemap does not list it', sitemap.includes('acme.test') && !sitemap.includes('site-status'), sitemap.slice(0, 300))
  }

  // ─── a review build does ──────────────────────────────────────────────────
  {
    const r = kit('--preview')
    check('the preview build succeeds', r.status === 0, r.stderr.slice(-800))
    const html = existsSync(PAGE) ? readFileSync(PAGE, 'utf8') : ''
    check('a preview writes /site-status/ with its stylesheet and script', html && existsSync(join(DIST, 'site-status/status.css')) && existsSync(join(DIST, 'site-status/status.js')))
    check('the page is noindex', /<meta name="robots" content="noindex/.test(html))
    const rows = [...html.matchAll(/class="ss-page" data-status="([^"]+)"[\s\S]*?class="ss-path" href="([^"]+)"/g)].map((m) => `${m[2]}=${m[1]}`).sort()
    const want = ['/=completed', '/about/=started', '/fresh/=new', '/gone/=404', '/odd/=na', '/services/=na', '/services/deep-clean/=completed', '/team/=blocked']
    check('every route is listed with its status; _module.md is not', JSON.stringify(rows) === JSON.stringify(want), rows.join(' '))
    check('done is Completed + Redirected + 404, out of every page (N/A counts)', /<strong>3<\/strong> of <strong>8<\/strong> pages built/.test(html) && html.includes('38%'))
    check('the N/A chip counts the missing and the unknown status', /data-filter="na"[^>]*>.*?<span class="ss-count">2<\/span>/.test(html))
    check('a page links to the live site at the same path', html.includes('href="https://acme.test/about/"'))
    check('a blocked note is open, another is folded', /<pre class="ss-notes" data-status="blocked" data-always>Client has not sent bios/.test(html) && /<pre class="ss-notes" data-status="started" hidden>Waiting/.test(html))
    check('a group folder is a folder by its name, without the brackets', html.includes('<span class="ss-folder-name">company</span>'))
    const sitemap = readFileSync(join(DIST, 'sitemap.xml'), 'utf8')
    check('the preview sitemap does not list it', !sitemap.includes('site-status'))
    const search = JSON.parse(readFileSync(join(DIST, 'search.json'), 'utf8'))
    check('search.json does not list it', search.length > 0 && !search.some((p) => p.url.includes('site-status')))
  }

  // ─── dev serves it fresh ──────────────────────────────────────────────────
  {
    const { createServer } = await import('vite')
    // A port the system hands out, so a run beside another dev server binds.
    const port = await new Promise((done) => {
      const probe = createNetServer().listen(0, () => { const { port } = probe.address(); probe.close(() => done(port)) })
    })
    const server = await createServer(await siteKit({ root: SITE, port }))
    await server.listen()
    try {
      const res = await fetch(`http://localhost:${port}/site-status/`)
      const html = await res.text()
      check('dev serves /site-status/', res.ok && html.includes('pages built'), `${res.status} ${html.slice(0, 200)}`)
      route('fresh.md', ['title: Fresh', `${STATUS_KEY}: Blocked`])
      const again = await (await fetch(`http://localhost:${port}/site-status/`)).text()
      check('dev reads the routes on each request', /data-status="blocked"[^>]*data-words="\/fresh\//.test(again))
      // `./status.css` from a bare `/site-status` would resolve at the site root.
      const bare = await fetch(`http://localhost:${port}/site-status?x=1`, { redirect: 'manual' })
      check('dev sends /site-status to /site-status/', bare.status === 301 && bare.headers.get('location') === '/site-status/?x=1', `${bare.status} ${bare.headers.get('location')}`)
      const css = await fetch(`http://localhost:${port}/site-status/status.css`)
      check('dev serves its stylesheet', css.ok && /text\/css/.test(css.headers.get('content-type') ?? ''))
    } finally {
      route('fresh.md', ['title: Fresh', `${STATUS_KEY}: New`])
      // Given time to settle: a rescan the watcher starts after close reads
      // a site the next build is rewriting.
      await new Promise((r) => setTimeout(r, 500))
      await server.close()
    }
  }

  // ─── a site route at the address stops the review build ───────────────────
  {
    route('site-status.md', ['title: Mine'])
    const r = kit('--preview')
    check('a route at /site-status/ stops the preview build naming the file',
      r.status !== 0 && (r.stderr + r.stdout).includes('content/routes/site-status.md'), (r.stderr + r.stdout).slice(-600))
    check('a plain build keeps the site\'s own route', kit().status === 0 && existsSync(PAGE) && !readFileSync(PAGE, 'utf8').includes('ss-root'))
  }
} finally {
  rmSync(SITE, { recursive: true, force: true })
}

if (failed.length) {
  console.error(`\n${failed.length} failed`)
  process.exit(1)
}
console.log('\nstatus: all passed')
