// Edges of the mail kit, the terminal socket and the devtools console.
import { afterAll, afterEach, describe, expect, spyOn, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join }   from 'node:path'
import { createApp, defaultConfig } from '../index.ts'
import { createService }  from '../src/core/service.ts'
import { devtools }       from '../src/plugins/devtools/index.ts'
import { terminalSocket } from '../src/terminal/index.ts'
import { mail, createMessage, createSmtpMailer, createResendMailer, createCaptureMailer } from '../src/mail/index.ts'
import { sendMailBatch }  from '../src/mail/smtp.ts'
import { fakeSmtp }       from './fake-smtp.ts'

const tmp    = mkdtempSync(join(tmpdir(), 'junction-edges-'))
const SOCKET = `junction-edges-${process.pid}`
const tmux   = Bun.which('tmux')
const killTmux = () => { if (tmux) Bun.spawnSync([tmux, '-L', SOCKET, 'kill-server'], { stdout: 'ignore', stderr: 'ignore' }) }

const apps: any[] = []
afterEach(async () => {
  for (const a of apps.splice(0)) await a.stop()
  killTmux()
})
afterAll(() => { killTmux(); rmSync(tmp, { recursive: true, force: true }) })

async function waitFor(done: () => boolean, ms = 3000) {
  const until = Date.now() + ms
  while (!done() && Date.now() < until) await Bun.sleep(50)
  return done()
}

// ─── Mail ─────────────────────────────────────────────────────────────────

const smtp = (port: number, timeoutMs = 1500) => ({ host: '127.0.0.1', port, user: 'u', pass: 'p', tls: false, timeoutMs })

describe('a message builder', () => {
  async function run(reuse: boolean) {
    const f = await fakeSmtp()
    const mailer = createSmtpMailer({ ...smtp(f.port), from: 'a@x.test' })
    const shared = createMessage('s', '<p>h</p>')
    const users = ['a@x.test', 'b@x.test']
    const make = (u: string) => (reuse ? shared : createMessage('s', '<p>h</p>')).to(u)
    await Promise.all(users.map(u => make(u).send(mailer)))
    const built = users.map(u => make(u).build()).map(m => String(m.to))
    const sent = f.seen.filter(l => l.startsWith('RCPT')).map(l => l.slice(9, -1)).sort()
    f.stop()
    return { sent, built }
  }
  const each = { sent: ['a@x.test', 'b@x.test'], built: ['a@x.test', 'b@x.test'] }

  test('reused keeps each send and each built message on its own recipient', async () => {
    expect(await run(true)).toEqual(each)
  })
  test('one per recipient does the same', async () => {
    expect(await run(false)).toEqual(each)
  })
})

describe('app.mail over an adapter that grades nothing', () => {
  async function attempt(mailer: any, extra: Record<string, unknown>) {
    const posted: any[] = []
    const real = globalThis.fetch
    globalThis.fetch = (async (_u: any, i: any) => { posted.push(JSON.parse(i.body)); return Response.json({ id: 'r1' }) }) as any
    try {
      const app = createApp({ config: { port: 0 } } as any) as any
      app.configure(mail({ mailer }))
      let error: string | null = null
      try { await app.mail.send({ to: 'b@x.test', subject: 's', text: 't', ...extra }) } catch (e: any) { error = e.message }
      return { error, posted }
    } finally { globalThis.fetch = real }
  }
  const resend = () => createResendMailer({ apiKey: 'k', from: 'a@x.test' })
  const bad: Array<[string, Record<string, unknown>]> = [
    ['header value', { headers: { 'X-Ref': 'a\r\nBcc: e@evil.test' } }],
    ['header name', { headers: { 'X-Ref\r\nBcc': 'e@evil.test' } }],
    ['attachment filename', { attachments: [{ filename: 'a\r\nBcc: e@evil.test', content: 'eA==' }] }],
    ['attachment type', { attachments: [{ filename: 'a', content: 'eA==', type: 'text/plain\r\nBcc: e@evil.test' }] }],
  ]
  for (const [what, extra] of bad) {
    test(`refuses a CRLF in a ${what}`, async () => {
      expect((await attempt(resend(), extra)).posted).toHaveLength(0)
    })
  }
  test('sends a clean header', async () => {
    expect((await attempt(createCaptureMailer(), bad[0][1])).error).toMatch(/line break/)
    expect((await attempt(resend(), { headers: { 'X-Ref': 'a' } })).posted).toHaveLength(1)
  })
})

describe('an address of 2000 characters', () => {
  async function time(to: string) {
    const t = performance.now()
    await createCaptureMailer().send({ to, subject: 's', text: 't' }).catch(() => {})
    return performance.now() - t
  }
  test('of blanks is refused quickly', async () => {
    expect(await time(' '.repeat(2000) + 'x')).toBeLessThan(250)
  })
  test('of letters is refused quickly', async () => {
    expect(await time('x'.repeat(2000))).toBeLessThan(250)
  })
})

