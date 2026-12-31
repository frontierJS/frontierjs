import { test, expect } from 'bun:test'
import { createApp } from '../index.ts'
import { enterRequest } from '../src/core/context.ts'

const support = { operatorId: 'op1', episodeId: 'ep1', reason: 'help', endsAt: new Date(Date.now() + 60_000) }
const ended = { ...support, endsAt: new Date(Date.now() - 1) }

function make() {
  const app = createApp({ logLevel: 'silent' })
  app.setAuth({
    verifySession: async () => null,
    sessionFor: async (id: string) => ({ id, userId: id }),
  } as never)
  return app
}
const inside = <T>(episode: unknown, fn: () => Promise<T>) =>
  enterRequest({ origin: 'http', user: { id: 'u1', userId: 'u1', support: episode } as never }, fn)

test('runAs for the person in a support episode keeps the episode', async () => {
  const app = make()
  expect(await inside(support, () => app.runAs('u1', () => app.principal()?.support))).toEqual(support)
})

test('runAs for somebody else does not carry the episode', async () => {
  const app = make()
  expect(await inside(support, () => app.runAs('u2', () => app.principal()?.support ?? null))).toBeNull()
  expect(await inside(support, () => app.runAs(null, () => app.principal()?.support ?? null))).toBeNull()
})

test('a recorded episode stated to runAs is run with', async () => {
  const app = make()
  const recorded = { ...support, endsAt: support.endsAt.toISOString() }
  expect(await app.runAs('u1', { support: recorded }, () => app.principal()?.support)).toEqual(recorded)
  expect(await inside(support, () => app.runAs('u1', { support: null }, () => app.principal()?.support ?? null))).toBeNull()
})

test('an episode that has ended is refused rather than revived or dropped', async () => {
  const app = make()
  let ran = false
  await expect(app.runAs('u1', { support: ended }, () => { ran = true })).rejects.toThrow('has ended')
  await expect(inside(ended, () => app.runAs('u1', () => { ran = true }))).rejects.toThrow('has ended')
  expect(ran).toBe(false)
})

test('a provider whose sessionFor states the episode carries it', async () => {
  const app = createApp({ logLevel: 'silent' })
  app.setAuth({ verifySession: async () => null, sessionFor: async () => ({ id: 'u1', userId: 'u1', support }) } as never)
  expect(await app.runAs('u1', () => app.principal()?.support)).toEqual(support)
})
