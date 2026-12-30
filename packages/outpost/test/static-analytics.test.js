/*
 * static-analytics.test.js — static releases, the static origin, and traffic
 * counted off Caddy's access logs, all against temp directories.
 */

import { describe, test, expect, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createAnalytics, MAX_LINES } from '../src/analytics.js'
import { createStatic } from '../src/static.js'
import { createStaticServer } from '../src/serve.js'

// ─── helpers ──────────────────────────────────────────────────────────────

const made = []
const tmp  = () => {
  const dir = mkdtempSync(join(tmpdir(), 'outpost-static-'))
  made.push(dir)
  return dir
}
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }) })

const at   = (iso) => Date.parse(iso) / 1000
const line = (when) => JSON.stringify({ ts: typeof when === 'number' ? when : at(when), status: 200, request: { host: 'a.test', uri: '/' } }) + '\n'
const log  = (dir, name, body) => writeFileSync(join(dir, name), body)
const page = (body = 'hello', extra = []) => [{ path: 'index.html', content: body }, ...extra]

function box(dir = tmp()) {
  const statics = createStatic({ staticDir: dir })
  const server  = createStaticServer({ staticDir: dir }, { log: { error() {} } })
  const release = async (o) => {
    const out = await statics.publish(o)
    await statics.activate({ appId: o.appId, slug: o.slug, digest: out.digest })
    return out
  }
  const get = (host, path, init = {}) => server.handle(new Request(`http://${host}${path}`, { ...init, headers: { host, ...init.headers } }))
  return { dir, statics, release, get }
}

/** A live log holding one line, beside the files given. */
function reportOver(files, query = {}) {
  const dir = tmp()
  log(dir, 'fjs-a.access.log', line('2026-10-10T00:00:00Z'))
  for (const [name, body] of files) log(dir, name, body)
  return createAnalytics({ dir }).report({ routeId: 'fjs-a', ...query })
}

const STAMP = 'fjs-a.access-2026-10-09T00-00-00.000'
const older = line('2026-10-01T00:00:00Z')

// ─── traffic ──────────────────────────────────────────────────────────────

describe('rolled access logs', () => {
  test('a roll named with its reason or a collision number is read', async () => {
    for (const suffix of ['-size', '-time', '-size_1'])
      expect(await reportOver([[`${STAMP}${suffix}.log`, older]])).toMatchObject({ files: 2, lines: 2, kept_since: '2026-10-01T00:00:00.000Z' })
  })

  test('a roll named without a suffix is read', async () => {
    expect(await reportOver([[`${STAMP}.log`, older]])).toMatchObject({ files: 2, lines: 2 })
  })

  test('one complete .gz is counted once', async () => {
    expect(await reportOver([[`${STAMP}.log.gz`, gzipSync(older)]])).toMatchObject({ lines: 2 })
  })

  test('a .log beside its .log.gz is counted once', async () => {
    expect(await reportOver([[`${STAMP}.log`, older], [`${STAMP}.log.gz`, gzipSync(older)]])).toMatchObject({ lines: 2 })
  })

  test('a half-written .gz beside its .log does not fail the report', async () => {
    const gz = gzipSync(older)
    expect(await reportOver([[`${STAMP}.log`, older], [`${STAMP}.log.gz`, gz.subarray(0, gz.length >> 1)]])).toMatchObject({ lines: 2 })
  })

  // A dangling symlink is a file readdir lists and open cannot find. Run in a
  // child, since the failure is the whole process exiting.
  test('a roll that vanished before it was opened is skipped, gzipped or not', () => {
    for (const name of [`${STAMP}.log.gz`, `${STAMP}.log`]) {
      const dir = tmp()
      log(dir, 'fjs-a.access.log', line('2026-10-10T00:00:00Z'))
      symlinkSync(join(dir, 'gone'), join(dir, name))
      const src  = join(import.meta.dir, '../src/analytics.js')
      const code = `import { createAnalytics } from '${src}'
        const r = await createAnalytics({ dir: '${dir}' }).report({ routeId: 'fjs-a' })
        await Bun.sleep(50); console.log('lines', r.lines)`
      const child = Bun.spawnSync([process.execPath, '-e', code])
      expect({ exit: child.exitCode, out: child.stdout.toString().trim() }).toEqual({ exit: 0, out: 'lines 1' })
    }
  })

  test('lines newer than to do not spend the window\'s budget', async () => {
    const dir  = tmp()
    const base = at('2026-10-02T00:00:00Z')
    let body = ''
    for (let i = 0; i < 3; i++) body += line(`2026-10-01T00:00:0${i}Z`)
    for (let i = 0; i < MAX_LINES + 10; i++) body += line(base + i)
    log(dir, 'fjs-a.access.log', body)
    const report = await createAnalytics({ dir }).report({ routeId: 'fjs-a', from: '2026-10-01T00:00:00Z', to: '2026-10-01T12:00:00Z' })
    expect(report).toMatchObject({ lines: 3, truncated: false, oldest: '2026-10-01T00:00:00.000Z' })
  })
})

// ─── the static origin ────────────────────────────────────────────────────