describe('a batch whose first reply is late', () => {
  async function run(delay: number) {
    const f = await fakeSmtp({ dataEnd: n => ({ text: `250 queued ${n}\r\n`, delay: n === 1 ? delay : 0 }) })
    const messages = [1, 2, 3].map(i => ({ from: 'a@x.test', to: 'b@x.test', subject: 's' + i, text: 't' }))
    const results = await sendMailBatch(smtp(f.port, 200), messages)
    const taken = f.messages.length
    f.stop()
    return { ok: results.map(r => r.ok), taken }
  }
  test('fails that message only, and resends nothing', async () => {
    expect(await run(350)).toEqual({ ok: [false, true, true], taken: 3 })
  })
  test('sends all three when none is late', async () => {
    expect(await run(0)).toEqual({ ok: [true, true, true], taken: 3 })
  })
})

// ─── Terminal ─────────────────────────────────────────────────────────────

const shellEnv = (extra: Record<string, string> = {}) =>
  ({ PATH: process.env.PATH!, HOME: tmp, SHELL: '/bin/bash', HISTFILE: '/dev/null', ...extra })

/** One socket on the public handler set, with a real pty behind it. */
async function open(opts: { session: string, env?: Record<string, string>, cwd?: string }) {
  let handlers: any
  terminalSocket({ ws(_p: string, h: any) { handlers = h } }, '/t', {
    refuse: { open: () => null }, socket: SOCKET, session: () => opts.session,
    cwd: () => opts.cwd ?? tmp, env: () => shellEnv(opts.env),
  })
  const sock = {
    out: '', ctx: null as any,
    type:  (i: string) => handlers.message(sock.ctx, JSON.stringify({ i })),
    close: () => handlers.close(sock.ctx),
  }
  sock.ctx = { query: { cols: '200', rows: '40' }, route: {}, headers: {}, locals: {}, send: (d: string) => { sock.out += d }, close: () => {} }
  await handlers.open(sock.ctx)
  return sock
}

/** Types `line` until the output matches, since keys sent before the shell is up are dropped. */
async function until(sock: { out: string, type(i: string): void }, line: string, re: RegExp) {
  for (let i = 0; i < 16; i++) {
    sock.type(line + '\r')
    for (let j = 0; j < 8; j++) {
      await Bun.sleep(25)
      const m = re.exec(sock.out)
      if (m) return m
    }
  }
  throw new Error('no answer: ' + JSON.stringify(sock.out.slice(-300)))
}

describe.skipIf(!tmux)('a tmux session name', () => {
  async function read(first: string, second: string) {
    const a = await open({ session: first })
    await until(a, 'MINE=alice-private; echo set-$((1+1))', /set-2/)
    const b = await open({ session: second })
    const m = await until(b, 'echo "got[$MINE]$((1+1))"', /got\[([a-z-]*)\]2/)
    a.close(); b.close()
    return m[1]
  }
  test('with a dot is not the one with an underscore', async () => {
    expect(await read('a.b', 'a_b')).toBe('')
  })
  test('in non-ASCII is not another of the same length', async () => {
    expect(await read('\u00e9\u00e8', '\u00fc\u00f6')).toBe('')
  })
  test('that is plain has its own shell', async () => {
    expect(await read('a', 'b')).toBe('')
  })
})

describe.skipIf(!tmux)('a folder name tmux would expand', () => {
  async function shellIn(name: string) {
    const mark = join(tmp, 'ran')
    rmSync(mark, { force: true })
    const cwd = join(tmp, name)
    mkdirSync(cwd, { recursive: true })
    const s = await open({ session: 's', cwd, env: { EDGE_MARK: mark } })
    const m = await until(s, 'echo "at[$(pwd)]$((1+1))"', /at\[(\/[^\]]*)\]2/)
    await Bun.sleep(300)
    s.close()
    return { cwd, at: m[1], ran: existsSync(mark) }
  }
  for (const name of ['x#(touch "$EDGE_MARK")', 'a#Sb', 'plain']) {
    test(`is used literally: ${name}`, async () => {
      const r = await shellIn(name)
      expect(r.ran).toBe(false)
      expect(r.at).toBe(r.cwd)
    })
  }
})

