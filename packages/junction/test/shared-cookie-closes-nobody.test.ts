import { test, expect, afterEach } from 'bun:test'
import { J, http, ws, sleep, sessionFor } from './request-path-kit.ts'

const probe = J.createService({
  name: 'probe', methods: ['find'],
  async find() { return [{ ok: true }] },
})
let running: any
afterEach(async () => { await running?.stop().catch(() => {}); running = null })

/** Raw routes go on before start, so the app is built here rather than by the kit's mkApp. */
async function start(): Promise<number> {
  const app: any = running = J.createApp({
    logLevel: 'silent', config: { port: 0 },
    auth: { verifySession: async (t: string) => { const u = sessionFor(t); if (!u) throw new Error('bad token'); return u } },
  })
  app.configure(J.channels(() => {}))
  app.services.register(probe)
  // A display preference: the same few values are held by every visitor, and page script reads it.
  app.post('/theme', (ctx: any) => { ctx.setCookie('theme', ctx.body.theme); return ctx.json({ ok: true }) })
  // A credential, unique to its holder.
  app.post('/redeem', (ctx: any) => { ctx.setCookie('portal', 'fresh', { httpOnly: true }); return ctx.json({ ok: true }) })
  await app.start()
  return app.http.port
}

/** Polls for up to `ms` for the socket to close. */
async function closes(s: any, ms = 2000) {
  for (const end = Date.now() + ms; Date.now() < end && !s.closed;) await sleep(10)
  return s.closed
}

test("form a: changing my theme cookie leaves other people's sockets open", async () => {
  const port = await start()
  const upgrade = (token: string, cookie: string) => ws(port, token, '/ws', { cookie })

  // Controls. u6 is connected and answered.
  const u6 = await upgrade('u6', 'theme=dark')
  expect(u6.closed).toBeNull()
  expect((await u6.call('probe', 'find')).type).toBe('service_result')
  // The mechanism's own job still happens: the holder of a changed credential
  // cookie is closed, and the holder of another value is not.
  const mine = await upgrade('u5', 'portal=old-5'), theirs = await upgrade('u6', 'portal=old-6')
  const r = await http(port, 'POST', '/redeem', { token: 'u5', body: {}, headers: { cookie: 'portal=old-5' } })
  expect(r.status).toBe(200)
  expect((await closes(mine))?.reason).toBe('credential changed')
  expect(await closes(theirs, 200)).toBeNull()

  // u5, somebody else, switches their own theme from dark to light.
  const a = await http(port, 'POST', '/theme', { token: 'u5', body: { theme: 'light' }, headers: { cookie: 'theme=dark' } })
  expect(a.status).toBe(200)
  expect(a.headers.get('set-cookie')).toContain('theme=light')
  const byU5 = await closes(u6)

  // So does a caller with no credential at all, against a fresh u7 socket.
  const u7 = await upgrade('u7', 'theme=dark')
  expect(u7.closed).toBeNull()
  const b = await http(port, 'POST', '/theme', { body: { theme: 'light' }, headers: { cookie: 'theme=dark' } })
  expect(b.status).toBe(200)
  const byAnonymous = await closes(u7)

  expect({ u6ClosedByU5: byU5, u7ClosedByAnonymous: byAnonymous }).toEqual({ u6ClosedByU5: null, u7ClosedByAnonymous: null })
  expect((await u6.call('probe', 'find')).type).toBe('service_result')
}, 20000)
