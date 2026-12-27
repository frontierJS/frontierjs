/**
 * redirects.js — the _redirects file, written by the build and read by serveSite
 *
 * Format (Netlify's, which Cloudflare reads):
 *   /old-path/  /new-path/  301
 *
 * Two sources, one file: the route table's `redirects` — [[from, to], ...]
 * pairs from route frontmatter `redirect: /new-path/` — and the app's own
 * hand-written rules, which reach the output before this runs (Vite's public
 * directory, or what site-kit emits from content/settings/_redirects).
 *
 * Both directions live here because a redirect route emits no page, so this
 * file is its only answer, and a reader that parses it differently from the
 * writer is a redirect that works on the host and 404s in every drive (FJS-2717).
 */

import { readFile, readdir, writeFile } from 'fs/promises'
import { join } from 'path'

/**
 * Merge the route table's redirects into the app's own `_redirects`.
 *
 * The routes' rules go first: a host takes the first match, and an app's
 * `/* /index.html 200` fallback would otherwise swallow every one of them. The
 * app's lines follow verbatim, splats included, because only the host has to
 * answer them; serveSite refuses what it cannot answer when it starts.
 *
 * @param {Array<[string, string]>} redirects — [[from, to], ...]
 * @param {string} outDir
 * @returns {Promise<string|null>}
 */
export async function generateRedirects(redirects, outDir) {
  const dest = join(outDir, '_redirects')
  const own = await readFile(dest, 'utf8').catch(() => null)
  if (redirects.length === 0) return own === null ? null : "_redirects ← the app's"

  // One path sent two places is two declarations that disagree, and which one
  // a visitor gets would turn on line order.
  const declared = exactRules(own ?? '')
  const fresh = redirects.filter(([from, to]) => {
    const theirs = declared.get(redirectKey(from))
    if (theirs === undefined) return true
    if (theirs === to) return false
    throw new Error(
      `[Sierra] ${from} redirects to ${to} by its route's \`redirect:\` and to ${theirs} ` +
      "by the app's own _redirects — remove one of them."
    )
  })

  const lines = [
    '# _redirects — the routes\' rules written by Sierra, then the app\'s own',
    '# Cloudflare Pages / Netlify format: FROM  TO  STATUS',
    '',
    ...fresh.map(([from, to]) => `${from}  ${to}  301`),
    '',
    ...(own === null ? [] : [own]),
  ]

  await writeFile(dest, lines.join('\n'), 'utf8')
  const n = fresh.length
  return `_redirects (${n} rule${n === 1 ? '' : 's'} from routes${own === null ? '' : ", then the app's"})`
}

const isPattern = (from) => from.includes('*') || from.includes('/:')

/** `/portal/:slug` as a test on a path; the trailing slash is the reader's choice, as `redirectKey` has it. */
function patternOf(from) {
  const body = redirectKey(from).split('/').map((seg) => {
    if (seg.startsWith(':')) return '[^/]+'
    return seg.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace('*', '.*')
  }).join('/')
  return new RegExp(`^${body}/?$`)
}

// Cloudflare's own limits, past which it skips a rule and says so only in the deploy log.
const MAX_EXACT_RULES   = 2000
const MAX_PATTERN_RULES = 100

/**
 * Add the 200 rewrites a browser-rendered dynamic route is reached by
 * (`build/browser-shell.js`), once every file the build publishes is on disk.
 *
 * Cloudflare applies a rule whether or not a file sits at the path, so a
 * rewrite of `/portal/:slug` also answers for `/portal/about/` and one of
 * `/:page` answers for `/robots.txt`. Each published path a pattern covers gets
 * an exact line naming itself, and exact lines are looked up first.
 *
 * The lines go after the app's exact rules and before its first pattern: one
 * pattern makes a host count every later exact line against its limit of 100,
 * and an app's `/*` fallback would swallow these.
 *
 * @param {Array<[string, string]>} rewrites — [[pattern, to], ...], first match first
 * @param {string} outDir
 * @returns {Promise<string|null>}
 */
export async function generateRewrites(rewrites, outDir) {
  if (rewrites.length === 0) return null
  const dest  = join(outDir, '_redirects')
  const own   = await readFile(dest, 'utf8').catch(() => '')
  const lines = own.split(/\r?\n/)
  const fromOf = (line) => line.trim().split(/\s+/)[0]
  const stated = new Set(lines.map(fromOf).filter((f) => f.startsWith('/')))

  const twice = rewrites.find(([from]) => stated.has(from))
  if (twice) {
    throw new Error(
      `[Sierra] ${twice[0]} is a route rendered in the browser, and the app's own _redirects has a rule ` +
      'for it too — remove one of them.'
    )
  }

  const shells   = new Set(rewrites.map(([, to]) => to))
  const patterns = rewrites.map(([from]) => patternOf(from))
  const covered  = (await publishedPaths(outDir))
    .filter(([from, to]) => !shells.has(to) && !stated.has(from) && patterns.some((p) => p.test(from)))

  const at = lines.findIndex((line) => fromOf(line).startsWith('/') && isPattern(fromOf(line)))
  const line = ([from, to]) => `${from}  ${to}  200`
  lines.splice(at === -1 ? lines.length : at, 0,
    '# Routes rendered in the browser, after the published paths they would cover',
    ...covered.map(line),
    ...rewrites.map(line),
    '',
  )
  refusePastLimits(lines.map(fromOf).filter((f) => f.startsWith('/')), rewrites, covered)
  await writeFile(dest, lines.join('\n'), 'utf8')
  return `_redirects (${rewrites.length} rewrites for browser-rendered routes, ${covered.length} published paths kept)`
}

