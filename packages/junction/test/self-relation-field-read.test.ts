// a field `@allow(read, <row predicate>)` named through a SELF
// relation is graded against the caller's own row, so another row's hidden
// value can be compared; a `$count` over the relation is not graded at all.
import { test, expect, afterEach } from 'bun:test'
import { J, mkApp, http, ws, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const SCHEMA = `
  model Person {
    id      Int     @id
    name    String
    salary  Int?    @allow(read, id == auth().id)
    bossId  Int?
    boss    Person? @relation(fields: [bossId], references: [id])
    reports Person[]
    docs    Doc[]
    teamId  Int?
    team    Team?  @relation(fields: [teamId], references: [id])
    @@gate(1.4.4.5)
  }
  model Team {
    id      Int    @id
    members Person[]
    @@gate(1.4.4.5)
  }
  model Doc {
    id      Int    @id
    title   String
    ownerId Int
    owner   Person @relation(fields: [ownerId], references: [id])
    @@gate(1.4.4.5)
  }`

async function setup() {
  const { db, port } = await mkApp({ schema: SCHEMA, services: [
    J.createService({ name: 'people', model: 'Person' }),
    J.createService({ name: 'docs',   model: 'Doc' }),
    J.createService({ name: 'teams',  model: 'Team' }),
  ] })
  const sys = db.asSystem()
  await sys.person.create({ data: { id: 1, name: 'boss A', salary: 777 } })
  await sys.person.create({ data: { id: 2, name: 'boss B', salary: 555 } })
  await sys.person.create({ data: { id: 5, name: 'me',     salary: 100, bossId: 1 } })
  await sys.person.create({ data: { id: 6, name: 'peer',   salary: 321, bossId: 1 } })
  await sys.person.create({ data: { id: 7, name: 'other',  salary: 50,  bossId: 2 } })
  await sys.team.create({ data: { id: 1 } })
  await sys.doc.create({ data: { id: 1, title: 'd', ownerId: 1 } })
  const get = (q: string) => http(port, 'GET', q, { token: 'u5' })

  // Controls: the declarations are right. Only the caller's own salary comes
  // back, a direct filter cannot tell the boss's row apart, and the same
  // filter across two models is refused.
  const list = await get('/people')
  expect(list.status).toBe(200)
  expect(list.json.data.filter((r: any) => 'salary' in r).map((r: any) => [r.id, r.salary])).toEqual([[5, 100]])
  expect((await get('/people?salary[$gte]=777')).json.data).toEqual([])
  expect((await get('/people?boss[is][name]=boss%20A')).json.data.map((r: any) => r.id)).toEqual([5, 6])
  expect((await get('/docs?owner[is][salary][$gte]=1')).status).toBe(403)
  expect((await get('/teams?$count[members][where][salary][$gte]=1')).status).toBe(403)
  return { port, get }
}

/** Binary search over a yes/no filter; null when the filter is refused. */
async function recover(ask: (n: number) => Promise<boolean | null>) {
  let lo = 0, hi = 1023
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    const yes = await ask(mid)
    if (yes === null) return null
    if (yes) lo = mid; else hi = mid - 1
  }
  return lo
}

test('form a: a filter through a self relation does not reveal another row\'s protected salary', async () => {
  const { port, get } = await setup()
  const via = (path: string) => recover(async n => {
    const r = await get(`/people?${path.replace('N', String(n))}`)
    return r.status === 200 ? r.json.data.length > 0 : null
  })
  const s5 = await ws(port, 'u5')
  const found = {
    boss: await via('boss[is][salary][$gte]=N'),
    bossOverWs: await recover(async n => {
      const f = await s5.call('people', 'find', null, { query: { boss: { is: { salary: { $gte: n } } } } })
      return f.type === 'service_result' ? f.result.data.length > 0 : null
    }),
  }
  // null = refused. On the untouched tree: 777 both times.
  expect(found).toEqual({ boss: null, bossOverWs: null })
  expect((await get('/people?boss[is][salary][$gte]=1')).status).toBe(403)
  // The legitimate same-model filter keeps working.
  expect((await get('/people?salary[$gte]=1')).json.data.map((r: any) => r.id)).toEqual([5])
}, 20000)

test('form b: a $count where over a self relation does not reveal another row\'s protected salary', async () => {
  const { port, get } = await setup()
  const s5 = await ws(port, 'u5')
  // Control: a count that names nothing protected is answered.
  expect((await get('/people/1?$count=reports')).json._count).toEqual({ reports: 2 })
  // Person 7 works for boss 2: nobody in this chain is the caller.
  const found = {
    http: await recover(async n => {
      const r = await get(`/people/2?$count[reports][where][id]=7&$count[reports][where][salary][$gte]=${n}`)
      return r.status === 200 ? r.json._count.reports > 0 : null
    }),
    ws: await recover(async n => {
      const f = await s5.call('people', 'find', null,
        { query: { id: 2, $count: { reports: { where: { id: 7, salary: { $gte: n } } } } } })
      return f.type === 'service_result' ? f.result.data[0]._count.reports > 0 : null
    }),
  }
  // null = refused. On the untouched tree: 50 both times.
  expect(found).toEqual({ http: null, ws: null })
  expect((await get('/people/2?$count[reports][where][salary][$gte]=1')).status).toBe(403)
}, 20000)

test('form c: a $recursive sort through a self relation does not reveal the order of protected salaries', async () => {
  const { port, get } = await setup()
  const s5 = await ws(port, 'u5')
  // Boss A earns 777, boss B 555. Boss B's report first = the salary order
  // (the names, the ids and the ids of the reports all say A first).
  const path = '/people?$recursive=true&id[$lte]=2'
  expect((await get(path)).json.data.map((r: any) => r.bossId)).toEqual([1, 1, 2])   // control: no sort
  const h = await get(`${path}&$orderBy[boss][salary]=asc`)
  const w = await s5.call('people', 'find', null,
    { query: { id: { $lte: 2 }, $recursive: true, $orderBy: { boss: { salary: 'asc' } } } })
  // null = refused. On the untouched tree: [2, 1, 1] both times.
  expect({ http: h.json.data?.map((r: any) => r.bossId) ?? null,
           ws:   w.result?.data?.map((r: any) => r.bossId) ?? null }).toEqual({ http: null, ws: null })
  expect(h.status).toBe(403)
}, 20000)
