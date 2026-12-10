/**
 * core/edge.js — what the EDGE of a deployed app is: the Caddy routes in front
 * of it, and the origin its browser build names for the API.
 *
 * One owner, three readers: `_steps-setup/05-caddy` writes the routes,
 * `_steps-docker/03-build-web` inlines the API origin into the web build, and
 * `_steps-setup/07-report` prints both. A domain read three ways is a route for
 * one name and a bundle calling another, which is a CORS error on the first
 * page load and nothing earlier (`FJS-1089`).
 *
 * ── One edge per machine ──────────────────────────────────────────────────
 *
 * Caddy runs as a host service managed through its admin API, the shape a fleet
 * machine already has (`FJS-D564`), and these routes join the SAME `ingress`
 * server Outpost writes to. Two front doors on one box both want :443, so the
 * box Basecamp is installed on could never also be a fleet machine. Each side
 * refuses a hostname the other already routes.
 *
 * ── Two shapes ─────────────────────────────────────────────────────────────
 *
 * **One origin** — `deploy.web.domain` alone. One route serves the SPA and
 * proxies the API's paths and `/ws` to the container, so the page and the API
 * share an origin and `junction.url` defaulting to `location.origin` is correct.
 *
 * ── Which paths are the API's ─────────────────────────────────────────────
 *
 * Read off the app's committed `app.snapshot.md` (`apiPaths`), never
 * assumed: an app with no `apiPrefix` mounts `/projects`, which is also a page,
 * and a route hard-coded to `/api/*` hands every one of its calls the SPA.
 * Unprefixed, the two are told apart by `Accept` — a navigation asks for
 * text/html and gets the page, the client asks for JSON and is proxied — the
 * call basecamp's dev proxy and image Caddy make. No snapshot keeps `/api/`.
 *
 * **Three** — `deploy.widgets.domain` adds a third host, a static origin for
 * the app's embeddable scripts (`widgetRoute`): no CSP, no SPA fallback, and
 * the CORS and cache headers are Sierra's rule, never restated here.
 *
 * **Two origins** — `deploy.api.domain` as well (`api.example.com` beside
 * `app.example.com`). The web route serves the SPA and proxies nothing; the API
 * route proxies every path. The web build is run with `FRONTIER_PUBLIC_API_URL` set to the
 * API's origin, which is the name every surface's sierra config reads.
 *
 * ── The path reaches the app unchanged ────────────────────────────────────
 *
 * `reverse_proxy` rewrites nothing, so `/api/orders` arrives as `/api/orders`
 * at an app whose routes are registered under `apiPrefix: '/api'` (`FJS-1100`).
 *
 * ── Certificates are Caddy's ──────────────────────────────────────────────
 *
 * A route naming a host is what makes Caddy fetch a certificate for it, and the
 * http→https redirect comes with it — for pages. The API's paths and `/ws` get a
 * 403 on :80 instead (`plainRoutes`), because a redirect hides from a client
 * that its first request was plaintext. There is no `ssl` key to configure, so
 * one left in a deploy block is refused rather than ignored.
 *
 * Pure functions over strings and JSON. Nothing here runs a command.
 */

import { createHash } from 'crypto'
import { ENTRY, cacheFor, widgetHeaders } from '@frontierjs/sierra/widget-headers'
import { caddyGuard, guardId } from './pause.js'
import { STREAM_CLOSE_DELAY } from './swap.js'

export class EdgeError extends Error {}

/** Outpost's server name (`outpost/src/ingress.js`). Shared on purpose — see above. */
export const INGRESS_SERVER = 'ingress'

/** The :80 server holding the refusals a plaintext API request gets instead of a redirect. */
export const PLAIN_SERVER = 'ingress-http'

/** Where the routes are written, from ON the target. Caddy binds it to loopback. */
export const CADDY_ADMIN = 'http://127.0.0.1:2019'

/**
 * How many proxies these routes put in front of the API: Caddy, and nothing
 * else. The deploy hands the count to the container as `FRONTIER_TRUST_PROXY`
 * (`FJS-D617`), so a route that added a second hop without raising this would
 * key every caller on Caddy's address again.
 */
export const EDGE_HOPS = 1

/**
 * Cloudflare's edge ranges (https://api.cloudflare.com/client/v4/ips). Every
 * live record is proxied, so without these the socket address Caddy sees is a
 * Cloudflare edge and every visitor shares one rate-limit bucket (`FJS-1841`'s
 * shape one hop out). A peer in these ranges is believed about who it fronts,
 * via `CF-Connecting-IP`; any other peer is the client itself.
 */
