/*
 * signature.spec.js
 *
 * The property under test is that a verifier written from this module agrees
 * with a signer written from it, and refuses everything else. `FJS-349` is what
 * happens without one: conduit signed every outbound request to an Outpost and
 * the endpoints an Outpost calls took no credential at all, because the signing
 * half existing read as the scheme being enforced.
 *
 * Each refusal below is a real attack on the shape, not a spelling check.
 */

import { canonicalRequest, canonicalQuery, signRequest, verifyRequest, sha256Hex, generateSigningKeys, publicKeyOf, nonceMemory } from '../../src/signature/signature.js'

const SECRET = 'a-fleet-secret'
const BODY   = JSON.stringify({ outpost_version: '0.4.1' })

// Stated, never generated: this kit is pure, so a clock and a nonce are things
// a caller brings. It also makes every case below deterministic.
const NOW    = 1_700_000_000
let   nonces = 0
const sign   = (opts) => signRequest({ timestamp: NOW, nonce: `n-${++nonces}`, ...opts })
const verify = (opts) => verifyRequest({ now: NOW, ...opts })

test('signature: a signed request verifies', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY })
  const result  = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY, headers })
  assert.ok(result.ok, JSON.stringify(result))
})

// A key pair: the machine signs, and the side that verifies holds nothing that
// could sign as it. Haven's login is the first caller (`IDEAS/haven.md` 1.3).
test('signature: a key pair signs, the public half verifies, and nothing else does', async function () {
  const mine   = await generateSigningKeys()
  const theirs = await generateSigningKeys()
  const req    = { method: 'POST', path: '/haven/login', body: BODY }
  const headers = await sign({ privateKey: mine.privateKey, ...req })
  assert.match(headers['X-Frontier-Signature'], /^v1-ed25519=/)

  const ok = await verify({ publicKey: mine.publicKey, ...req, headers })
  assert.ok(ok.ok, JSON.stringify(ok))

  assert.deepEqual(await verify({ publicKey: theirs.publicKey, ...req, headers }), { ok: false, reason: 'signature does not match' })
  assert.deepEqual(await verify({ publicKey: mine.publicKey, ...req, body: '{}', headers }), { ok: false, reason: 'signature does not match' })
  // Remote input that does not parse is a refusal, not a crash.
  assert.deepEqual(await verify({ publicKey: 'not-a-key', ...req, headers }), { ok: false, reason: 'signature does not match' })
  assert.deepEqual(await verify({ publicKey: mine.publicKey, ...req, headers: { ...headers, 'X-Frontier-Signature': 'v1-ed25519=@@' } }), { ok: false, reason: 'signature does not match' })
})

test('signature: publicKeyOf names the public half of a private key, and null for one that is not', async function () {
  const keys = await generateSigningKeys()
  assert.equal(await publicKeyOf(keys.privateKey), keys.publicKey)
  const seeded = await generateSigningKeys({ seed: new Uint8Array(32).fill(7) })
  assert.equal(await publicKeyOf(seeded.privateKey), seeded.publicKey)

  const req = { method: 'POST', path: '/revert', body: BODY }
  const headers = await sign({ privateKey: keys.privateKey, ...req })
  const derived = await verify({ publicKey: await publicKeyOf(keys.privateKey), ...req, headers })
  assert.ok(derived.ok, JSON.stringify(derived))

  for (const bad of [undefined, null, '', 42, 'not-a-key', keys.publicKey])
    assert.equal(await publicKeyOf(bad), null)
})

test('signature: the scheme is named — an HMAC where a key pair is expected, and the reverse, say which', async function () {
  const keys = await generateSigningKeys()
  const req  = { method: 'POST', path: '/haven/login', body: BODY }
  const hmac = await sign({ secret: SECRET, ...req })
  const pair = await sign({ privateKey: keys.privateKey, ...req })
  assert.equal((await verify({ publicKey: keys.publicKey, ...req, headers: hmac })).reason, 'signature is v1-sha256 and this side verifies v1-ed25519')
  assert.equal((await verify({ secret: SECRET, ...req, headers: pair })).reason, 'signature is v1-ed25519 and this side verifies v1-sha256')
})

