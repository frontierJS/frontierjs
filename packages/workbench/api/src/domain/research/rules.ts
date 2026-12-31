// api/src/domain/research/rules.ts
// What a report's checks mean: the pure half of the Research screen. The one
// rule everything here keeps: a check that failed, never ran or is old never
// reads as "nothing new".

import { createHash } from 'node:crypto'

export type Topic = { id: string, part: string, name: string, question: string, search: string[], [k: string]: unknown }
export type Watch = { id: string, name: string, url: string, kind: 'feed' | 'page', topic?: string, [k: string]: unknown }
export type Outcome = 'new' | 'quiet' | 'first' | 'failed'
export type Check = { at: string, outcome: Outcome, found: number, error: string, okAt: string | null }
export type Status = 'new' | 'kept' | 'skipped'
export type Find = {
  id: string, title: string, url: string, excerpt: string, why: string, topic: string, from: string,
  publishedAt: string | null, foundAt: string, status: Status,
}
export type Finds = { checks: Record<string, Check>, seen: Record<string, string[]>, finds: Find[] }

export const HOUR = 3_600_000
export const FRESH_MS = 48 * HOUR
export const FIRST_WINDOW_MS = 90 * 24 * HOUR
export const DUE_MS = 24 * HOUR
export const RETRY_MS = 6 * HOUR
const MIN_BLOCK = 40
const MAX_SEEN = 5000
const MAX_EXCERPT = 600

export const hashOf = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16)
export const slug = (text: string) => text.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')

export const httpUrl = (value: unknown): string => {
  if (typeof value !== 'string') return ''
  try {
    const u = new URL(value.trim())
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : ''
  } catch { return '' }
}

export const hostOf = (url: string) => {
  try { return new URL(url).host.replace(/^www\./, '') } catch { return '' }
}

export function ignored (find: { title: string, excerpt?: string, url: string }, ignore: string[]): boolean {
  const hay = [find.title, find.excerpt ?? '', hostOf(find.url)].map(s => s.toLowerCase())
  return ignore.some(phrase => {
    const p = phrase.trim().toLowerCase()
    return p !== '' && hay.some(h => h.includes(p))
  })
}

// ─── feeds ───────────────────────────────────────────────────────────────

export type Item = { key: string, title: string, url: string, excerpt: string, publishedAt: string | null }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
const decode = (s: string) => s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (all, e) => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? all
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))
  return code <= 0x10ffff ? String.fromCodePoint(code) : all
})
// CDATA holds markup as written; outside it the markup is entity-encoded. Both end as plain text.
const plain = (raw: string) => {
  const open = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+|<)/g, (_, cdata, rest) => cdata ?? decode(rest))
  return decode(open.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim()
}
const tag = (block: string, ...names: string[]) => {
  for (const name of names) {
    const m = block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))
    if (m && plain(m[1])) return plain(m[1])
  }
  return ''
}
const isoOf = (s: string) => {
  const t = Date.parse(s)
  return Number.isNaN(t) ? null : new Date(t).toISOString()
}

export const isFeed = (text: string) => /<(rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 2000))

