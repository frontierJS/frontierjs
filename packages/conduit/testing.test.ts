import { test, expect } from 'bun:test'
import { createSink, control, results, report } from './src/testing.ts'

type Seen = { path: string; status: number }

function start(prefix?: string) {
  const seen: Seen[] = []
  const applied: string[] = []
  let scope: unknown = null
  const sink = createSink({ lost: false, failNext: false, rateLimit: null as null | { retryAfter: number } }, {
    prefix,
    seen:  () => ({ requests: seen, applied }),
    reset: () => { seen.length = 0 },
    arm:   ({ scope: s, ...rest }) => { if (s !== undefined) scope = s; return rest },
  })
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const own = await sink.control(req)
      if (own) return own
      const entry = { path: new URL(req.url).pathname, status: 0 }; seen.push(entry)
      if (sink.armed.failNext) { sink.armed.failNext = false; return sink.answer(entry, new Response('no', { status: 500 })) }
      applied.push(entry.path)
      return sink.answer(entry, new Response('ok', { status: 201 }))
    },
  })
  const url = `http://127.0.0.1:${server.port}`
  return { url, sink, scope: () => scope, stop() { sink.release(); server.stop(true) } }
}

test('a sink answers its own control routes, and an armed case lasts until reset', async () => {
  const s = start()
  try {
    const c = control(s.url)
    expect(await c.arm({ failNext: true, scope: 'read' })).toEqual({ ok: true, armed: { lost: false, failNext: true, rateLimit: null } })
    expect(s.scope()).toBe('read')
    expect((await fetch(`${s.url}/a`)).status).toBe(500)
    expect((await fetch(`${s.url}/b`)).status).toBe(201)
    expect(await c.seen() as unknown).toEqual({ requests: [{ path: '/a', status: 500 }, { path: '/b', status: 201 }], applied: ['/b'] })

    await c.arm({ rateLimit: { retryAfter: 3 }, lost: true })
    await c.reset()
    expect(s.sink.armed).toEqual({ lost: false, failNext: false, rateLimit: null })
    expect(await c.seen() as unknown).toEqual({ requests: [], applied: ['/b'] })
  } finally { s.stop() }
})

test('lost applies the request, holds one answer, and release() lets it go', async () => {
  const s = start()
  try {
    await control(s.url).arm({ lost: true })
    const held = fetch(`${s.url}/write`)
    expect(await Promise.race([held.then(() => 'answered'), Bun.sleep(100).then(() => 'held')])).toBe('held')
    expect(await control(s.url).seen() as unknown).toEqual({ requests: [{ path: '/write', status: 0 }], applied: ['/write'] })
    expect((await fetch(`${s.url}/next`)).status).toBe(201)
    s.sink.release()
    expect((await held).status).toBe(201)
  } finally { s.stop() }
})

test('a prefix moves the control routes', async () => {
  const s = start('/maps/_sink')
  try {
    expect(await (await fetch(`${s.url}/maps/_sink/reset`, { method: 'POST' })).json()).toEqual({ ok: true })
    expect((await fetch(`${s.url}/_sink/reset`, { method: 'POST' })).status).toBe(201)
  } finally { s.stop() }
})

test('hold ends on its own time or on release()', async () => {
  const { hold, release } = createSink({}, { seen: () => null })
  await hold(5)
  const long = hold(60_000)
  release()
  await long
})

// Two copies of the drive helper let a fix reach some drives and miss the rest.
test('no connector carries its own control routes or drive helper', async () => {
  const conduits = `${import.meta.dir}/../conduits`
  const own: string[] = []
  for (const file of new Bun.Glob('{lib,conduit-*}/**/*.ts').scanSync(conduits)) {
    if (file.includes('node_modules')) continue
    const source = await Bun.file(`${conduits}/${file}`).text()
    if (/=== '[^']*\/_sink\/(arm|seen)'|hanging\.push|function (results|report)\(|const control = \(/.test(source)) own.push(file)
  }
  expect(own.sort()).toEqual([])
})

test('report fails on a wrong row, a missing row and an unexpected one', () => {
  const { got, t } = results()
  t('same', { b: 1, a: [2] })
  const log = console.log; console.log = () => {}
  try {
    expect(report(got, { same: { a: [2], b: 1 } })).toBe(0)
    expect(report(got, { same: { a: [2], b: 2 } })).toBe(1)
    expect(report(got, { same: { a: [2], b: 1 }, missing: 1 })).toBe(1)
    expect(report(got, {})).toBe(1)
  } finally { console.log = log }
  expect(() => t('same', 1)).toThrow('recorded twice')
})
