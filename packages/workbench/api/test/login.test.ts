// api/test/login.test.ts -- the door's login over a real port. Its token opens a
// shell on this machine, so what is proved is who is turned away: a page from
// elsewhere, a name repointed at loopback, and a guesser.

import { afterEach, describe, expect, test } from 'bun:test'
import { request } from 'node:http'
import { join } from 'node:path'
import { createTestEnv } from '@frontierjs/testing'
import type { App } from '@frontierjs/junction'

import { buildWorkbenchApp } from '../src/app.ts'
import { hostRefusal } from '../src/domain/local/local-page.ts'
import { LOGINS_PER_MINUTE } from '../src/login.ts'

const DB  = join(import.meta.dir, '..', '..', 'db')
const KEY = 'the-right-key'
let env: any, app: App
afterEach(async () => { await (app as any)?.stop(); await env?.close() })

async function boot () {
  env = await createTestEnv({ schema: join(DB, 'schema.lite'), migrations: join(DB, 'migrations'), encryptionKey: '0'.repeat(64) })
  // Started here, not by the env: an in-process app has no port, and a Host is only real on one.
  app = await buildWorkbenchApp({ db: env.db, key: KEY, port: 0, deliver: (async () => new Response('')) as unknown as typeof fetch })
  await app.start()
  const port = app.http.port as number
  // node:http, because fetch may drop or rewrite a Host it is handed.
  return (key: string, headers: Record<string, string> = {}) => new Promise<{ status: number, body: any }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path: '/door/login', method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json', ...headers } }, res => {
      let text = ''
      res.on('data', d => { text += d })
      res.on('end', () => done({ status: res.statusCode!, body: JSON.parse(text || 'null') }))
    })
    req.on('error', fail)
    req.end(JSON.stringify({ key }))
  })
}

describe('POST /door/login', () => {
  test('lets in the web page, the desktop shell and a program, and answers a wrong key 401', async () => {
    const login = await boot()
    for (const headers of [{}, { origin: 'http://localhost:5508' }, { host: 'localhost:5501', origin: 'http://127.0.0.1:5508' }, { origin: 'tauri://localhost' }, { origin: 'http://tauri.localhost' }]) {
      const res = await login(KEY, headers as Record<string, string>)
      expect([headers, res.status]).toEqual([headers, 200])
      expect(res.body.token).toBeString()
    }
    expect((await login('wrong-key')).status).toBe(401)
  })

  test('refuses the right key from a page elsewhere and through a repointed name, spending no tries', async () => {
    const login = await boot()
    for (let i = 0; i < LOGINS_PER_MINUTE; i++) {
      expect((await login(KEY, { origin: 'https://evil.example' })).status).toBe(403)
      expect((await login(KEY, { host: 'evil.example:5501', origin: 'http://evil.example:5501' })).status).toBe(403)
      // A page need not send an Origin the server can read; the name alone is refused.
      expect((await login(KEY, { host: 'evil.example:5501' })).status).toBe(403)
      expect((await login(KEY, { origin: 'null' })).status).toBe(403)
    }
    expect((await login(KEY)).status).toBe(200)
  })

  test('stops a guesser, the right key included, and never a session already open', async () => {
    const login = await boot()
    const { token } = (await login(KEY)).body
    for (let i = 1; i < LOGINS_PER_MINUTE; i++) expect((await login(`guess-${i}`)).status).toBe(401)
    const late = await login('one-more')
    expect(late.status).toBe(429)
    expect(JSON.stringify(late.body)).toContain('Wait a minute')
    expect((await login(KEY)).status).toBe(429)
    const me = await fetch(`http://127.0.0.1:${app.http.port}/door/me`, { headers: { accept: 'application/json', authorization: `Bearer ${token}` } })
    expect(me.status).toBe(200)
  })
})

// Junction's 256KB default refused a message carrying one pasted screenshot, and
// Bun's 1MB ceiling would close on two with no reason given.
test('the socket takes a message carrying five pasted images', async () => {
  const login = await boot()
  const { token } = (await login(KEY)).body
  const ws = new WebSocket(`ws://127.0.0.1:${app.http.port}/ws`, ['fjs', `fjs.bearer.${token}`])
  const answer = await new Promise<any>((done, fail) => {
    ws.onclose   = e => fail(new Error(`closed ${e.code} ${e.reason}`))
    ws.onmessage = e => {
      const f = JSON.parse(String(e.data))
      if (f.type === 'connected') {
        const images = Array.from({ length: 5 }, () => ({ type: 'image/png', data: 'A'.repeat(1_400_000) }))
        ws.send(JSON.stringify({ type: 'service_call', id: '1', service: 'workbench', method: 'send', recordId: 'no-such-pin', data: { prompt: 'x', images } }))
      }
      if (f.id === '1') done(f)
    }
  })
  ws.onclose = null
  ws.close()
  // No such pin, so it is refused by the service: the frame got that far.
  expect(answer.type).toBe('service_error')
  expect(answer.error.status ?? answer.error.code).toBe(404)
}, 15_000)

test('a Host is this machine by loopback name, by IP or by the name it was bound to', () => {
  for (const ok of ['localhost:5501', 'LOCALHOST', '127.0.0.1:5501', '[::1]:5501', '192.168.1.20:5501']) expect([ok, hostRefusal(ok, '127.0.0.1')]).toEqual([ok, null])
  expect(hostRefusal('desk.lan:5501', 'desk.lan')).toBeNull()
  for (const no of ['evil.example', 'localhost.evil.example', '127.0.0.1.evil.example:5501', 'desk.lan', '', undefined]) expect(hostRefusal(no, '127.0.0.1')).toBeString()
})
