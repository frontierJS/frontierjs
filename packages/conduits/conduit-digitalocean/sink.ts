// sink.ts — DigitalOcean, standing in for DigitalOcean. Copied from basecamp's
// `compute/digitalocean-sink.ts` with chaos added: `{ lost }`, `{ rateLimit:
// { retryAfter } }` (DO also sends `RateLimit-Reset`), `{ failNext }`,
// `{ createNoId }` — a 202 with no droplet in it, the worst answer a create
// can give. Prices are floats of dollars because that is what DO sends; a
// size with `84.005` exercises the rounding on an ordinary read.
//
// The handle is for a test in the same process: `created` is each spec that
// crossed the wire, `boot` brings a droplet up, `reset` empties it back to the
// seed. `refuseScope` stands in for a custom-scoped token missing one scope;
// `holdBackups` answers a backup change `in-progress` and keeps the old
// policy until `settleBackups`, as a real DO answers before it applies. A drive that needs a machine to arrive on its own sets `bootMs`; it is
// 0 by default so nothing in-process depends on a timer.

export interface DoSinkOptions { port?: number; token?: string; /** a created droplet comes up after this long; 0 is never */ bootMs?: number }

const REGIONS = [
  { slug: 'nyc3', name: 'New York 3', available: true }, { slug: 'fra1', name: 'Frankfurt 1', available: true },
  { slug: 'sgp1', name: 'Singapore 1', available: true }, { slug: 'ams2', name: 'Amsterdam 2', available: false },
]
const SIZES = [
  { slug: 's-1vcpu-1gb', description: 'Basic', vcpus: 1, memory: 1024, disk: 25, price_monthly: 6, regions: ['nyc3', 'fra1', 'sgp1'] },
  { slug: 's-2vcpu-4gb', description: 'Basic', vcpus: 2, memory: 4096, disk: 80, price_monthly: 24, regions: ['nyc3', 'fra1', 'sgp1'] },
  { slug: 'c-4', description: 'CPU-Opt', vcpus: 4, memory: 8192, disk: 50, price_monthly: 84.005, regions: ['nyc3'] },
]
const IMAGES = [{ slug: 'ubuntu-24-04-x64', distribution: 'Ubuntu', name: '24.04 (LTS) x64' }, { slug: 'debian-12-x64', distribution: 'Debian', name: '12 x64' }]
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })

export function startDoSink(opts: DoSinkOptions = {}) {
  const TOKEN = opts.token ?? 'dop_v1_devtoken', BOOT_MS = opts.bootMs ?? 0
  const SEED = () => ({ id: 901, name: 'general-01', status: 'active', tags: ['fleet'], created_at: '2026-01-05T12:00:00Z', region: { slug: 'nyc3' }, networks: { v4: [{ ip_address: '10.0.0.9', type: 'private' }, { ip_address: '203.0.113.9', type: 'public' }] } })
  const DROPLETS = new Map<string, Record<string, unknown>>([['901', SEED()]])
  const created: Record<string, unknown>[] = []
  const seen: { method: string; path: string; status: number }[] = []
  const armed = { lost: false, failNext: false, rateLimit: null as null | { retryAfter: number }, createNoId: false }
  const hanging: Array<() => void> = []
  let nextId = 1000
  // Fingerprints are made up from the id: nothing here computes one, and a caller only hands it back.
  const KEYS: Record<string, unknown>[] = [], TAGS = new Set<string>()
  const RESERVED = new Map<string, Record<string, unknown>>()
  // Absent is off; an enable takes one backup at once and a disable deletes them all, which is what makes Off destructive.
  const BACKUPS = new Map<string, Record<string, unknown>>(), TAKEN = new Map<string, Record<string, unknown>[]>(), ACTIONS = new Map<string, Record<string, unknown>[]>()
  let nextBackupId = 7000, nextActionId = 1, missingScope: string | null = null, holding = false
  const unsettled: { action: Record<string, unknown>; apply: () => void }[] = []
  const settleBackups = () => { for (const { action, apply } of unsettled.splice(0)) { apply(); action.status = 'completed' } }
  const keepPolicy = (id: string, ask: Record<string, unknown>) => BACKUPS.set(id, { plan: ask.plan, hour: ask.hour, ...(ask.plan === 'weekly' && { weekday: ask.weekday }), window_length_hours: 4, retention_period_days: ask.plan === 'weekly' ? 28 : 7 })
  const DENIED = () => json({ id: 'forbidden', message: 'You are not authorized to perform this operation' }, 403)
  const NOT_FOUND = () => json({ id: 'not_found', message: 'The resource you requested could not be found.' }, 404)
  const boot = (id: string, ip = '203.0.113.50') => { const d = DROPLETS.get(id); if (d) { d.status = 'active'; d.networks = { v4: [{ ip_address: ip, type: 'public' }] } } return !!d }
  // A stand-in that accumulates across a suite makes *how many machines did this create* unanswerable.
  const reset = () => {
    seen.length = 0; created.length = 0; nextId = 1000; DROPLETS.clear(); DROPLETS.set('901', SEED()); Object.assign(armed, { lost: false, failNext: false, rateLimit: null, createNoId: false })
    KEYS.length = 0; TAGS.clear(); RESERVED.clear(); BACKUPS.clear(); TAKEN.clear(); ACTIONS.clear(); unsettled.length = 0
    nextBackupId = 7000; nextActionId = 1; missingScope = null; holding = false
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    async fetch(req) {
      const url = new URL(req.url), path = url.pathname
      if (path === '/_sink/seen')  return json({ requests: seen, created, droplets: [...DROPLETS.values()] })
      if (path === '/_sink/reset') { reset(); return json({ ok: true }) }
      if (path === '/_sink/arm')   { const { scope, holdBackups, ...rest } = await req.json() as Record<string, unknown>; if (scope !== undefined) missingScope = scope as string | null; if (holdBackups !== undefined) holding = Boolean(holdBackups); Object.assign(armed, rest); return json({ ok: true }) }
      if (path === '/_sink/settle') { settleBackups(); return json({ ok: true }) }
      /** Bring a droplet up, as the vendor would a minute later. */
      if (path === '/_sink/boot' && req.method === 'POST') { const { id, ip } = await req.json() as { id: string; ip?: string }; return json({ ok: boot(id, ip) }) }

      const entry = { method: req.method, path, status: 0 }; seen.push(entry)
      const record = async (r: Response) => { if (armed.lost) { armed.lost = false; await new Promise<void>(res => hanging.push(res)) } entry.status = r.status; return r }
      const auth = req.headers.get('authorization') ?? ''
      if (auth !== `Bearer ${TOKEN}`) {
        // Named, so a credential mistake is legible here rather than only as the vendor's opaque 401.
        console.error(`[do-sink] refused ${req.method} ${path} — authorization: ${JSON.stringify(auth)}`)
        return record(json({ id: 'unauthorized', message: 'Unable to authenticate you.' }, 401))
      }
      if (armed.rateLimit) { const { retryAfter } = armed.rateLimit; armed.rateLimit = null; return record(json({ id: 'too_many_requests', message: 'API Rate limit exceeded.' }, 429, { 'retry-after': String(retryAfter), 'ratelimit-reset': String(Math.floor(Date.now() / 1000) + retryAfter) })) }
      if (armed.failNext) { armed.failNext = false; return record(json({ id: 'server_error', message: 'Server was unable to give you a response.' }, 500)) }

      if (path === '/v2/account') return record(json({ account: { uuid: 'acct-dev', email: 'dev@localhost', status: 'active' } }))
      if (path === '/v2/account/keys') {
        if (req.method !== 'POST') return record(json({ ssh_keys: KEYS }))
        const body = await req.json().catch(() => null) as Record<string, unknown> | null
        if (!body?.public_key) return record(json({ id: 'unprocessable_entity', message: 'public_key is required' }, 422))
        const id = nextId++, key = { id, name: body.name, public_key: body.public_key, fingerprint: `sink:fp:${id}` }
        KEYS.push(key)
        return record(json({ ssh_key: key }, 201))
      }
      if (path === '/v2/tags' && req.method === 'POST') {
        const { name } = await req.json().catch(() => ({})) as { name?: string }
        if (!name) return record(json({ id: 'unprocessable_entity', message: 'name is required' }, 422))
        if (TAGS.has(name)) return record(json({ id: 'unprocessable_entity', message: 'tag already exists' }, 422))
        TAGS.add(name)
        return record(json({ tag: { name } }, 201))
      }
      const tagged = path.match(/^\/v2\/tags\/([^/]+)\/resources$/)
      if (tagged && req.method === 'POST') {
        // DO answers a tag it has never seen with a 404, which is why a caller makes it first.
        const name = decodeURIComponent(tagged[1])
        if (!TAGS.has(name)) return record(NOT_FOUND())
        const { resources } = await req.json().catch(() => ({})) as { resources?: { resource_id: string }[] }
        for (const r of resources ?? []) { const d = DROPLETS.get(String(r.resource_id)); if (d && !(d.tags as string[]).includes(name)) (d.tags as string[]).push(name) }
        return record(new Response(null, { status: 204 }))
      }
      if (path === '/v2/reserved_ips') {
        if (req.method !== 'POST') return record(json({ reserved_ips: [...RESERVED.values()] }))
        const body = await req.json().catch(() => null) as Record<string, unknown> | null
        const region = REGIONS.find(r => r.slug === body?.region)
        if (!region) return record(json({ id: 'unprocessable_entity', message: `unknown region ${body?.region}` }, 422))
        const ip = `192.0.2.${(nextId++) % 250}`, row = { ip, region: { slug: region.slug, name: region.name }, droplet: null, locked: false }
        RESERVED.set(ip, row)
        return record(json({ reserved_ip: row }, 202))
      }
      const reservedAction = path.match(/^\/v2\/reserved_ips\/([^/]+)\/actions$/)
      if (reservedAction && req.method === 'POST') {
        const row = RESERVED.get(decodeURIComponent(reservedAction[1]))
        if (!row) return record(NOT_FOUND())
        const body = await req.json().catch(() => null) as Record<string, unknown> | null
        if (body?.type !== 'assign') return record(json({ id: 'unprocessable_entity', message: `action ${body?.type} is not in this sink` }, 422))
        const target = DROPLETS.get(String(body.droplet_id))
        if (!target) return record(json({ id: 'unprocessable_entity', message: 'droplet not found' }, 422))
        // An address is regional: DO refuses one assigned across regions.
        if ((target.region as Record<string, unknown>).slug !== (row.region as Record<string, unknown>).slug)
          return record(json({ id: 'unprocessable_entity', message: 'reserved IP and droplet are in different regions' }, 422))
        row.droplet = { id: target.id, name: target.name }
        return record(json({ action: { id: 4, type: 'assign_ip', status: 'in-progress' } }, 201))
      }
      const reserved = path.match(/^\/v2\/reserved_ips\/([^/]+)$/)
      if (reserved) {
        const ip = decodeURIComponent(reserved[1]), row = RESERVED.get(ip)
        if (!row) return record(NOT_FOUND())
        if (req.method === 'DELETE') { RESERVED.delete(ip); return record(new Response(null, { status: 204 })) }
        return record(json({ reserved_ip: row }))
      }
      // Off is the flag and nothing else, which is what a real read answered.
      const backups = path.match(/^\/v2\/droplets\/([^/]+)\/backups(\/policy)?$/)
      if (backups && req.method === 'GET') {
        const row = DROPLETS.get(decodeURIComponent(backups[1]))
        if (!row) return record(NOT_FOUND())
        if (missingScope === (backups[2] ? 'droplet:read' : 'image:read')) return record(DENIED())
        const id = String(row.id), kept = BACKUPS.get(id)
        return record(backups[2]
          ? json({ policy: { droplet_id: row.id, backup_enabled: Boolean(kept), ...(kept && { backup_policy: kept }) } })
          : json({ backups: TAKEN.get(id) ?? [], links: {}, meta: { total: TAKEN.get(id)?.length ?? 0 } }))
      }
      const action = path.match(/^\/v2\/droplets\/([^/]+)\/actions$/)
      if (action) {
        const row = DROPLETS.get(decodeURIComponent(action[1]))
        if (!row) return record(NOT_FOUND())
        const id = String(row.id)
        if (req.method === 'GET') {
          if (missingScope === 'actions:read') return record(DENIED())
          const listed = ACTIONS.get(id) ?? []
          return record(json({ actions: listed, links: {}, meta: { total: listed.length } }))
        }
        if (missingScope === 'droplet:update') return record(DENIED())
        const body = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>
        const type = String(body.type ?? ''), ask = (body.backup_policy ?? {}) as Record<string, unknown>
        // Stricter than DO is known to be: a caller sending the wrong one of the three backup actions fails here.
        const refuse = (message: string) => record(json({ id: 'unprocessable_entity', message }, 422))
        if (unsettled.some(h => String(h.action.resource_id) === id)) return refuse('Droplet already has a pending event.')
        let apply: () => void
        if (type === 'power_off') apply = () => { row.status = 'off' }
        else if (type === 'enable_backups') {
          if (BACKUPS.has(id)) return refuse('Droplet already has backups enabled.')
          apply = () => { keepPolicy(id, ask); TAKEN.set(id, [{ id: nextBackupId++, name: `${row.name} backup`, type: 'backup', created_at: new Date().toISOString(), size_gigabytes: 2.4 }, ...(TAKEN.get(id) ?? [])]) }
        } else if (type === 'change_backup_policy') {
          if (!BACKUPS.has(id)) return refuse('Droplet does not have backups enabled.')
          apply = () => keepPolicy(id, ask)
        } else if (type === 'disable_backups') apply = () => { BACKUPS.delete(id); TAKEN.delete(id) }
        else return refuse(`action ${type} is not in this sink`)
        const made = { id: nextActionId++, type, status: 'in-progress', resource_id: row.id, resource_type: 'droplet' }
        ACTIONS.set(id, [made, ...(ACTIONS.get(id) ?? [])])
        if (holding && type !== 'power_off') unsettled.push({ action: made, apply })
        else { apply(); made.status = 'completed' }
        return record(json({ action: { ...made } }, 201))
      }
      if (path === '/v2/regions') return record(json({ regions: REGIONS }))
      if (path === '/v2/sizes')   return record(json({ sizes: SIZES }))
      if (path === '/v2/images')  return record(json({ images: IMAGES }))
      if (path === '/v2/droplets') {
        if (req.method === 'POST') {
          const spec = await req.json().catch(() => null) as Record<string, unknown> | null
          if (!spec) return record(json({ id: 'unprocessable_entity', message: 'no body' }, 422))
          const size = SIZES.find(s => s.slug === spec.size), region = REGIONS.find(r => r.slug === spec.region)
          if (!size)   return record(json({ id: 'unprocessable_entity', message: `unknown size ${spec.size}` }, 422))
          if (!region) return record(json({ id: 'unprocessable_entity', message: `unknown region ${spec.region}` }, 422))
          if (!region.available || !size.regions.includes(region.slug)) return record(json({ id: 'unprocessable_entity', message: `size ${size.slug} is not offered in ${region.slug}` }, 422))
          const id = String(nextId++)
          // Created with status `new` and no address: a real create returns before the machine is up.
          DROPLETS.set(id, { id: Number(id), name: spec.name, status: 'new', tags: Array.isArray(spec.tags) ? [...spec.tags] : [], created_at: new Date().toISOString(), region: { slug: region.slug }, networks: { v4: [] } })
          created.push(spec)
          // Kept from the start, with none taken until the first window passes.
          if (spec.backups === true) keepPolicy(id, (spec.backup_policy ?? { plan: 'daily' }) as Record<string, unknown>)
          if (BOOT_MS > 0) setTimeout(() => boot(id, `203.0.113.${100 + (Number(id) % 100)}`), BOOT_MS)
          if (armed.createNoId) { armed.createNoId = false; return record(json({ droplet: null, links: {} }, 202)) }
          return record(json({ droplet: DROPLETS.get(id) }, 202))
        }
        const tag = url.searchParams.get('tag_name'), all = [...DROPLETS.values()]
        return record(json({ droplets: tag ? all.filter(d => (d.tags as string[]).includes(tag)) : all }))
      }
      const one = path.match(/^\/v2\/droplets\/([^/]+)$/)
      if (one) {
        const id = decodeURIComponent(one[1]), row = DROPLETS.get(id)
        if (req.method === 'DELETE') {
          if (!row) return record(json({ id: 'not_found', message: 'not found' }, 404))
          DROPLETS.delete(id)
          for (const r of RESERVED.values()) if ((r.droplet as Record<string, unknown> | null)?.id === row.id) r.droplet = null
          return record(new Response(null, { status: 204 }))
        }
        return record(row ? json({ droplet: row }) : json({ id: 'not_found', message: 'The resource you requested could not be found.' }, 404))
      }
      return record(json({ id: 'not_found', message: `no route for ${path}` }, 404))
    },
  })
  return { port: server.port, url: `http://127.0.0.1:${server.port}`, created, boot, reset, settleBackups,
    refuseScope(scope: string | null) { missingScope = scope }, holdBackups(on = true) { holding = on }, stop() { for (const r of hanging) r(); server.stop(true) } }
}
if (import.meta.main) {
  const env = process.env
  console.log(`[do-sink] ${startDoSink({ port: Number(env.DO_SINK_PORT ?? 0), token: env.DO_SINK_TOKEN, bootMs: Number(env.DO_SINK_BOOT_MS ?? 0) }).url}`)
}