export const CLOUDFLARE_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
  '2400:cb00::/32', '2606:4700::/32', '2803:f800::/32', '2405:b500::/32', '2405:8100::/32',
  '2a06:98c0::/29', '2c0f:f248::/32',
]

/** Caddy's trust in the peer, written to every server this deploy owns. */
export const trustedProxies = () => ({
  trusted_proxies:   { source: 'static', ranges: [...CLOUDFLARE_RANGES] },
  client_ip_headers: ['CF-Connecting-IP'],
})

// A hostname, and nothing a shell or a config could read as syntax: the value
// is interpolated into both.
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i

/**
 * The two sides' names, graded.
 *
 * @returns {{ web: Side, api: Side, widgets: Side }} where Side is `{ domain }`
 * @throws {EdgeError} naming the key
 */
export function edgeNames(deployConf) {
  const side = (name) => {
    const conf   = deployConf?.[name] ?? {}
    const domain = conf.domain ?? null
    if (domain !== null && !HOSTNAME.test(String(domain))) {
      const fix = name === 'web'
        ? `Set it in frontier.config.js, or pass --domain <host> for this run.`
        : name === 'widgets'
          ? `Set it in frontier.config.js, or set deploy.widgets = false to deploy without a widget origin.`
          : `Set it in frontier.config.js, or remove the key to serve the API on the web domain.`
      throw new EdgeError(`deploy.${name}.domain is ${JSON.stringify(domain)}, which is not a hostname. It is written into a Caddy route and a shell line, so it is refused rather than quoted. ${fix}`)
    }
    if (conf.ssl !== undefined)
      throw new EdgeError(`deploy.${name}.ssl is set. Caddy fetches the certificate for every domain it routes, so there is nothing to point it at. Remove the key.`)
    return { domain: domain === null ? null : String(domain).toLowerCase() }
  }
  const web = side('web')
  const api = side('api')
  const widgets = side('widgets')

  if (api.domain && api.domain === web.domain)
    throw new EdgeError(`deploy.api.domain is the web domain. One origin is what leaving it unset means — the web route already proxies /api/ and /ws.`)
  // A widget origin that is the page's own would serve the SPA's CSP and fallback to a stranger's <script>.
  if (widgets.domain && [web.domain, api.domain].includes(widgets.domain))
    throw new EdgeError(`deploy.widgets.domain is the ${widgets.domain === web.domain ? 'web' : 'API'} domain. A widget runs on other sites' pages, so its origin is its own: give it a hostname of its own (widgets.<your domain>).`)

  return { web, api, widgets }
}

/** The API's public origin under two origins; null under one, where the page's own origin is right. */
export function apiOrigin(names) {
  return names.api.domain ? `https://${names.api.domain}` : null
}

/** The widget origin, or null where `deploy.widgets` names none. */
export function widgetsOrigin(names) {
  return names.widgets?.domain ? `https://${names.widgets.domain}` : null
}

/**
 * The origin a widget bundle bakes for its API calls: the API's own under two
 * origins, else the web domain, which proxies it. Null when neither is named,
 * and a widget on another site has no origin of its own to fall back on.
 */
export function widgetsApiOrigin(names) {
  return apiOrigin(names) ?? (names.web.domain ? `https://${names.web.domain}` : null)
}

/** Whether `deploy.widgets` asks for a widget origin: absent and `false` both mean no. */
export const widgetsOn = (deployConf) => Boolean(deployConf?.widgets)

/** Where the widget releases live on the box: `deploy.widgets.path`, else beside the app's own `releases/`. */
export const widgetsPathOf = (deployConf, serverPath) => deployConf?.widgets?.path ?? `${serverPath}/widgets`

/** The files of a release on the box, root-relative as a request names them; `[]` for no such directory. */
export const releaseFilesScript = (dir) => `cd ${dir} 2>/dev/null && find . -type f | sed 's|^\\./||' || true`
export const parseReleaseFiles = (output) => String(output ?? '').split('\n').filter(Boolean)

/**
 * A route's `@id`, which is also its access logger's name. `fli-`, so it never
 * meets Outpost's `fjs-<app>`. `plain` is the route on the :80 server.
 */
