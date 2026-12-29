// transport/body.ts
// Request body parsing — JSON, urlencoded, multipart.
// All work is done once per request, results cached on raw request.
// Compiled constants at module level — never recreated per request.

import { parseQueryString } from '@frontierjs/toolbelt/query'
import type { UploadedFile } from './types.ts'
import { clientAddress } from './forwarded.ts'
import type { TrustProxy } from './forwarded.ts'

// ─── Module-level constants ────────────────────────────────────────────────

const MAX_BODY_SIZE   = 256 * 1024        // 256 KB default
// The value alone: a quoted one runs to its closing quote, a bare one to the
// next parameter. Header parameters may follow it (`boundary=abc; charset=utf-8`).
const RE_BOUNDARY     = /;\s*boundary=(?:"([^"]*)"|([^;]*))/i
const CRLF            = '\r\n'
const CRLF_CRLF       = '\r\n\r\n'

const CT_JSON        = 'application/json'
const CT_TEXT_JSON   = 'text/json'
const CT_URLENCODED  = 'application/x-www-form-urlencoded'
const CT_MULTIPART   = 'multipart/form-data'
/** The part the junction client puts a write's non-string values in. */
export const MULTIPART_JSON = '$json'
const _CT_TEXT        = 'text/plain'
const CT_XML_APP     = 'application/xml'
const CT_XML_TEXT    = 'text/xml'

// Compiled once at module load — never recreated per request.
// TextDecoder construction allocates an ICU conversion context;
// creating one per request is measurably expensive at high throughput.
const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()

// Pre-compiled multipart header param patterns.
// extractHeaderParam() was calling new RegExp() on every part of every
// multipart upload — two compilations per field, more for multi-file forms.
const RE_CONTENT_DISPOSITION_NAME     = /name="([^"]*)"/i
const RE_CONTENT_DISPOSITION_FILENAME = /filename="([^"]*)"/i

// ─── Body parse result ────────────────────────────────────────────────────

// `stream` is never parseBody's answer: it is a route's `{ body: 'stream' }`,
// whose `data` is the unread `req.body`.
export type BodyType = 'json' | 'urlencoded' | 'multipart' | 'xml' | 'text' | 'binary' | 'empty' | 'stream'

export interface ParsedBody {
  type:  BodyType
  data:  unknown
  files: UploadedFile[]
  size:  number
  /**
   * The body exactly as it arrived, for the text-shaped types where that is a
   * string this function has already decoded — JSON, urlencoded, XML, text.
   *
   * It exists because a signature is computed over BYTES. An HMAC scheme binds
   * the body hash (see `@frontierjs/toolbelt/signature`), and a receiver handed
   * only the parsed object has to re-serialize to check one — which means
   * sender and receiver must agree on key order, spacing and number formatting
   * forever. That agreement is what basecamp did not have: its three Outpost
   * endpoints took no credential at all behind a comment saying the transport
   * verified one (`FJS-349`).
   *
   * Absent for multipart (there is no single string) and for an empty body.
   */
  raw?:  string
  /**
   * Every byte that was read, for every type. Reading them spent the Request —
   * a Web body is single-use — and these are what `ctx.$raw.$req` is rebuilt
   * from, so a mounted fetch-style handler (Better Auth, the MCP transport)
   * reads the body its caller sent rather than nothing (`FJS-1180`).
   */
  bytes?: ArrayBuffer
  /**
   * A JSON body whose text did not parse. `data` is null either way, and a body
   * that IS the literal `null` is not this — so the transport can refuse the
   * first without refusing the second (`FJS-1415`). It is a flag rather than a
   * throw because a credential verifier is owed the bytes first.
   */
  malformed?: true
}

// ─── The size bound ───────────────────────────────────────────────────────

/**
 * The body did not fit. Carried as its own class so the transport can tell it
 * apart from a body that could not be PARSED — both used to arrive at one
 * `catch` that answered 413, which is a lie about every malformed request.
 */
