// test/smtp-fake.ts — a scripted SMTP server on 127.0.0.1 that speaks enough of
// the protocol to answer one command at a time, in order.
import net from 'node:net'

export interface Fake {
  port: number
  seen: string[]
  messages: string[]
  open: () => number
  closed: () => number
  dataBytes: () => number
  stop: () => void
}

export interface Script {
  greeting?: string
  /** Answer for a command line; undefined falls to the default. */
  reply?: (line: string) => string | undefined
  /** Answer to the end of DATA, with how many milliseconds to sit on it. */
  dataEnd?: (n: number) => { text: string, delay?: number }
  /** End the connection after writing this command's reply. */
  hangupAfter?: (line: string) => boolean
}

export async function fakeSmtp(script: Script = {}): Promise<Fake> {
  const seen: string[] = []
  const messages: string[] = []
  const sockets = new Set<net.Socket>()
  let closed = 0, bytes = 0
  const server = net.createServer((s) => {
    sockets.add(s)
    s.on('error', () => {})
    s.on('close', () => { closed++; sockets.delete(s) })
    let buf = '', inData = false, chunks: string[] = [], tail = '', busy = false
    const pump = (): void => {
      while (!busy) {
        if (inData) {
          if (!buf) return
          const joined = tail + buf
          const end = joined.indexOf('\r\n.\r\n')
          if (end === -1) {
            chunks.push(buf)
            tail = joined.slice(-4)
            buf = ''
            return
          }
          const used = end + 5 - tail.length
          chunks.push(buf.slice(0, used))
          buf = buf.slice(used)
          messages.push(chunks.join(''))
          chunks = []; tail = ''; inData = false
          const r = script.dataEnd?.(messages.length) ?? { text: '250 queued\r\n' }
          if (!r.delay) { s.write(r.text); continue }
          busy = true
          setTimeout(() => { busy = false; s.write(r.text); pump() }, r.delay)
          return
        }
        const eol = buf.indexOf('\r\n')
        if (eol === -1) return
        const line = buf.slice(0, eol)
        buf = buf.slice(eol + 2)
        seen.push(line)
        const u = line.toUpperCase()
        const own = script.reply?.(line)
        if (u === 'DATA' && (own === undefined || own.startsWith('354'))) { inData = true; s.write(own ?? '354 go\r\n') }
        else if (own !== undefined) s.write(own)
        else if (u.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH PLAIN\r\n')
        else if (u.startsWith('AUTH')) s.write('235 ok\r\n')
        else if (u.startsWith('QUIT')) { s.write('221 bye\r\n'); s.end() }
        else s.write('250 ok\r\n')
        if (script.hangupAfter?.(line)) s.end()
      }
    }
    s.on('data', (d) => { bytes += d.length; buf += d.toString('latin1'); pump() })
    s.write(script.greeting ?? '220 fake ESMTP\r\n')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as net.AddressInfo).port,
    seen, messages,
    open: () => sockets.size,
    closed: () => closed,
    dataBytes: () => bytes,
    stop: () => { for (const s of sockets) s.destroy(); server.close() },
  }
}

export const cfg = (port: number, more: Record<string, unknown> = {}) =>
  ({ host: '127.0.0.1', port, user: 'u', pass: 'p', tls: false, timeoutMs: 1500, ...more })

export const msg = (more: Record<string, unknown> = {}) =>
  ({ from: 'a@x.test', to: 'b@x.test', subject: 's', text: 't', ...more })
