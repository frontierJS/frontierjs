import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Order {
    id     Int    @id @default(autoincrement())
    status String @default("open")
    @@gate(0.4.4.5)
  }`

test('a frame naming its method or service with anything but a string is refused, and runs nothing', async () => {
  const ran: string[] = []
  const { port, db } = await mkApp({ schema: SCHEMA, services: [J.createService({
    name: 'orders', model: 'Order', // No `methods:`, whose list refuses a name that is not one of its strings.
       async pay() { ran.push('pay'); return { ok: true } },
    hooks: { before: { all: [(ctx: any) => { if (ctx.method === 'pay') throw new J.Forbidden('closed') }] } },
  } as any)] })
  await db.asSystem().order.create({ data: {} })
  const s = await ws(port)

  // Control: the hook holds for the plain spelling.
  expect((await s.call('orders', 'pay', {})).error.status).toBe(403)

  const seen: Record<string, unknown> = {}
  for (const method of [['pay'], ['create'], ['remove'], [['pay']], { a: 1 }, 7, null])
    seen[JSON.stringify(method)] = (await s.call('orders', method as any, {}, { id: '1' }, 500)).type
  seen.service = (await s.call(['orders'] as any, 'find', null, {}, 500)).type


  expect(ran).toEqual([])
  expect(await db.asSystem().order.count()).toBe(1)
  expect(Object.values(seen).every(t => t === 'protocol_error')).toBe(true)
  expect((await s.call('orders', 'find')).type).toBe('service_result')
})
