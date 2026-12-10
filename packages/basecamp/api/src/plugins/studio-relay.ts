// src/plugins/studio-relay.ts — a Studio session, relayed to the machine that runs it.
//
//   GET|POST /studio/{session}/*   → POST /studio/relay on the App's machine
//   OPTIONS  /studio/{session}/*   ← the preflight Studio's JSON POSTs send
//
// `apps.openStudio` answers the link (`domain/studio/studio-sessions.ts` holds
// the session). Everything under it is Studio's: its page, its stylesheet and
// its `api/*`. The relay adds and removes nothing — a path Studio does not
// serve comes back as Studio's own refusal, which knows its routes. The one
// path it picks is the table dump, which goes over the stream route because
// it can outrun a single relay.
//
// ─── Isolated on every answer ─────────────────────────────────────────────
//
// Studio renders rows the App's users wrote. On Basecamp's origin one escaping
// miss would run script beside an administrator's session, so every answer —
// an error and the expired page included — carries the sandbox CSP
// (`FJS-D1821`, plan 0.3). The document runs at an opaque origin, sends no
// cookie, and its `api/*` calls arrive with `Origin: null`, which only
// `access-control-allow-origin: *` admits. Junction's own CSP stamps only a
// response that has none, so this one wins.
//
// The path is in `NAVIGATED_API_PATHS` (web/config/api-paths.js), or both
// proxies answer the navigation with the SPA shell.

import { errorResponse, BadGateway }  from '@frontierjs/junction'
import { relayStudio, relayStudioStream, studioSession } from '../domain/studio/studio-sessions.ts'
import type { App, TransportContext } from '@frontierjs/junction'
import type { StudioRequest, StudioSession } from '../domain/studio/studio-sessions.ts'

// `frame-ancestors 'none'`: a page that framed the link would draw over a
// document holding production rows (`FJS-D2519`).
export const STUDIO_CSP = "sandbox allow-scripts allow-forms allow-downloads allow-popups; " +
  "default-src 'self'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'"

/** Stamped on every answer under `/studio/`. The id is a credential in the
 *  path, so no answer may be cached or sent on as a referrer. */
export const STUDIO_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':     STUDIO_CSP,
  'access-control-allow-origin': '*',
  'referrer-policy':             'no-referrer',
  'cache-control':               'no-store',
  'x-content-type-options':      'nosniff',
}

const PREFLIGHT = {
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age':       '600',
}

/** Studio's one answer that outruns a relay. */
const STREAMED = new Set(['/api/table-dump'])

function isolated(res: Response): Response {
  const headers = new Headers(res.headers)
  for (const [k, v] of Object.entries(STUDIO_HEADERS)) headers.set(k, v)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

const escapeText = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

/** One page for an ended and an unknown link: the remedy is the same. */
export function endedPage(why: string | null): Response {
  const said = why ? `${escapeText(why)}.` : 'This Studio link has ended, or it never was one.'
  return new Response(`<!doctype html><meta charset="utf-8"><title>Studio has ended</title>
<body style="font:16px/1.5 system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem">
<h1 style="font-size:1.25rem">This Studio session has ended</h1>
<p>${said}</p>
<p>Open Studio again from the App's page in Basecamp.</p>`, {
    status: 410, headers: { 'content-type': 'text/html; charset=utf-8' },
  })
}

async function requestOf(ctx: TransportContext, url: URL, prefix: string): Promise<StudioRequest> {
  const method = ctx.method
  const stream = method === 'POST' ? ctx.body as ReadableStream<Uint8Array> | null : null
  const body   = stream ? await new Response(stream).text() : null
  return {
    method,
    path:  url.pathname.slice(prefix.length - 1),
    query: url.search ? url.search.slice(1) : null,
    body:  body ? body : null,
  }
}

async function streamed(session: StudioSession, req: StudioRequest, signal: AbortSignal): Promise<Response> {
  const events = relayStudioStream(session, req, signal)[Symbol.asyncIterator]()
  const first  = await events.next()
  const head   = first.done ? null : first.value
  if (!head || head.event !== 'message') {
    const said = (head?.data as { error?: string } | undefined)?.error
    throw new BadGateway(said ?? 'the outpost answered no Studio stream')
  }
  const { status, content_type, content_disposition } = head.data as Record<string, string | number | null>
  if (typeof status !== 'number') throw new BadGateway('the outpost answered no Studio stream')
  const enc  = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await events.next()
      if (next.done || next.value.event === 'end') { controller.close(); return }
      if (next.value.event === 'error') {
        controller.error(new Error((next.value.data as { error?: string })?.error ?? 'the Studio stream failed'))
        return
      }
      const chunk = (next.value.data as { chunk?: string })?.chunk
      if (chunk) controller.enqueue(enc.encode(chunk))
    },
    async cancel() { await events.return?.() },
  })
  return new Response(body, { status, headers: {
    ...(content_type ? { 'content-type': String(content_type) } : {}),
    ...(content_disposition ? { 'content-disposition': String(content_disposition) } : {}),
    // A gzip caller would otherwise be held to the dump's end (`FJS-D509`).
    'content-encoding': 'identity',
  } })
}

async function relay(ctx: TransportContext): Promise<Response> {
  const url    = new URL(ctx.$raw.url)
  const id     = String(ctx.route.session ?? '')
  const prefix = `/studio/${id}/`
  const found  = studioSession(id)
  if ('ended' in found) return endedPage(found.ended)
  // Studio's own links are relative, so its document must end in a slash.
  if (!url.pathname.startsWith(prefix)) return new Response(null, { status: 308, headers: { location: `${prefix}${url.search}` } })

  const req = await requestOf(ctx, url, prefix)
  if (STREAMED.has(req.path)) return streamed(found.session, req, ctx.signal ?? new AbortController().signal)
  const { status, contentType, body } = await relayStudio(found.session, req)
  return new Response(body, { status, headers: contentType ? { 'content-type': contentType } : {} })
}

export function studioRelay(app: App) {
  const answer = async (ctx: TransportContext) => {
    // A thrown value becomes its status by junction's one mapper; only the
    // isolation is added here.
    try { return isolated(await relay(ctx)) }
    catch (err) { return isolated(errorResponse(err, undefined, app as never)) }
  }
  app.get('/studio/{session}/*', answer)
  app.post('/studio/{session}/*', answer, { body: 'stream' })
  // Registered before cors's catch-all OPTIONS, which does not admit `null`.
  ;(app as any).http.router.options('/studio/{session}/*', () =>
    isolated(new Response(null, { status: 204, headers: PREFLIGHT })))
}