export class BodyTooLargeError extends Error {
  readonly status = 413
  readonly limit: number
  readonly size:  number
  constructor(limit: number, size: number, setting = 'http.maxBodySize') {
    // Names the setting, because the reader of a 413 is the one who has to
    // raise it: a file sent inline over JSON meets this bound (FJS-D666). The
    // app-wide bound also bounds login and every socket frame, so the route's
    // own bound is named beside it (FJS-3132).
    const oneRoute = setting === 'http.maxBodySize' ? ', or the one route that needs more states its own maxBodySize' : ''
    super(`Request body exceeds ${limit} bytes; an app that takes larger bodies raises ${setting}${oneRoute}`)
    this.name  = 'BodyTooLargeError'
    this.limit = limit
    this.size  = size
  }
}

/**
 * A stream route's body, held to its bound (`FJS-D2258`).
 *
 * A declared length past the bound throws here, before the handler runs. An
 * undeclared one is counted as the handler pulls it: the read that passes the
 * bound cancels the sender and errors the stream with a `BodyTooLargeError`,
 * which a handler that lets it propagate answers as a 413. `onOverrun` is told
 * either way, because a handler that answered before reading to the end — a
 * streamed response — has no status left to say it with.
 */
export function boundedBody(
  req:       Request,
  maxSize:   number,
  setting:   string,
  onOverrun: (err: BodyTooLargeError) => void,
): ReadableStream<Uint8Array> | null {
  const declaredLength = parseInt(req.headers.get('content-length') ?? '', 10)
  if (Number.isFinite(declaredLength) && declaredLength > maxSize) {
    throw new BodyTooLargeError(maxSize, declaredLength, setting)
  }
  const source = req.body
  if (!source) return null

  const reader = source.getReader()
  let total = 0
  return new ReadableStream<Uint8Array>({
    async pull(c) {
      const { done, value } = await reader.read()
      if (done) { c.close(); return }
      total += value.byteLength
      if (total > maxSize) {
        try { await reader.cancel() } catch {}
        const err = new BodyTooLargeError(maxSize, total, setting)
        onOverrun(err)
        c.error(err)
        return
      }
      c.enqueue(value)
    },
    cancel(reason) { return reader.cancel(reason) },
  }, { highWaterMark: 0 })
}

/**
 * The body holds an integer a JSON number cannot carry. `JSON.parse` rounds it
 * to the nearest double before any validator or hook can see the digits sent, so
 * the only honest answer is to refuse it. A 64-bit value crosses as a string of
 * digits (`FJS-D174`), and a string is never inspected.
 */
export class UnsafeIntegerError extends Error {
  readonly path: string
  constructor(path: string, what = 'Request body') {
    super(`${what}: ${path} is an integer outside the safe range (±${Number.MAX_SAFE_INTEGER}) and would be rounded; send it as a string of digits`)
    this.name = 'UnsafeIntegerError'
    this.path = path
  }
}

/**
 * The path of the first integer literal in valid JSON `text` that a double
 * cannot hold exactly, or null. A float or an exponent is rounded by its own
 * spelling and is left alone; only a literal written as digits is a claim of
 * exactness.
 */
export function firstUnsafeInteger(text: string): string | null {
  // Sixteen digits is the shortest literal that can leave the safe range.
  if (!/\d{16}/.test(text)) return null

  type Frame = { arr: boolean, index: number, key: string }
  const stack: Frame[] = []
  const at = (): string => {
    let out = ''
    for (const f of stack) out += f.arr ? `[${f.index}]` : out ? `.${f.key}` : f.key
    return out || 'body'
  }

  const n = text.length
  for (let i = 0; i < n; i++) {
    const c = text[i]!
    const top = stack[stack.length - 1]
    if (c === '"') {
      let j = i + 1
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      // A string directly after `{` or `,` inside an object is a key.
      if (top && !top.arr && top.key === '') {
        try { top.key = JSON.parse(text.slice(i, j + 1)) as string } catch { top.key = '?' }
        if (top.key === '') top.key = '""'
      }
      i = j
    } else if (c === '{') stack.push({ arr: false, index: 0, key: '' })
    else if (c === '[') stack.push({ arr: true, index: 0, key: '' })
    else if (c === '}' || c === ']') stack.pop()
    else if (c === ',') {
      if (top?.arr) top.index++
      else if (top) top.key = ''
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      let j = i + 1
      while (j < n && /[0-9eE+\-.]/.test(text[j]!)) j++
      const lit = text.slice(i, j)
      if (/^-?\d+$/.test(lit) && !Number.isSafeInteger(Number(lit))) return at()
      i = j - 1
    }
  }
  return null
}

