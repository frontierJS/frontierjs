// test/smtp-large-message.test.ts
//
// A message bigger than the socket takes in one write.

import net from 'node:net'
import { expect, test } from 'bun:test'
import { sendMail } from '../src/mail/smtp.ts'
import { cfg, fakeSmtp, msg } from './smtp-fake.ts'

const attached = (mb: number) => msg({ attachments: [{ filename: 'a.bin', content: new Uint8Array(mb * 1024 * 1024) }] })

for (const mb of [0.2, 1, 3, 8]) {
  test(`a ${mb}MB attachment is delivered whole`, async () => {
    const f = await fakeSmtp()
    await sendMail(cfg(f.port, { timeoutMs: 4000 }), attached(mb))
    f.stop()
    expect(f.messages).toHaveLength(1)
    expect(f.messages[0]!.length).toBeGreaterThan(mb * 1024 * 1024 * 4 / 3)
  })
}

/** A server that answers up to DATA and then does `then` to the socket. */
async function stopsAtData(then: (s: net.Socket) => void) {
  const sockets: net.Socket[] = []
  const server = net.createServer((s) => {
    sockets.push(s)
    s.on('error', () => {})
    s.on('data', (d) => {
      const line = d.toString('latin1')
      if (line.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH PLAIN\r\n')
      else if (line.startsWith('AUTH')) s.write('235 ok\r\n')
      else if (line.startsWith('DATA')) { s.removeAllListeners('data'); then(s) }
      else s.write('250 ok\r\n')
    })
    s.write('220 fake\r\n')
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as net.AddressInfo).port, stop: () => { for (const s of sockets) s.destroy(); server.close() } }
}

const failureOf = (port: number) =>
  sendMail(cfg(port, { timeoutMs: 500 }), attached(20)).then(() => null, (e: Error) => e)

test('a server that stops reading the message is given up on at the timeout', async () => {
  const f = await stopsAtData((s) => { s.pause(); s.write('354 go\r\n') })
  const error = await failureOf(f.port)
  f.stop()
  expect(error?.message).toMatch(/Timed out after 500ms waiting for the server to take the data/)
})

test('a server that refuses the size and hangs up is quoted', async () => {
  const f = await stopsAtData((s) => { s.write('354 go\r\n'); s.once('data', () => s.end('552 too big\r\n')) })
  const error = await failureOf(f.port)
  f.stop()
  expect(error?.message).toMatch(/552/)
})
