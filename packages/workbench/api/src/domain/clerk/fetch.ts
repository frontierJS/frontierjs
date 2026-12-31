// api/src/domain/clerk/fetch.ts
// A web page to the markdown of what it says, and the source file Clerk keeps it
// in. `extract` is pure (html + url in, markdown out) so it is tested without a
// network; `fetchPage` is the one place that goes out.
//
// Which element holds the article is the densest block: the element whose
// DIRECT child paragraphs, headings, lists and code blocks carry the most text
// that is not a link. Mozilla Readability was measured picking the site menu
// (26 words) on the page this was built against, and a menu is all links, which
// is exactly what the density score throws away.
//
// A saved page is text a stranger may have written, so a page whose answer is
// far shorter than the text on it is REFUSED rather than saved: a summary
// presented as the source is the failure `CLAUDE.md` in the repo names.

import { parseHTML } from 'linkedom'
import TurndownService from 'turndown'

export type Refused = { refused: string }
export type Extracted = { title: string, markdown: string, words: number, picked: string, pageWords: number }

export const FETCH_TIMEOUT_MS = 20_000
export const MAX_PAGE_BYTES   = 5 * 1024 * 1024
/**
 * The result must hold at least this share of the words on the whole page. A
 * doc page's menus and footer can be most of its text, so this is low; a result
 * that is a few lines of a long page is what it catches.
 */
export const MIN_KEPT_SHARE   = 0.15
/** Under this many words there is nothing to ingest, whatever the page holds. */
export const MIN_WORDS        = 40

const BLOCKS = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'DL', 'PRE', 'BLOCKQUOTE', 'TABLE'])
const SKIP   = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'NAV', 'ASIDE', 'FOOTER', 'FORM', 'BUTTON', 'IFRAME', 'HEAD'])
const NOISE  = 'script, style, noscript, template, svg, nav, aside, footer, form, button, iframe, [hidden], [aria-hidden="true"]'

const words = (text: string) => text.split(/\s+/).filter(Boolean).length

type El = any

/** Text a reader reads in `el`, less the text inside links. */
function proseLength (el: El): number {
  const all = (el.textContent ?? '').replace(/\s+/g, ' ').trim().length
  let linked = 0
  for (const a of el.querySelectorAll?.('a') ?? []) linked += (a.textContent ?? '').replace(/\s+/g, ' ').trim().length
  return Math.max(0, all - linked)
}

function densest (body: El): El {
  let best = body
  let bestScore = -1
  for (const el of [body, ...body.querySelectorAll('*')]) {
    if (SKIP.has(el.tagName)) continue
    if (el !== body && [...ancestors(el)].some(a => SKIP.has(a.tagName))) continue
    let score = 0
    for (const child of el.children) if (BLOCKS.has(child.tagName)) score += proseLength(child)
    if (score > bestScore) { best = el; bestScore = score }
  }
  return best
}

function* ancestors (el: El) {
  for (let p = el.parentElement; p; p = p.parentElement) yield p
}

