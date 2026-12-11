// sink.ts — Cloudflare, standing in for Cloudflare.
//
// Basecamp's stand-in, moved here with chaos added. A bearer token, the
// `/client/v4` prefix, every answer inside `{ success, errors, result,
// result_info }`, lists paged by `total_pages` at a cap of 2 so an ordinary
// read walks pages. `zone-broken` answers 200 with `success: false` — the
// envelope failure a status check reads as an empty zone. A batch applies whole
// or not at all, in Cloudflare's order (deletes, patches, puts, posts), and
// refuses an id that is not there and a CNAME sharing a name with an A, AAAA or
// CNAME. A zone's Configuration Rules entrypoint is absent (404) until a PUT
// makes it, and a PATCH honors `position.after`. The account runs a Worker
// with code and an assets-only one, with versions and deployments; a POST to
// deployments is what `wrangler versions deploy` sends. Not Cloudflare's
// semantics beyond that: no plan, no propagation. Each listener holds its own
// copy of the zones, so a write in one suite is not a record in the next.
//
// Tokens: the default (`opts.token`) is account-owned, active, and reads
// `ACCOUNT_ID`. `USER_TOKEN` is user-owned: only `/user/tokens/verify` knows
// it, and it reads `ACCOUNT_ID` too. `EXPIRED_TOKEN` verifies as `expired`.
// `NO_READ_TOKEN` is active but lacks Account Settings Read. Any other bearer
// is refused. The wrong verify endpoint for a token's kind answers 401 here:
// Cloudflare documents `/user/tokens/verify` as user tokens only and says
// nothing of what the other kind gets, so the sink models a refusal.
//
// Chaos: `{ lost }`, `{ rateLimit: { retryAfter } }`, `{ failNext }`, `{ down }` answers 500 to everything until reset (a GET
// replays past one `failNext`, so only this proves a 5xx throws),
// `{ lyingPages }` makes `total_pages` one more than there are, forever.
//
//   CF_SINK_PORT=8127 bun packages/conduits/conduit-cloudflare/sink.ts

export interface CfSinkOptions { port?: number; token?: string }

export const EMPTY_TOKEN = 'cfat_nozones'
export const BROKEN_ZONE = 'zone-broken'
/** The account every zone here is in, the one Workers are listed under and the one a token is checked against. */
export const ACCOUNT_ID = 'acct-example'
export const ACCOUNT_NAME = 'Example Co'
export const USER_TOKEN = 'cfut_usertoken'
export const EXPIRED_TOKEN = 'cfat_expired'
export const NO_READ_TOKEN = 'cfat_noread'
const PAGE_CAP = 2

const ZONES = [
  { id: 'zone-example', name: 'example.test', status: 'active'  , account: { id: ACCOUNT_ID } },
  { id: 'zone-shop',    name: 'shop.test',    status: 'active'  , account: { id: ACCOUNT_ID } },
  { id: 'zone-pending', name: 'pending.test', status: 'pending' , account: { id: ACCOUNT_ID } },
  { id: BROKEN_ZONE,    name: 'broken.test',  status: 'active'  , account: { id: ACCOUNT_ID } },
]
const SCRIPTS = [
  { id: 'harbor-edge', tag: 'tag-harbor-edge', handlers: ['fetch'], has_assets: false, created_on: '2026-10-01T00:00:00Z', modified_on: '2026-10-20T00:00:00Z', last_deployed_from: 'wrangler' },
  { id: 'harbor-docs', tag: 'tag-harbor-docs', handlers: [], has_assets: true, created_on: '2026-10-02T00:00:00Z', modified_on: '2026-10-21T00:00:00Z', last_deployed_from: 'dash' },
]
type Rec = Record<string, unknown>
const RECORDS: Record<string, Rec[]> = {
  'zone-example': [
    { id: 'rec-apex', type: 'CNAME', name: 'example.test', content: 'ingress-1.fleet.test', proxied: true,  ttl: 1,    comment: 'app:domain:dom-1' },
    { id: 'rec-mx',   type: 'MX',    name: 'example.test', content: 'mx.mail.test',         proxied: false, ttl: 3600, comment: null },
    { id: 'rec-txt',  type: 'TXT',   name: 'example.test', content: '"v=spf1 -all"',        proxied: false, ttl: 300,  comment: 'added by hand' },
  ],
  'zone-shop': [
    { id: 'rec-shop-mx',  type: 'MX', name: 'shop.test',     content: 'mx.mail.test', proxied: false, ttl: 3600, comment: null },
    { id: 'rec-shop-www', type: 'A',  name: 'www.shop.test', content: '192.0.2.10',   proxied: false, ttl: 300,  comment: null },
  ],
  'zone-pending': [],
}
const SERVES = new Set(['A', 'AAAA', 'CNAME'])

