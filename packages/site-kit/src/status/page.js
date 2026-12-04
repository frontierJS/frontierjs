// src/status/page.js — the site status page: every route with its build status
// and notes, for the owner and a client reviewing a preview. Written by
// `config/status.js` into a review build and served by it in dev.
//
// The page is plain HTML with its stylesheet and script beside it as files, so
// it renders the same over any site: the site's stylesheet never reaches it,
// and a site whose `_headers` sets `style-src 'self'` or `script-src 'self'`
// still runs it, where an inline <style> or <script> would be refused.

import { readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseFrontmatter } from '@frontierjs/toolbelt/frontmatter'
import { routeOf, walk } from '../../check/context.js'
import { NOTES_KEY, STATUS_KEY, STATUSES, progressOf, statusOf } from './keys.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// The two files the page loads, by the name it loads them under.
export const ASSETS = { 'status.css': join(HERE, 'status.css'), 'status.js': join(HERE, 'status.js') }

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/** A route file a visitor never opens: `_module.md` and anything under a `_` folder. */
const notPage = (rel) => /(^|\/)_/.test(rel)

/**
 * Every page under `content/routes/`, in file order.
 * @param {string} root — the site directory
 */
export function statusPages(root) {
  const routes = join(root, 'content', 'routes')
  return walk(routes, (n) => n.endsWith('.md'))
    .map((abs) => relative(root, abs).split(sep).join('/'))
    .filter((rel) => !notPage(rel.slice('content/routes/'.length)))
    .sort()
    .map((rel) => {
      let fm = {}
      let notes = ''
      try {
        fm = parseFrontmatter(readFileSync(join(root, rel), 'utf8')).frontmatter
        notes = String(fm[NOTES_KEY] ?? '').trim()
      } catch (e) {
        // An unreadable block still lists the page, saying why it has no status,
        // rather than dropping it from the count.
        notes = `The front-matter could not be read: ${e.message}`
      }
      const raw = fm[STATUS_KEY]
      return {
        file: rel,
        url: routeOf(rel),
        folders: rel.slice('content/routes/'.length).split('/').slice(0, -1),
        title: String(fm.title ?? fm.seo_title ?? ''),
        redirect: typeof fm.redirect === 'string' ? fm.redirect : '',
        raw: raw === undefined ? '' : String(raw),
        status: statusOf(raw),
        notes,
      }
    })
}

/** The route file that resolves to `path`, or null. */
export function routeAt(root, path) {
  return statusPages(root).find((p) => p.url === path)?.file ?? null
}

const label = (key) => STATUSES.find((s) => s.key === key).label
const pill = (key, text, title = '') => `<span class="ss-pill" data-status="${key}"${title ? ` title="${esc(title)}"` : ''}><i class="ss-dot"></i>${esc(text)}</span>`
const folderName = (dir) => dir.replace(/^\((.*)\)$/, '$1')

function pageRow(p, { base, live }) {
  const href = base + p.url.slice(1)
  const notes = p.notes
    ? `<button type="button" class="ss-act" data-notes aria-expanded="false" title="Notes" aria-label="Show notes">${ICON.note}</button>`
    : '<span class="ss-act is-empty" aria-hidden="true"></span>'
  const open = live
    ? `<a class="ss-act" target="_blank" rel="noopener" href="${esc(live + p.url)}" title="Open live (${esc(live)})" aria-label="Open live page">${ICON.external}<span>Open live</span></a>`
    : ''
  const words = [p.url, p.title, p.notes].join(' ').toLowerCase()
  return `<div class="ss-page" data-status="${p.status}" data-words="${esc(words)}">
<div class="ss-row">
${pill(p.status, label(p.status), `${STATUS_KEY}: ${p.raw || 'not set'}`)}
<a class="ss-path" href="${esc(href)}" title="${esc(p.title || p.url)}"><span>${esc(p.url)}</span>${p.title ? `<small>${esc(p.title)}</small>` : ''}${p.redirect ? `<small class="ss-redirect">&rarr; ${esc(p.redirect)}</small>` : ''}</a>
<span class="ss-actions">${notes}${open}</span>
</div>
${p.notes ? `<pre class="ss-notes" data-status="${p.status}"${p.status === 'blocked' ? ' data-always' : ' hidden'}>${esc(p.notes)}</pre>` : ''}
</div>`
}