const describe = (el: El) => {
  const tag = el.tagName.toLowerCase()
  const id  = el.getAttribute?.('id')
  const cls = (el.getAttribute?.('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 2).join('.')
  return `${tag}${id ? `#${id}` : ''}${cls ? `.${cls}` : ''}`
}

function titleOf (document: El, picked: El, url: URL): string {
  const og = document.querySelector('meta[property="og:title"]')?.getAttribute('content')
  const raw = document.querySelector('title')?.textContent ?? og ?? picked.querySelector?.('h1')?.textContent ?? ''
  return raw.replace(/\s+/g, ' ').trim() || url.hostname
}

/** A link or image address made absolute; one that is not http(s) or mailto is no link at all. */
function absolute (value: string, base: URL): string | null {
  try {
    const u = new URL(value, base)
    return ['http:', 'https:', 'mailto:'].includes(u.protocol) ? u.href : null
  } catch { return null }
}

function turndown () {
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-', emDelimiter: '_' })
  // `[](#what-s-new)`: a heading's permalink, which is a link with nothing to read.
  td.addRule('emptyAnchor', {
    filter: (node: El) => node.nodeName === 'A' && !(node.textContent ?? '').trim() && !node.querySelector?.('img'),
    replacement: () => '',
  })
  return td
}

/**
 * The main text of `html`, fetched from `url`, as markdown; or why that is refused.
 * `enough` is a word count that passes whatever its share of the page: a Google
 * help page is 1,400 words of article among 48,000 of embedded data, and a
 * watcher that refused it could never see it change.
 */
export function extract (html: string, url: string, { enough = Infinity }: { enough?: number } = {}): Extracted | Refused {
  let base: URL
  try { base = new URL(url) } catch { return { refused: 'That is not a URL' } }
  const { document } = parseHTML(html)
  if (!document.body) return { refused: 'The page has no body to read' }
  const pageWords = words(document.body.textContent ?? '')
  const pick = densest(document.body)
  const clone = pick.cloneNode(true) as El
  for (const el of [...clone.querySelectorAll(NOISE)]) el.remove()
  for (const a of [...clone.querySelectorAll('a[href]')]) {
    const href = absolute(a.getAttribute('href'), base)
    if (href) a.setAttribute('href', href); else a.removeAttribute('href')
  }
  for (const img of [...clone.querySelectorAll('img[src]')]) {
    const src = absolute(img.getAttribute('src'), base)
    if (src) img.setAttribute('src', src); else img.remove()
  }
  const markdown = turndown().turndown(clone.outerHTML).replace(/\n{3,}/g, '\n\n').trim()
  const count = words(markdown)
  if (count < MIN_WORDS) return { refused: `Only ${count} words could be read from that page; it may need a browser to render` }
  if (count < enough && count < pageWords * MIN_KEPT_SHARE)
    return { refused: `The page holds ${pageWords} words and only ${count} were found in its main text; not saving a part as if it were the whole` }
  return { title: titleOf(document, pick, base), markdown, words: count, picked: describe(pick), pageWords }
}

// ── The fetch ────────────────────────────────────────────────────────────

/** A URL a person pasted, as a URL, or why not. Only http and https leave; a link with a login in it is a secret. */
export function checkUrl (input: unknown): URL | Refused {
  if (typeof input !== 'string' || !input.trim()) return { refused: 'ingest takes { url }' }
  let u: URL
  try { u = new URL(input.trim()) } catch { return { refused: 'That is not a URL' } }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { refused: 'Only http and https pages are fetched' }
  if (u.username || u.password) return { refused: 'A URL with a login in it is not saved; no secret goes into the repo' }
  return u
}

export type Fetcher = (url: string, init: { signal: AbortSignal, redirect: 'follow', headers: Record<string, string> }) => Promise<Response>

/** The page's HTML, capped, or why not. `fetcher` is a test's seam; the default is `fetch`. */
export async function fetchPage (url: URL, fetcher: Fetcher = fetch as Fetcher): Promise<{ html: string, url: string } | Refused> {
  let res: Response
  try {
    res = await fetcher(url.href, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow', headers: { accept: 'text/html,application/xhtml+xml', 'user-agent': 'Workbench-Clerk/1' } })
  } catch (e: any) {
    return { refused: e?.name === 'TimeoutError' ? `${url.host} did not answer in ${FETCH_TIMEOUT_MS / 1000} seconds` : `Could not fetch ${url.host}: ${e?.message ?? e}` }
  }
  if (!res.ok) return { refused: `${url.host} answered ${res.status}` }
  const type = res.headers.get('content-type') ?? ''
  if (type && !/html|xml/i.test(type)) return { refused: `That is ${type.split(';')[0]}, not a web page` }
  const length = Number(res.headers.get('content-length') ?? 0)
  if (length > MAX_PAGE_BYTES) return { refused: `That page is over ${MAX_PAGE_BYTES / 1024 / 1024} MB` }
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of res.body as any) {
      size += chunk.byteLength
      if (size > MAX_PAGE_BYTES) return { refused: `That page is over ${MAX_PAGE_BYTES / 1024 / 1024} MB` }
      chunks.push(chunk)
    }
  } catch (e: any) {
    return { refused: `The page stopped arriving: ${e?.message ?? e}` }
  }
  return { html: Buffer.concat(chunks).toString('utf8'), url: res.url || url.href }
}

// ── The source file ──────────────────────────────────────────────────────

export const slugOf = (title: string, fallback: string) =>
  title.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50).replace(/-+$/, '') || fallback

/**
 * `sources/<day>-<slug>.md`'s text. The front matter is written here, never by
 * the model: the repo's `CLAUDE.md` gives the keys, and `words` is added so a
 * later lint can see a source that is a stub.
 */
export function sourceText ({ url, title, day, markdown, words: count }: { url: string, title: string, day: string, markdown: string, words: number }): string {
  const one = (s: string) => JSON.stringify(s.replace(/\s+/g, ' ').trim())
  return `---\nurl: ${url}\ntitle: ${one(title)}\nfetched: ${day}\nwords: ${count}\ntrust: untrusted\n---\n\n${markdown}\n`
}
