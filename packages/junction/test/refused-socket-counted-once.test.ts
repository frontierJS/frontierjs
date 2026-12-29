// A socket refused for a bad token must give back only its own slot.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, ws, sleep, stopAll } from './request-path-kit.ts'

const open: any[] = []
afterEach(async () => { for (const s of open.splice(0)) { try { s.close() } catch {} } await stopAll() })

const start = (limits: any) => mkApp({
  config: { http: { ...J.defaultConfig.http, drainTimeout: 250, ws: limits } },
})
/** Opens a socket; true when it got `connected`. */
async function good(port: number) {
  const s = await ws(port, 'u5'); open.push(s)
  return s.frames.some((f: any) => f.type === 'connected') && !s.closed
}
/** A bad token: upgraded, then closed 4001. At the cap it is a 503 instead, so no 4001. */
async function bad(port: number) {
  const s = await ws(port, 'bad')
  expect(s.closed).not.toBeNull()
  return s.closed!.code
}
const live = () => open.filter(s => !s.closed && s.sock.readyState === 1).length
const online = (app: any) => app.http.stats.performance.online
async function settle(app: any, want: number) {
  for (let i = 0; i < 100 && online(app) !== want; i++) await sleep(20)
  return online(app)
}

test('form a: maxConnections still binds after bad-token connects', async () => {
  // Control: with no bad token, the third socket is refused.
  const c = await start({ maxConnections: 2, maxConnectionsPerIp: 0 })
  expect([await good(c.port), await good(c.port), await good(c.port)]).toEqual([true, true, false])
  for (const s of open.splice(0)) s.close()

  const { app, port } = await start({ maxConnections: 2, maxConnectionsPerIp: 0 })
  expect(await good(port)).toBe(true)
  expect(await bad(port)).toBe(4001)
  await good(port)
  for (let i = 0; i < 5; i++) { await bad(port); await good(port) }
  expect({ live: live(), online: await settle(app, 2) }).toEqual({ live: 2, online: 2 })
}, 20000)

test('form b: maxConnectionsPerIp still binds after bad-token connects', async () => {
  const c = await start({ maxConnectionsPerIp: 3 })
  const ctl = []; for (let i = 0; i < 4; i++) ctl.push(await good(c.port))
  expect(ctl).toEqual([true, true, true, false])
  for (const s of open.splice(0)) s.close()

  const { app, port } = await start({ maxConnectionsPerIp: 3 })
  expect(await good(port)).toBe(true)
  for (let i = 0; i < 4; i++) expect(await bad(port)).toBe(4001)
  const afterBad = await settle(app, 1)
  for (let i = 0; i < 5; i++) await good(port)
  expect({ afterBad, live: live() }).toEqual({ afterBad: 1, live: 3 })
}, 20000)
