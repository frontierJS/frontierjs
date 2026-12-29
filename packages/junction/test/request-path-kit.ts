import { join } from 'node:path'
// The kit behind the request-path tests: a real app on
// a real port over an in-memory Litestone db.

export const TREE = join(import.meta.dir, '../..')
export const J  = await import(join(TREE, 'junction/index.ts'))
export const LS = await import(join(TREE, 'litestone/src/index.js'))
export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

const running: any[] = []
export const stopAll = async () => { for (const a of running.splice(0)) await a.stop().catch(() => {}) }

/** Bearer 'u5' => user id '5'; 'admin' => id '1', isAdmin; 'x:{json}' => that JSON merged onto a session. */
export function sessionFor(token: string): any {
  const base = { userType: 'user', authMethod: 'session', verifiedAt: 'x', activatedAt: 'x', role: 'member' }
  if (token === 'admin') return { ...base, id: '1', isAdmin: true }
  if (token.startsWith('x:')) return { ...base, ...JSON.parse(Buffer.from(token.slice(2), 'base64url').toString()) }
  const m = /^u(\d+)$/.exec(token)
  return m ? { ...base, id: m[1] } : null
}
export const tokenOf = (o: object) => 'x:' + Buffer.from(JSON.stringify(o)).toString('base64url')

/** Real app, in-memory Litestone db, real port on 127.0.0.1.
 *  services: createService() definitions. join: (app, conn) => void puts each new socket in its channels. */
export async function mkApp(o: {
  schema?: string; services?: any[]; join?: (app: any, conn: any, session?: any) => void
  channels?: any | false; getLevel?: (u: any, model?: string) => number; app?: any; config?: any; client?: any
} = {}) {
  const db: any = o.schema ? await LS.createClient({
    db: ':memory:', schema: o.schema,
    ...(o.getLevel ? { plugins: [new LS.GatePlugin({ getLevel: o.getLevel })] } : {}), ...o.client,
  }) : undefined
  const app: any = J.createApp({
    ...(db ? { db } : {}), logLevel: 'silent', config: { port: 0, ...o.config },
    auth: { verifySession: async (t: string) => { const u = sessionFor(t); if (!u) throw new Error('bad token'); return u } },
    ...o.app,
  })
  if (o.channels !== false) app.configure(J.channels((a: any) => {
    a.channels.on('connection', (s: any, conn: any) => { o.join?.(a, conn, s) })
  }, o.channels ?? {}))
  for (const s of o.services ?? []) app.services.register(s)
  await app.start()
  running.push(app)
  return { app, db, port: app.http.port as number }
}

/** Raw HTTP. query is a RAW query string ('$limit=5'). */
export async function http(port: number, method: string, path: string, o: { token?: string; body?: any; headers?: any; raw?: any } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
      ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...o.headers,
    },
    body: o.raw ?? (o.body !== undefined ? JSON.stringify(o.body) : undefined),
  })
  const text = await r.text()
  let json: any; try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text, headers: r.headers }
}

/** Raw WebSocket. call() sends a service_call and waits for its answer; events holds broadcast frames. */
export async function ws(port: number, token?: string, path = '/ws', headers?: any) {
  const sock = new WebSocket(`ws://127.0.0.1:${port}${path}`, { protocols: token ? ['fjs', `fjs.bearer.${token}`] : ['fjs'], headers } as any)
  const frames: any[] = [], events: any[] = []
  let closed: any = null, n = 0
  sock.onmessage = (e: any) => {
    let f: any; try { f = JSON.parse(String(e.data)) } catch { return }
    frames.push(f)
    if (f.type === 'event' && !String(f.event ?? '').startsWith('presence:')) events.push(f)
  }
  sock.onclose = (e: any) => { closed = { code: e.code, reason: e.reason } }
  for (let i = 0; i < 400 && !closed && !frames.some(f => f.type === 'connected'); i++) await sleep(5)
  return {
    sock, frames, events, get closed() { return closed },
    /** meta: { id, query: { '$limit': 5, status: 'x' }, headers, base, ... } */
    async call(service: string, method: string, data: any = null, meta: any = {}, waitMs = 3000): Promise<any> {
      const id = `k${++n}`
      sock.send(JSON.stringify({ type: 'service_call', id, service, method, data, meta }))
      const end = Date.now() + waitMs
      while (Date.now() < end) {
        const f = frames.find(f => f.id === id && f.type !== 'service_frame')
        if (f) return f
        await sleep(3)
      }
      return { type: 'TIMEOUT', id }
    },
    send: (o: any) => sock.send(typeof o === 'string' ? o : JSON.stringify(o)),
    close: () => sock.close(),
  }
}
