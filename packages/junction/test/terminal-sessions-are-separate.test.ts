// test/terminal-sessions-are-separate.test.ts
//
// Sessions of one tmux server do not reach each other: ending one ends only
// that one, and each shell holds its own caller's environment. A wrapper named
// tmux drops the code's `-L` for a private socket, so no other server is asked.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join }   from 'node:path'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { endShell, terminalSocket } from '../src/terminal/index.ts'

const real = Bun.which('tmux')
const NAME = `junction-separate-${process.pid}`

describe.skipIf(!real)('terminal sessions on one server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'junction-term-'))
  const wrapper = join(dir, 'tmux')
  const run = (...a: string[]) => Bun.spawnSync([wrapper, ...a], { cwd: dir, env: env() })
  const alive = (s: string) => run('has-session', '-t', '=' + s).exitCode === 0
  const env = (extra: Record<string, string> = {}) =>
    ({ PATH: process.env.PATH!, HOME: dir, SHELL: '/bin/bash', HISTFILE: '/dev/null', ...extra })
  let spies: { mockRestore(): void }[] = []

  beforeAll(() => {
    writeFileSync(wrapper, `#!/bin/sh\n[ "$1" = "-L" ] && shift 2\nunset TMUX\nexec ${real} -L ${NAME} -f /dev/null "$@"\n`)
    chmodSync(wrapper, 0o755)
    const which = Bun.which
    spies = [spyOn(Bun, 'which').mockImplementation((c: string, o?: any) => c === 'tmux' ? wrapper : which(c, o))]
  })
  afterAll(() => {
    run('kill-server')
    for (const spy of spies) spy.mockRestore()
    rmSync(join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.()}`, NAME), { force: true })
    rmSync(dir, { recursive: true, force: true })
  })

  /** One socket on the public handler set, with a real pty behind it. */
  async function open(session: string, extra: Record<string, string> = {}, tmux?: string[][]) {
    let handlers: any
    terminalSocket({ ws(_p: string, h: any) { handlers = h } }, '/t', {
      refuse: { open: () => null }, session: () => session, cwd: () => dir, env: () => env(extra), tmux,
    })
    const sock = { out: '', closed: [] as unknown[], ctx: null as any, type: (i: string) => handlers.message(sock.ctx, JSON.stringify({ i })), close: () => handlers.close(sock.ctx) }
    sock.ctx = { query: { cols: '200', rows: '40' }, route: {}, headers: {}, locals: {}, send: (d: string) => { sock.out += d }, close: (...a: unknown[]) => { sock.closed = a } }
    await handlers.open(sock.ctx)
    return sock
  }

  /** Types `line` until the output matches, since keys sent before the shell is up are dropped. */
  async function ask(sock: Awaited<ReturnType<typeof open>>, line: string, answer: RegExp) {
    for (let i = 0; i < 16; i++) {
      sock.out = ''
      sock.type(line + '\r')
      await Bun.sleep(250)
      const m = answer.exec(sock.out)
      if (m) return m[1]
    }
    throw new Error('no answer: ' + JSON.stringify(sock.out.slice(-300)))
  }
  const who = 'echo "who[$WHO|${ONLY_ALICE-unset}]$((1+1))"'
  const WHO = /who\[([^\]$]*)\]2/

  test('each session holds its own caller\'s environment and no other\'s', async () => {
    const a = await open('alice', { WHO: 'alice', ONLY_ALICE: 'secret' })
    expect(await ask(a, who, WHO)).toBe('alice|secret')
    const b = await open('bob', { WHO: 'bob' })
    expect(await ask(b, who, WHO)).toBe('bob|unset')
    a.close(); b.close()
  })

  test('a socket that reattaches leaves the session\'s shell as it was', async () => {
    const a = await open('alice', { WHO: 'someone-else' })
    expect(await ask(a, who, WHO)).toBe('alice|secret')
    a.close()
  })

  test('a pane split later holds the session\'s environment', async () => {
    const b = await open('bob')
    run('split-window', '-t', '=bob:', `printf %s "$WHO/\${ONLY_ALICE-unset}" > '${join(dir, 'split')}'`)
    for (let i = 0; i < 40 && !(await Bun.file(join(dir, 'split')).exists()); i++) await Bun.sleep(50)
    await Bun.sleep(50)
    expect(await Bun.file(join(dir, 'split')).text()).toBe('bob/unset')
    b.close()
  })

  test('a value arrives as written and never on a command line', async () => {
    const odd = 'a "b" \'c\' $HOME #{session_name} ; \\ ~ \n\tz-end'
    const argvs: string[] = []
    const { spawn, spawnSync } = Bun
    const seen = [
      spyOn(Bun, 'spawn').mockImplementation(((argv: string[], o: any) => { argvs.push(argv.join(' ')); return spawn(argv, o) }) as never),
      spyOn(Bun, 'spawnSync').mockImplementation(((argv: string[], o: any) => { argvs.push(argv.join(' ')); return spawnSync(argv, o) }) as never),
    ]
    const s = await open('odd', { ODD: odd })
    for (const spy of seen) spy.mockRestore()
    expect(s.closed).toEqual([])
    expect(argvs.join('\n')).not.toContain('z-end')
    const got = await ask(s, 'echo "b64[$(printf %s "$ODD" | base64 -w0)]"', /b64\[([A-Za-z0-9+/=]{20,})\]/)
    expect(Buffer.from(got!, 'base64').toString()).toBe(odd)
    s.close()
  })

  test('the app\'s tmux commands apply to the session being made', async () => {
    const s = await open('styled', { WHO: 'x' }, [['set-option', '-g', 'default-terminal', 'screen']])
    expect(await ask(s, 'echo "term[$TERM]$((1+1))"', /term\[([^\]$]*)\]2/)).toBe('screen')
    s.close()
  })

  test('a tmux that cannot make the session closes the socket with why', async () => {
    const s = await open('broken', {}, [['no-such-command']])
    expect(s.closed[0]).toBe(1011)
    expect(String(s.closed[1])).toContain('tmux 3.2 or newer')
    expect(alive('broken')).toBe(false)
  })

  test('ending a shell that does not exist leaves a longer name alone', () => {
    run('new-session', '-d', '-s', 'app10')
    endShell('any', 'app1')
    expect(alive('app10')).toBe(true)
  })

  test('control: ending an exact name ends it', () => {
    run('new-session', '-d', '-s', 'carol')
    endShell('any', 'carol')
    expect(alive('carol')).toBe(false)
    expect(alive('app10')).toBe(true)
  })
})
