// sink.ts — an S3-shaped object store, standing in for every S3 vendor.
//
// Path-style `/bucket/key`, PUT/GET/HEAD/DELETE, ListObjectsV2 (with a
// delimiter), conditional headers, a checked Content-MD5, XML errors, and a SigV4 VERIFIER written here from the AWS rules with
// `node:crypto` — never by importing the signer in reverse, which would agree
// with it by construction. A presigned URL (`X-Amz-Signature` in the query,
// UNSIGNED-PAYLOAD) is verified too, because the drive fetches one directly.
//
// Chaos: `{ lost }` applies the write and never answers, `{ slowDown:
// { retryAfter } }` one 503 `SlowDown`, `{ skew }` moves THIS clock by that
// many seconds so a well-signed request is `RequestTimeTooSkewed`. A key under
// `private/` is `AccessDenied` for every credential, which is what separates a
// policy refusal from a bad key. `{ scope }` makes the credential a
// prefix-scoped key: an object key not starting with it is `AccessDenied`, as
// B2's *File name prefix* answers.
//
// Unarmed, the bucket keeps no versions and refuses ListObjectVersions with
// `NotImplemented`, as R2 does. `{ versioned: true }` keeps every version: a
// plain DELETE writes a marker, a DELETE naming `versionId` removes that one.
// `{ lockDays }` gives the bucket a compliance-mode Object Lock default of
// that many days, as `GetObjectLockConfiguration` reads it; a PUT then needs
// Content-MD5, and in a versioned bucket each version is retained that long, so
// deleting it by id is `AccessDenied`, the code that does not say why.

import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export interface S3SinkOptions { port?: number; accessKeyId?: string; secretAccessKey?: string; region?: string }