test('signature: one scheme per side — a secret and a key together are refused', async function () {
  const keys = await generateSigningKeys()
  const req  = { method: 'POST', path: '/x' }
  await assertRejects(() => sign({ secret: SECRET, privateKey: keys.privateKey, ...req }), /secret OR privateKey/)
  await assertRejects(() => verify({ secret: SECRET, publicKey: keys.publicKey, ...req, headers: {} }), /secret OR publicKey/)
})

test('signature: a key-pair signature replayed is refused by the same nonce store', async function () {
  const keys = await generateSigningKeys()
  const seen = new Set()
  const seenNonce = (n) => seen.has(n) || (seen.add(n), false)
  const req  = { method: 'POST', path: '/haven/login', body: BODY }
  const headers = await sign({ privateKey: keys.privateKey, ...req })
  assert.ok((await verify({ publicKey: keys.publicKey, ...req, headers, seenNonce })).ok)
  assert.equal((await verify({ publicKey: keys.publicKey, ...req, headers, seenNonce })).reason, 'nonce has already been used')
})

test('signature: a rotation — secrets[] verifies a request signed under either key, and under neither refuses', async function () {
  const req = { method: 'POST', path: '/hooks', body: BODY }
  const old = await sign({ secret: 'old-key', ...req })
  const now = await sign({ secret: 'new-key', ...req })
  const bad = await sign({ secret: 'stranger', ...req })
  const both = { secrets: ['new-key', 'old-key'], ...req }
  assert.ok((await verify({ ...both, headers: old })).ok)
  assert.ok((await verify({ ...both, headers: now })).ok)
  assert.deepEqual(await verify({ ...both, headers: bad }), { ok: false, reason: 'signature does not match' })
  // An empty list is no key at all, not a key that matches everything.
  assert.deepEqual(await verify({ secrets: [], ...req, headers: now }), { ok: false, reason: 'no secret is configured on this side' })
  await assertRejects(() => verify({ secret: 'x', secrets: ['y'], ...req, headers: now }), /secret OR secrets/)
  await assertRejects(() => verify({ secrets: 'x', ...req, headers: now }), /array of strings/)
})

test('signature: nonceMemory remembers a nonce for exactly what it is told to', function () {
  const seen = nonceMemory()
  assert.equal(seen('a', NOW, 600), false)
  assert.equal(seen('a', NOW + 599, 600), true)
  // The limit is included, because a timestamp exactly at the tolerance is still fresh.
  assert.equal(seen('a', NOW + 600, 600), true)
  assert.equal(seen('a', NOW + 601, 600), false)
  assert.equal(seen('b', NOW, 600), false)
  assert.throws(() => seen('c', NOW * 1000, 600), /milliseconds/)
  assert.throws(() => seen('c', NOW, 0), /positive/)
})

test('signature: the canonical string has eight lines, the query is the third, the service method the fourth and the audience the last', async function () {
  const line = canonicalRequest({
    method: 'POST', path: '/exec', timestamp: '1700000000', nonce: 'n-1', bodyHash: await sha256Hex(''),
  })
  assert.equal(line, [
    'POST', '/exec', '', '', '1700000000', 'n-1',
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', '',
  ].join('\n'))
})

test('signature: the service method is signed, and a rewritten header does not verify (FJS-1858)', async function () {
  const sent = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY, serviceMethod: 'heartbeat' })
  const ok   = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY, headers: { ...sent, 'x-service-method': 'heartbeat' } })
  assert.ok(ok.ok, JSON.stringify(ok))

  const swapped = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY, headers: { ...sent, 'X-Service-Method': 'delete' } })
  assert.equal(swapped.ok, false)
  // Added after signing, where the signer sent none.
  const bare  = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY })
  const added = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY, headers: { ...bare, 'x-service-method': 'delete' } })
  assert.equal(added.ok, false)
})

