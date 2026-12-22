// test/request-bytes.test.ts
//
// FJS-2581 — a raw route that answers bytes is asserted through request().
// The helper used to read every body with response.text(), so a byte that is
// not valid UTF-8 came back as U+FFFD and the file a route sends could not be
// compared with the file it was built from.

import { describe, it, expect } from 'bun:test'
import { createApp, defaultConfig } from '../index.ts'
import { request } from '../src/testing/index.ts'

const BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28])

function appWithFile() {
  const app = createApp({ config: { ...defaultConfig, port: 0 } as never })
  app.get('/file', () => new Response(BYTES, { headers: { 'content-type': 'audio/wav' } }))
  app.get('/json', (ctx: any) => ctx.json({ ok: true }))
  return app
}

describe('request() carries the body as bytes', () => {

  it('a byte that is not UTF-8 survives', async () => {
    const res = await request(appWithFile()).get('/file')
    expect(res.status).toBe(200)
    expect(Array.from(res.bytes)).toEqual(Array.from(BYTES))
  })

  it('text and body still read a JSON answer', async () => {
    const res = await request(appWithFile()).get('/json')
    expect(res.body).toEqual({ ok: true })
    expect(res.text).toBe(JSON.stringify({ ok: true }))
    expect(new TextDecoder().decode(res.bytes)).toBe(res.text)
  })
})

// A webhook's signature covers the bytes the provider sent, so a body that is
// re-encoded on the way through the helper can never verify.
describe('request().send() carries bytes as they are', () => {

  function echoApp() {
    const app = createApp({ config: { ...defaultConfig, port: 0 } as never })
    app.post('/hook', async (ctx: any) => ctx.json({
      bytes: Array.from(new Uint8Array(await ctx.$raw.$req.arrayBuffer())),
      type:  ctx.headers['content-type'],
    }))
    return app
  }

  // Spacing JSON.stringify would not reproduce.
  const PAYLOAD = Buffer.from('{ "id":  "evt_1" }\n')

  for (const [kind, body] of [
    ['a Buffer',       PAYLOAD],
    ['a Uint8Array',   new Uint8Array(PAYLOAD)],
    ['an ArrayBuffer', new Uint8Array(PAYLOAD).buffer],
  ] as const) {
    it(`${kind} arrives byte for byte`, async () => {
      const res = await request(echoApp()).post('/hook').send(body)
      expect(res.body).toEqual({ bytes: Array.from(PAYLOAD), type: 'application/json' })
    })
  }

  it('a content-type the test set is the one sent', async () => {
    const res = await request(echoApp()).post('/hook').set('Content-Type', 'audio/wav').send(BYTES)
    expect(res.body).toEqual({ bytes: Array.from(BYTES), type: 'audio/wav' })
  })

  it('a string is still a JSON value', async () => {
    const res = await request(echoApp()).post('/hook').send('hi')
    expect(res.body).toEqual({ bytes: Array.from(Buffer.from('"hi"')), type: 'application/json' })
  })
})