/**
 * Read a body that declared no length, stopping at `maxSize`.
 *
 * A chunked request states no Content-Length, so the pre-read check has nothing
 * to look at and `req.arrayBuffer()` buffers whatever arrives before anything
 * can measure it: 8 MB read whole, then a 413 about memory already spent, with
 * the runtime's own default as the real ceiling.
 *
 * Bun's `maxRequestBodySize` is the server's ceiling, sized to the largest
 * route bound, so it does not close it for a route bounded below that. The read
 * is bounded here, where the route's limit is known, and the stream is cancelled
 * the moment it goes past: the sender is told to stop rather than allowed to
 * finish into a buffer that is discarded.
 */
async function readBounded(req: Request, maxSize: number, setting?: string): Promise<ArrayBuffer> {
  const stream = req.body
  if (!stream) return await req.arrayBuffer()

  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || !value) break
      total += value.byteLength
      if (total > maxSize) {
        // Cancelling can reject on a stream the peer has already torn down,
        // and that must not replace the refusal the caller is owed.
        try { await reader.cancel() } catch {}
        throw new BodyTooLargeError(maxSize, total, setting)
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }

  if (chunks.length === 1) return toArrayBuffer(chunks[0]!)

  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.byteLength }
  return out.buffer as ArrayBuffer
}

// A chunk is a view, so its `.buffer` may be longer than the chunk and shared
// with the next one. Only a view covering its whole buffer can hand it over.
function toArrayBuffer(v: Uint8Array): ArrayBuffer {
  return (v.byteOffset === 0 && v.byteLength === v.buffer.byteLength)
    ? v.buffer as ArrayBuffer
    : v.slice().buffer as ArrayBuffer
}

// ─── Main entry point ─────────────────────────────────────────────────────

