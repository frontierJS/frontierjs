// A scripted SMTP server on 127.0.0.1 that speaks enough of the protocol to
// answer one command at a time, in order.
import net from 'node:net'

export interface Fake {
  port:     number
  seen:     string[]
  messages: string[]
  stop:     () => void
}

export interface Script {
  /** Answer to the end of DATA, with how many milliseconds to sit on it. */
  dataEnd?: (n: number) => { text: string, delay?: number }
}

export async function fakeSmtp(script: Script = {}): Promise<Fake> {
  const seen: string[] = []
  const messages: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((s) => {
    sockets.add(s)
    s.on('error', () => {})
    s.on('close', () => { sockets.delete(s) })
    let buf = '', inData = false, busy = false
    const pump = (): void => {
      while (!busy) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n')
          if (end === -1) return
          messages.push(buf.slice(0, end + 5))
          buf = buf.slice(end + 5)
          inData = false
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
        if (u === 'DATA') { inData = true; s.write('354 go\r\n') }
        else if (u.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH PLAIN\r\n')
        else if (u.startsWith('AUTH')) s.write('235 ok\r\n')
        else if (u.startsWith('QUIT')) { s.write('221 bye\r\n'); s.end() }
        else s.write('250 ok\r\n')
      }
    }
    s.on('data', (d) => { buf += d.toString('latin1'); pump() })
    s.write('220 fake ESMTP\r\n')
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  return {
    port: (server.address() as net.AddressInfo).port,
    seen, messages,
    stop: () => { for (const s of sockets) s.destroy(); server.close() },
  }
}