export const routeId = (appId, side = 'web', plain = false) =>
  `fli-${appId}${side === 'api' ? '-api' : side === 'widgets' ? '-widgets' : ''}${plain ? '-http' : ''}`

/** Where a route's access log is written. Caddy rolls it itself, so nothing else has to. */
export const accessLogPath = (id) => `/var/log/caddy/${id}.access.log`

/**
 * The path prefixes of one origin that the API answers and the page does not:
 * the API's roots from `apiPaths`, and `/ws`. One list, read by the Caddy
 * routes here and by a Basecamp `DomainRoute` set — a second spelling of it
 * is wrong the day an app mounts under another `apiPrefix`.
 */
export function routePrefixes(paths = null) {
  const { roots = ['/api'] } = paths ?? {}
  return [...roots, '/ws']
}

/**
 * RFC 8414 and RFC 9728 put their documents at the ROOT of the issuer's
 * origin, outside `apiPrefix`, so a prefix list never names them and the page's
 * file server would answer a connector's discovery with the SPA shell. A glob
 * and not a `routePrefixes` entry: a Basecamp `DomainRoute` and Outpost's
 * `paths` refuse a wildcard by name (`normalizePrefix`), so only Caddy's path
 * matcher, where a trailing `*` is a prefix match across slashes, can carry it.
 * Under two origins the API's own host proxies every path and needs no twin.
 */
export const OAUTH_WELL_KNOWN = '/.well-known/oauth-*'

/**
 * The routes `deploy:setup` writes: one, or two.
 *
 * The pause guard is the FIRST handler in every route — a paused app whose API
 * origin still answered would let every open tab go on writing through the
 * migration the pause exists for.
 *
 * @throws {EdgeError} when no side names a domain: Caddy routes by hostname, and
 *   a route matching every host would take over whatever else the machine serves.
 */
export function edgeRoutes({ appId, serverPath, apiPort, web, api, widgets = null, paths = null, scripts = [], styles = [] }) {
  const split = Boolean(api?.domain)
  if (!web?.domain && !split)
    throw new EdgeError('deploy.web.domain is not set. Caddy routes by hostname and fetches a certificate for it, so the edge needs one.')

  const { prefix = '/api', roots } = paths ?? {}
  const matched = [...routePrefixes(paths).flatMap(p => [p, `${p}/*`]), OAUTH_WELL_KNOWN]
  const proxy = split ? [] : [...(prefix ? [] : [navigation(roots ?? ['/api'])]), apiRoute(apiPort, matched)]

  const routes = []
  if (web?.domain) routes.push(route({
    id: routeId(appId), host: web.domain,
    inner: [caddyGuard(serverPath, guardId(appId)), ...proxy, ...spa(serverPath, documentHeaders({ scripts, styles, api: split ? `https://${api.domain}` : null }))],
  }))
  if (split) routes.push(route({
    id: routeId(appId, 'api'), host: api.domain,
    inner: [caddyGuard(serverPath, guardId(appId, 'api')), apiRoute(apiPort)],
  }))
  if (widgets?.domain) routes.push(route({
    id: routeId(appId, 'widgets'), host: widgets.domain,
    inner: widgetFiles(`${widgets.path}/current`, widgets.files ?? []),
  }))
  return routes
}

/**
 * The routes for the :80 server: the API's paths refused, never redirected.
 *
 * Caddy's automatic http→https redirect covers every host it routes, so a
 * client sending the API plaintext was upgraded and never learned its first
 * request had already crossed the wire — a token in a header included (ASVS
 * V4.1.2). Pages keep the redirect: these routes are not terminal and match
 * only the API's paths, so a page request falls through to the redirect Caddy
 * adds for the host. One origin refuses the proxied paths; two refuse every
 * path on the API host and nothing on the web host.
 */
export function plainRoutes({ appId, web, api, paths = null }) {
  const { prefix = '/api' } = paths ?? {}
  const refuse = (match) => ({
    ...(match ? { match: [match] } : {}),
    handle: [{
      handler: 'static_response', status_code: 403,
      headers: { 'Content-Type': ['text/plain; charset=utf-8'] },
      body: 'HTTPS required. This API does not redirect plaintext requests; send it to https://.\n',
    }],
    terminal: true,
  })
  const wrap = (id, host, inner) => ({ '@id': id, match: [{ host: [host] }], handle: [{ handler: 'subroute', routes: [inner] }] })

  if (api?.domain) return [wrap(routeId(appId, 'api', true), api.domain, refuse(null))]
  if (!web?.domain) return []

  const matcher = { path: routePrefixes(paths).flatMap(p => [p, `${p}/*`]) }
  // Unprefixed, an HTML navigation is a page (see `navigation`) and redirects.
  if (!prefix) matcher.not = [{ header: { Accept: ['*text/html*'] }, not: [{ path: NAVIGATED }] }]
  return [wrap(routeId(appId, 'web', true), web.domain, refuse(matcher))]
}

