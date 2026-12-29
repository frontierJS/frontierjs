// a multipart file part named `key[N]` sizes a list by the number
// the caller typed (bridge.toContext), before auth and the gate are asked.
// The app runs in a CHILD process, killed at the end of every test, so the
// memory it eats is given back. N never goes above 20,000,000.
import { test, expect, afterEach } from 'bun:test'
import { TREE, http, sleep } from './request-path-kit.ts'

const N     = 20_000_000
const LIMIT = 2_000     // ms an innocent request (or the refusal) may take

const CHILD = `
  const { J, mkApp } = await import(process.env.KIT)
  setTimeout(() => process.exit(0), 40_000)          // never outlives the test by long
  const { db, port } = await mkApp({
    schema: 'model Item { id Int @id @default(autoincrement())  name String @default("x")  @@gate(0.4.4.4) }',
    services: [
      J.createService({ name: 'items', model: 'Item' }),
      J.createService({ name: 'uploads', schema: false, async create(ctx) {
        return { seen: Object.entries(ctx.data).map(([k, v]) =>
          [k, Array.isArray(v) ? v.map(f => f instanceof File ? f.name : f) : typeof v]) }
      } }),
    ],
  })
  await db.asSystem().item.create({ data: { name: 'innocent' } })
  console.log('PORT ' + port)
`

let child: any = null
afterEach(async () => { child?.kill(9); await child?.exited; child = null })

async function boot(): Promise<number> {
  child = Bun.spawn(['bun', '-e', CHILD], { env: { ...process.env, TREE, KIT: Bun.resolveSync('./request-path-kit.ts', import.meta.dir) }, stdout: 'pipe', stderr: 'inherit' })
  let out = ''
  for await (const chunk of child.stdout) {
    out += new TextDecoder().decode(chunk)
    const m = /PORT (\d+)/.exec(out)
    if (m) return Number(m[1])
  }
  throw new Error('child did not start: ' + out)
}

// One small multipart body, written by hand so the bytes are exactly these.
const part = (...names: string[]) => ({
  headers: { 'content-type': 'multipart/form-data; boundary=B' },
  raw: names.map(n => `--B\r\nContent-Disposition: form-data; name="${n}"; filename="a"\r\n\r\nA\r\n`).join('') + '--B--\r\n',
})
/** The answer's status and how long it took, or 'no answer' once `ms` is up. */
async function within(ms: number, p: Promise<any>) {
  const from = performance.now()
  const r = await Promise.race([p.catch(e => ({ status: 'failed: ' + e })), sleep(ms).then(() => null)])
  return { status: r ? r.status : `no answer in ${ms} ms`, json: r?.json, ms: Math.round(performance.now() - from) }
}

async function controls(port: number) {
  // The innocent request answers, twice, well inside the limit.
  for (let i = 0; i < 2; i++) expect((await within(LIMIT, http(port, 'GET', '/items'))).status).toBe(200)
  // A caller with no token may not create: the same upload with a small index is a 401, quickly.
  expect((await within(LIMIT, http(port, 'POST', '/items', part('files[1]')))).status).toBe(401)
  // The ordinary list upload works for a caller who may make it, and keeps its order.
  const ok = await within(LIMIT, http(port, 'POST', '/uploads', { token: 'u5', ...part('files[0]', 'files[1]') }))
  expect(ok.status).toBe(201)
  expect(ok.json.seen).toEqual([['files', ['a', 'a']]])
}

test('form a: another caller is still answered while one small anonymous upload names x[20000000]', async () => {
  const port = await boot()
  await controls(port)
  const attack = part(`x[${N}]`)
  expect(attack.raw.length).toBeLessThan(100)
  const sent = http(port, 'POST', '/items', attack).catch(() => null)
  await sleep(100)
  const innocent = await within(LIMIT, http(port, 'GET', '/items'))
  console.log('form a: innocent GET ->', innocent.status, innocent.ms + ' ms')
  child.kill(9); await sent
  expect(innocent.status).toBe(200)
}, 30_000)

test('form b: an anonymous upload naming files[20000000] is itself refused promptly', async () => {
  const port = await boot()
  await controls(port)
  const refused = await within(LIMIT, http(port, 'POST', '/items', part(`files[${N}]`)))
  console.log('form b: the upload itself ->', refused.status, refused.ms + ' ms')
  child.kill(9)
  expect([400, 401, 413, 422]).toContain(refused.status as any)
}, 30_000)
