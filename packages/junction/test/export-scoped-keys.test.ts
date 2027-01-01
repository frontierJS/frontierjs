import { test, expect } from 'bun:test'
import { createClient } from '../../litestone/src/index.js'
import { createApp }    from '../src/core/app.ts'
import { createService } from '../src/core/service.ts'
import { exporter }     from '../src/plugins/export/index.ts'

const SCHEMA = `
model Order {
  id  Int    @id @default(autoincrement())
  ref String
  @@gate(1)
  @@export(ndjson)
}
`

async function exportApp(scopes?: string[]) {
  const db = await createClient({ databases: ':memory:', schema: SCHEMA }) as any
  await db.asSystem().order.createMany({ data: [{ ref: 'a' }, { ref: 'b' }] })
  const app = createApp({ db, logLevel: 'silent' })
  app.setAuth({ verifySession: async () => ({ id: 'u1', userType: 'user', ...(scopes ? { scopes } : {}) }) as any })
  app.services.register(createService({ name: 'orders', model: 'Order' } as never))
  app.configure(exporter())
  await app._startForTest()
  return (path: string) => app.http.fetch(new Request(`http://127.0.0.1${path}`, { headers: { authorization: 'Bearer t' } }))
}

test('a key with scopes is refused by both export routes', async () => {
  const get = await exportApp(['tickets:read'])
  for (const path of ['/exports', '/exports/Order']) {
    const res = await get(path)
    expect(res.status).toBe(403)
    expect(await res.text()).toContain('a key issued with scopes (tickets:read)')
  }
})

test('a session or a key without scopes still exports', async () => {
  for (const get of [await exportApp(), await exportApp([])]) {
    expect((await get('/exports')).status).toBe(200)
    const extract = await get('/exports/Order')
    expect(extract.status).toBe(200)
    // Read, because an extract nobody reads waits on its reader for the rest of the run.
    await extract.text()
  }
})