const route = ({ id, host, inner }) => ({
  '@id':    id,
  match:    [{ host: [host] }],
  handle:   [{ handler: 'subroute', routes: inner }],
  terminal: true,
})

const apiRoute = (apiPort, paths = null) => ({
  ...(paths ? { match: [{ path: paths }] } : {}),
  // X-Forwarded-For is SET, not appended: one entry, the client Caddy
  // resolved (the socket, or what a Cloudflare peer says it fronts). Appending
  // would hand the app a chain whose rightmost entry is the Cloudflare edge,
  // and EDGE_HOPS = 1 would key every caller on it.
  handle:   [{
    handler:   'reverse_proxy',
    upstreams: [{ dial: `127.0.0.1:${apiPort}` }],
    stream_close_delay: STREAM_CLOSE_DELAY,
    headers:  { request: { set: { 'X-Forwarded-For': ['{http.vars.client_ip}'] } } },
  }],
  terminal: true,
})

/**
 * The paths the API mounted, as first segments, off `readAppSnapshot`'s parse:
 * `{ prefix, roots }`, or null with no snapshot. `/{service}` is every service
 * at once and is expanded to their names AND the spellings junction also
 * answers (`domain-routes` beside `domainRoutes`) — a spelling left out here
 * reaches the SPA's file server, which refuses a write with a bare 405.
 * `/` (static routes) and `/*` (the CORS preflight) would take the whole
 * origin and are left out.
 */
export function apiPaths(snapshot) {
  if (!snapshot) return null
  const roots = new Set()
  for (const { path } of snapshot.routes) {
    if (path === '/' || path === '/*') continue
    if (path.startsWith('/{')) for (const s of snapshot.services) for (const n of [s.name, ...(s.aliases ?? [])]) roots.add(`/${n}`)
    else roots.add('/' + path.split('/')[1])
  }
  return roots.size ? { prefix: snapshot.prefix, roots: [...roots].sort() } : null
}

// A provider sign-in is a NAVIGATION to an API redirect (`/auth/oauth/<p>` and
// its callback), and those routes mount only when a provider is configured, so
// no snapshot names them. Proxied whatever `Accept` says. A backup's download is
// a navigation to a file: left out, the browser is handed the shell and Sierra
// logs `No route found`, while curl, sending no text/html, still gets the file.
// A relayed Studio session is a page the API answers, and the shell has none of
// that name. Basecamp's dev proxy and image Caddy read `NAVIGATED_API_PATHS`,
// and edge.test.js holds this list equal to it.
const NAVIGATED = ['/auth/oauth/*', '/backup-archive/*', '/app-archive-pull/*', '/studio/*']

// Unprefixed, `/projects` is a service and a page. A request asking for HTML is
// rewritten to the shell before the proxy sees it; not terminal, so the SPA
// routes below serve it.
const navigation = (roots) => ({
  match:  [{ path: roots.flatMap(p => [p, `${p}/*`]), header: { Accept: ['*text/html*'] }, not: [{ path: NAVIGATED }] }],
  handle: [{ handler: 'rewrite', uri: '/index.html' }],
})

// The widget origin: static files and nothing else. No CSP (the scripts run on
// other sites' pages, and a policy here would govern nothing but the index), no
// SPA fallback (a missing script must be a 404, not a 200 of HTML that fails as
// a MIME error on a stranger's site). The headers are `widgetHeaders()`; each
// file's Cache-Control is `cacheFor()` asked of the real release's file list,
// so the hashed-asset rule stays Sierra's and is never parsed back out of
// `_headers` or restated as a pattern.
const widgetFiles = (root, files) => {
  const cors  = Object.fromEntries(Object.entries(widgetHeaders()).map(([k, v]) => [k, [v]]))
  const serve = (cache) => [
    { handler: 'headers', response: { set: { ...cors, 'Cache-Control': [cache] } } },
    { handler: 'encode', encodings: { gzip: {} }, prefer: ['gzip'] },
    { handler: 'file_server' },
  ]
  const byCache = new Map()
  for (const f of files) {
    const cache = cacheFor(f)
    if (cache !== ENTRY) byCache.set(cache, [...(byCache.get(cache) ?? []), '/' + f])
  }
  return [
    { handle: [{ handler: 'vars', root }] },
    { match:  [{ method: ['OPTIONS'] }],
      handle: [{ handler: 'static_response', status_code: 204, headers: { ...cors, 'Cache-Control': [ENTRY] } }],
      terminal: true },
    ...[...byCache].map(([cache, paths]) => ({ match: [{ path: paths }], handle: serve(cache), terminal: true })),
    { handle: serve(ENTRY) },
  ]
}

