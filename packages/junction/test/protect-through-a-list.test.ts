import { test, expect } from 'bun:test'
import { createApp, createService } from '../index.ts'
import { protect } from '../src/core/hooks-builtin.ts'

async function get(members: unknown) {
  const app = createApp()
  app.services.register(createService({
    name: 'teams',
    hooks: { after: { all: [protect('members.password')] } },
    async get() { return { id: 1, members } },
  }))
  return await app.service('teams').get(1)
}

test('protect() strips a dot path through a to-many list', async () => {
  expect(await get([{ name: 'a', password: 'h' }, { name: 'b', password: 'i' }]))
    .toEqual({ id: 1, members: [{ name: 'a' }, { name: 'b' }] })
})

test('protect() strips a dot path through a list inside a list, past a null element', async () => {
  expect(await get([[{ name: 'a', password: 'h' }], null, [null, { name: 'b', password: 'i' }]]))
    .toEqual({ id: 1, members: [[{ name: 'a' }], null, [null, { name: 'b' }]] })
})

test('protect() strips a dot path through an object', async () => {
  expect(await get({ name: 'a', password: 'h' })).toEqual({ id: 1, members: { name: 'a' } })
})
