---
id: http-query
status: proposed
dated: 2026-11-30
---

# Idea — `QUERY` is how the wire says find

**Status: PROPOSED.** Phase 0 was probes only, run 2026-11-30; nothing under
`packages/` changed. Q1 is ruled; Q2–Q6 are open.

Today one verb does two jobs: `GET /things` is find and `GET /things/:id` is
get, and only the path tells them apart. Filters, the `$or`/`$and`/`$not`
combinators and every `$` directive ride the URL, where a deep combinator tree is
a long, escaped, length-limited string. Moving a find to POST would lose what GET
promises: safe, retryable, cacheable.

`QUERY` keeps the promises and moves the criteria into a body, so a find can say
it is a find. The WebSocket path already sends a find this way: `find()` in
`packages/junction/src/client/index.ts` hands `buildWsQuery(query, directives)`
to `_wsCall` as one bag, and the bridge splits it as it splits a URL search. A
`QUERY` body is that bag over HTTP.

## Sources

- **RFC 10008, *The HTTP QUERY Method*** — Reschke, Snell (Cloudflare), Bishop
  (Akamai), Standards Track, June 2026. https://www.rfc-editor.org/rfc/rfc10008.html
- **Cloudflare, *Search for Agents*** (2026-11-25) — their `/.well-known/search`
  accepts `QUERY` with a text or JSON body; says curl and undici adopted it and
  WHATWG fetch is discussing it. Says nothing on Workers or their cache.
  https://blog.cloudflare.com/search-for-agents/#supporting-a-new-http-method-query

What the RFC binds a server to, and so what Phase 1 must do:

- **Safe and idempotent**; responses are cacheable and **the cache key MUST
  include the request content**.
- **`Accept-Query`** is a response header listing the media types a resource
  accepts as a query body. It applies per path; the URL's search is ignored.
- **Content-Type missing or wrong → fail (400); unsupported type → 415;
  understood but unprocessable → 422.** Sniffing the body for a type is refused.
- **`Content-Location` / `Location` on a 2xx name a GET-able equivalent** of the
  results; 303 means "GET the `Location`". 301/302 do NOT turn a QUERY into a GET.
- Conditional requests apply as they do to GET.
- **Not CORS-safelisted**: a cross-origin `QUERY` is always preflighted.

## Q — questions

- **Q1 — what `GET /things` means once `QUERY /things` exists. RULED
  2026-11-30 (owner): it stays find, exactly as now.** Links, curl, the address
  bar and every existing caller keep working; `QUERY` is a second way in to the
  same method, not a replacement.
- **Q2 — `QUERY /things/:id`.** **A** — 405, with `Allow` naming GET: the method
  decides list against single (`FJS-140`), and an id names one row.
  **B** — find scoped by the id. **Recommend A** — B is `GET /things/:id` spelled
  worse.
- **Q3 — a `QUERY` carrying both a URL search and a body.** **A** — 400, named.
  **B** — merge, body wins. **Recommend A** — two sources for one `ctx.query` is
  a second owner for Invariant 4 to forbid.
- **Q4 — which body types.** **A** — `application/json` only. **B** — JSON and
  `application/x-www-form-urlencoded`, the latter being literally today's search
  string. **Recommend B** — both shapes already cross the wire (the WS bag, the
  URL search), and B makes `curl -X QUERY --data 'status=open&$limit=10'` work. A
  urlencoded body goes through the parser the URL search goes through (lists,
  nested keys), a JSON body through `readParams` as the WS path's does; neither
  gets a parser of its own.
- **Q5 — when the browser client sends `QUERY`.** **A** — every find. **B** —
  only when the URL would pass a length, GET otherwise. **C** — never by default,
  opt-in per call. **Recommend A, gated on 0.5 and 0.6** — the reason to adopt
  it is that the wire says find; B makes the verb depend on string length, which
  a log reader cannot predict. A proxy that 405s `QUERY` would break every list
  screen, hence the gate. No GET fallback on a 405: that is a second mechanism.
  `get()` stays GET. A cross-origin find costs an `OPTIONS` round trip, so the
  preflight answer sets `Access-Control-Max-Age`.
- **Q6 — does a `QUERY` body run the depth walk.** The WS path runs
  `encodePairs(frame.query)` so a filter too deep for a URL fails the same on
  every transport (`FJS-4567`). **A** — run it: every transport refuses the same
  filters, and `QUERY` loses its main advantage. **B** — skip it: a deep find
  works over `QUERY` only, and 3.1's `Content-Location` exists only for a query
  that fits a URL. No recommendation yet; it decides whether `QUERY` is a
  spelling or a capability.

## Phase 0 — Does anything in the stack refuse it

