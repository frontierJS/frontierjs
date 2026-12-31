import { test, expect } from 'bun:test'
import { createApp } from '../index.ts'

test('configure() refuses a register() that returns a promise, and names boot()', async () => {
  const app = createApp({ logLevel: 'silent' })
  const register = (async () => { throw new Error('register broke') }) as never
  expect(() => app.configure({ name: 'slow', register })).toThrow(/"slow" register\(\) returned a Promise.*boot\(\)/)
  // The refused promise rejects with nobody waiting; bun fails the test if it goes unhandled.
  await Bun.sleep(1)
})

test('configure() refuses an async function plugin', () => {
  const app = createApp({ logLevel: 'silent' })
  expect(() => app.configure(async () => {})).toThrow('returned a Promise')
})

test('a sync register() and an async boot() are accepted', async () => {
  const app = createApp({ logLevel: 'silent' })
  let booted = false
  app.configure({ name: 'fine', register: () => {}, boot: async () => { booted = true } })
  await app._startForTest()
  expect(booted).toBe(true)
  await app.stop()
})
