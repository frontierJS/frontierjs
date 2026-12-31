import { test, expect } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'

/** Ask for a row, recording what reached the wire. */
const run = async (arg: any) => {
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (url: unknown) => {
    const path = decodeURIComponent(String(url).replace('http://h', ''))
    calls.push(path)
    const body = path.includes('first') ? { id: 99, secret: 'somebody else' } : { id: 1 }
    return new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
  try {
    const client: any = createJunctionClient({ url: 'http://h' })
    const got = await client.service('posts').get(arg).catch((e: unknown) => e)
    return { got, calls }
  } finally { globalThis.fetch = original }
}

for (const missing of [null, undefined]) {
  test(`get(${missing}) is refused, not sent`, async () => {
    const { got, calls } = await run(missing)
    expect(calls).toEqual([])
    expect(got).toBeInstanceOf(TypeError)
    expect((got as Error).message).toContain('posts.get')
  })
}

test('get(1) asks for row 1', async () => {
  const { got, calls } = await run(1)
  expect(calls).toEqual(['/posts/1'])
  expect(got).toEqual({ id: 1 })
})

test('get({}) is still a findFirst', async () => {
  const { calls } = await run({})
  expect(calls).toEqual(['/posts?$first=true'])
})
