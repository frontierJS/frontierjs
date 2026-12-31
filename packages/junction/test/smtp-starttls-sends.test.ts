// test/smtp-starttls-sends.test.ts
//
// A message actually sent through STARTTLS, against a server with a real
// certificate: made in a temp folder at run time, and trusted by the child that
// sends, since a process reads NODE_EXTRA_CA_CERTS when it starts.

import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'

const dir = mkdtempSync(join(tmpdir(), 'junction-smtp-tls-'))
const made = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')])
if (made.exitCode !== 0) throw new Error(made.stderr.toString())
const key = readFileSync(join(dir, 'k.pem'), 'utf8')
const cert = readFileSync(join(dir, 'c.pem'), 'utf8')
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** Plain until STARTTLS, then TLS over the same socket; or TLS from the start. */
async function fakeServer(implicit: boolean) {
  const messages: string[] = []
  const plain: string[] = []
  const secure: string[] = []
  const talk = (s: net.Socket, encrypted: boolean): void => {
    let buf = ''
    let inData = false
    const onData = (d: Buffer): void => {
      buf += d.toString('latin1')
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n')
          if (end === -1) return
          messages.push(buf.slice(0, end))
          buf = buf.slice(end + 5)
          inData = false
          s.write('250 queued\r\n')
          continue
        }
        const eol = buf.indexOf('\r\n')
        if (eol === -1) return
        const verb = buf.slice(0, eol).split(' ')[0]!.toUpperCase()
        buf = buf.slice(eol + 2)
        ;(encrypted ? secure : plain).push(verb)
        if (verb === 'STARTTLS') {
          s.removeListener('data', onData)
          s.write('220 go\r\n')
          const t = new tls.TLSSocket(s, { isServer: true, key, cert })
          t.on('error', () => {})
          talk(t, true)
          return
        }
        if (verb === 'DATA') inData = true
        if (verb === 'EHLO') s.write(encrypted ? '250-fake\r\n250 AUTH PLAIN\r\n' : '250-fake\r\n250 STARTTLS\r\n')
        else if (verb === 'AUTH') s.write('235 ok\r\n')
        else if (verb === 'DATA') s.write('354 go\r\n')
        else s.write('250 ok\r\n')
      }
    }
    s.on('data', onData)
  }
  const greet = (s: net.Socket) => { s.on('error', () => {}); talk(s, implicit); s.write('220 fake\r\n') }
  const server = implicit ? tls.createServer({ key, cert }, greet) : net.createServer(greet)
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { port: (server.address() as net.AddressInfo).port, messages, plain, secure, stop: () => server.close() }
}

async function send({ implicit = false, trusted = true, bytes = 0 } = {}) {
  const f = await fakeServer(implicit)
  const code = `import { sendMail } from ${JSON.stringify(join(import.meta.dir, '../src/mail/smtp.ts'))}
    const attachments = ${bytes} ? [{ filename: 'a.bin', content: new Uint8Array(${bytes}) }] : undefined
    await sendMail({ host: 'localhost', port: ${f.port}, user: 'u', pass: 'p', tls: ${implicit}, timeoutMs: 2000 }, { from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't', attachments })
      .then(() => console.log('sent'), (e) => console.log('failed ' + e.message))
    process.exit(0)`
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: trusted ? join(dir, 'c.pem') : '' }
  const child = Bun.spawn([process.execPath, '-e', code], { env, stdout: 'pipe', stderr: 'inherit' })
  const out = (await new Response(child.stdout).text()).trim()
  await child.exited
  f.stop()
  return { out, ...f }
}

test('a message is sent through a STARTTLS server', async () => {
  const r = await send()
  expect(r.out).toBe('sent')
  expect(r.messages).toHaveLength(1)
  expect(r.plain).toEqual(['EHLO', 'STARTTLS'])
  expect(r.secure.slice(0, 2)).toEqual(['EHLO', 'AUTH'])
})

test('control: implicit TLS with the same certificate sends', async () => {
  expect((await send({ implicit: true })).messages).toHaveLength(1)
})

test('a large attachment is delivered whole over STARTTLS', async () => {
  const r = await send({ bytes: 6 * 1024 * 1024 })
  expect(r.out).toBe('sent')
  expect(r.messages[0]!.length).toBeGreaterThan(8 * 1024 * 1024)
})

for (const implicit of [false, true]) {
  test(`an untrusted certificate is an error and nothing is said in the clear (${implicit ? 'implicit TLS' : 'STARTTLS'})`, async () => {
    const r = await send({ implicit, trusted: false })
    expect(r.out).toMatch(/TLS handshake .* failed: DEPTH_ZERO_SELF_SIGNED_CERT/)
    expect(r.plain).toEqual(implicit ? [] : ['EHLO', 'STARTTLS'])
    expect(r.secure).toEqual([])
  })
}
