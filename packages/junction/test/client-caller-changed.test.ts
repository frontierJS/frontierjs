import { describe, test, expect, afterEach } from 'bun:test'
import { createJunctionClient } from '../src/client/index.ts'

class FakeWS {
  static all: FakeWS[] = []
  readyState = 0
  sent: any[] = []
  onopen: any = null
  onclose: any = null
  onmessage: any = null
  onerror: any = null
  constructor() { FakeWS.all.push(this) }
  send(s: string) { if (this.readyState === 1) this.sent.push(JSON.parse(s)) }
  open() { this.readyState = 1; this.onopen?.(); this.onmessage?.({ data: JSON.stringify({ type: 'connected' }) }) }
  drop() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }) }
  close() { this.readyState = 3 }
}

const undo: Array<() => void> = []
afterEach(() => { while (undo.length) undo.pop()!() })

function make(opts: any = {}, answer: (url: string) => unknown = () => ({})) {
  const socket = globalThis.WebSocket
  const fetched = globalThis.fetch
  FakeWS.all = []
  globalThis.WebSocket = FakeWS as any
  globalThis.fetch = (async (url: any) => Response.json(answer(String(url)) as any)) as any
  const c: any = createJunctionClient({ url: 'http://x', reconnectDelay: 20, ...opts })
  undo.push(() => { c.disconnect(); globalThis.WebSocket = socket; globalThis.fetch = fetched })
  let heard = 0
  c.on('identity', () => heard++)
  return { c, heard: () => heard }
}

/** A sign-in answers whoever `who` names, with a fresh token where `bearer`. */
function signing(bearer: boolean) {
  const state = { who: 'a', n: 0 }
  const answer = (url: string) => {
    if (url.endsWith('/auth/login')) return { user: { id: state.who }, ...(bearer ? { token: `t${++state.n}` } : {}) }
    if (url.endsWith('/support/end')) return { ended: state.who === 'a' }
    return {}
  }
  return { state, answer }
}

const creds = { email: 'a@x', password: 'p' }

describe('the identity event', () => {
  test('a token change says it once', () => {
    const { c, heard } = make({ token: 'a' })
    c.setToken('b')
    expect(heard()).toBe(1)
    c.setToken('b')
    expect(heard()).toBe(1)
  })

  test('a cookie sign-in, another person and a sign-out each say it, the same person does not', async () => {
    const { state, answer } = signing(false)
    const { c, heard } = make({ cookieAuth: true }, answer)
    await c.auth.signIn(creds)
    expect(heard()).toBe(1)
    await c.auth.signIn(creds)
    expect(heard()).toBe(1)
    state.who = 'b'
    await c.auth.signIn(creds)
    expect(heard()).toBe(2)
    await c.auth.signOut()
    expect(heard()).toBe(3)
  })

  test('a workspace switch says it, the same workspace does not', () => {
    const { c, heard } = make()
    c.setWorkspace('w1')
    c.setWorkspace('w1')
    c.setWorkspace('w2')
    expect(heard()).toBe(2)
  })

  test('a support episode beginning and ending says it, ending none does not', async () => {
    const { state, answer } = signing(false)
    const { c, heard } = make({ cookieAuth: true }, answer)
    await c.auth.startSupport('s1', 'ticket')
    expect(heard()).toBe(1)
    await c.auth.endSupport()
    expect(heard()).toBe(2)
    state.who = 'nobody'
    await c.auth.endSupport()
    expect(heard()).toBe(2)
  })

  test('it is said after the rows are dropped and before the open views read again', () => {
    const { c } = make()
    const order: string[] = []
    c.entries.clear = () => order.push('entries')
    c._identityViews.add(() => order.push('reread'))
    c.on('identity', () => order.push('listener'))
    c.setWorkspace('w1')
    expect(order).toEqual(['entries', 'listener', 'reread'])
  })
})

describe('presence meta when the caller changes', () => {
  function meta(c: any, change: () => unknown) {
    c.connect()
    FakeWS.all[0]!.open()
    c.presence.set('page:1', { name: 'A' })
    return async () => {
      await change()
      const last = FakeWS.all.at(-1)!
      if (last === FakeWS.all[0]) { last.drop(); c.connect() }
      const ws = FakeWS.all.at(-1)!
      ws.open()
      return ws.sent.filter(m => m.type === 'subscribe').map(m => m.meta.name)
    }
  }

  test('a token handed over another is not sent the last meta', async () => {
    const { c } = make({ token: 'a' })
    expect(await meta(c, () => c.setToken('b'))()).toEqual([])
  })

  test('control a reconnect re-sends the meta', async () => {
    const { c } = make({ token: 'a' })
    expect(await meta(c, () => {})()).toEqual(['A'])
  })

  test('a support episode beginning drops it, and so does one ending', async () => {
    const { state, answer } = signing(false)
    const begun = make({ cookieAuth: true }, answer)
    expect(await meta(begun.c, () => begun.c.auth.startSupport('s1', 'ticket'))()).toEqual([])
    const over = make({ cookieAuth: true }, answer)
    expect(await meta(over.c, () => over.c.auth.endSupport())()).toEqual([])
    state.who = 'nobody'
    const none = make({ cookieAuth: true }, answer)
    expect(await meta(none.c, () => none.c.auth.endSupport())()).toEqual(['A'])
  })

  for (const bearer of [true, false]) {
    const mode = bearer ? 'bearer' : 'cookie'
    async function signedIn() {
      const { state, answer } = signing(bearer)
      const { c } = make(bearer ? {} : { cookieAuth: true }, answer)
      await c.auth.signIn(creds)
      for (const ws of FakeWS.all) ws.readyState = 3
      FakeWS.all = []
      return { state, c }
    }

    test(`the same person signing in again keeps it (${mode})`, async () => {
      const { c } = await signedIn()
      expect(await meta(c, () => c.auth.signIn(creds))()).toEqual(['A'])
    })

    test(`another person signing in drops it (${mode})`, async () => {
      const { state, c } = await signedIn()
      expect(await meta(c, () => { state.who = 'b'; return c.auth.signIn(creds) })()).toEqual([])
    })

    test(`a sign-out drops it (${mode})`, async () => {
      const { c } = await signedIn()
      expect(await meta(c, () => c.auth.signOut())()).toEqual([])
    })
  }
})