function applyBatch(zone: { name: string }, current: Rec[], body: Rec, nextId: () => string): { records: Rec[]; result: Record<string, Rec[]> } | { error: [number, string] } {
  const records = current.map(r => ({ ...r }))
  const result: Record<string, Rec[]> = { deletes: [], patches: [], puts: [], posts: [] }
  const list = (k: string) => Array.isArray(body[k]) ? body[k] as Rec[] : []
  const at = (id: unknown) => records.findIndex(r => r.id === id)
  for (const d of list('deletes')) { const i = at(d.id); if (i < 0) return { error: [81044, `Record does not exist: ${d.id}`] }; result.deletes.push(records.splice(i, 1)[0]) }
  for (const [kind, merge] of [['patches', true], ['puts', false]] as const)
    for (const p of list(kind)) { const i = at(p.id); if (i < 0) return { error: [81044, `Record does not exist: ${p.id}`] }; records[i] = merge ? { ...records[i], ...p } : { ...p, id: records[i].id }; result[kind].push(records[i]) }
  for (const p of list('posts')) {
    const name = String(p.name ?? '').toLowerCase(), type = String(p.type ?? '')
    if (!type || !name || p.content === undefined) return { error: [9000, 'DNS record type, name and content are required'] }
    if (name !== zone.name && !name.endsWith(`.${zone.name}`)) return { error: [9005, `${name} is not in the zone ${zone.name}`] }
    if (records.some(r => r.name === name && SERVES.has(String(r.type)) && SERVES.has(type) && (type === 'CNAME' || r.type === 'CNAME')))
      return { error: [81053, 'An A, AAAA, or CNAME record with that host already exists.'] }
    const made = { proxied: false, ttl: 1, comment: null, ...p, name, id: nextId() }
    records.push(made); result.posts.push(made)
  }
  return { records, result }
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const fail = (code: number, message: string, status: number, headers: Record<string, string> = {}) => json({ success: false, errors: [{ code, message }], messages: [], result: null }, status, headers)

export function startCfSink(opts: CfSinkOptions = {}) {
  const TOKEN = opts.token ?? 'cfat_devtoken'
  const zoneRecords: Record<string, Rec[]> = structuredClone(RECORDS)
  const configSets: Record<string, Rec> = {}
  const deployments: Record<string, Rec[]> = {}
  let made = 0
  const nextId = () => `rec-${++made}`
  const deploymentOf = (versionId: string, source: string): Rec => ({ id: `dep-${++made}`, created_on: new Date().toISOString(), source, author_email: 'dev@sink.test',
    annotations: { 'workers/message': `ship ${versionId}` }, versions: [{ version_id: versionId, percentage: 100 }] })
  const versionsOf = (name: string): Rec[] => [2, 1].map(n => ({ id: `v-${n}`, number: n, metadata: { created_on: `2026-10-2${n}T00:00:00Z`, source: 'wrangler', author_email: 'dev@sink.test' },
    annotations: n === 2 ? { 'workers/message': `${name} two`, 'workers/triggered_by': 'upload' } : {} }))
  const seen: { method: string; path: string; status: number }[] = []
  const armed = { lost: false, failNext: false, rateLimit: null as null | { retryAfter: number }, lyingPages: false, down: false }
  const hanging: Array<() => void> = []

  const verified = (status: string) => json({ success: true, errors: [], messages: [{ code: 10000, message: 'This API Token is valid and active' }], result: { id: 'tok-1', status, ...(status === 'expired' ? { expires_on: '2026-01-01T00:00:00Z' } : {}) } })

  const ok = (all: unknown[], url: URL) => {
    const page = Math.max(1, Number(url.searchParams.get('page') ?? 1)), per = Math.min(PAGE_CAP, Math.max(1, Number(url.searchParams.get('per_page') ?? 20)))
    const slice = all.slice((page - 1) * per, page * per)
    const totalPages = Math.max(1, Math.ceil(all.length / per)) + (armed.lyingPages ? 1 : 0)
    return json({ success: true, errors: [], messages: [], result: slice, result_info: { page, per_page: per, count: slice.length, total_count: all.length, total_pages: armed.lyingPages ? page + 1 : totalPages } })
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === '/_sink/seen')  return json({ requests: seen, records: zoneRecords })
      if (url.pathname === '/_sink/reset') { seen.length = 0; Object.assign(armed, { lost: false, failNext: false, rateLimit: null, lyingPages: false, down: false }); return json({ ok: true }) }
      if (url.pathname === '/_sink/arm')   { Object.assign(armed, await req.json()); return json({ ok: true }) }
      const path = url.pathname.replace(/^\/client\/v4/, '')
      const entry = { method: req.method, path, status: 0 }; seen.push(entry)
      const record = async (r: Response) => { if (armed.lost) { armed.lost = false; await new Promise<void>(res => hanging.push(res)) } entry.status = r.status; return r }

      const auth = req.headers.get('authorization') ?? ''
      const bearer = auth.replace(/^Bearer /, '')
      const who = bearer === USER_TOKEN ? { owner: 'user', status: 'active', reads: true }
        : bearer === EXPIRED_TOKEN ? { owner: 'account', status: 'expired', reads: true }
        : bearer === NO_READ_TOKEN ? { owner: 'account', status: 'active', reads: false }
        : bearer === TOKEN || bearer === EMPTY_TOKEN ? { owner: 'account', status: 'active', reads: true } : null
      if (!who || !auth.startsWith('Bearer ')) { console.error(`[cf-sink] refused ${req.method} ${url.pathname}`); return record(fail(10000, 'Authentication error', 403)) }
      if (armed.rateLimit) { const { retryAfter } = armed.rateLimit; armed.rateLimit = null; return record(fail(10000, 'Rate limited', 429, { 'retry-after': String(retryAfter) })) }
      if (armed.down) return record(fail(10000, 'Internal error', 500))
      if (armed.failNext) { armed.failNext = false; return record(fail(10000, 'Internal error', 500)) }
      const zones = bearer === EMPTY_TOKEN ? [] : ZONES

      if (path === '/user/tokens/verify') return record(who.owner === 'user' ? verified(who.status) : fail(1000, 'Invalid API Token', 401))
      const acct = path.match(/^\/accounts\/([^/]+)(\/tokens\/verify)?$/)
      if (acct) {
        const id = decodeURIComponent(acct[1])
        if (acct[2]) {
          if (who.owner === 'user') return record(fail(1000, 'Invalid API Token', 401))
          return record(id === ACCOUNT_ID ? verified(who.status) : fail(9109, 'Unauthorized to access requested resource', 403))
        }
        if (id !== ACCOUNT_ID || !who.reads) return record(fail(9109, 'Unauthorized to access requested resource', 403))
        return record(json({ success: true, errors: [], messages: [], result: { id: ACCOUNT_ID, name: ACCOUNT_NAME, type: 'standard' } }))
      }

      const done = (result: unknown) => record(json({ success: true, errors: [], messages: [], result }))
      if (path === '/zones') return record(ok(zones, url))
      if (path === '/accounts') return record(ok(zones.length ? [{ id: ACCOUNT_ID, name: ACCOUNT_NAME }] : [], url))
      const scripts = path.match(/^\/accounts\/([^/]+)\/workers\/scripts(?:\/([^/]+)\/(deployments|versions))?$/)
      if (scripts) {
        const [, account, name, what] = scripts
        if (account !== ACCOUNT_ID || !zones.length) return record(fail(10000, 'Authentication error', 403))
        if (!name) return done(SCRIPTS)
        if (!SCRIPTS.some(s => s.id === name)) return record(fail(10007, 'This Worker does not exist on your account.', 404))
        if (what === 'versions') return done({ items: versionsOf(name).slice(0, Math.max(1, Number(url.searchParams.get('per_page') ?? 100))) })
        const list = deployments[name] ??= [deploymentOf('v-1', 'wrangler')]
        if (req.method === 'POST') {
          const body = await req.json().catch(() => ({})) as { versions?: { version_id: string; percentage: number }[] }
          list.unshift({ ...deploymentOf(body.versions?.[0]?.version_id ?? 'v-none', 'api'), versions: body.versions ?? [] })
          return done(list[0])
        }
        return done({ deployments: list })
      }
      const one = path.match(/^\/zones\/([^/]+)$/)
      if (one) { const z = zones.find(z => z.id === decodeURIComponent(one[1])); return z ? done(z) : record(fail(7003, 'Could not route to /zones/' + one[1], 404)) }
      const recs = path.match(/^\/zones\/([^/]+)\/dns_records(\/batch)?$/)
      if (recs) {
        const id = decodeURIComponent(recs[1]), zone = zones.find(z => z.id === id)
        if (!zone) return record(fail(7003, 'Could not route to /zones/' + id, 404))
        if (id === BROKEN_ZONE) return record(fail(1000, 'Invalid zone configuration', 200))
        if (!recs[2]) return record(req.method === 'GET' ? ok(zoneRecords[id] ?? [], url) : fail(10405, 'Method not allowed', 405))
        if (req.method !== 'POST') return record(fail(10405, 'Method not allowed', 405))
        const body = await req.json().catch(() => null) as Rec | null
        if (!body) return record(fail(9207, 'Request body is invalid JSON', 400))
        const applied = applyBatch(zone, zoneRecords[id] ?? [], body, nextId)
        if ('error' in applied) return record(fail(applied.error[0], applied.error[1], 400))
        zoneRecords[id] = applied.records
        return record(json({ success: true, errors: [], messages: [], result: applied.result }))
      }
      const rs = path.match(/^\/zones\/([^/]+)\/rulesets\/(?:phases\/http_config_settings\/entrypoint|([^/]+)\/rules(?:\/([^/]+))?)$/)
      if (rs) {
        const id = decodeURIComponent(rs[1])
        if (!zones.some(z => z.id === id)) return record(fail(7003, 'Could not route to /zones/' + id, 404))
        const set = configSets[id]
        const body = req.method === 'GET' ? null : await req.json().catch(() => null) as Rec | null
        if (req.method !== 'GET' && !body) return record(fail(9207, 'Request body is invalid JSON', 400))
        const stamp = (r: Rec) => ({ ...r, id: (r.id as string) ?? nextId().replace('rec', 'rule') })
        if (!rs[2]) {
          if (req.method === 'GET') return set ? done(set) : record(fail(10003, 'could not find entrypoint ruleset in the http_config_settings phase', 404))
          if (req.method !== 'PUT') return record(fail(10405, 'Method not allowed', 405))
          configSets[id] = { id: `rs-${id}`, phase: 'http_config_settings', rules: ((body!.rules as Rec[]) ?? []).map(stamp) }
          return done(configSets[id])
        }
        if (!set || set.id !== decodeURIComponent(rs[2])) return record(fail(10003, 'ruleset not found', 404))
        const rules = set.rules as Rec[]
        if (!rs[3]) {
          if (req.method !== 'POST') return record(fail(10405, 'Method not allowed', 405))
          rules.push(stamp(body!))
          return done(set)
        }
        if (req.method !== 'PATCH') return record(fail(10405, 'Method not allowed', 405))
        const i = rules.findIndex(r => r.id === decodeURIComponent(rs[3]))
        if (i < 0) return record(fail(10003, 'rule not found', 404))
        const { position, ...fields } = body! as Rec & { position?: { after?: string } }
        const [rule] = rules.splice(i, 1)
        const merged = { ...rule, ...fields, id: rule.id }
        const after = position?.after ? rules.findIndex(r => r.id === position.after) : -1
        rules.splice(after >= 0 ? after + 1 : i, 0, merged)
        return done(set)
      }
      return record(fail(7000, `No route for that URI: ${url.pathname}`, 404))
    },
  })
  return { port: server.port, url: `http://127.0.0.1:${server.port}/client/v4`, stop() { for (const r of hanging) r(); server.stop(true) } }
}

if (import.meta.main) console.log(`[cf-sink] ${startCfSink({ port: Number(process.env.CF_SINK_PORT ?? 0) }).url}`)