test('signature: a request for one receiver is refused by another, before the body or the nonce is needed', async function () {
  const req = { secret: SECRET, method: 'POST', path: '/exec', body: BODY }
  const headers = await sign({ ...req, audience: 'srv-A' })
  assert.equal(headers['X-Frontier-Audience'], 'srv-A')
  assert.deepEqual(await verify({ ...req, headers, audience: 'srv-A' }), { ok: true })

  let spent = 0
  const elsewhere = await verify({ ...req, body: '', headers, audience: 'srv-B', seenNonce: () => { spent++; return false } })
  assert.deepEqual(elsewhere, { ok: false, reason: 'request is addressed to another receiver, or to none' })
  assert.equal(spent, 0)
  const nobody = await verify({ ...req, headers: await sign(req), audience: 'srv-B' })
  assert.equal(nobody.reason, elsewhere.reason)
})

test('signature: the audience is signed, so a stripped or changed header does not verify', async function () {
  const req = { secret: SECRET, method: 'POST', path: '/exec', body: BODY }
  const { 'X-Frontier-Audience': _dropped, ...stripped } = await sign({ ...req, audience: 'srv-A' })
  const changed = { ...stripped, 'X-Frontier-Audience': 'srv-B' }
  const mismatch = { ok: false, reason: 'signature does not match' }
  assert.deepEqual(await verify({ ...req, headers: stripped }), mismatch)
  assert.deepEqual(await verify({ ...req, headers: changed }), mismatch)
  assert.deepEqual(await verify({ ...req, headers: changed, audience: 'srv-B' }), mismatch)
})

test('signature: a request that names nobody sends no audience, and a verifier with no name reads either', async function () {
  const req  = { secret: SECRET, method: 'POST', path: '/exec', body: BODY }
  const bare = await sign(req)
  assert.equal('X-Frontier-Audience' in bare, false)
  assert.ok((await verify({ ...req, headers: bare })).ok)
  assert.ok((await verify({ ...req, headers: await sign({ ...req, audience: 'srv-A' }) })).ok)
})

test('signature: an audience cannot hold the separator, and a verifier cannot be named nothing', async function () {
  const req = { secret: SECRET, method: 'POST', path: '/exec', body: BODY }
  let said = ''
  try { await sign({ ...req, audience: 'srv\nA' }) } catch (err) { said = err.message }
  assert.match(said, /audience must not contain a newline/)
  said = ''
  const headers = await sign(req)
  try { await verify({ ...req, headers, audience: '' }) } catch (err) { said = err.message }
  assert.match(said, /audience is empty/)
})

test('signature: a query signs on its own line', async function () {
  const line = canonicalRequest({
    method: 'GET', path: '/echo', query: '?amount=1&to=alice',
    timestamp: '1700000000', nonce: 'n-1', bodyHash: await sha256Hex(''),
  })
  assert.equal(line.split('\n')[2], 'amount=1&to=alice')
})

test('signature: canonicalQuery is order-independent and RFC 3986 encoded', function () {
  // Nothing preserves parameter order across a proxy or a client library, so a
  // signature bound to the sender's order fails intermittently and looks like a
  // clock problem.
  assert.equal(canonicalQuery('to=alice&amount=1'), canonicalQuery('amount=1&to=alice'))
  // encodeURIComponent leaves these five alone and RFC 3986 reserves them —
  // two sides with different encoders 401 every request carrying one.
  assert.equal(canonicalQuery("note=a!b'c(d)e*f"), 'note=a%21b%27c%28d%29e%2Af')
  // A repeated key keeps both values; folding them loses the second.
  assert.equal(canonicalQuery('tag=b&tag=a'), 'tag=a&tag=b')
  assert.equal(canonicalQuery(''), '')
  assert.equal(canonicalQuery(undefined), '')
})

test('signature: canonicalQuery reads whatever a caller holds', function () {
  const expected = 'amount=1&to=alice'
  assert.equal(canonicalQuery('amount=1&to=alice'), expected)
  assert.equal(canonicalQuery(new URLSearchParams('amount=1&to=alice')), expected)
  assert.equal(canonicalQuery([['to', 'alice'], ['amount', 1]]), expected)
  assert.equal(canonicalQuery({ to: 'alice', amount: 1 }), expected)
  // An object holds a repeated key as an array — the only way one survives a parse.
  assert.equal(canonicalQuery({ tag: ['b', 'a'] }), 'tag=a&tag=b')
})