const ASSET_CACHE = 'public, max-age=31536000, immutable'
const PAGE_CACHE  = 'no-cache'

// The SPA: a file that exists, else index.html. Root is read per request, so
// the `current` symlink swap is the whole of a web release — nothing reloads.
// A missing /assets file is a 404: the shell in its place answers a module
// load with 200 text/html, which a tab on a rolled-back release fails as a
// MIME error and no log line connects to the deploy.
const spa = (serverPath, headers) => [
  { handle: [{ handler: 'vars', root: `${serverPath}/current` }] },
  { match:  [{ path: ['/assets/*'], not: [{ file: { try_files: ['{http.request.uri.path}'] } }] }],
    handle: [{ handler: 'static_response', status_code: 404,
               headers: { 'Cache-Control': [PAGE_CACHE], 'Content-Type': ['text/plain; charset=utf-8'] }, body: 'Not found\n' }],
    terminal: true },
  { match:  [{ file: { try_files: ['{http.request.uri.path}', '/index.html'] } }],
    handle: [{ handler: 'rewrite', uri: '{http.matchers.file.relative}' }] },
  // file_server sends no Cache-Control, so Cloudflare held a bundle file for its
  // own default TTL and every browser asked again on every visit. A file under
  // /assets is named by its content hash and can never be stale; the page is
  // what names the current hashes, so it is checked on every load.
  { match: [{ path: ['/assets/*'] }],
    handle: [{ handler: 'headers', response: { set: { 'Cache-Control': [ASSET_CACHE] } } }] },
  { match: [{ path: ['/index.html'] }],
    handle: [{ handler: 'headers', response: { set: { 'Cache-Control': [PAGE_CACHE] } } }] },
  { handle: [
    { handler: 'headers', response: { set: headers } },
    { handler: 'encode', encodings: { gzip: {} }, prefer: ['gzip'] },
    { handler: 'file_server' },
  ] },
]

