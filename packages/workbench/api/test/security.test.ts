/**
 * security.test.ts -- the Security screen's one list, over stub Basecamps in a
 * temp `basecamps.json`: the computer's own index and boxes are never read.
 * The stubs answer the three calls fli's `readPostures` and the hub fleet make.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join }   from 'node:path'
import { writeBasecamp } from '@frontierjs/cli/core/basecamps.js'

import { keyOf, readSecurity, summarize, type Machine, type Security } from '../src/domain/security/security.ts'

const home  = mkdtempSync(join(tmpdir(), 'wb-security-'))
const KEY   = 'bc_admin_secret_key'
const AT    = '2026-12-28T20:00:00.000Z'
const SHARED = 'aaaaaaaaaaaa'

const docker  = { id: 'patch.component-advisories', severity: 'medium', ok: false, message: 'Docker 29.9.3 has GHSA-x', fix: 'Run Patch and reboot' }
const backup  = { id: 'hub.backup-recent', severity: 'high', ok: false, message: 'Last backup finished 44 days ago' }
const sshKey  = { id: 'ssh.unknown-key', severity: 'high', ok: 'unknown', message: 'No SSH key is named' }
const escrow  = (key: string) => ({ id: 'hub.key-escrowed', severity: 'high', ok: true, message: `A copy of ENCRYPTION_KEY ${key} was attested off this box on 2026-12-01` })

const servers: Array<ReturnType<typeof Bun.serve>> = []

type Stub = { host?: object[], fleet?: object[], hub?: object[], refuseHub?: boolean, hang?: boolean, broken?: boolean }

function stub(s: Stub): string {
  const server = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(req) {
      const path = new URL(req.url).pathname, method = req.headers.get('x-service-method')
      if (req.headers.get('authorization') !== `Bearer ${KEY}`) return Response.json({ message: 'no key' }, { status: 401 })
      if (s.hang)   return new Promise<Response>(() => {})
      if (s.broken) return Response.json({ message: 'boom' }, { status: 500 })
      if (path === '/serverPostures' && method === 'fleet') return Response.json({ servers: s.fleet ?? [], dependencies: { vulnerable: 0 } })
      if (path === '/hub' && s.refuseHub) return Response.json({ message: 'system admins only' }, { status: 403 })
      if (path === '/hub' && method === 'hostPosture')
        return Response.json({ enrolled: true, serverId: 'host', serverName: 'box', reported: true, stale: false, at: AT, controls: s.host ?? [], readings: null })
      if (path === '/hub' && method === 'fleet') return Response.json({ total: 0, limit: 500, offset: 0, data: s.hub ?? [] })
      return Response.json({ message: 'not stubbed' }, { status: 404 })
    },
  })
  servers.push(server)
  return `http://127.0.0.1:${server.port}`
}

const fleetRow = (serverId: string, serverName: string, extra: object = {}) =>
  ({ serverId, serverName, reported: true, stale: false, at: AT, controls: [], ...extra })

let view: Security
let raw:  string

beforeAll(async () => {
  const one = stub({
    host:  [docker, backup, sshKey, escrow(SHARED)],
    fleet: [fleetRow('host', 'box'), fleetRow('app', 'app-a', { controls: [docker] })],
    hub:   [
      { id: 'app',   name: 'app-a', workspace: 'Main',   posture: { reported: true, stale: false, at: AT, failing: 1, unknown: 0 } },
      { id: 'other', name: 'app-z', workspace: 'Client', posture: { reported: true, stale: true,  at: AT, failing: 0, unknown: 4 } },
    ],
  })
  const file = (name: string, entry: object) => writeBasecamp(name, entry as never, { home })
  file('one',       { url: one })
  file('one-again', { url: one, apiKey: KEY })
  file('two',     { url: stub({ host: [docker, escrow(SHARED)] }), apiKey: KEY })
  file('scoped',  { url: stub({ refuseHub: true, fleet: [fleetRow('quiet', 'quiet', { reported: false, at: null })] }), apiKey: KEY })
  file('broken',  { url: stub({ broken: true }), apiKey: KEY })
  file('hung',    { url: stub({ hang: true }), apiKey: KEY })
  file('dev',     { url: stub({ host: [docker, escrow(SHARED)] }), apiKey: KEY })
  file('keyless', { url: 'http://127.0.0.1:1' })
  view = await readSecurity({ home, timeout: 700 })
  raw  = JSON.stringify(view)
})

afterAll(() => {
  for (const s of servers) s.stop(true)
  rmSync(home, { recursive: true, force: true })
})

describe('the security list over every Basecamp', () => {
  test('one flaw on three machines is one finding, naming each', () => {
    const f = view.findings.find(f => f.id === docker.id)!
    expect(f.places.map(p => `${p.basecamp}/${p.machine}`).sort()).toEqual(['one-again/app-a', 'one-again/box', 'two/box'])
  })

  test('high comes before medium, however many places the medium one has', () => {
    expect(view.findings.map(f => f.severity)).toEqual(['high', 'high', 'medium'])
  })

  test('two Basecamps on one ENCRYPTION_KEY are a finding no Basecamp makes itself', () => {
    const f = view.findings.find(f => f.id === 'fleet.shared-key')!
    expect(f.places.map(p => p.basecamp).sort()).toEqual(['one-again', 'two'])
    expect(view.keys).toEqual({ compared: 2, of: 6 })
  })

  test('two entries for one address are read once, through the one with a key', () => {
    expect(view.machines.filter(m => m.name === 'box').map(m => m.basecamp).sort()).toEqual(['one-again', 'two'])
    expect(view.unread.map(u => u.name)).not.toContain('one')
  })

  test('a Basecamp that failed, hung or has no key is unread, and the others still answer', () => {
    expect(view.unread.map(u => u.name).sort()).toEqual(['broken', 'hung', 'keyless'])
    expect(view.unread.find(u => u.name === 'hung')!.why).toContain('no answer in')
  })

  test('the local dev Basecamp is not asked, and the answer says so', () => {
    expect(raw).not.toContain('"dev"')
    expect(view.devLeftOut).toBe(true)
    expect(summarize([], AT).devLeftOut).toBe(false)
  })

  test('a machine that never reported or went stale is never passing', () => {
    expect(view.machines.find(m => m.name === 'quiet')!.state).toBe('unreported')
    expect(view.machines.find(m => m.name === 'app-z')).toMatchObject({ state: 'stale', workspace: 'Client' })
  })

  test('a check nobody could answer is unknown, not a failure', () => {
    expect(view.unknown.map(f => f.id)).toEqual(['ssh.unknown-key'])
    expect(view.findings.map(f => f.id)).not.toContain('ssh.unknown-key')
  })

  test('no API key is in the answer', () => expect(raw).not.toContain(KEY))
})

describe('the key a Basecamp says it holds', () => {
  const says = (message: string) => keyOf([{ controls: [{ id: 'hub.key-escrowed', ok: false, message }] } as unknown as Machine])

  test('is read from each wording Basecamp uses', () => {
    expect(says('No copy of ENCRYPTION_KEY 6b6520fafe6f is attested off this box')).toBe('6b6520fafe6f')
    expect(says('The attested copy is of key 031d27fc499e, not the key in use 6b6520fafe6f — the key changed')).toBe('6b6520fafe6f')
  })

  test('is null, not a match, when none is named', () => {
    expect(says('ENCRYPTION_KEY is the development placeholder — a copy of it protects nothing')).toBeNull()
    expect(summarize([], AT).keys).toEqual({ compared: 0, of: 0 })
  })
})