test('signature: a path carrying its own query is split, not signed whole', async function () {
  // A verifier reads the raw request URL and hands over one string; a signer
  // holds them apart. Both must reach the same canonical form or every request
  // from one of them 401s.
  const joined = canonicalRequest({
    method: 'GET', path: '/echo?to=alice', timestamp: '1', nonce: 'n', bodyHash: 'h',
  })
  const apart = canonicalRequest({
    method: 'GET', path: '/echo', query: 'to=alice', timestamp: '1', nonce: 'n', bodyHash: 'h',
  })
  assert.equal(joined, apart)
})

test('signature: the query is bound — a signed GET does not move to other parameters', async function () {
  // `FJS-678`. The signer excluded the query, so a captured `?amount=1&to=alice`
  // verified unchanged against `?amount=1000000&to=mallory` and the receiver had
  // no way to include it.
  const headers = await sign({ secret: SECRET, method: 'GET', path: '/echo', query: 'amount=1&to=alice' })

  const same = await verify({
    secret: SECRET, method: 'GET', path: '/echo', query: 'amount=1&to=alice', headers,
  })
  assert.ok(same.ok, JSON.stringify(same))

  const tampered = await verify({
    secret: SECRET, method: 'GET', path: '/echo', query: 'amount=1000000&to=mallory', headers,
  })
  assert.equal(tampered.ok, false)
  assert.match(tampered.reason, /does not match/)

  // And a query dropped entirely is not the same request either.
  const stripped = await verify({ secret: SECRET, method: 'GET', path: '/echo', headers })
  assert.equal(stripped.ok, false)
})

test('signature: key order does not decide whether a request verifies', async function () {
  const headers = await sign({ secret: SECRET, method: 'GET', path: '/echo', query: 'amount=1&to=alice' })
  const swapped = await verify({
    secret: SECRET, method: 'GET', path: '/echo', query: 'to=alice&amount=1', headers,
  })
  assert.ok(swapped.ok, JSON.stringify(swapped))
})

test('signature: a bodyless, queryless request still verifies', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/reboot' })
  const result  = await verify({ secret: SECRET, method: 'POST', path: '/reboot', headers, query: '' })
  assert.ok(result.ok, JSON.stringify(result))
})

test('signature: a signature from another version is refused BY NAME', async function () {
  // Refused as a mismatch it reads exactly like a wrong secret, which is the
  // wrong half to spend an outage looking at. Nothing emits another version
  // yet; this is what the marker buys on the day something does.
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/exec' })
  const other = { ...headers, 'X-Frontier-Signature': headers['X-Frontier-Signature'].replace(/^v1-/, 'v2-') }

  const result = await verify({ secret: SECRET, method: 'POST', path: '/exec', headers: other })
  assert.equal(result.ok, false)
  assert.match(result.reason, /only version this side understands/)
})

test('signature: the emitted signature carries its version', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/exec' })
  assert.match(headers['X-Frontier-Signature'], /^v1-sha256=[0-9a-f]{64}$/)
})

test('signature: a part cannot swallow the separator', function () {
  // Joined with a newline, so a value carrying one could move the boundary
  // between two parts and make two different requests sign identically.
  assert.throws(() => canonicalRequest({
    method: 'POST', path: '/a\n/b', timestamp: '1', nonce: 'n', bodyHash: 'h',
  }), /newline/)
})

test('signature: a captured signature does not move to another endpoint', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/health-check', body: '' })
  // The same headers, replayed at the endpoint that runs a shell command.
  const moved = await verify({ secret: SECRET, method: 'POST', path: '/exec', body: '', headers })
  assert.equal(moved.ok, false)
  assert.match(moved.reason, /does not match/)
})

test('signature: the body is bound, so a payload cannot be swapped under it', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: BODY })
  const swapped = await verify({
    secret: SECRET, method: 'POST', path: '/servers/7',
    body: JSON.stringify({ outpost_url: 'http://attacker.invalid' }), headers,
  })
  assert.equal(swapped.ok, false)
})