describe('static origin', () => {
  test('a _headers value Headers refuses is skipped and the file served', async () => {
    const b = box()
    await b.release({ appId: 'app-1', files: page('hi', [{ path: '_headers', content: '/*\n  x-a: café — ok\n  x-b: ok\n' }]) })
    const first = await b.get('app-1.localhost', '/')
    expect([first.status, first.headers.get('x-a'), first.headers.get('x-b')]).toEqual([200, null, 'ok'])
    expect((await b.get('app-1.localhost', '/', { method: 'HEAD' })).status).toBe(200)
    expect((await b.get('app-1.localhost', '/', { headers: { 'if-none-match': first.headers.get('etag') } })).status).toBe(304)
  })

  test('a static dir reached through a symlink serves its files', async () => {
    const link = join(tmp(), 'static')
    symlinkSync(tmp(), link)
    const b = box(link)
    await b.release({ appId: 'app-1', slug: 'shop', files: page() })
    expect((await b.get('localhost', '/shop/')).status).toBe(200)
    expect((await b.get('app-1.localhost', '/')).status).toBe(200)
  })
})

// ─── releases and host links ──────────────────────────────────────────────

describe('static releases', () => {
  const many = Array.from({ length: 400 }, (_, i) => ({ path: `f${i}.txt`, content: String(i) }))

  test('a rollback activated while a publish is writing stays on disk', async () => {
    const b   = box()
    const old = await b.release({ appId: 'app-1', files: page('old') })
    await Bun.sleep(20)
    await b.release({ appId: 'app-1', files: page('now') })
    await Bun.sleep(20)
    const publishing = b.statics.publish({ appId: 'app-1', files: page('next', many), keep: 2 })
    while (!readdirSync(join(b.dir, 'apps', 'app-1')).some(n => n.includes('.partial'))) await Bun.sleep(1)
    await b.statics.activate({ appId: 'app-1', digest: old.digest })
    await publishing
    expect(await b.statics.currentDigest('app-1')).toBe(old.digest)
    expect(existsSync(join(b.dir, 'apps', 'app-1', 'current', 'index.html'))).toBe(true)
  })

  test('an activate racing the publish that prunes its release never dangles', async () => {
    const b   = box()
    const old = await b.release({ appId: 'app-1', files: page('old') })
    await Bun.sleep(20)
    await b.release({ appId: 'app-1', files: page('now') })
    const publishing = b.statics.publish({ appId: 'app-1', files: page('next'), keep: 2 })
    const results    = await Promise.allSettled([publishing, b.statics.activate({ appId: 'app-1', digest: old.digest })])
    expect(results[0].status).toBe('fulfilled')
    expect(existsSync(join(b.dir, 'apps', 'app-1', 'current', 'index.html'))).toBe(true)
  })

  test('a refused activate or retire changes nothing', async () => {
    const b = box()
    await b.release({ appId: 'app-1', files: page('one') })
    const before = await b.statics.currentDigest('app-1')
    const next   = await b.statics.publish({ appId: 'app-1', files: page('two') })
    for (const slug of ['My Shop', 'a'.repeat(64)]) {
      await expect(b.statics.activate({ appId: 'app-1', slug, digest: next.digest })).rejects.toThrow('slug')
      await expect(b.statics.retire({ appId: 'app-1', slug })).rejects.toThrow('slug')
    }
    expect(await b.statics.currentDigest('app-1')).toBe(before)
    expect((await b.get('app-1.localhost', '/')).status).toBe(200)
  })

  test('a slug that is another app\'s id is refused', async () => {
    const A = '11111111-1111-1111-1111-111111111111'
    const C = '33333333-3333-3333-3333-333333333333'
    const b = box()
    await b.release({ appId: A, files: page('AAA') })
    await b.release({ appId: 'app-c', files: page('CCC') })
    for (const slug of [A, C, 'app-c'])
      await expect(b.release({ appId: 'app-b', slug, files: page('BBB') })).rejects.toThrow('is an app id')
    expect(await (await b.get(`${A}.localhost`, '/')).text()).toBe('AAA')
    expect(await (await b.get('app-c.localhost', '/')).text()).toBe('CCC')
  })

  test('retiring one app leaves the slug another app has since taken', async () => {
    const b = box()
    await b.release({ appId: 'staging', slug: 'shop', files: page('s') })
    await b.release({ appId: 'prod', slug: 'shop', files: page('p') })
    await b.statics.retire({ appId: 'staging', slug: 'shop' })
    expect((await b.get('localhost', '/shop/')).status).toBe(200)
    expect((await b.get('staging.localhost', '/')).status).toBe(404)
  })

  test('retiring an app takes its own slug off the air', async () => {
    const b = box()
    await b.release({ appId: 'app-1', slug: 'shop', files: page() })
    await b.statics.retire({ appId: 'app-1', slug: 'shop' })
    expect((await b.get('localhost', '/shop/')).status).toBe(404)
  })
})

// ─── names a hostname cannot carry ─────────────────────────────────────────

describe('a static app is activated only under names a hostname label can carry', () => {
  const unfit = ['My_App', 'app.v2', 'Upper', '-lead', 'trail-']

  test('an id that no hostname reaches is refused by name', async () => {
    const b = box()
    for (const appId of unfit.filter(n => !n.startsWith('-')))
      await expect(b.release({ appId, files: page() })).rejects.toThrow(`app_id '${appId}' cannot be a hostname label`)
  })

  test('a slug that no hostname reaches is refused by name', async () => {
    const b = box()
    for (const slug of unfit.filter(n => !n.startsWith('-')))
      await expect(b.release({ appId: 'app-1', slug, files: page() })).rejects.toThrow(`slug '${slug}' cannot be a hostname label`)
  })

  test('a uuid and a hyphenated name are reached by hostname', async () => {
    const b = box()
    for (const appId of ['app-1', '0f8b2c1e-9a34-4d6e-8c11-2b7f5a9e0d42']) {
      await b.release({ appId, files: page() })
      expect((await b.get(`${appId}.localhost`, '/')).status).toBe(200)
    }
  })
})