/** RSS 2.0 and Atom. `base` resolves a relative link. */
export function parseFeed (xml: string, base: string): { title: string, items: Item[] } {
  const blocks = xml.match(/<(item|entry)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi) ?? []
  const head = xml.split(/<(?:item|entry)[\s>]/i)[0]
  const items: Item[] = []
  for (const block of blocks) {
    const links = [...block.matchAll(/<link\s([^>]*?)\/?>/gi)].map(m => m[1])
    const alternate = links.find(a => /rel=["']alternate["']/i.test(a)) ?? links.find(a => !/rel=/i.test(a))
    const href = alternate?.match(/href=["']([^"']*)["']/i)?.[1]
    const link = tag(block, 'link') || (href ? decode(href) : '')
    let url = ''
    try { url = link ? httpUrl(new URL(link, base).href) : '' } catch {}
    const title = tag(block, 'title')
    const key = tag(block, 'guid', 'id') || url || title
    if (!key || !title) continue
    items.push({
      key: hashOf(key), title, url: url || base,
      excerpt: tag(block, 'description', 'summary', 'content:encoded', 'content').slice(0, MAX_EXCERPT),
      publishedAt: isoOf(tag(block, 'pubDate', 'published', 'updated', 'dc:date')),
    })
  }
  return { title: tag(head, 'title'), items }
}

// ─── diffing ─────────────────────────────────────────────────────────────

export type Offer = Omit<Find, 'id' | 'foundAt' | 'status' | 'why' | 'from' | 'topic'>
export type Diff = { first: boolean, seen: string[], offers: Offer[] }

// The current keys go last, so the cap drops what the source stopped listing first.
const remember = (before: string[], now: string[]) => {
  const current = new Set(now)
  return [...before.filter(k => !current.has(k)), ...current].slice(-MAX_SEEN)
}

export function diffFeed (items: Item[], seen: string[] | undefined, now: number): Diff {
  const first = seen === undefined
  const known = new Set(seen ?? [])
  const offers = items
    .filter(i => first ? i.publishedAt !== null && now - Date.parse(i.publishedAt) <= FIRST_WINDOW_MS : !known.has(i.key))
    .map(({ key, ...offer }) => offer)
  return { first, seen: remember(seen ?? [], items.map(i => i.key)), offers }
}

export const blocksOf = (markdown: string) =>
  markdown.split(/\n{2,}/).map(b => b.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim()).filter(Boolean)

export function diffPage (markdown: string, seen: string[] | undefined, page: { name: string, url: string }): Diff {
  const first = seen === undefined
  const known = new Set(seen ?? [])
  const blocks = blocksOf(markdown)
  const keys = blocks.map(b => hashOf(b.toLowerCase()))
  const fresh = first ? [] : blocks.filter((b, i) => !known.has(keys[i]) && b.length >= MIN_BLOCK)
  const offers = fresh.length
    ? [{ title: `${page.name}: ${fresh.length} new ${fresh.length === 1 ? 'passage' : 'passages'}`, url: page.url, excerpt: fresh.join(' ').slice(0, MAX_EXCERPT), publishedAt: null }]
    : []
  return { first, seen: remember(seen ?? [], keys), offers }
}

/**
 * url + title, except a page's find: its title repeats ("2 new passages"), so
 * the excerpt goes in too or the second change is dropped as already held.
 */
export const findId = (url: string, title: string, excerpt = '') => hashOf(`${url}\n${title}${excerpt ? `\n${excerpt}` : ''}`)

export const isDue = (check: Check | undefined, now: number) =>
  !check || now - Date.parse(check.at) >= (check.outcome === 'failed' ? RETRY_MS : DUE_MS)

// ─── coverage ────────────────────────────────────────────────────────────

export type SourceState = 'new' | 'quiet' | 'first' | 'failed' | 'stale' | 'never'
export type SourceCover = { id: string, name: string, url: string, topic: string, state: SourceState, error: string, okAt: string | null, at: string | null }
export type TopicState = 'gap' | 'failed' | 'stale' | 'watched' | 'searched'
export type TopicCover = { id: string, name: string, part: string, state: TopicState, searchedAt: string | null, error: string, kept: number, watches: number }
export type Coverage = { sources: SourceCover[], topics: TopicCover[], gaps: number, failing: number, unchecked: number, fresh: number, line: string }

const many = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`

export function sourceState (check: Check | undefined, now: number): SourceState {
  if (!check) return 'never'
  if (check.outcome === 'failed') return 'failed'
  return now - Date.parse(check.at) > FRESH_MS ? 'stale' : check.outcome
}

export function coverage (focus: { topics: Topic[], watch: Watch[] }, data: Finds, now: number): Coverage {
  const sources: SourceCover[] = focus.watch.map(w => {
    const check = data.checks[`watch:${w.id}`]
    return { id: w.id, name: w.name, url: w.url, topic: w.topic ?? '', state: sourceState(check, now), error: check?.error ?? '', okAt: check?.okAt ?? null, at: check?.at ?? null }
  })
  const topics: TopicCover[] = focus.topics.map(t => {
    const check = data.checks[`search:${t.id}`]
    const mine = sources.filter(s => s.topic === t.id)
    const watched = mine.some(s => s.state === 'new' || s.state === 'quiet' || s.state === 'first')
    const searchedAt = check?.okAt ?? null
    let state: TopicState = watched ? 'watched' : 'searched'
    if (!watched && !searchedAt) state = 'gap'
    else if (check?.outcome === 'failed') state = 'failed'
    else if (!watched && now - Date.parse(searchedAt!) > FRESH_MS) state = 'stale'
    return { id: t.id, name: t.name, part: t.part, state, searchedAt, error: check?.error ?? '', kept: data.finds.filter(f => f.topic === t.id && f.status === 'kept').length, watches: mine.length }
  })
  const gaps = topics.filter(t => t.state === 'gap').length
  const failing = sources.filter(s => s.state === 'failed').length
  const unchecked = sources.filter(s => s.state === 'stale' || s.state === 'never').length
  const searchFailed = topics.filter(t => t.state === 'failed').length
  const old = topics.filter(t => t.state === 'stale').length
  const bad = [
    gaps && `${gaps} of ${many(topics.length, 'question has', 'questions have')} gaps`,
    failing && many(failing, 'source is failing', 'sources are failing'),
    unchecked && many(unchecked, 'source is not checked', 'sources are not checked'),
    searchFailed && many(searchFailed, 'search failed', 'searches failed'),
    old && many(old, 'question was searched a while ago', 'questions were searched a while ago'),
  ].filter(Boolean)
  const line = bad.length ? bad.join(', ') : topics.length ? 'Every question is covered and every source answered' : 'No questions yet'
  return { sources, topics, gaps, failing, unchecked, fresh: data.finds.filter(f => f.status === 'new').length, line }
}

// ─── a search's reply ────────────────────────────────────────────────────

export type Hit = { title: string, url: string, why: string, publishedAt: string | null }

/** The JSON array in a model's reply, each field checked; or why it is not one. */
export function parseHits (reply: string): { hits: Hit[], invalid: number } | { refused: string } {
  const from = reply.indexOf('['), to = reply.lastIndexOf(']')
  if (from < 0 || to < from) return { refused: 'The search did not answer with a JSON list' }
  let list: unknown
  try { list = JSON.parse(reply.slice(from, to + 1)) } catch { return { refused: 'The search answered with JSON that does not parse' } }
  if (!Array.isArray(list)) return { refused: 'The search did not answer with a JSON list' }
  const hits: Hit[] = []
  for (const x of list.slice(0, 10)) {
    const title = typeof x?.title === 'string' ? x.title.trim().slice(0, 300) : ''
    const url = httpUrl(x?.url)
    if (!title || !url) continue
    hits.push({ title, url, why: typeof x.why === 'string' ? x.why.slice(0, MAX_EXCERPT) : '', publishedAt: typeof x.publishedAt === 'string' ? isoOf(x.publishedAt) : null })
  }
  if (list.length && !hits.length) return { refused: 'No entry in the answer had a title and an http link' }
  return { hits, invalid: Math.min(list.length, 10) - hits.length }
}