export async function parseBody(
  req:      Request,
  maxSize:  number = MAX_BODY_SIZE,
  setting?: string,
): Promise<ParsedBody> {

  const method = req.method.toUpperCase()

  // GET/HEAD/OPTIONS never have a body
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { type: 'empty', data: null, files: [], size: 0 }
  }

  // The header as SENT, and a lowercased copy for comparing the type.
  //
  // They have to be two values. The media type is case-insensitive and the
  // PARAMETERS are not — RFC 2046 §5.1.1 makes a multipart boundary
  // case-sensitive — and this read the boundary out of the lowercased string.
  // Every browser generates a mixed-case one (`----WebKitFormBoundary…`), so
  // the boundary handed to the splitter matched nothing in the body: no parts,
  // `data: {}`, and a create that answers `Request body is required` about a
  // request that plainly has one. curl's boundary is lowercase hex, which is
  // why every hand-rolled probe of this path passed (`FJS-542`).
  const rawContentType = req.headers.get('content-type') || ''
  const contentType    = rawContentType.toLowerCase()
  const idx            = contentType.indexOf(';')
  const baseType       = idx === -1 ? contentType : contentType.slice(0, idx).trim()

  // No content-type → empty (can't know how to parse)
  if (!contentType) {
    return { type: 'empty', data: null, files: [], size: 0 }
  }

  // A declared Content-Length over the limit is refused without reading a
  // body byte. The declaration is trustworthy in the one direction that
  // matters here: it frames the message, so the server reads exactly that
  // many bytes and a client cannot send more under it.
  const declaredLength = parseInt(req.headers.get('content-length') ?? '', 10)
  const declared       = Number.isFinite(declaredLength)
  if (declared && declaredLength > maxSize) {
    throw new BodyTooLargeError(maxSize, declaredLength, setting)
  }

  let buffer: ArrayBuffer
  try {
    // Declared and within the limit: one allocation, no chunk walk. Undeclared
    // — a chunked body — is read incrementally and abandoned at the bound.
    buffer = declared ? await req.arrayBuffer() : await readBounded(req, maxSize, setting)
  } catch (err) {
    if (err instanceof BodyTooLargeError) throw err
    return { type: 'empty', data: null, files: [], size: 0 }
  }

  const size = buffer.byteLength
  if (size > maxSize) {
    throw new BodyTooLargeError(maxSize, size, setting)
  }

  // ── JSON ────────────────────────────────────────────────────────────
  if (baseType === CT_JSON || baseType === CT_TEXT_JSON) {
    const text = DECODER.decode(buffer)
    let data: unknown
    try {
      data = JSON.parse(text)
    } catch {
      // A DELETE or a bodiless POST still carries the client's content-type.
      if (size === 0) return { type: 'json', data: null, files: [], size, bytes: buffer }
      return { type: 'json', data: null, files: [], size, bytes: buffer, malformed: true }
    }
    const unsafe = firstUnsafeInteger(text)
    if (unsafe) throw new UnsafeIntegerError(unsafe)
    return { type: 'json', data, files: [], size, raw: text, bytes: buffer }
  }

  // ── URL-encoded ─────────────────────────────────────────────────────
  if (baseType === CT_URLENCODED) {
    const text   = DECODER.decode(buffer)
    const data   = parseUrlEncoded(text)
    return { type: 'urlencoded', data, files: [], size, raw: text, bytes: buffer }
  }

  // ── Multipart ────────────────────────────────────────────────────────
  if (baseType === CT_MULTIPART) {
    // Read out of the raw header: `boundary=` is a parameter NAME and those are
    // case-insensitive, the VALUE is not.
    const param = RE_BOUNDARY.exec(rawContentType)
    if (!param)
      return { type: 'multipart', data: {}, files: [], size, bytes: buffer }

    // A quoted boundary is legal and is what a value containing a comma or a
    // space has to use, so the quotes come off before it is matched against the
    // bytes.
    const boundary = param[1] ?? param[2]!.trim()
    const { fields, files } = parseMultipart(buffer, boundary)
    // The junction client sends what is not a string (a list, a Json value, a
    // number, a null) as one JSON part, since a text part cannot say `[]` from
    // "[]" (FJS-1897). It is read back over the text fields; one that does not
    // parse to an object is a malformed body, as an unparseable JSON one is.
    if (MULTIPART_JSON in fields) {
      const { [MULTIPART_JSON]: json, ...text } = fields
      let typed: unknown
      try { typed = JSON.parse(json) } catch { typed = null }
      const unsafe = typed ? firstUnsafeInteger(json) : null
      if (unsafe) throw new UnsafeIntegerError(unsafe)
      if (!typed || typeof typed !== 'object' || Array.isArray(typed))
        return { type: 'multipart', data: null, files, size, bytes: buffer }
      return { type: 'multipart', data: { ...text, ...typed as Record<string, unknown> }, files, size, bytes: buffer }
    }
    return { type: 'multipart', data: fields, files, size, bytes: buffer }
  }

  // ── XML ──────────────────────────────────────────────────────────────
  if (baseType === CT_XML_APP || baseType === CT_XML_TEXT) {
    const text = DECODER.decode(buffer)
    return { type: 'xml', data: text, files: [], size, raw: text, bytes: buffer }
  }

  // ── Plain text ────────────────────────────────────────────────────────
  if (baseType.startsWith('text/')) {
    const text = DECODER.decode(buffer)
    return { type: 'text', data: text, files: [], size, raw: text, bytes: buffer }
  }

  // ── Binary fallback ───────────────────────────────────────────────────
  return { type: 'binary', data: buffer, files: [], size, bytes: buffer }
}