test('signature: a stale signature is refused, and the reason says so', async function () {
  const headers = await sign({
    secret: SECRET, method: 'POST', path: '/servers/7', body: '', timestamp: 1_000_000,
  })
  const result = await verifyRequest({
    secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers, now: 1_000_600,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /600s out/)
})

test('signature: a nonce inside the window is refused the second time', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: '' })
  const seen = new Set()
  const seenNonce = n => { const had = seen.has(n); seen.add(n); return had }

  const first  = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers, seenNonce })
  const second = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers, seenNonce })
  assert.ok(first.ok)
  assert.equal(second.ok, false)
  assert.match(second.reason, /already been used/)
})

test('signature: the nonce store is only touched by a request that already verified', async function () {
  // A replay check that ran first would let anyone fill the store with nonces
  // they never held a signature for.
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: '' })
  const asked = []
  await verify({
    secret: 'a-different-secret', method: 'POST', path: '/servers/7', body: '', headers,
    seenNonce: n => { asked.push(n); return false },
  })
  assert.equal(asked.length, 0)
})

test('signature: no secret on the receiving side is a refusal, never a pass', async function () {
  const headers = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: '' })
  const result  = await verify({ secret: undefined, method: 'POST', path: '/servers/7', body: '', headers })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no secret/)
})

test('signature: a request with no headers at all is refused by name', async function () {
  // The shape FJS-349 measured: a POST carrying nothing but a service method.
  const result = await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers: {} })
  assert.equal(result.ok, false)
  assert.match(result.reason, /missing/)
})

test('signature: headers are read case-insensitively, and a Headers object works', async function () {
  const signed = await sign({ secret: SECRET, method: 'POST', path: '/servers/7', body: '' })
  const lower  = Object.fromEntries(Object.entries(signed).map(([k, v]) => [k.toLowerCase(), v]))
  assert.ok((await verify({ secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers: lower })).ok)
  assert.ok((await verify({
    secret: SECRET, method: 'POST', path: '/servers/7', body: '', headers: new Headers(signed),
  })).ok)
})

test('signature: the clock and the nonce are the caller\'s, and it is refused without them', async function () {
  // Not a style choice: this package is importable by litestone and mesa because
  // it depends on nothing and computes nothing it is not given, and CI fails a
  // `Date.now()` in this directory. Defaulting them here would also hide the
  // pair a receiver grades every request on.
  await assertRejects(() => signRequest({ secret: SECRET, method: 'POST', path: '/x', nonce: 'n' }), /timestamp is required/)
  await assertRejects(() => signRequest({ secret: SECRET, method: 'POST', path: '/x', timestamp: NOW }), /nonce is required/)

  const headers = await sign({ secret: SECRET, method: 'POST', path: '/x', body: '' })
  await assertRejects(
    () => verifyRequest({ secret: SECRET, method: 'POST', path: '/x', body: '', headers }),
    /now is required/)
})

test('signature: a tolerance that is not a finite number is refused rather than read as no window (FJS-2188)', async function () {
  // `skew > NaN` is false, so `Number(process.env.UNSET)` as the tolerance
  // verified a request signed ten years ago.
  const old = NOW - 10 * 365 * 86400
  const headers = await signRequest({ secret: SECRET, method: 'POST', path: '/x', body: '', timestamp: old, nonce: 'n' })
  for (const toleranceSeconds of [NaN, Infinity, -1, '300', null]) {
    await assertRejects(
      () => verifyRequest({ secret: SECRET, method: 'POST', path: '/x', body: '', headers, now: NOW, toleranceSeconds }),
      /toleranceSeconds/)
  }
})

/** The harness's `throws` is synchronous; a rejected promise needs its own. */
/* ── The unit ──────────────────────────────────────────────────────── */

// This scheme signs SECONDS, and until `FJS-1001` it only said so in the error
// a caller who passed NOTHING would see. Both units are a finite number, so a
// `Date.now()` on both sides signed and verified perfectly with the tolerance
// meaning 300ms — a webhook a third of a second old refused as clock skew, and
// reported as `3600000s out` for a request one hour old.

