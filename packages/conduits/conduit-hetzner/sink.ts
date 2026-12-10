// sink.ts — Hetzner Cloud, standing in for Hetzner. Basecamp's stand-in, moved
// here with chaos added. Everything here is Hetzner's shape and not DO's:
// `/v1/`, locations, decimal-string prices with net and gross per location,
// memory in gigabytes as a float, labels with a key grammar, a 201 with an
// action beside the server, a delete answering 200 with an action where DO
// answers 204 with nothing, backups as a server's `backup_window` plus images
// bound to it, Primary IPs bound to a location. Chaos: `{ lost }`,
// `{ rateLimit }`, `{ failNext }`, `{ createNoId }`, `{ capacity }` (a 423
// `resource_unavailable` on the next create), `{ readOnly }` (every write a
// 403, as a Read token is answered), `{ holdBackups }` (a backup action stays
// `running` until `/_sink/settle`, and a second action meanwhile is a 423
// `locked`).
//
// The handle is for a test in the same process: `created` is each spec that
// crossed the wire, `boot` brings a server up, `reset` empties it back to the
// seed. A drive that needs a machine to arrive on its own sets `bootMs`; it is
// 0 by default so nothing in-process depends on a timer.
//
//   HZ_SINK_PORT=8124 bun packages/conduits/conduit-hetzner/sink.ts

export interface HzSinkOptions { port?: number; token?: string; /** a created server comes up after this long; 0 is never */ bootMs?: number }

type Row = Record<string, unknown>
const LOCATIONS = [
  { id: 1, name: 'nbg1', description: 'Nuremberg DC Park 1' }, { id: 2, name: 'fsn1', description: 'Falkenstein DC Park 1' },
  { id: 3, name: 'hel1', description: 'Helsinki DC Park 1' }, { id: 4, name: 'ash', description: 'Ashburn, VA' },
]
// 19% German VAT: the connector reads GROSS, so a stand-in whose two numbers were equal could not tell which one it read.
const price = (net: number) => ({ net: net.toFixed(10), gross: (net * 1.19).toFixed(10) })
// Prices differ by location so a connector taking the first, cheapest or last is a wrong number. `cax11` is sold in ONE
// location and is Arm; `ghost` is priced nowhere; `rx11` names an architecture the connector does not know.
const SERVER_TYPES = [
  { id: 22, name: 'cpx11', description: 'CPX 11', cores: 2, memory: 2, disk: 40, architecture: 'x86', prices: [{ location: 'nbg1', price_monthly: price(4.35) }, { location: 'fsn1', price_monthly: price(4.35) }, { location: 'hel1', price_monthly: price(4.85) }, { location: 'ash', price_monthly: price(5.09) }] },
  { id: 23, name: 'cpx21', description: 'CPX 21', cores: 3, memory: 4, disk: 80, architecture: 'x86', prices: [{ location: 'nbg1', price_monthly: price(7.55) }, { location: 'fsn1', price_monthly: price(7.55) }, { location: 'ash', price_monthly: price(8.49) }] },
  { id: 45, name: 'cax11', description: 'CAX 11 (Arm)', cores: 2, memory: 1.9, disk: 40, architecture: 'arm', prices: [{ location: 'fsn1', price_monthly: price(3.79) }] },
  { id: 98, name: 'rx11', description: 'RX 11', cores: 2, memory: 2, disk: 40, architecture: 'riscv', prices: [{ location: 'fsn1', price_monthly: price(2.99) }] },
  { id: 99, name: 'ghost', description: 'Unpriced', cores: 1, memory: 1, disk: 10, architecture: 'x86', prices: [] },
]
const IMAGES: Row[] = [
  { id: 1, type: 'system', status: 'available', name: 'ubuntu-24.04', description: 'Ubuntu 24.04' },
  { id: 2, type: 'system', status: 'available', name: 'debian-12', description: 'Debian 12' },
  { id: 3, type: 'system', status: 'deprecated', name: 'debian-10', description: 'Debian 10' },
]
const LABEL_KEY = /^[a-zA-Z0-9]([-_.a-zA-Z0-9]{0,61}[a-zA-Z0-9])?$/
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const fail = (code: string, message: string, status: number, headers: Record<string, string> = {}) => json({ error: { code, message } }, status, headers)
// `key` is existence and `key==value` equality; the rest of the grammar is spoken by no caller.
const selects = (labels: Record<string, unknown>, selector: string) => { const [k, v] = selector.split('=='); return v === undefined ? k in labels : String(labels[k] ?? '') === v }
const body = (req: Request) => req.json().catch(() => null) as Promise<Row | null>

