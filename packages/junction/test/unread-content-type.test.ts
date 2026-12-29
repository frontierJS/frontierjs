import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Note {
    id     Int    @id @default(autoincrement())
    title  String @default("untitled")
    @@gate(4.4.4.4)
  }`
const boot = () => mkApp({ schema: SCHEMA, services: [J.createService({ name: 'notes', model: 'Note' })] })
const send = (port: number, method: string, path: string, type: string, raw: string) =>
  http(port, method, path, { token: 'u5', headers: { 'content-type': type }, raw })
const rows = async (db: any) => (await db.asSystem().note.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.title)

test('form a: a write whose content type is not read is refused, or read; never run as an empty write', async () => {
  const { db, port } = await boot()
  // Controls: the same bytes as JSON are written, and a text type that is not read is refused.
  expect((await send(port, 'POST', '/notes', 'application/json', '{"title":"first"}')).status).toBe(201)
  expect((await send(port, 'PATCH', '/notes/1', 'application/json', '{"title":"second"}')).status).toBe(200)
  expect((await send(port, 'POST', '/notes', 'text/plain', '{"title":"X"}')).status).toBe(400)
  expect((await send(port, 'PATCH', '/notes/1', 'text/plain', '{"title":"X"}')).status).toBe(400)
  expect(await rows(db)).toEqual(['second'])

  const wrong: string[] = []
  for (const type of ['application/merge-patch+json', 'application/vnd.api+json', 'application/octet-stream']) {
    const patch = await send(port, 'PATCH', '/notes/1', type, '{"title":"X"}')
    // A success that does not carry the value sent is the bug.
    if (patch.status < 400 && patch.json?.title !== 'X') wrong.push(`PATCH ${type}: ${patch.status} title=${patch.json?.title}`)
    const post = await send(port, 'POST', '/notes', type, '{"title":"X"}')
    if (post.status < 400 && post.json?.title !== 'X') wrong.push(`POST ${type}: ${post.status} title=${post.json?.title}`)
  }
  expect(wrong).toEqual([])
  expect(await rows(db)).not.toContain('untitled')
}, 15000)

test('form b: a parameter after the multipart boundary is not part of the boundary', async () => {
  const { port } = await boot()
  const body = '--abc\r\nContent-Disposition: form-data; name="title"\r\n\r\nX\r\n--abc--\r\n'
  const got: Record<string, string> = {}
  for (const type of [
    'multipart/form-data; boundary=abc',                    // controls
    'multipart/form-data; boundary="abc"',
    'multipart/form-data; charset=utf-8; boundary=abc',
    'multipart/form-data; boundary=abc; charset=utf-8',     // the bug
    'multipart/form-data; boundary="abc"; charset=utf-8',
  ]) {
    const r = await send(port, 'POST', '/notes', type, body)
    got[type] = `${r.status} ${r.json?.title}`
  }
  expect(got).toEqual(Object.fromEntries(Object.keys(got).map(k => [k, '201 X'])))
}, 15000)
