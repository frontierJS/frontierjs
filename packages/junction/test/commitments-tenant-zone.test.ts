// Under `strategy row` each row's day is read in its own tenant's zone.
import { test, expect } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { createApp }    from '../index.ts'
import { commitments }  from '../src/plugins/commitments/index.ts'

const SCHEMA = `
tenancy { strategy row  column workspaceId  claim workspaceId }
enum OrderStatus { pending paid cancelled }
model Order {
  id          Int         @id @default(autoincrement())
  workspaceId String
  status      OrderStatus @default(pending)
  due         String      @date
  @@transitions(status,
    pay:     pending -> paid,
    abandon: pending -> cancelled @system)
  @@commitment(abandon, on: due + 0d)
}
`

// 11:00Z on 3 October is 00:00 on the 4th in Auckland, an hour before `now`.
async function sweep(timeZone: unknown, tenants: string[]) {
  const db = await createClient({ databases: ':memory:', schema: SCHEMA, now: () => new Date('2026-10-03T12:00:00.000Z') }) as any
  const jobs: Array<{ unique: string; delay: number; data: { timeZone: string } }> = []
  const app = createApp({ db, logLevel: 'silent', config: { port: 0 } } as never) as any
  app.configure({ name: 'caravan', register(a: any) {
    a.jobs = { handle() {}, dispatch: async (_: string, data: any, o: any) => { jobs.push({ ...o, data }) } }
  } })
  app.configure(commitments({ timeZone } as never))
  await app._startForTest()
  for (const workspaceId of tenants)
    await db.asSystem().order.create({ data: { workspaceId, due: '2026-10-04' } })
  await Bun.sleep(20)
  jobs.length = 0
  await app.commitments.sweep()
  await db.$close()
  return jobs.map(j => [j.unique.split(':')[1], j.data.timeZone, j.delay])
}

const ZONES: Record<string, string> = { auck: 'Pacific/Auckland', utc: 'UTC' }

test('a row due in its tenant\'s zone dispatches and one not yet due there does not', async () => {
  expect(await sweep((t: string) => ZONES[t], ['auck', 'utc'])).toEqual([['auck', 'Pacific/Auckland', 0]])
})

test('a zone that throws for one tenant leaves the others dispatching', async () => {
  const zone = (t: string) => {
    if (t === 'bad') throw new Error('no zone on file')
    return ZONES[t]
  }
  expect(await sweep(zone, ['bad', 'auck'])).toEqual([['auck', 'Pacific/Auckland', 0]])
})

test('a zone stated as a string is read for every row', async () => {
  expect((await sweep('Pacific/Auckland', ['auck', 'utc'])).map(j => j[0])).toEqual(['auck', 'utc'])
})
