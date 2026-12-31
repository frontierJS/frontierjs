/**
 * Lists and prefetched payloads across a change of caller that moves no token:
 * a cookie sign-out, another person's cookie sign-in, a workspace switch
 * (`FJS-D2662`).
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest'

let who

class DeadSocket {
  static OPEN = 1
  constructor() { this.readyState = 0 }
  send() {}
  close() { this.readyState = 3 }
}

beforeEach(() => {
  who = 'alice'
  const store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: k => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  })
  vi.stubGlobal('WebSocket', DeadSocket)
  vi.stubGlobal('window', { location: { origin: 'http://localhost', pathname: '/', search: '' }, addEventListener() {} })
  vi.stubGlobal('document', { addEventListener() {}, dispatchEvent() {}, querySelectorAll: () => [] })
  vi.stubGlobal('fetch', async url => Response.json(
    String(url).endsWith('/auth/login') ? { user: { id: who } } : {},
  ))
})

afterEach(() => vi.unstubAllGlobals())

const creds = { email: 'a@x', password: 'p' }

async function signedIn() {
  vi.resetModules()
  const J = await import('../src/resource/index.js')
  const { tetherOf } = await import('../src/resource/resource.js')
  const { _prefetchCache } = await import('../src/router/prefetch.js')
  J.initJunction({ url: 'http://localhost', cookieAuth: true })
  const client = J.getClient()
  client.setWorkspace('w1')
  await client.auth.signIn(creds)

  const orders = J.createResource('order')
  tetherOf(orders).tether.set([{ id: 1, secret: 'ALICE-PRIVATE-1' }])
  _prefetchCache.set('orders:/orders/', { value: 'ALICE', at: Date.now() })

  const held = () => [tetherOf(orders).tether.get().length, _prefetchCache.size]
  return { J, client, held }
}

describe('a list and a prefetched payload when the caller changes with no token', () => {
  test('are empty after a cookie sign-out', async () => {
    const { client, held } = await signedIn()
    await client.auth.signOut()
    expect(held()).toEqual([0, 0])
  })

  test('are empty after another person signs in', async () => {
    const { client, held } = await signedIn()
    who = 'bob'
    await client.auth.signIn(creds)
    expect(held()).toEqual([0, 0])
  })

  test('are empty after a workspace switch', async () => {
    const { client, held } = await signedIn()
    client.setWorkspace('w2')
    expect(held()).toEqual([0, 0])
  })

  test('are kept when the same person signs in again', async () => {
    const { client, held } = await signedIn()
    await client.auth.signIn(creds)
    expect(held()).toEqual([1, 1])
  })

  test('a connected app\'s client drops its own rows with the page\'s', async () => {
    const { J, client } = await signedIn()
    const app = J.connectApp({ url: '/hosted/', schema: { defs: {} } })
    let heard = 0
    app.client.on('identity', () => heard++)
    await client.auth.signOut()
    expect(heard).toBe(1)
    app.close()
  })
})