test('signature: a millisecond timestamp is refused by name, and names the way out', async function () {
  await assertRejects(
    () => signRequest({ secret: 's', method: 'POST', path: '/p', timestamp: Date.now(), nonce: 'n' }),
    /milliseconds.*divide by 1000/is)
})

test('signature: a receiver passing its own clock in milliseconds is refused too', async function () {
  // The half a signer-side check cannot reach: the signature is valid, and it
  // is the RECEIVER holding the wrong unit. Refusing every legitimate request
  // reads as a broken signer, which is the wrong place to spend an outage.
  const sec = Math.floor(Date.now() / 1000)
  const headers = lower(await signRequest({ secret: 's', method: 'POST', path: '/p', timestamp: sec, nonce: 'n' }))

  await assertRejects(
    () => verifyRequest({ secret: 's', method: 'POST', path: '/p', body: '', headers, now: Date.now() }),
    /now looks like milliseconds/i)
})

test('signature: a millisecond timestamp in the HEADER answers, it does not throw', async function () {
  // The asymmetry is the point and it is not tidiness: `now` is the caller's own
  // argument and a throw is right for it, while the header is remote input and a
  // receiver must not be crashed by what a caller put in one.
  const sec = Math.floor(Date.now() / 1000)
  const headers = lower(await signRequest({ secret: 's', method: 'POST', path: '/p', timestamp: sec, nonce: 'n' }))
  headers['x-frontier-timestamp'] = String(Date.now())

  const out = await verifyRequest({ secret: 's', method: 'POST', path: '/p', body: '', headers, now: sec })
  assert.equal(out.ok, false)
  assert.match(out.reason, /milliseconds/i)
})

test('signature: seconds still round-trip, and the skew is reported in its own unit', async function () {
  // The control. A guard refusing every large number would satisfy the three
  // rows above and break every caller in this repo — conduit and outpost both
  // sign `Math.floor(Date.now() / 1000)`.
  const sec = Math.floor(Date.now() / 1000)
  const headers = lower(await signRequest({ secret: 's', method: 'POST', path: '/p', timestamp: sec, nonce: 'n' }))
  const at = (now) => verifyRequest({ secret: 's', method: 'POST', path: '/p', body: '', headers, now })

  assert.equal((await at(sec)).ok, true)
  assert.equal((await at(sec + 40)).ok, true, '40s of drift is inside the 300s tolerance')

  const out = await at(sec + 400)
  assert.equal(out.ok, false)
  // 400, not 400000: the number and the letter beside it have to agree.
  assert.match(out.reason, /timestamp is 400s out, tolerance is 300s/)
})

/** Headers as a receiver reads them. */
function lower(headers) {
  return Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
}

async function assertRejects(fn, pattern) {
  let threw = null
  try { await fn() } catch (e) { threw = e }
  assert.ok(threw, 'expected a rejection, got none')
  assert.match(threw.message, pattern)
}

// ── A token in a plus-address ────────────────────────────────────────────────
// FJS-1941: `support+<token>@` must fit a 64-octet local part and survive a
// server folding its case, which a signed HTTP request does neither of.

import { mintToken, readToken } from '../../src/signature/signature.js'

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** A ULID minted at `ms`: ten time characters, sixteen fixed ones. */
function ulidAt(ms) {
  let t = '', n = ms
  for (let i = 0; i < 10; i++) { t = CROCKFORD[n % 32] + t; n = Math.floor(n / 32) }
  return t + '0123456789ABCDEF'
}
const MINT_MS = 1_700_000_000_000
const ULID    = ulidAt(MINT_MS)
const TOK     = { secret: 'a-reply-secret', purpose: 'mail.reply-token.v1' }

test('token: a minted token reads back as the id it names', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  assert.deepEqual(await readToken(token, TOK), { ok: true, id: ULID.toLowerCase() })
})

test('token: 26 + 16 characters, so `support+` fits a 64-octet local part with room', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  assert.equal(token.length, 42)
  assert.ok(('support+' + token).length <= 64)
})