describe('a shell that cannot start', () => {
  async function connect(cwd: () => string, want: (seen: { closed: boolean, output: string }) => boolean) {
    const app = createApp({ logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1', services: { dir: '/nonexistent' }, http: { ...defaultConfig.http, drainTimeout: 250 } } as never }) as any
    apps.push(app)
    terminalSocket(app, '/terminal', { refuse: { open: () => null }, socket: SOCKET, cwd, session: () => 's', env: () => shellEnv() })
    await app.start()
    const ws = new WebSocket(`ws://127.0.0.1:${app.http.port}/terminal`)
    const seen = { closed: false, output: '' }
    ws.onmessage = e => { seen.output += String(e.data) }
    ws.onclose = () => { seen.closed = true }
    await waitFor(() => want(seen))
    const out = { closed: seen.closed, output: seen.output.length }
    ws.close()
    return out
  }
  test('closes the socket when the folder is gone', async () => {
    expect((await connect(() => join(tmp, 'deleted'), s => s.closed)).closed).toBe(true)
  })
  test('closes the socket when cwd() throws', async () => {
    expect((await connect(() => { throw new Error('no folder') }, s => s.closed)).closed).toBe(true)
  })
  test('a real folder gets a shell', async () => {
    const r = await connect(() => tmp, s => s.output.length > 0)
    expect(r.closed).toBe(false)
    expect(r.output).toBeGreaterThan(0)
  })
})

describe('without tmux', () => {
  const alive = (p: number) => { try { process.kill(p, 0); return true } catch { return false } }

  async function withShell(end: (s: Sock) => void) {
    const which = Bun.which
    const spy = spyOn(Bun, 'which').mockImplementation((c: string, o?: any) => c === 'tmux' ? null : which(c, o))
    const was = process.env.SHELL
    process.env.SHELL = '/bin/bash'
    let pid = 0
    try {
      const s = await open({ session: 's' })
      pid = Number((await until(s, 'echo "pid[$$]"', /pid\[(\d+)\]/))[1])
      end(s)
      return await waitFor(() => !alive(pid))
    } finally {
      spy.mockRestore()
      if (was === undefined) delete process.env.SHELL
      else process.env.SHELL = was
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL')
    }
  }
  type Sock = Awaited<ReturnType<typeof open>>

  test('closing the socket ends the shell', async () => {
    expect(await withShell(s => s.close())).toBe(true)
  })
  test('exit ends the shell', async () => {
    expect(await withShell(s => s.type('exit\r'))).toBe(true)
  })
})

// ─── Devtools ─────────────────────────────────────────────────────────────

async function console_(opts: { redact?: string[], before?: (app: any) => void, services?: any[] } = {}) {
  const app = createApp({ logLevel: 'silent', config: { port: 0, hostname: '127.0.0.1', services: { dir: '/nonexistent' } } as never }) as any
  opts.before?.(app)
  app.configure(devtools({ port: 0, redact: opts.redact }))
  for (const s of opts.services ?? []) app.services.register(s)
  await app.start()
  apps.push(app)
  return { app, base: app._devtools.url.replace('localhost', '127.0.0.1').replace(/\/$/, '') as string }
}

describe('devtools redact', () => {
  test('replaces named values in the event feed', async () => {
    const { app, base } = await console_({ redact: ['ssn'] })
    app.events.emit('lead.created', { lead: { ssn: '111-22-3333' }, token: 'tok_live', name: 'ana' })
    const body = await (await fetch(base + '/api/state')).text()
    expect(body).toContain('lead.created')
    expect(body).not.toContain('111-22-3333')
    expect(body).not.toContain('tok_live')
  })
})

describe('the devtools Host header', () => {
  async function ask(host: (own: string) => string) {
    const ran: number[] = []
    const notes = createService({ name: 'notes', model: null, methods: ['remove'], async remove() { ran.push(1); return { ok: true } } } as never)
    const { base } = await console_({ services: [notes] })
    const own = new URL(base).host
    const name = host(own)
    const get = await fetch(base + '/api/state', { headers: { host: name } })
    const post = await fetch(base + '/api/call', { method: 'POST', headers: { host: name, 'sec-fetch-site': 'same-origin', origin: `http://${name}` }, body: JSON.stringify({ method: 'notes.remove', args: ['1'] }) })
    return { get: get.status, post: post.status, ran: ran.length }
  }
  test('that is not a loopback name is refused', async () => {
    expect(await ask(() => 'evil.example:5503')).toEqual({ get: 403, post: 403, ran: 0 })
  })
  for (const name of ['localhost:9', '[::1]:5503', 'app.localhost:5503']) {
    test(`${name} is answered`, async () => {
      expect(await ask(() => name)).toEqual({ get: 200, post: 200, ran: 1 })
    })
  }
  test("the console's own is answered", async () => {
    expect(await ask(own => own)).toEqual({ get: 200, post: 200, ran: 1 })
  })
})

describe('a job id in a devtools path', () => {
  // find/retry match the id exactly, as the queue's SQL does.
  async function ask(id: string) {
    const has = (x: string) => x === id
    const jobs = { list: () => [], find: (x: string) => has(x) ? { id } : null, retry: async (x: string) => has(x), cancel: async (x: string) => has(x), dispatch: async () => 'd1' }
    const { base } = await console_({ before: a => a.own('jobs', jobs) })
    // as cli/core/live-view.js sends it
    const enc = encodeURIComponent(id)
    const one = await fetch(`${base}/api/jobs/${enc}`)
    const retry = await (await fetch(`${base}/api/jobs/${enc}/retry`, { method: 'POST' })).json() as { ok: boolean }
    return [one.status, retry.ok]
  }
  test('holding a colon is found and retried', async () => {
    expect(await ask('backfill:ship:0:')).toEqual([200, true])
  })
  test('that is plain is found and retried', async () => {
    expect(await ask('abc123')).toEqual([200, true])
  })
})