Goal: know which layer would refuse a `QUERY` before designing around it.
Done when: each layer below has a probe result. Scripts lived in a session
scratchpad; each is a dozen lines and is rebuilt from the table.

- [x] 0.1 Bun 1.4.4 server and client
  - `Bun.serve`'s `fetch` handler receives `QUERY` with method and body intact.
    Bun `fetch` sends it, and uppercases a lowercase `query`.
  - **Bun's `routes` table ignores a `QUERY:` key** — the request falls through
    to `fetch`. Junction routes through its own `router.ts`, so this does not
    reach it; anything built on `routes` would.
- [x] 0.2 Node 22 `fetch` (undici) and curl 7.81 send it. Node does not
  normalize case: lowercase `query` goes out as written and Bun refuses it.
- [x] 0.3 Chromium, Firefox and WebKit (playwright-core 1.62.1)
  - Same-origin `fetch(url, { method: 'QUERY', body })`: 200, no preflight.
  - Cross-origin: `OPTIONS` preflight, then the `QUERY`, in all three.
- [x] 0.4 A Junction app today
  - `QUERY /things` and `QUERY /things/1` answer **405 `QUERY is not allowed
    here`**, `Allow: DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT`.
- [ ] 0.5 What sits in front of an app: Basecamp's proxy, and Cloudflare in
  front of a site. Unprobed; a proxy that refuses an unknown method would 405
  before junction sees it.
- [ ] 0.6 Whether a browser's HTTP cache stores a `QUERY` response. Unprobed;
  the client cache Sierra keeps does not depend on it.

## Phase 1 — Junction answers `QUERY` as find

Goal: `QUERY /things` with a body reaches `find` with the same `ctx.query` and
`ctx.directives` the equivalent `GET /things?…` produces.
Done when: junction `bun run test` and `bun run typecheck` are clean, one test
puts the same filters down both verbs and gets equal results, and
`@frontierjs/testing`'s parity runner passes (a transport context change).

- [ ] 1.1 `METHOD_MAP` in `src/transport/bridge.ts` gains `QUERY: 'find'`;
  `HttpMethod` in `src/transport/types.ts` gains `'QUERY'`; an id path answers
  per Q2.
- [ ] 1.2 The body goes through `splitParams` (`@frontierjs/toolbelt/directives`)
  — the one parser of `$` keys (Invariants 4, 10). An unnamed `$` key is refused
  by name exactly as in a URL. Content-Type per Q4; missing or mismatched is 400,
  unsupported 415. `src/transport/body.ts` already reads a body for any method
  but GET/HEAD/OPTIONS.
- [ ] 1.3 The rest of the transport treats `QUERY` as a read
  - `isRead` in `src/transport/http.ts` (the `Cache-Control` block) includes it;
    a cached response must key on the body (RFC 10008), so it is `private` until
    a cache that keys on content exists.
  - The `Allow` set (`http.ts`, beside the `GET` → `HEAD` line) names `QUERY`
    on list routes only, matching where the router registers it.
  - The CORS default `methods` in `src/transport/middleware.ts` gains `QUERY`,
    and `Accept-Query` is an exposed header.
  - CSRF already skips it (its list is POST/PUT/PATCH/DELETE); a test pins that,
    and another that a body `$nope` is refused by name as in a URL.
- [ ] 1.4 Every find response, GET or QUERY, carries `Accept-Query` with the
  Q4 types, so a client can discover it.
- [ ] 1.5 New statuses (415, and 422 if used) land in `errors.snapshot.md` via
  `junction errors`. The openapi plugin documents the operation — OpenAPI 3.2
  added a `query` path-item operation; check which version the plugin emits
  before assuming it.

## Phase 2 — The client says find

Goal: the browser client's `find()` sends `QUERY` per Q5.
Starts when: 0.5 and 0.6 are closed.
Done when: `example` `bun run verify` passes, and devtools shows a find as
`QUERY` and a get as `GET`.

- [ ] 2.1 `find()`/`findData()` in `src/client/index.ts` send `QUERY` with the
  bag `buildWsQuery` already builds, instead of `buildQueryString` on a GET.
- [ ] 2.2 Cross-origin apps: confirm the preflight answer names `QUERY` (1.3)
  and drive one cross-origin find in Firefox (`CSP drives need Firefox`).

## Phase 3 — The GET-able equivalent

Goal: a `QUERY` result can be named by a URL, which is what Sierra's router
already does with `page.query`.
Done when: a `QUERY` response's `Content-Location` fetched by GET returns the
same rows.

- [ ] 3.1 A 2xx `QUERY` answers `Content-Location: /things?<the same criteria>`
  when it fits in a URL — the same encoding `buildQueryString` writes, so a
  shared link, a log line and the address bar name one query.
- [ ] 3.2 Conditional `QUERY` (ETag / `If-None-Match`) behaves as GET's does.