/**
 * Refuse a file the host would read only part of: a published page whose exact
 * line is skipped is answered by a route's shell, and a skipped pattern is a 404.
 *
 * Counted as the host counts, where every line from the first pattern on is
 * held to the pattern limit, an exact one included.
 */
function refusePastLimits(froms, rewrites, covered) {
  const first    = froms.findIndex(isPattern)
  const exact    = froms.slice(0, first)
  const patterns = froms.slice(first)

  if (exact.length > MAX_EXACT_RULES) {
    const pagesUnder = ([from]) => covered.filter(([path]) => patternOf(from).test(path)).length
    const widest = rewrites.reduce((a, b) => (pagesUnder(b) > pagesUnder(a) ? b : a))
    throw new Error(
      `[Sierra] _redirects needs ${exact.length} exact rules and Cloudflare reads ${MAX_EXACT_RULES}. ` +
      `${widest[0]}, a route rendered in the browser and served by ${widest[1]}, covers ${pagesUnder(widest)} ` +
      'published paths that each need one, and a page past the limit would be answered by its shell — ' +
      'move the route to a path no published page is under.'
    )
  }
  if (patterns.length > MAX_PATTERN_RULES) {
    const dropped = patterns[MAX_PATTERN_RULES]
    const shell   = rewrites.find(([from]) => from === dropped)?.[1]
    throw new Error(
      `[Sierra] _redirects needs ${patterns.length} pattern rules and Cloudflare reads ${MAX_PATTERN_RULES}: ` +
      `${rewrites.length} reach routes rendered in the browser and ${patterns.length - rewrites.length} are the ` +
      `app's own, counting every line after its first pattern. The first it would skip is ${dropped}` +
      `${shell ? `, the route served by ${shell}` : ", in the app's own _redirects"} — remove rules, or ` +
      'put the exact ones above the first pattern.'
    )
  }
}

/** Every path the host serves as [asked, served], with a page under both spellings of its URL. */
async function publishedPaths(outDir) {
  const out = []
  for (const e of await readdir(outDir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue
    const rel = join(e.parentPath, e.name).slice(outDir.length).replaceAll('\\', '/').replace(/^\/*/, '')
    if (rel === '_redirects' || rel === '_headers') continue
    const path = `/${rel.split('/').map(encodeURIComponent).join('/')}`
    if (e.name !== 'index.html') { out.push([path, path]); continue }
    const dir = path.slice(0, -'index.html'.length)
    out.push([dir, dir])
    if (dir !== '/') out.push([dir.slice(0, -1), dir])
  }
  return out.sort(([a], [b]) => (a < b ? -1 : 1))
}

/** The exact-path rules of a hand-written file, first one per path, as a host reads it. */
function exactRules(text) {
  const rules = new Map()
  for (const raw of text.split(/\r?\n/)) {
    const [from, to] = raw.trim().split(/\s+/)
    if (!from?.startsWith('/') || !to || isPattern(from)) continue
    const key = redirectKey(from)
    if (!rules.has(key)) rules.set(key, to)
  }
  return rules
}

const STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * The key a path matches under: `/old` and `/old/` are one rule, the same way
 * serveSite answers both with one page.
 */
export function redirectKey(path) {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
}

/**
 * Parse a _redirects file into `redirectKey(from)` → `{ to, status }`.
 *
 * An exact path is answered whatever its status, and a splat or a placeholder
 * only as a 200 rewrite to one fixed page, the shape the build writes. A
 * redirect that fills its target from the path, a query match or a forced rule
 * is a rule the host answers and serveSite would not, so it throws naming the
 * line rather than serving a 404 where the host redirects — the silence
 * FJS-2717 was. The first rule for a path wins, as it does on the host.
 *
 * Read a path through `matchRedirect`: an entry with a `pattern` is keyed by
 * its FROM, which no request path equals.
 *
 * @param {string} text
 * @returns {Map<string, { to: string, status: number, pattern?: RegExp }>}
 */
export function parseRedirects(text) {
  const rules = new Map()
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return

    const refuse = (why) => {
      throw new Error(
        `[Sierra] _redirects line ${i + 1}: '${line}' — ${why}. serveSite answers ` +
        `'FROM TO [STATUS]' with an exact FROM path and a ${[...STATUSES].join('/')} or 200 status, ` +
        'and refuses the rest rather than answer 404 where the host redirects.'
      )
    }

    const parts = line.split(/\s+/)
    if (parts.length > 3) refuse('a query match or extra field')
    if (parts.length < 2) refuse('no TO')
    const [from, to, statusText = '302'] = parts

    if (!from.startsWith('/')) refuse('FROM is not a path on this origin')
    const status  = Number(statusText)
    const rewrite = status === 200
    if (from.includes('*') && !rewrite) refuse('a splat')
    if (isPattern(from) && !rewrite)    refuse('a placeholder')
    if (!rewrite && !STATUSES.has(status)) refuse(`status ${statusText} is not a redirect`)
    if (rewrite && (!to.startsWith('/') || isPattern(to))) refuse('a 200 rewrite to anything but one path on this origin')
    if (from.endsWith('/*') && /\/index(\.html)?$/.test(to)) refuse('a rewrite the host drops as a loop')

    const key = redirectKey(from)
    if (rules.has(key)) return
    rules.set(key, isPattern(from) ? { to, status, pattern: patternOf(from) } : { to, status })
  })
  return rules
}

/** The rule that answers a path: an exact one first, then the patterns in file order. */
export function matchRedirect(rules, path) {
  const key   = redirectKey(path)
  const exact = rules.get(key) ?? rules.get(encodeURI(key))
  if (exact && !exact.pattern) return exact
  for (const rule of rules.values()) if (rule.pattern?.test(path)) return rule
  return null
}