const sha256 = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`

/**
 * The `'sha256-…'` source of each inline script in the pages being served, for
 * the CSP's `script-src` (`FJS-D1205`). A static file server cannot mint a
 * nonce, so the hash is read off the bytes being deployed and cannot drift
 * from them. A `<script src>` needs none: `'self'` already names it.
 */
export function inlineScriptHashes(html) {
  const out = []
  for (const [, attrs, body] of String(html ?? '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(attrs)) continue
    const source = sha256(body)
    if (!out.includes(source)) out.push(source)
  }
  return out
}

/**
 * The `'sha256-…'` source of each `style=` value in the pages being served,
 * for `style-src-attr 'unsafe-hashes'` (`FJS-D1464`). Only prerendered HTML
 * carries one: Mesa writes a component's styles through CSSOM, which a CSP does
 * not gate. The browser hashes the value after parsing, so entities are decoded.
 */
export function inlineStyleHashes(html) {
  const out = []
  const markup = String(html ?? '').replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
  for (const [, dq, sq] of markup.matchAll(/<[a-z][^>]*?\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)) {
    const source = sha256(decodeAttr(dq ?? sq))
    if (!out.includes(source)) out.push(source)
  }
  return out
}

const decodeAttr = (v) => v.replace(/&(#x[0-9a-f]+|#\d+|quot|amp|lt|gt|apos);/gi, (m, e) => {
  const named = { quot: '"', amp: '&', lt: '<', gt: '>', apos: "'" }[e.toLowerCase()]
  if (named) return named
  const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
  return String.fromCodePoint(code)
})

// Caddy's file_server sends none of these, and helmet dresses only what the
// API's router answers, so without them the page a person signs in on could be
// framed, sniffed and run any inline script.
//
// The CSP is junction's default (FJS-D1192) with what a served page adds:
// `'wasm-unsafe-eval'` is Litestone's SQLite in a worker, whose script is served
// under this same policy; it compiles wasm and never evaluates a string. `data:`
// images are helmet's default. A split API's origin is where the page's calls,
// socket and stored files go, and `'self'` does not name it.
//
// `strict-origin-when-cross-origin`, not helmet's `no-referrer`: under
// `no-referrer` a browser sends `Origin: null` on a POST, which fails CORS to
// a split API origin and the csrf check in cookie mode.
//
// HSTS without `includeSubDomains`: on a bare domain it would pin every other
// site the client runs under it to https.
const documentHeaders = ({ scripts = [], styles = [], api = null } = {}) => ({
  'Strict-Transport-Security': ['max-age=31536000'],
  'X-Content-Type-Options':  ['nosniff'],
  'Referrer-Policy':         ['strict-origin-when-cross-origin'],
  'X-Frame-Options':         ['DENY'],
  'Content-Security-Policy': [[
    "default-src 'self'",
    `script-src ${["'self'", "'wasm-unsafe-eval'", ...scripts].join(' ')}`,
    ...(styles.length ? [`style-src-attr 'unsafe-hashes' ${styles.join(' ')}`] : []),
    `img-src ${["'self'", 'data:', ...(api ? [api] : [])].join(' ')}`,
    ...(api ? [`connect-src 'self' ${api}`] : []),
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')],
})

/**
 * Caddy's whole config with this app's routes and access logs in it.
 *
 * Read-modify-write over the full config, sent back with `If-Match`: a write
 * Outpost made in between is a 412 and a retry, not a route lost. Replaces
 * this app's routes wherever they are, removes one a previous shape left (a
 * split app that is now one origin), and refuses a hostname any other route
 * names — Caddy answers the first match, so a second claim either takes the
 * name over or is never reached, depending on order.
 *
 * Access logging is turned on for the ingress server with unmapped hosts
 * skipped, so an Outpost app logs exactly as much as before; each route gets a
 * file of its own, excluded from the default logger so it is not written twice.
 */
/**
 * Whether Caddy already routes this app. Either side's route counts: an app
 * with `web: false` has only the API's, and asking for the web one alone read
 * it as never set up, so its port never moved and its routes were never
 * rewritten.
 */
export function holdsRoute(config, appId) {
  const ours = new Set([routeId(appId), routeId(appId, 'api'), routeId(appId, 'widgets')])
  return (config?.apps?.http?.servers?.[INGRESS_SERVER]?.routes ?? []).some(r => ours.has(r['@id']))
}

/**
 * The loopback dials of this app's routes, as `{ id, dial, port }`, read
 * through every subroute (the web route nests its API proxy). Only
 * `deploy:status` reads this, to say a route dials a port the container has
 * left; a start-first container's host port changes when it restarts
 * (`FJS-D1890`).
 */
export function routeDials(config, appId) {
  const ours = new Set([routeId(appId), routeId(appId, 'api')])
  const out  = []
  const walk = (handlers, id) => {
    for (const h of handlers ?? []) {
      if (h.handler === 'reverse_proxy') {
        for (const u of h.upstreams ?? []) {
          const port = /^127\.0\.0\.1:([0-9]+)$/.exec(u.dial ?? '')?.[1]
          if (port) out.push({ id, dial: u.dial, port: Number(port) })
        }
      } else if (h.handler === 'subroute') {
        for (const r of h.routes ?? []) walk(r.handle, id)
      }
    }
  }
  for (const r of config?.apps?.http?.servers?.[INGRESS_SERVER]?.routes ?? [])
    if (ours.has(r['@id'])) walk(r.handle, r['@id'])
  return out
}

export function applyEdge(config, { appId, routes, plain = [] }) {
  const out    = structuredClone(config ?? {})
  const ours   = new Set([routeId(appId), routeId(appId, 'api'), routeId(appId, 'widgets')])
  const oursPlain = new Set([routeId(appId, 'web', true), routeId(appId, 'api', true)])
  const http   = (out.apps ??= {}).http ??= {}
  const server = (http.servers ??= {})[INGRESS_SERVER] ??= { listen: [`:${http.https_port ?? 443}`], routes: [] }

  const hosts = routes.flatMap(hostsOf)
  for (const other of server.routes ?? []) {
    if (ours.has(other['@id'])) continue
    const taken = hostsOf(other).filter(h => hosts.includes(h))
    if (taken.length)
      throw new EdgeError(`${taken.join(', ')} is already routed to ${other['@id'] ?? 'a route nobody named'} on this machine`)
  }
  server.routes = [...(server.routes ?? []).filter(r => !ours.has(r['@id'])), ...routes]
  Object.assign(server, trustedProxies())

  const servers = http.servers
  const kept    = (servers[PLAIN_SERVER]?.routes ?? []).filter(r => !oursPlain.has(r['@id']))
  if (kept.length || plain.length) {
    const srv  = servers[PLAIN_SERVER] ??= { listen: [`:${http.http_port ?? 80}`] }
    srv.routes = [...kept, ...plain]
    Object.assign(srv, trustedProxies())
  } else delete servers[PLAIN_SERVER]

  const logs  = server.logs ??= {}
  logs.skip_unmapped_hosts ??= true
  const names = logs.logger_names ??= {}
  for (const [host, logger] of Object.entries(names))
    if ([logger].flat().some(l => ours.has(l))) delete names[host]
  const logging = (out.logging ??= {}).logs ??= {}
  for (const id of ours) delete logging[id]
  const dflt = logging.default ??= {}
  dflt.exclude = (dflt.exclude ?? []).filter(e => ![...ours].some(id => e === `http.log.access.${id}`))

  for (const r of routes) {
    const id = r['@id']
    for (const host of hostsOf(r)) names[host] = [id]
    logging[id] = {
      writer:  { output: 'file', filename: accessLogPath(id) },
      encoder: { format: 'json' },
      include: [`http.log.access.${id}`],
    }
    dflt.exclude.push(`http.log.access.${id}`)
  }
  return out
}

const hostsOf = (r) => (r.match ?? []).flatMap(m => m.host ?? []).map(h => String(h).toLowerCase())

// Which door wrote a route, and the refusal both doors print, are Outpost's:
// it reads the same Caddy from the other side (`FJS-D1967`).
export { heldBy, doorRefusal } from '@frontierjs/outpost/doors'

// ─── the admin API, as scripts for the target's own shell ─────────────────────

/**
 * Prints the response headers, a blank line, then the body. Exits 0 when
 * nothing answers, so `parseConfigRead` says so rather than the shell.
 */
export const readConfigScript = () => `curl -s -D - ${CADDY_ADMIN}/config/ || true`

/** The `{ etag, config }` a read answered. Throws when nothing Caddy-shaped came back. */
export function parseConfigRead(output) {
  const text  = String(output ?? '').replace(/\r/g, '')
  const split = text.indexOf('\n\n')
  if (!/^HTTP\/\S+ 200/.test(text) || split < 0)
    throw new EdgeError(`Caddy's admin API did not answer at ${CADDY_ADMIN} — is caddy-api running? ${text.split('\n')[0] ?? ''}`.trim())
  const etag = text.slice(0, split).match(/^etag:\s*(.+)$/mi)?.[1]?.trim() ?? null
  const body = text.slice(split + 2).trim()
  return { etag, config: body && body !== 'null' ? JSON.parse(body) : {} }
}

/**
 * The write. A QUOTED heredoc, and the quotes are the whole of it: a route is
 * full of `{http.request.uri.path}`, and a shell that expanded anything in it
 * would write a config that loads and serves the wrong thing.
 */
export function writeConfigScript(config, etag) {
  const ifMatch = etag ? ` -H 'If-Match: ${etag.replace(/'/g, '')}'` : ''
  return `curl -s -w '\\n%{http_code}' -X POST -H 'content-type: application/json'${ifMatch} --data-binary @- ${CADDY_ADMIN}/config/ << 'CADDYEOF'
${JSON.stringify(config)}
CADDYEOF`
}

/**
 * What a write answered: `ok`, `stale` (the config changed since it was read —
 * read again), or a refusal carrying Caddy's own words.
 */
export function parseConfigWrite(output) {
  const lines  = String(output ?? '').trim().split('\n')
  const status = Number(lines.pop())
  const said   = lines.join('\n').trim()
  if (status === 200) return { ok: true }
  if (status === 412) return { ok: false, stale: true }
  let error = said
  try { error = JSON.parse(said).error ?? said } catch {}
  return { ok: false, stale: false, error: `Caddy refused the config (${status || 'no answer'}): ${error}` }
}