// ─── URL-encoded parser ──────────────────────────────────────────────────

function parseUrlEncoded(text: string): Record<string, string | string[]> {
  return parsePairs(text, true)
}

// ─── Query string parser ─────────────────────────────────────────────────

// ─── Shared pair-parsing core ─────────────────────────────────────────────
// One implementation behind BOTH parseQuery (query strings, last-wins) and
// parseUrlEncoded (form bodies, repeated keys accumulate into arrays) —
// they were previously two near-identical loops that had already diverged.

// Malformed percent-encoding ('%zz') used to throw out of decodeURIComponent
// and surface as an uncaught 500; degrade to the literal text instead.
function decodePart(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch { return s }
}

function parsePairs(
  qs:         string,
  accumulate: boolean
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {}
  if (!qs) return result

  for (const pair of qs.split('&')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) {
      if (!accumulate && pair) result[decodePart(pair)] = ''   // bare key → '' (query semantics)
      continue
    }
    const key   = decodePart(pair.slice(0, eqIdx))
    const value = decodePart(pair.slice(eqIdx + 1))
    if (!accumulate) {
      result[key] = value                    // last value wins
      continue
    }
    const existing = result[key]
    if (existing === undefined)          result[key] = value
    else if (Array.isArray(existing))    existing.push(value)
    else                                 result[key] = [existing, value]
  }

  return result
}

/**
 * A URL's search string → what the caller meant.
 *
 * `@frontierjs/toolbelt/query` is the one definition (`FJS-D125`) — the number
 * rule, `true`/`false`/`null`, bracket structure, the quoting escape — because
 * Sierra's router reads the same syntax off a URL and the two answered
 * differently: this side answered strings, and a browser sending `{ live: true }`
 * reached the Data boundary as `"true"` and matched no rows, silently.
 *
 * **Only the query STRING is parsed, never a WS frame.** A frame is JSON and
 * already carries its types, so running this over it would turn a filter that
 * genuinely says the string `'5'` into the number 5 — the one direction the
 * socket has always got right.
 */
export function parseQuery(search: string): Record<string, unknown> {
  return parseQueryString(search)
}

// ─── Cookie parser ────────────────────────────────────────────────────────

export function parseCookies(cookieHeader: string): Record<string, string> {
  const result: Record<string, string> = {}
  if (!cookieHeader) return result

  for (const pair of cookieHeader.split(';')) {
    const eqIdx = pair.indexOf('=')
    if (eqIdx === -1) continue
    const key   = pair.slice(0, eqIdx).trim()
    const value = pair.slice(eqIdx + 1).trim()
    // NOTE: no '+ → space' here — '+' is a literal in cookie values.
    // Malformed %-sequences degrade to the raw text instead of throwing.
    if (key) {
      try { result[key] = decodeURIComponent(value) } catch { result[key] = value }
    }
  }

  return result
}

// ─── IP extraction ────────────────────────────────────────────────────────

export function extractIP(
  req: Request,
  remoteAddr?: string,
  trustProxy: TrustProxy = false,
): string {
  // The socket address is the only value the CLIENT cannot forge, and which
  // header entry may stand in for it is a statement about the operator's own
  // infrastructure — `transport/forwarded.ts` is the one place that decides.
  //
  // This used to read the LEFTMOST `X-Forwarded-For`, which is the entry the
  // client writes: the shipped nginx template APPENDS with
  // `$proxy_add_x_forwarded_for`, so behind the documented proxy every
  // IP-keyed decision was the caller's to choose (`FJS-744`).
  return clientAddress({
    forwarded:  req.headers.get('x-forwarded-for'),
    realIp:     req.headers.get('x-real-ip'),
    remoteAddr,
    trust:      trustProxy,
  })
}