export function startHzSink(opts: HzSinkOptions = {}) {
  const TOKEN = opts.token ?? 'hz'.padEnd(64, '0'), BOOT_MS = opts.bootMs ?? 0
  const SEED = () => ({ id: 7701, name: 'legacy-01', status: 'running', labels: { fleet: '' }, created: '2026-01-05T12:00:00+00:00', backup_window: null, public_net: { ipv4: { id: 1, ip: '198.51.100.7' } }, datacenter: { name: 'nbg1-dc3', location: { name: 'nbg1' } } })
  const SERVERS = new Map<string, Row>([['7701', SEED()]])
  const KEYS = new Map<number, Row>(), PRIMARY = new Map<number, Row>(), HELD = new Map<string, Row>(), ACTIONS = new Map<string, Row[]>()
  const BACKUPS: Row[] = [], unsettled: { server: string; action: Row; apply: () => void }[] = []
  const created: Row[] = []
  const seen: { method: string; path: string; status: number }[] = []
  const armed = { lost: false, failNext: false, rateLimit: null as null | { retryAfter: number }, createNoId: false, capacity: false, readOnly: false }
  const hanging: Array<() => void> = []
  let nextId = 8000, nextKeyId = 500, nextIpId = 900, nextActionId = 1, nextBackupId = 300000, holding = false
  const boot = (id: string, ip = '198.51.100.50') => {
    const s = SERVERS.get(id); if (!s) return false
    const held = HELD.get(id)
    s.status = 'running'; s.public_net = { ipv4: held ? { id: held.id, ip: held.ip } : { id: 2, ip } }
    return true
  }
  const settleBackups = () => { for (const { action, apply } of unsettled.splice(0)) { apply(); action.status = 'success' } }
  // A stand-in that accumulates across a suite makes *how many machines did this create* unanswerable.
  const reset = () => {
    seen.length = 0; created.length = 0; BACKUPS.length = 0; unsettled.length = 0
    nextId = 8000; nextKeyId = 500; nextIpId = 900; nextActionId = 1; nextBackupId = 300000; holding = false
    for (const m of [SERVERS, KEYS, PRIMARY, HELD, ACTIONS]) m.clear()
    SERVERS.set('7701', SEED())
    Object.assign(armed, { lost: false, failNext: false, rateLimit: null, createNoId: false, capacity: false, readOnly: false })
  }

  async function createServer(req: Request): Promise<Response> {
    const spec = await body(req)
    if (!spec) return fail('invalid_input', 'no body', 400)
    const type = SERVER_TYPES.find(t => t.name === spec.server_type), location = LOCATIONS.find(l => l.name === spec.location), image = IMAGES.find(i => i.name === spec.image)
    if (!type) return fail('invalid_input', `server_type ${spec.server_type} not found`, 400)
    if (!location) return fail('invalid_input', `location ${spec.location} not found`, 400)
    if (!image) return fail('invalid_input', `image ${spec.image} not found`, 400)
    if (image.status !== 'available') return fail('invalid_input', `image ${image.name} is ${image.status}`, 400)
    if (!type.prices.some(p => p.location === location.name)) return fail('invalid_input', `server type ${type.name} is not available in ${location.name}`, 400)
    for (const key of Object.keys((spec.labels ?? {}) as Row)) if (!LABEL_KEY.test(key)) return fail('invalid_input', `label key ${JSON.stringify(key)} is invalid`, 400)
    // A Primary IP named at create is the ONE way onto a new server: Hetzner assigns only to a server that is off.
    const heldId = (spec.public_net as Row | undefined)?.ipv4 == null ? null : Number((spec.public_net as Row).ipv4)
    const held = heldId == null ? null : PRIMARY.get(heldId)
    if (heldId != null && !held) return fail('not_found', `primary_ip ${heldId} not found`, 404)
    if (held && (held.location as Row).name !== location.name) return fail('invalid_input', `primary_ip ${heldId} is in ${(held.location as Row).name}, not ${location.name}`, 422)
    if (held && held.assignee_id != null) return fail('primary_ip_assigned', `primary_ip ${heldId} is assigned to server ${held.assignee_id}`, 422)
    if (armed.capacity) { armed.capacity = false; return fail('resource_unavailable', `no ${type.name} available in ${location.name} right now`, 423) }
    const id = String(nextId++)
    if (held) { held.assignee_id = Number(id); HELD.set(id, held) }
    // No backup field at create, and no address while building.
    SERVERS.set(id, { id: Number(id), name: spec.name, status: 'initializing', labels: spec.labels ?? {}, created: new Date().toISOString(), backup_window: null, public_net: { ipv4: null }, datacenter: { name: `${location.name}-dc1`, location: { name: location.name } } })
    created.push(spec)
    if (BOOT_MS > 0) setTimeout(() => boot(id, `198.51.100.${100 + (Number(id) % 100)}`), BOOT_MS)
    if (armed.createNoId) { armed.createNoId = false; return json({ server: null, action: { id: 1, command: 'create_server', status: 'running' }, root_password: null }, 201) }
    return json({ server: SERVERS.get(id), action: { id: 1, command: 'create_server', status: 'running', progress: 0 }, root_password: null }, 201)
  }

  async function sshKeys(req: Request): Promise<Response> {
    if (req.method !== 'POST') return json({ ssh_keys: [...KEYS.values()] })
    const spec = await body(req), key = String(spec?.public_key ?? '').trim()
    if (!spec?.name || !key) return fail('invalid_input', 'name and public_key are required', 400)
    // Hetzner refuses a second copy by name OR by body, where DO refuses only the body.
    for (const k of KEYS.values()) if (k.name === spec.name || k.public_key === key) return fail('uniqueness_error', 'SSH key with the same fingerprint or name already exists', 409)
    const id = nextKeyId++, row = { id, name: spec.name, public_key: key, fingerprint: `b7:2f:30:a0:2f:6c:58:6c:21:04:58:61:ba:06:3b:${(id % 256).toString(16).padStart(2, '0')}`, labels: {} }
    KEYS.set(id, row)
    return json({ ssh_key: row }, 201)
  }

  async function reservePrimary(req: Request): Promise<Response> {
    const spec = await body(req)
    if (!spec?.name) return fail('invalid_input', 'name is required', 400)
    if (spec.type !== 'ipv4' && spec.type !== 'ipv6') return fail('invalid_input', 'type must be ipv4 or ipv6', 400)
    const location = LOCATIONS.find(l => l.name === spec.location)
    if (!location) return fail('invalid_input', `location ${spec.location} not found`, 400)
    const id = nextIpId++
    // Hetzner's default `auto_delete` is false; defaulting to true here would hide a caller that forgot to ask.
    const row = { id, type: spec.type, ip: `203.0.113.${id % 250}`, name: spec.name, assignee_id: null, assignee_type: 'server', auto_delete: spec.auto_delete === true, location: { name: location.name }, labels: spec.labels ?? {} }
    PRIMARY.set(id, row)
    return json({ primary_ip: row, action: null }, 201)
  }

  function serverAction(id: string, command: string): Response {
    const row = SERVERS.get(id)
    if (!row) return fail('not_found', 'server not found', 404)
    if (unsettled.some(h => h.server === id)) return fail('locked', 'server is locked', 423)
    const apply = command === 'poweroff' ? () => { row.status = 'off' }
      // Hetzner picks the window; this one crosses midnight.
      : command === 'enable_backup' ? () => { row.backup_window = '22-02'; BACKUPS.push({ id: nextBackupId++, type: 'backup', status: 'available', bound_to: row.id, created: new Date().toISOString(), image_size: 1.8 }) }
      : () => { row.backup_window = null; for (let i = BACKUPS.length - 1; i >= 0; i--) if (BACKUPS[i].bound_to === row.id) BACKUPS.splice(i, 1) }
    const made: Row = { id: nextActionId++, command, status: 'running', resources: [{ id: row.id, type: 'server' }] }
    ACTIONS.set(id, [made, ...(ACTIONS.get(id) ?? [])])
    if (holding && command !== 'poweroff') unsettled.push({ server: id, action: made, apply })
    else { apply(); made.status = 'success' }
    return json({ action: { ...made } }, 201)
  }

  async function route(req: Request, url: URL, path: string): Promise<Response> {
    if (path === '/v1/locations')    return json({ locations: LOCATIONS })
    if (path === '/v1/server_types') return json({ server_types: SERVER_TYPES })
    if (path === '/v1/ssh_keys')     return sshKeys(req)
    if (path === '/v1/images') {
      const type = url.searchParams.get('type'), status = url.searchParams.get('status'), boundTo = url.searchParams.get('bound_to')
      return json({ images: [...IMAGES, ...BACKUPS].filter(i => (!type || i.type === type) && (!status || i.status === status) && (!boundTo || String(i.bound_to) === boundTo)) })
    }
    if (path === '/v1/primary_ips') {
      if (req.method === 'POST') return reservePrimary(req)
      const ip = url.searchParams.get('ip'), selector = url.searchParams.get('label_selector')
      return json({ primary_ips: [...PRIMARY.values()].filter(p => (!ip || p.ip === ip) && (!selector || selects(p.labels as Row, selector))) })
    }
    const primary = path.match(/^\/v1\/primary_ips\/(\d+)$/)
    if (primary) {
      const id = Number(primary[1]), row = PRIMARY.get(id)
      if (!row) return fail('not_found', 'primary_ip not found', 404)
      if (req.method !== 'DELETE') return json({ primary_ip: row })
      // The guard against releasing the address a running box serves on.
      if (row.assignee_id != null) return fail('must_be_unassigned', 'primary IP must be unassigned before deletion', 422)
      PRIMARY.delete(id)
      return new Response(null, { status: 204 })
    }
    if (path === '/v1/servers') {
      if (req.method === 'POST') return createServer(req)
      const selector = url.searchParams.get('label_selector'), all = [...SERVERS.values()]
      return json({ servers: selector ? all.filter(s => selects((s.labels ?? {}) as Row, selector)) : all })
    }
    const actions = path.match(/^\/v1\/servers\/([^/]+)\/actions$/)
    if (actions && req.method === 'GET') {
      const id = decodeURIComponent(actions[1]), status = url.searchParams.get('status')
      if (!SERVERS.has(id)) return fail('not_found', 'server not found', 404)
      return json({ actions: (ACTIONS.get(id) ?? []).filter(a => !status || a.status === status) })
    }
    const action = path.match(/^\/v1\/servers\/([^/]+)\/actions\/(poweroff|enable_backup|disable_backup)$/)
    if (action && req.method === 'POST') return serverAction(decodeURIComponent(action[1]), action[2])
    const one = path.match(/^\/v1\/servers\/([^/]+)$/)
    if (one) {
      const id = decodeURIComponent(one[1]), row = SERVERS.get(id)
      if (!row) return fail('not_found', 'server not found', 404)
      if (req.method === 'DELETE') {
        SERVERS.delete(id)
        const held = HELD.get(id); HELD.delete(id)
        if (held) { if (held.auto_delete) PRIMARY.delete(Number(held.id)); else held.assignee_id = null }
        return json({ action: { id: 2, command: 'delete_server', status: 'running' } })
      }
      if (req.method === 'PUT') {
        const update = await body(req), labels = (update?.labels ?? null) as Row | null
        for (const key of Object.keys(labels ?? {})) if (!LABEL_KEY.test(key)) return fail('invalid_input', `label key ${JSON.stringify(key)} is invalid`, 400)
        // An update's labels REPLACE the set.
        if (labels) row.labels = labels
        return json({ server: row })
      }
      return json({ server: row })
    }
    return fail('not_found', `no route for ${path}`, 404)
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url), path = url.pathname
      if (path === '/_sink/seen')   return json({ requests: seen, created, servers: [...SERVERS.values()] })
      if (path === '/_sink/reset')  { reset(); return json({ ok: true }) }
      if (path === '/_sink/arm')    { const { holdBackups, ...rest } = await req.json() as Row; if (holdBackups !== undefined) holding = Boolean(holdBackups); Object.assign(armed, rest); return json({ ok: true }) }
      if (path === '/_sink/settle') { settleBackups(); return json({ ok: true }) }
      if (path === '/_sink/boot' && req.method === 'POST') { const { id, ip } = await req.json() as { id: string; ip?: string }; return json({ ok: boot(id, ip) }) }

      const entry = { method: req.method, path, status: 0 }; seen.push(entry)
      const record = async (r: Response) => { if (armed.lost) { armed.lost = false; await new Promise<void>(res => hanging.push(res)) } entry.status = r.status; return r }
      const auth = req.headers.get('authorization') ?? ''
      if (auth !== `Bearer ${TOKEN}`) {
        // Named, so a credential mistake is legible here rather than only as the vendor's opaque 401.
        console.error(`[hz-sink] refused ${req.method} ${path} — authorization: ${JSON.stringify(auth)}`)
        return record(fail('unauthorized', 'unable to authenticate', 401))
      }
      if (armed.rateLimit) { const { retryAfter } = armed.rateLimit; armed.rateLimit = null; return record(fail('rate_limit_exceeded', 'rate limit exceeded', 429, { 'retry-after': String(retryAfter), 'ratelimit-reset': String(Math.floor(Date.now() / 1000) + retryAfter) })) }
      if (armed.failNext) { armed.failNext = false; return record(fail('unknown_error', 'internal', 500)) }
      if (armed.readOnly && req.method !== 'GET') return record(fail('forbidden', 'insufficient permissions', 403))
      return record(await route(req, url, path))
    },
  })
  return { port: server.port, url: `http://127.0.0.1:${server.port}`, created, boot, reset, settleBackups,
    holdBackups(on = true) { holding = on }, stop() { for (const r of hanging) r(); server.stop(true) } }
}
if (import.meta.main) {
  const env = process.env
  console.log(`[hz-sink] ${startHzSink({ port: Number(env.HZ_SINK_PORT ?? 0), token: env.HZ_SINK_TOKEN, bootMs: Number(env.HZ_SINK_BOOT_MS ?? 0) }).url}`)
}