test('token: the alphabet is lower-case Crockford, and a server that folds case still verifies it', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  assert.ok(/^[0-9a-hjkmnp-tv-z]+$/.test(token), token)
  assert.equal((await readToken(token.toUpperCase(), TOK)).ok, true)
})

test('token: the MAC is the digest truncated, and is pinned so a change to it fails here', async function () {
  assert.equal(
    await mintToken({ id: '01hf0000000000000000000000', ...TOK }),
    '01hf0000000000000000000000' + PINNED_MAC,
  )
})

test('token: one flipped character anywhere is forged, never a different record', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  for (const i of [0, 12, 25, 26, 41]) {
    const flipped = token.slice(0, i) + (token[i] === '0' ? '1' : '0') + token.slice(i + 1)
    const out = await readToken(flipped, TOK)
    assert.equal(out.ok, false, `position ${i}`)
    assert.equal(out.reason, 'forged', `position ${i}`)
  }
})

test('token: another secret or another purpose does not verify (purpose separation)', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  assert.equal((await readToken(token, { ...TOK, secret: 'other' })).reason, 'forged')
  assert.equal((await readToken(token, { ...TOK, purpose: 'mail.unsubscribe.v1' })).reason, 'forged')
})

test('token: a string that cannot be one is malformed, not forged', async function () {
  for (const bad of ['', 'abc', 'u'.repeat(42), 'support+x', ULID.toLowerCase() + '!'.repeat(16)]) {
    const out = await readToken(bad, TOK)
    assert.equal(out.reason, 'malformed', JSON.stringify(bad))
  }
})

test('token: with a ttl the id\'s own ULID time is the expiry, and now is the caller\'s', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  const mintedS = MINT_MS / 1000
  const day = 86_400
  assert.equal((await readToken(token, { ...TOK, now: mintedS + 29 * day, ttlSeconds: 30 * day })).ok, true)
  const late = await readToken(token, { ...TOK, now: mintedS + 31 * day, ttlSeconds: 30 * day })
  assert.deepEqual(late, { ok: false, reason: 'expired' })
})

test('token: a forged token is forged even when it is also old', async function () {
  const token = await mintToken({ id: ULID, ...TOK })
  const out = await readToken(token.slice(0, 41) + (token[41] === '0' ? '1' : '0'), { ...TOK, now: MINT_MS / 1000 + 10 ** 7, ttlSeconds: 1 })
  assert.equal(out.reason, 'forged')
})

test('token: refuses what it cannot make safe — no secret, no purpose, an id outside the alphabet, a ttl with no clock', async function () {
  await assertRejects(() => mintToken({ id: ULID, purpose: 'p' }), /secret is required/)
  await assertRejects(() => mintToken({ id: ULID, secret: 's' }), /purpose is required/)
  await assertRejects(() => mintToken({ id: 'has space', ...TOK }), /Crockford/)
  await assertRejects(() => mintToken({ id: '', ...TOK }), /id is required/)
  const token = await mintToken({ id: ULID, ...TOK })
  await assertRejects(() => readToken(token, { ...TOK, ttlSeconds: 60 }), /now is required/)
  await assertRejects(() => readToken(token, { ...TOK, ttlSeconds: 60, now: Date.now() }), /milliseconds/)
})

test('token: a ttl on an id that is not a ULID is refused, not read as time zero', async function () {
  const token = await mintToken({ id: 'abc123', ...TOK })
  const out = await readToken(token, { ...TOK, now: 1_700_000_000, ttlSeconds: 60 })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'malformed')
})

const PINNED_MAC = 'adn7te721mqg4pgz'

test('signature: a query written into the path is signed even beside `query`', async function () {
  assert.equal(canonicalQuery('??a=1'), canonicalQuery(new URL('http://h/x??a=1').searchParams))
  const base = { method: 'GET', body: '', secret: 's', query: {} }
  const headers = await signRequest({ ...base, path: '/t?to=alice', timestamp: 1700000000, nonce: 'n' })
  assert.equal((await verifyRequest({ ...base, path: '/t?to=alice', headers, now: 1700000000 })).ok, true)
  assert.equal((await verifyRequest({ ...base, path: '/t?to=mallory', headers, now: 1700000000 })).ok, false)
})
