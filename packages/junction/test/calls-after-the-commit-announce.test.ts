// the commit scope is never closed, so a service call made after
// a transactional call has committed (from an afterCommit effect, a bus
// listener, a timer or an unawaited promise it started) queues its live update
// and its own afterCommit effects on a scope nobody drains again.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = ['Order', 'Line', 'Note'].map(m => `
  model ${m} {
    id    Int    @id @default(autoincrement())
    title String
    @@gate(1.4.4.5)
    @@allow(all, true)
  }`).join('\n')

type Follow = 'effect' | 'listener' | 'timer' | 'floating'

/** POST /orders does orders.create -> lines.create (nested). `follow` picks how
 *  notes.create is started: it always runs AFTER orders has committed. */
async function run(follow: Follow, transactional: boolean) {
  const seen: string[] = []            // in-process bus + notes' own afterCommit effect
  let app: any
  const note = () => app.service('notes').create({ title: 'n' })
  const booted = await mkApp({
    schema: SCHEMA,
    services: [
      J.createService({
        name: 'orders', model: 'Order', channel: 'all', transactional,
        hooks: { after: { create: [async () => {
          await app.service('lines').create({ title: 'l' })
          if (follow === 'timer') setTimeout(note, 100)
          if (follow === 'floating') void sleep(100).then(note)
        }] } },
      }),
      J.createService({
        name: 'lines', model: 'Line', channel: 'all',
        hooks: { after: { create: [(ctx: any) => {
          if (follow === 'effect') ctx.afterCommit(async () => { await note() })
        }] } },
      }),
      J.createService({
        name: 'notes', model: 'Note', channel: 'all',
        hooks: { after: { create: [(ctx: any) => { ctx.afterCommit(() => { seen.push('notes effect') }) }] } },
      }),
    ],
    join: (a, conn) => a.channel('all').join(conn),
  })
  app = booted.app
  app.events.on('notes:created', () => { seen.push('notes bus') })
  if (follow === 'listener') app.events.on('lines:created', () => { void note() })

  const sock = await ws(booted.port, 'u5')
  const r = await http(booted.port, 'POST', '/orders', { token: 'u5', body: { title: 'o' } })
  expect(r.status).toBe(201)
  // Everything wanted is there, or 2s have passed.
  const heard = () => sock.events.map((e: any) => e.event)
  for (let i = 0; i < 200 && !(seen.length >= 2 && heard().includes('notes created')); i++) await sleep(10)
  await sleep(150)                     // a duplicate would show here
  return {
    rows:  await booted.db.asSystem().note.count(),
    seen:  [...seen].sort(),
    wire:  heard().sort(),
  }
}

const WANT = {
  rows: 1,
  seen: ['notes bus', 'notes effect'],
  wire: ['lines created', 'notes created', 'orders created'],
}
const both = async (follow: Follow) => {
  // Control: the same app without transactional: announces and runs everything.
  expect(await run(follow, false)).toEqual(WANT)
  expect(await run(follow, true)).toEqual(WANT)
}

test('form a: a call made by an app.events listener the commit drain runs is announced, and its afterCommit runs', () => both('listener'), 15000)
test('form b: a call made by a drained afterCommit effect is announced, and its own afterCommit runs', () => both('effect'), 15000)
test('form c: a call made by a timer or unawaited promise a transactional call started is announced, and its afterCommit runs', async () => {
  await both('timer')
  await both('floating')
}, 20000)
