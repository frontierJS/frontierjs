// site/content/routes/sitemap.meta.js — every page a person can reach, for /sitemap/.
//
// Each list is read from where its pages are made: a route file's frontmatter,
// the docs sidebar's guide trees, the package list. A hand-kept list would miss
// the next page added. The drive checks that every URL in sitemap.xml is linked
// here, so a page none of these sources name fails it rather than going unlisted.

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFrontmatter } from '@frontierjs/toolbelt/frontmatter'
import { docsNav } from '../data/docs-nav.js'
import { loadFJS, hrefFor } from '../data/packages.js'
import { loadReports } from '../data/reports.js'

const ROUTES = dirname(fileURLToPath(import.meta.url))

// Folders in reading order. One not named here still shows, after these.
const ORDER = ['', 'start', 'why', 'docs', 'packages', 'direction', 'updates', 'journey', 'reports']

// A page whose title is a slogan rather than a name.
const LABELS = { '/': 'Home', '/sitemap/': null }

// `why/index.mesa` → `/why/`, `litestone.mesa` → `/litestone/`, `index.mesa` → `/`.
const pathOf = (file) => '/' + file
  .replace(/\.(mesa|md)$/, '')
  .replace(/(^|\/)index$/, '')
  .replace(/([^/])$/, '$1/')

// Titles are written for a browser tab: `Concepts — FrontierJS docs`,
// `FrontierJS — before and after`. The list wants the name alone.
const labelOf = (title) => {
  const t = String(title)
    .replace(/\s+—\s+(FrontierJS( docs)?|The journey|FrontierJS updates)$/, '')
    .replace(/^FrontierJS\s+—\s+/, '')
  return t.charAt(0).toUpperCase() + t.slice(1)
}

async function routeFiles(dir = ROUTES) {
  const out = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, e.name)
    if (e.isDirectory()) out.push(...await routeFiles(abs))
    else if (/\.(mesa|md)$/.test(e.name)) out.push(relative(ROUTES, abs).replace(/\\/g, '/'))
  }
  return out
}

// The same pages the route table indexes: no layout, no dynamic route, no
// draft, noindex or redirect.
async function staticPages() {
  const files = (await routeFiles())
    .filter((f) => !/(^|\/)(_|\[)/.test(f) && f !== '404.mesa')
  const pages = await Promise.all(files.map(async (f) => {
    const { frontmatter: fm } = parseFrontmatter(await readFile(join(ROUTES, f), 'utf8'))
    if (fm.status === 'draft' || /\b(noindex|none)\b/i.test(fm.robots ?? '') || fm.redirect) return null
    const href = pathOf(f)
    const label = href in LABELS ? LABELS[href] : labelOf(fm.title ?? href)
    return label ? { href, title: label, folder: f.includes('/') ? f.split('/')[0] : '' } : null
  }))
  return pages.filter(Boolean)
}

const byTitle = (a, b) => a.title.localeCompare(b.title)

export async function load() {
  const pages = await staticPages()
  const { areas, trees } = docsNav()
  const { PKGS } = await loadFJS()
  const reports = await loadReports()

  const guides = areas
    .filter((a) => a.id !== 'learn' && trees[a.id])
    .map((a) => ({
      title:    a.title,
      href:     a.href,
      sections: trees[a.id].map((s) => ({ title: s.section, pages: s.pages })),
      count:    trees[a.id].reduce((n, s) => n + s.pages.length, 0),
    }))
  const guideHrefs = new Set(guides.map((g) => g.href))

  const folders = [...new Set([...ORDER, ...pages.map((p) => p.folder)])]
  const groups = folders.map((folder) => {
    const own = pages
      .filter((p) => p.folder === folder && !guideHrefs.has(p.href))
      .map((p) => ({ ...p, index: p.href === `/${folder}/` }))
    if (folder === 'packages')
      own.push(...PKGS.map((p) => ({ href: hrefFor(p), title: p.name, index: false })))
    if (folder === 'reports')
      own.push(...reports.flatMap(({ id, conf, editions }) => [
        { href: `/reports/${id}/`, title: conf.title, index: false },
        ...editions.map((e) => ({ href: `/reports/${id}/${e.date}/`, title: `${conf.title}, ${e.date}`, index: false })),
      ]))
    if (!own.length) return null
    own.sort(byTitle)
    const door = own.find((p) => p.index)
    return {
      id:     folder || 'site',
      title:  folder ? door?.title ?? labelOf(folder) : 'The site',
      href:   door?.href ?? null,
      pages:  own.filter((p) => !p.index),
      guides: folder === 'docs' ? guides : [],
    }
  }).filter(Boolean)

  const total = groups.reduce((n, g) => n + g.pages.length + (g.href ? 1 : 0)
    + g.guides.reduce((m, x) => m + x.count + 1, 0), 0)

  return { groups, total }
}
