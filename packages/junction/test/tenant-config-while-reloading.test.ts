import { test, expect } from 'bun:test'
import { createApp } from '../src/core/app.ts'

function make() {
  const source = { name: 'Acme' as string | Error }
  const app = createApp({
    config: { name: 'floor' } as never,
    tenantConfig: {
      resolve: async () => {
        if (source.name instanceof Error) throw source.name
        return { name: source.name }
      },
      keys: ['name'],
    },
  })
  return { app, source }
}

test('an invalidated tenant keeps its value until the reload settles', async () => {
  const { app, source } = make()
  await app.runAs(null, { tenant: 'acme' }, async () => {
    source.name = 'Acme 2'
    app.invalidateTenantConfig('acme')
    expect(app.configFor('acme').name).toBe('Acme')
    const reload = app.loadTenantConfig('acme')
    expect(app.configFor('acme').name).toBe('Acme')
    await reload
    expect(app.configFor('acme').name).toBe('Acme 2')
  })
})

test('invalidating every tenant keeps the values too', async () => {
  const { app } = make()
  await app.loadTenantConfig('acme')
  app.invalidateTenantConfig()
  expect(app.configFor('acme').name).toBe('Acme')
})

test('a reload that fails keeps the old value, and the next load tries again', async () => {
  const { app, source } = make()
  await app.loadTenantConfig('acme')
  source.name = new Error('row unreadable')
  app.invalidateTenantConfig('acme')
  await expect(app.loadTenantConfig('acme')).rejects.toThrow('row unreadable')
  expect(app.configFor('acme').name).toBe('Acme')
  source.name = 'Acme 2'
  expect((await app.loadTenantConfig('acme')).name).toBe('Acme 2')
})

test('a load overtaken by an invalidate does not replace the newer value', async () => {
  const answers: Array<(v: { name: string }) => void> = []
  const app = createApp({ tenantConfig: { resolve: () => new Promise<{ name: string }>(r => answers.push(r)), keys: ['name'] } })
  const older = app.loadTenantConfig('acme')
  app.invalidateTenantConfig('acme')
  const newer = app.loadTenantConfig('acme')
  answers[1]!({ name: 'new' })
  await newer
  answers[0]!({ name: 'old' })
  await older
  expect(app.configFor('acme').name).toBe('new')
})

test('a tenant never loaded is refused by name; no tenant reads the floor', () => {
  const { app } = make()
  expect(() => app.configFor('acme')).toThrow("configFor('acme')")
  expect(app.configFor(null).name).toBe('floor')
})

test('with no tenantConfig every tenant reads the floor', () => {
  const app = createApp({ config: { name: 'floor' } as never })
  expect(app.configFor('acme').name).toBe('floor')
})