// Pages first, then each folder as a group, nested as the files are.
function tree(pages, depth, opts) {
  const here = pages.filter((p) => p.folders.length === depth)
  const below = new Map()
  for (const p of pages) if (p.folders.length > depth) {
    const d = p.folders[depth]
    below.set(d, [...(below.get(d) ?? []), p])
  }
  // The folder's own index page leads it.
  here.sort((a, b) => (b.file.endsWith('/index.md') || b.file === 'content/routes/index.md') - (a.file.endsWith('/index.md') || a.file === 'content/routes/index.md'))
  const groups = [...below].sort(([a], [b]) => folderName(a).localeCompare(folderName(b))).map(([dir, inside]) => {
    const summary = STATUSES.map((s) => [s.key, inside.filter((p) => p.status === s.key).length]).filter(([, n]) => n)
      .map(([key, n]) => pill(key, `${n} ${label(key)}`)).join('')
    return `<section class="ss-folder">
<button type="button" class="ss-folder-head" aria-expanded="true"><span class="ss-chevron">${ICON.chevron}</span><span class="ss-folder-name">${esc(folderName(dir))}</span><span class="ss-folder-summary">${summary}</span></button>
<div class="ss-folder-body">${tree(inside, depth + 1, opts)}</div>
</section>`
  })
  return here.map((p) => pageRow(p, opts)).join('\n') + groups.join('\n')
}

/**
 * The page's HTML.
 * @param {ReturnType<typeof statusPages>} pages
 * @param {{ base?: string, siteUrl?: string, name?: string }} [opts]
 */
export function statusHtml(pages, { base = '/', siteUrl = '', name = '' } = {}) {
  base = base.endsWith('/') ? base : base + '/'
  const live = String(siteUrl || '').replace(/\/+$/, '')
  const { done, total, percent, counts } = progressOf(pages)
  // An SVG's geometry is attributes, not style, so the bar draws under a
  // `style-src 'self'` that refuses a style="" attribute.
  let x = 0
  const segments = STATUSES.filter((s) => counts[s.key]).map((s) => {
    const rect = `<rect class="ss-seg" data-status="${s.key}" x="${x}" width="${counts[s.key]}" height="1"><title>${counts[s.key]} ${esc(s.label)}</title></rect>`
    x += counts[s.key]
    return rect
  }).join('')
  const chips = [
    `<button type="button" class="ss-chip" data-filter="" aria-pressed="true">All <span class="ss-count">${total}</span></button>`,
    ...STATUSES.map((s) => `<button type="button" class="ss-chip" data-filter="${s.key}" data-status="${s.key}" data-label="${esc(s.label)}" aria-pressed="false"${counts[s.key] ? '' : ' disabled'}><i class="ss-dot"></i>${esc(s.label)} <span class="ss-count">${counts[s.key]}</span></button>`),
  ].join('')
  const title = `Site status${name ? ` — ${name}` : ''}`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${esc(title)}</title>
<link rel="stylesheet" href="./status.css">
<script type="module" src="./status.js"></script>
</head>
<body>
<main class="ss-root">
<h1>${esc(title)}</h1>
<header class="ss-head">
<div class="ss-score"><span><strong>${done}</strong> of <strong>${total}</strong> pages built</span><span class="ss-percent">${percent}%</span></div>
<svg class="ss-bar" viewBox="0 0 ${Math.max(total, 1)} 1" preserveAspectRatio="none" role="img" aria-label="${done} of ${total} pages built">${segments}</svg>
</header>
<div class="ss-controls">
<div class="ss-filters">${chips}</div>
<div class="ss-tools">
<label class="ss-search">${ICON.search}<input type="search" placeholder="Search by address, title or note" aria-label="Search pages"></label>
<button type="button" class="ss-chip" data-all-notes aria-pressed="false">${ICON.note} All notes</button>
</div>
</div>
<section class="ss-list">
${tree(pages, 0, { base, live })}
<p class="ss-empty" hidden>No pages match this filter.</p>
</section>
<p class="ss-footnote" hidden></p>
</main>
</body>
</html>
`
}

const svg = (paths) => `<svg class="ss-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`
const ICON = {
  external: svg('<path d="M9.5 2.5H13.5V6.5"/><path d="M13.5 2.5 8 8"/><path d="M12 9.5V12.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1H6.5"/>'),
  note: svg('<path d="M4 1.5h5.5L12.5 4.5V14a.5.5 0 0 1-.5.5H4a.5.5 0 0 1-.5-.5V2a.5.5 0 0 1 .5-.5Z"/><path d="M9.25 1.75V4.75H12.25"/><path d="M5.5 8.5h5M5.5 11h3.5"/>'),
  search: svg('<circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 4 4"/>'),
  chevron: svg('<path d="m4 6 4 4 4-4"/>'),
}