// ─── Multipart parser ────────────────────────────────────────────────────
// Minimal multipart/form-data parser — no external deps.
// Handles text fields and file uploads.

interface MultipartResult {
  fields: Record<string, string>
  files:  UploadedFile[]
}

// A file part is bounded by maxBodySize alone, since the whole body is already
// buffered: a per-part cap below it dropped the part and the write reached the
// service without its field (FJS-3092).
function parseMultipart(
  buffer:   ArrayBuffer,
  boundary: string
): MultipartResult {

  const result: MultipartResult = { fields: {}, files: [] }
  const bytes = new Uint8Array(buffer)

  // Build boundary markers as Uint8Array for scanning
  const boundaryBytes  = ENCODER.encode('--' + boundary)
  const _finalBytes     = ENCODER.encode('--' + boundary + '--')
  const CRLF_CRLF_BYTES = ENCODER.encode(CRLF_CRLF)

  let pos = 0

  // Skip preamble — find first boundary
  pos = indexOf(bytes, boundaryBytes, pos)
  if (pos === -1) return result

  while (pos !== -1) {
    pos += boundaryBytes.length

    // Check for final boundary
    if (bytes[pos] === 0x2D && bytes[pos + 1] === 0x2D) break

    // Skip CRLF after boundary
    if (bytes[pos] === 0x0D && bytes[pos + 1] === 0x0A) pos += 2

    // Find end of headers (CRLFCRLF)
    const headersEnd = indexOf(bytes, CRLF_CRLF_BYTES, pos)
    if (headersEnd === -1) break

    const headerText = DECODER.decode(bytes.slice(pos, headersEnd))
    pos = headersEnd + 4  // skip CRLFCRLF

    // Find next boundary
    const nextBoundary = indexOf(bytes, boundaryBytes, pos)
    if (nextBoundary === -1) break

    // Content is between pos and nextBoundary - 2 (strip trailing CRLF)
    const contentEnd = nextBoundary - 2  // strip CRLF before boundary
    const content    = bytes.slice(pos, contentEnd)

    // Parse part headers
    const partHeaders = parsePartHeaders(headerText)
    const disposition = partHeaders['content-disposition'] ?? ''
    const name        = extractHeaderParam(disposition, 'name')
    const filename    = extractHeaderParam(disposition, 'filename')
    const mimeType    = partHeaders['content-type'] ?? 'application/octet-stream'

    if (filename) {
      result.files.push({
        name:     name ?? 'file',
        filename: filename,
        type:     mimeType,
        size:     content.byteLength,
        data:     content.buffer
      })
    } else if (name) {
      // Text field
      result.fields[name] = DECODER.decode(content)
    }

    pos = nextBoundary
  }

  return result
}

function parsePartHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {}
  for (const line of text.split(CRLF)) {
    const colonIdx = line.indexOf(':')
    if (colonIdx === -1) continue
    const key   = line.slice(0, colonIdx).trim().toLowerCase()
    const value = line.slice(colonIdx + 1).trim()
    headers[key] = value
  }
  return headers
}

function extractHeaderParam(header: string, param: string): string | null {
  const re    = param === 'filename' ? RE_CONTENT_DISPOSITION_FILENAME : RE_CONTENT_DISPOSITION_NAME
  const match = re.exec(header)
  return match ? match[1] : null
}

// Fast Uint8Array substring search (Boyer-Moore-like simple variant)
function indexOf(haystack: Uint8Array, needle: Uint8Array, start = 0): number {
  const hLen = haystack.length
  const nLen = needle.length
  if (nLen === 0) return start
  if (nLen > hLen) return -1

  outer:
  for (let i = start; i <= hLen - nLen; i++) {
    for (let j = 0; j < nLen; j++) {
      if (haystack[i + j] !== needle[j]) continue outer
    }
    return i
  }
  return -1
}