const xml = (code: string, message: string, status: number, headers: Record<string, string> = {}) =>
  new Response(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${message}</Message></Error>`, { status, headers: { 'content-type': 'application/xml', ...headers } })

const hex = (b: Buffer | Uint8Array) => Buffer.from(b).toString('hex')
const sha256 = (d: Buffer | Uint8Array | string) => createHash('sha256').update(d).digest('hex')
const hmac = (k: Buffer | string, d: string) => createHmac('sha256', k).update(d).digest()

/** AWS UriEncode, from the rules: every byte outside A-Za-z0-9-_.~ as %XX uppercase. */
function awsEncode(s: string): string {
  let out = ''
  for (const b of Buffer.from(s, 'utf8')) {
    const c = String.fromCharCode(b)
    out += /[A-Za-z0-9\-_.~]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0')
  }
  return out
}
const canonicalUri   = (pathname: string) => pathname.split('/').map(seg => { try { return awsEncode(decodeURIComponent(seg)) } catch { return awsEncode(seg) } }).join('/')
const canonicalQuery = (params: URLSearchParams, skip?: string) =>
  [...params].filter(([k]) => k !== skip).map(([k, v]) => [awsEncode(k), awsEncode(v)]).sort(([a, b], [c, d]) => a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&')

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const amzToDate = (amz: string) => new Date(amz.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, '$1-$2-$3T$4:$5:$6Z'))

export function startS3Sink(opts: S3SinkOptions = {}) {
  const AK = opts.accessKeyId ?? 'AKIADEV', SK = opts.secretAccessKey ?? 'devsecret', REGION = opts.region ?? 'us-east-1'
  type Stored = { bytes: Uint8Array<ArrayBuffer>; contentType: string; etag: string; lastModified: string }
  type Version = { versionId: string; object: Stored | null; retainUntil: string | null }
  const objects  = new Map<string, Stored>()
  const versions = new Map<string, Version[]>()
  const seen: { method: string; path: string; status: number }[] = []
  const unarmed = () => ({ lost: false, slowDown: null as null | { retryAfter: number }, skew: 0, scope: null as null | string, lockDays: null as null | number, versioned: false })
  const armed = unarmed()
  const hanging: Array<() => void> = []

  function signingKey(dateStamp: string, region: string, service: string) {
    return hmac(hmac(hmac(hmac(`AWS4${SK}`, dateStamp), region), service), 'aws4_request')
  }

  /** Null when the request verifies, else the XML refusal. */
  function verify(req: Request, url: URL, body: Uint8Array): Response | null {
    const now = Date.now() + armed.skew * 1000
    const auth = req.headers.get('authorization')
    if (auth) {
      const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/)
      if (!m) return xml('AuthorizationHeaderMalformed', 'The authorization header is malformed', 400)
      const [, ak, dateStamp, region, service, signedHeaders, sig] = m
      if (ak !== AK) return xml('InvalidAccessKeyId', 'The AWS Access Key Id you provided does not exist in our records.', 403)
      if (region !== REGION) return xml('AuthorizationHeaderMalformed', `the region '${region}' is wrong; expecting '${REGION}'`, 400)
      const amzDate = req.headers.get('x-amz-date') ?? ''
      if (Math.abs(now - amzToDate(amzDate).getTime()) > 15 * 60 * 1000) return xml('RequestTimeTooSkewed', 'The difference between the request time and the current time is too large.', 403)
      const claimed = req.headers.get('x-amz-content-sha256') ?? ''
      const actual  = sha256(body)
      if (claimed !== 'UNSIGNED-PAYLOAD' && claimed !== actual) return xml('XAmzContentSHA256Mismatch', 'The provided x-amz-content-sha256 does not match what was computed.', 400)
      const names = signedHeaders.split(';')
      const canonHeaders = names.map(n => `${n}:${(n === 'host' ? url.host : req.headers.get(n) ?? '').trim().replace(/\s+/g, ' ')}\n`).join('')
      const canonical = [req.method, canonicalUri(url.pathname), canonicalQuery(url.searchParams), canonHeaders, signedHeaders, claimed].join('\n')
      const toSign = ['AWS4-HMAC-SHA256', amzDate, `${dateStamp}/${region}/${service}/aws4_request`, sha256(canonical)].join('\n')
      const want = hex(hmac(signingKey(dateStamp, region, service), toSign))
      if (want.length !== sig.length || !timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return xml('SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided.', 403)
      return null
    }
    const q = url.searchParams
    if (q.get('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256') {
      const [ak, dateStamp, region, service] = (q.get('X-Amz-Credential') ?? '').split('/')
      if (ak !== AK) return xml('InvalidAccessKeyId', 'no such key', 403)
      const amzDate = q.get('X-Amz-Date') ?? ''
      const issued  = amzToDate(amzDate).getTime()
      // AWS bounds the expiry to 1..604800 seconds and answers 400 outside it,
      // so a negative expiry never reaches the expired branch below.
      const expires = Number(q.get('X-Amz-Expires') ?? 0)
      if (!(expires >= 1 && expires <= 604800)) return xml('AuthorizationQueryParametersError', 'X-Amz-Expires must be between 1 and 604800', 400)
      if (now > issued + expires * 1000) return xml('AccessDenied', 'Request has expired', 403)
      const canonical = [req.method, canonicalUri(url.pathname), canonicalQuery(q, 'X-Amz-Signature'), `host:${url.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n')
      const toSign = ['AWS4-HMAC-SHA256', amzDate, `${dateStamp}/${region}/${service}/aws4_request`, sha256(canonical)].join('\n')
      const want = hex(hmac(signingKey(dateStamp, region, service), toSign)), sig = q.get('X-Amz-Signature') ?? ''
      if (want.length !== sig.length || !timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return xml('SignatureDoesNotMatch', 'presigned signature does not match', 403)
      return null
    }
    return xml('AccessDenied', 'Access Denied', 403)
  }

  // ListObjectsV2. The token is the last key returned, so a page boundary that
  // falls between two keys sharing a prefix is what the paging row crosses.
  // A delimiter folds every key sharing the next segment into one
  // CommonPrefixes entry, and a folded group counts once toward max-keys.
  function list(bucket: string, q: URLSearchParams): Response {
    const prefix = q.get('prefix') ?? '', after = q.get('continuation-token') ?? q.get('start-after') ?? '', delimiter = q.get('delimiter') ?? ''
    const max = Math.min(Number(q.get('max-keys') ?? 1000), 1000)
    const keys = [...objects.keys()].filter(id => id.startsWith(`${bucket}/`)).map(id => id.slice(bucket.length + 1))
      .filter(k => k.startsWith(prefix))
      .map(k => { const cut = delimiter ? k.indexOf(delimiter, prefix.length) : -1; return cut < 0 ? k : k.slice(0, cut + delimiter.length) })
      .filter((k, i, all) => all.indexOf(k) === i && (!after || Buffer.compare(Buffer.from(k), Buffer.from(after)) > 0))
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    const page = keys.slice(0, max), truncated = keys.length > max
    const folded = (k: string) => !!delimiter && k.endsWith(delimiter) && !objects.has(`${bucket}/${k}`)
    const contents = page.filter(k => !folded(k)).map(k => { const o = objects.get(`${bucket}/${k}`)!
      return `<Contents><Key>${esc(k)}</Key><LastModified>${new Date(o.lastModified).toISOString()}</LastModified><ETag>${esc(o.etag)}</ETag><Size>${o.bytes.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>` }).join('')
    const common = page.filter(folded).map(k => `<CommonPrefixes><Prefix>${esc(k)}</Prefix></CommonPrefixes>`).join('')
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${esc(bucket)}</Name><Prefix>${esc(prefix)}</Prefix><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys><IsTruncated>${truncated}</IsTruncated>${contents}${common}${truncated ? `<NextContinuationToken>${esc(page[page.length - 1])}</NextContinuationToken>` : ''}</ListBucketResult>`,
      { status: 200, headers: { 'content-type': 'application/xml' } })
  }

  // ListObjectVersions, newest first per key, one page: no row pages it.
  function listVersions(bucket: string, q: URLSearchParams): Response {
    const prefix = q.get('prefix') ?? ''
    const entries = [...versions.entries()].filter(([id]) => id.startsWith(`${bucket}/${prefix}`))
      .sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .flatMap(([id, vs]) => [...vs].reverse().map((v, i) => {
        const inner = `<Key>${esc(id.slice(bucket.length + 1))}</Key><VersionId>${v.versionId}</VersionId><IsLatest>${i === 0}</IsLatest><LastModified>${new Date().toISOString()}</LastModified>`
        return v.object ? `<Version>${inner}<ETag>${esc(v.object.etag)}</ETag><Size>${v.object.bytes.byteLength}</Size></Version>` : `<DeleteMarker>${inner}</DeleteMarker>`
      })).join('')
    return new Response(`<?xml version="1.0" encoding="UTF-8"?><ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${esc(bucket)}</Name><Prefix>${esc(prefix)}</Prefix><IsTruncated>false</IsTruncated>${entries}</ListVersionsResult>`,
      { status: 200, headers: { 'content-type': 'application/xml' } })
  }

  // The current object is the newest version unless that one is a marker.
  function settle(id: string) {
    const vs = versions.get(id) ?? [], top = vs[vs.length - 1]
    if (!vs.length) versions.delete(id)
    if (top?.object) objects.set(id, top.object); else objects.delete(id)
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url), path = url.pathname
      if (path === '/_sink/seen')  return Response.json({ requests: seen, keys: [...objects.keys()] })
      if (path === '/_sink/reset') { seen.length = 0; Object.assign(armed, unarmed()); return Response.json({ ok: true }) }
      if (path === '/_sink/arm')   { Object.assign(armed, await req.json()); return Response.json({ ok: true }) }

      const body = new Uint8Array(await req.arrayBuffer())
      // Recorded on ARRIVAL, so a request held open by `lost` still counts as
      // an attempt the connector made.
      const entry = { method: req.method, path, status: 0 }
      seen.push(entry)
      const record = (res: Response) => { entry.status = res.status; return res }

      const refused = verify(req, url, body)
      if (refused) return record(refused)

      if (armed.slowDown) { const { retryAfter } = armed.slowDown; armed.slowDown = null; return record(xml('SlowDown', 'Please reduce your request rate.', 503, { 'retry-after': String(retryAfter) })) }

      const listing = path.match(/^\/([^/]+)\/?$/)
      if (listing && req.method === 'GET' && url.searchParams.get('list-type') === '2') return record(list(decodeURIComponent(listing[1]), url.searchParams))
      if (listing && req.method === 'GET' && url.searchParams.has('versions')) return record(armed.versioned
        ? listVersions(decodeURIComponent(listing[1]), url.searchParams)
        : xml('NotImplemented', 'versions are not kept here', 501))
      if (listing && req.method === 'GET' && url.searchParams.has('object-lock')) return record(armed.lockDays == null
        ? xml('ObjectLockConfigurationNotFoundError', 'Object Lock configuration does not exist for this bucket', 404)
        : new Response(`<ObjectLockConfiguration><ObjectLockEnabled>Enabled</ObjectLockEnabled><Rule><DefaultRetention><Mode>COMPLIANCE</Mode><Days>${armed.lockDays}</Days></DefaultRetention></Rule></ObjectLockConfiguration>`,
          { status: 200, headers: { 'content-type': 'application/xml' } }))

      const m = path.match(/^\/([^/]+)\/(.+)$/)
      if (!m) return record(xml('InvalidRequest', 'path-style /bucket/key only', 400))
      const bucket = decodeURIComponent(m[1]), key = m[2].split('/').map(decodeURIComponent).join('/')
      const id = `${bucket}/${key}`
      if (key.startsWith('private/')) return record(xml('AccessDenied', 'Access Denied', 403))
      if (armed.scope != null && !key.startsWith(armed.scope)) return record(xml('AccessDenied', 'Access Denied', 403))
      const versionId = url.searchParams.get('versionId')
      const version = versionId == null ? undefined : versions.get(id)?.find(v => v.versionId === versionId)
      if (req.method === 'GET' && url.searchParams.has('retention')) return record(version?.retainUntil
        ? new Response(`<Retention><Mode>COMPLIANCE</Mode><RetainUntilDate>${version.retainUntil}</RetainUntilDate></Retention>`, { status: 200, headers: { 'content-type': 'application/xml' } })
        : xml('NoSuchObjectLockConfiguration', 'The specified object does not have an ObjectLock configuration', 404))
      if (req.method === 'GET' && url.searchParams.has('legal-hold')) return record(new Response('<LegalHold><Status>OFF</Status></LegalHold>', { status: 200, headers: { 'content-type': 'application/xml' } }))

      let answer: Response
      const obj = objects.get(id)
      const headersFor = (o: NonNullable<typeof obj>) => ({ etag: o.etag, 'content-type': o.contentType, 'content-length': String(o.bytes.byteLength), 'last-modified': o.lastModified })

      if (req.method === 'PUT') {
        const md5 = req.headers.get('content-md5')
        if (md5 != null && md5 !== createHash('md5').update(body).digest('base64')) answer = xml('BadDigest', 'The Content-MD5 you specified did not match what we received.', 400)
        else if (md5 == null && armed.lockDays != null) answer = xml('InvalidRequest', 'Content-MD5 OR x-amz-checksum- HTTP header is required for Put Object requests with Object Lock parameters', 400)
        else if (req.headers.get('if-none-match') === '*' && obj) answer = xml('PreconditionFailed', 'At least one of the pre-conditions you specified did not hold', 412)
        else {
          const etag = `"${createHash('md5').update(body).digest('hex')}"`
          const stored = { bytes: body, contentType: req.headers.get('content-type') ?? 'application/octet-stream', etag, lastModified: new Date().toUTCString() }
          objects.set(id, stored)
          if (armed.versioned) versions.set(id, [...versions.get(id) ?? [], { versionId: crypto.randomUUID(), object: stored,
            retainUntil: armed.lockDays == null ? null : new Date(Date.now() + armed.lockDays * 86_400_000).toISOString() }])
          answer = new Response(null, { status: 200, headers: { etag } })
        }
      } else if (req.method === 'GET' || req.method === 'HEAD') {
        if (!obj) answer = xml('NoSuchKey', 'The specified key does not exist.', 404)
        else if (req.headers.get('if-none-match') === obj.etag) answer = new Response(null, { status: 304, headers: { etag: obj.etag } })
        else answer = new Response(req.method === 'HEAD' ? null : obj.bytes, { status: 200, headers: headersFor(obj) })
      } else if (req.method === 'DELETE' && versionId != null && armed.versioned) {
        if (version?.retainUntil && Date.parse(version.retainUntil) > Date.now()) answer = xml('AccessDenied', 'Access Denied because object protected by object lock.', 403)
        else { versions.set(id, (versions.get(id) ?? []).filter(v => v !== version)); settle(id); answer = new Response(null, { status: 204 }) }
      } else if (req.method === 'DELETE' && armed.versioned) {
        versions.set(id, [...versions.get(id) ?? [], { versionId: crypto.randomUUID(), object: null, retainUntil: null }]); settle(id)
        answer = new Response(null, { status: 204 })
      } else if (req.method === 'DELETE') {
        if (!obj) answer = xml('NoSuchKey', 'The specified key does not exist.', 404)
        else { objects.delete(id); answer = new Response(null, { status: 204 }) }
      } else answer = xml('MethodNotAllowed', req.method, 405)

      if (armed.lost) { armed.lost = false; await new Promise<void>(r => hanging.push(r)) }
      return record(answer)
    },
  })
  return { port: server.port, url: `http://127.0.0.1:${server.port}`, region: REGION, credential: `${AK}:${SK}`, stop() { for (const r of hanging) r(); server.stop(true) } }
}

if (import.meta.main) console.log(`[s3-sink] ${startS3Sink({ port: Number(process.env.S3_SINK_PORT ?? 0) }).url}`)
