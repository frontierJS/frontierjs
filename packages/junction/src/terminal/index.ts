// terminal/index.ts — a shell on this machine, over a raw socket (`FJS-D2125`).
//
// The server half of an integrated terminal: Bun's own PTY (no native addon),
// streamed to xterm.js in the page (`@frontierjs/ui/components/display/Terminal.mesa`).
//
//   ← text               what the terminal wrote
//   → { i }              keystrokes, a paste
//   → { r: [cols, rows] } the pane was resized
//   ?cols=&rows=         the size at the upgrade
//
// This is the same power as the operator's own login shell, so a mount names
// its refusal or does not mount: a forgotten check is a shell for whoever can
// reach the port, and nothing downstream would notice.
//
// With tmux on PATH the shell is a tmux session on the app's own tmux server
// (`-L <socket>`), so a closed socket — a tab switch, a reload, a `bun --watch`
// restart — kills only the tmux CLIENT and the next socket reattaches to the
// same shell. The operator's ~/.tmux.conf still applies, but the
// `default-terminal` set here does not reach their other sessions; without it
// tmux hands the shell TERM=screen, eight colors. Without tmux the shell dies
// with its socket.

import { statSync }                    from 'node:fs'
import type { WsContext, WsHandlerSet } from '../transport/types.ts'
import type { WsRouteOptions }          from '../transport/http.ts'

/** What `refuse.open` answers to close a socket it will not give a shell. */
export interface TerminalRefusal { code: number, reason: string }

type Awaitable<T> = T | Promise<T>

export interface TerminalOptions {
  /**
   * Who may not have a shell. `upgrade` runs before the socket is accepted —
   * a string is a 403 with that body, a Response goes out as is; `open` runs
   * once it is, with the session read — a refusal closes it with its code.
   * Null or undefined lets the caller through. At least one is required.
   */
  refuse:  {
    upgrade?: (req: Request) => string | Response | null | undefined
    open?:    (ctx: WsContext) => Awaitable<TerminalRefusal | null | undefined>
  }
  /** The folder the shell starts in. Runs after `refuse.open` let the socket through. */
  cwd:     (ctx: WsContext) => string
  /** The tmux session the socket attaches to; one per shell that should outlive its socket. */
  session: (ctx: WsContext) => string
  /** The child's environment, before TERM and COLORTERM are set. A new tmux session holds these and no others. */
  env:     (ctx: WsContext) => Record<string, string | undefined>
  /** The tmux server's name (`tmux -L <socket>`), so the app's sessions are not the operator's. */
  socket?: string
  /**
   * tmux commands run on the server each time a socket attaches (and once more
   * before a session is made, so its first pane has them), after the
   * operator's ~/.tmux.conf, so they win over it: each an argv without the
   * `tmux` itself, e.g. `['set-option', '-g', 'pane-border-style', 'fg=#444']`.
   */
  tmux?: string[][]
}

interface AppWs { ws(path: string, handlers: WsHandlerSet, opts?: WsRouteOptions): unknown }

type Pty = ReturnType<typeof Bun.spawn> & { terminal?: { write(d: string): void, resize(c: number, r: number): void, close(): void } }

const DEFAULT_SOCKET = 'frontier'

export const clampCols = (n: unknown) => clamp(n, 2, 500, 80)
export const clampRows = (n: unknown) => clamp(n, 2, 200, 24)

function clamp(n: unknown, lo: number, hi: number, fallback: number) {
  const v = Math.floor(Number(n))
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback
}

// tmux refuses `.` and `:` in a session name. A name that had anything replaced
// carries a digest of the original after a `+`, which no untouched name can
// hold: without it `a.b` and `a_b` are one shell, and one caller reads another's.
function safe(session: string): string {
  const clean = session.replace(/[^A-Za-z0-9_-]/g, '_')
  if (clean === session) return session
  const digest = new Bun.CryptoHasher('sha256').update(session).digest('hex').slice(0, 16)
  return `${clean}+${digest}`
}

// tmux expands formats in `new-session -c`, so a folder named `#(cmd)` runs it.
const literal = (path: string) => path.replaceAll('#', '##')

// A close reason holds 123 bytes; streaming mode drops a character cut in half.
const closeReason = (why: string) => new TextDecoder().decode(Buffer.from(why).subarray(0, 120), { stream: true })

// A bare `-t name` also matches any session the name is a prefix of. A command
// that takes a window or a pane needs the trailing `:` to read it as a session.
const exact = (session: string) => `=${safe(session)}`

// A pane made narrower rewraps its lines, and tmux keeps the cursor on the row it
// was on, so the rows a wrap adds push the top of the screen into history even
// with the pane empty below the prompt: the start of a long prompt goes out of
// sight. `resize-pane -T` pulls those rows back. It runs on every pane of the
// session's window after anything that narrows one: the browser resizing the
// terminal (client-resized), a pane resize, a split. A pane in copy mode, or
// in a full-screen program's alternate screen (no history), is left as it is.
//
// The `resize-pane -T` runs from a shell, as a tmux CLI client, and a client's command
// fires its after- hook where a hook's own commands do not: each one fires
// after-resize-pane again, which untrims every pane again, doubling until the server
// dies of it. So the hook takes a lock first, natively, and the shell drops it when the
// panes are done: `if-shell -F` reads it in the same command queue that fired the hook,
// so the hooks the untrim's own resizes fire see it held and do nothing.
const RESIZE_HOOKS = ['client-resized', 'after-resize-pane', 'after-split-window']
const LOCK = '@fjs_untrim'
const untrim = (tmux: string) => {
  const t = `${tmux} -S '#{socket_path}'`
  const each = `${t} list-panes -t '=#{session_name}:' -F '##{pane_id}' | xargs -rn1 ${t} resize-pane -T -t; ${t} set-option -gu ${LOCK}`
  return `if-shell -F '#{${LOCK}}' '' { set-option -g ${LOCK} 1 ; run-shell -b "${each}" }`
}

// What a server needs before it makes a pane.
const setup = (tmux: string, socket: string) => [
  tmux, '-L', socket, 'start-server', ';', 'set-option', '-s', 'default-terminal', 'tmux-256color', ';',
  ...RESIZE_HOOKS.flatMap((hook) => ['set-hook', '-g', hook, untrim(tmux), ';']),
]

/** The argv a socket spawns: tmux attached-or-created when tmux is on PATH, a login shell when it is not. */
export function shellArgv(socket: string, session: string, cwd: string, extra: string[][] = []): string[] {
  const tmux = Bun.which('tmux')
  if (!tmux) return [process.env.SHELL || '/bin/bash', '-l']
  return [...setup(tmux, socket), ...extra.flatMap((cmd) => [...cmd, ';']),
          'new-session', '-A', '-s', safe(session), '-c', literal(cwd)]
}

// One word of a tmux command file: nothing in it is expanded, split or run.
const word = (value: string) => '"' + value
  .replace(/[\\"$]/g, '\\$&')
  .replace(/[\x00-\x1f\x7f]/g, (c) => '\\' + c.charCodeAt(0).toString(8).padStart(3, '0')) + '"'

interface NewSession {
  socket: string, session: string, cwd: string, extra: string[][]
  env:    Record<string, string | undefined>
  cols:   number, rows: number
}

/**
 * Make the session, when there is none, holding this caller's environment and
 * no other. Answers why it could not, or null.
 *
 * A pane is given the server's global environment under the session's own, and
 * the global one is whatever the first caller had, so it is emptied and every
 * variable is set on the session. The values go to tmux on stdin: `-e` on a
 * command line shows them to every user in `ps` for as long as it runs.
 */
function createSession(tmux: string, { socket, session, cwd, extra, env, cols, rows }: NewSession): string | null {
  const run = (argv: string[], stdin?: Buffer) =>
    Bun.spawnSync(argv, { cwd, env, stdin: stdin ?? 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 10_000 })
  const has = () => run([tmux, '-L', socket, 'has-session', '-t', exact(session)]).exitCode === 0
  if (has()) return null

  const own = Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !/^TMUX(_PANE)?$/.test(e[0]))
  const names = new Set(own.map(([name]) => name))
  const held = run([tmux, '-L', socket, 'show-environment', '-g'])
  if (held.exitCode === 0) {
    for (const line of held.stdout.toString().split('\n')) {
      const name = /^-(.+)$|^([^=]+)=/.exec(line)
      if (name) names.add(name[1] ?? name[2])
    }
  }

  const script = [
    ...[...names].map((name) => `set-environment -g -u ${word(name)}`),
    ...extra.map((cmd) => cmd.map(word).join(' ')),
    ['new-session', '-d', '-s', safe(session), '-x', String(cols), '-y', String(rows), '-c', word(literal(cwd)),
      ...own.flatMap(([name, value]) => ['-e', word(`${name}=${value}`)])].join(' '),
  ].join('\n') + '\n'
  const made = run([...setup(tmux, socket), 'source-file', '-'], Buffer.from(script))
  if (has()) return null
  return `tmux 3.2 or newer could not start the shell: ${made.stderr.toString().trim()}`
}

/** End a session's shell, if it has one — a shell left in a folder that is gone. Quiet when there is none or no tmux. */
export function endShell(socket: string, session: string): void {
  const tmux = Bun.which('tmux')
  if (tmux) Bun.spawnSync([tmux, '-L', socket, 'kill-session', '-t', exact(session)], { stdout: 'ignore', stderr: 'ignore' })
}

/** Mount a terminal socket at `path`. Throws when `refuse` names no check. */
export function terminalSocket(app: AppWs, path: string, opts: TerminalOptions): void {
  const refuse = opts?.refuse
  if (!refuse || (typeof refuse.upgrade !== 'function' && typeof refuse.open !== 'function'))
    throw new Error(`terminalSocket('${path}'): \`refuse\` must name an upgrade or an open check — a shell on this machine has no permissive default`)
  const socket = opts.socket || DEFAULT_SOCKET

  const handlers: WsHandlerSet = {
    async open(ctx) {
      const no = await refuse.open?.(ctx)
      if (no) return ctx.close(no.code, no.reason)
      // A throw here leaves a socket open with no shell and nothing said.
      try {
        const cwd = opts.cwd(ctx)
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`no folder at ${cwd}`)
        // A UTF-8 character split across two reads must not become two U+FFFDs.
        const decoder = new TextDecoder()
        const session = opts.session(ctx)
        const env = { ...opts.env(ctx), TERM: 'xterm-256color', COLORTERM: 'truecolor' }
        const cols = clampCols(ctx.query.cols)
        const rows = clampRows(ctx.query.rows)
        const tmux = Bun.which('tmux')
        if (tmux) {
          const failed = createSession(tmux, { socket, session, cwd, env, cols, rows, extra: opts.tmux ?? [] })
          if (failed) return ctx.close(1011, closeReason(failed))
        }
        const proc = Bun.spawn(shellArgv(socket, session, cwd, opts.tmux), {
          cwd,
          env,
          terminal: {
            cols,
            rows,
            data(_t: unknown, bytes: Uint8Array) { ctx.send(decoder.decode(bytes, { stream: true })) },
          },
        } as Parameters<typeof Bun.spawn>[1]) as Pty
        ctx.locals.proc = proc
        proc.exited.then(code => ctx.close(1000, `exited ${code}`))
      } catch (err) {
        ctx.close(1011, closeReason(`could not start the shell: ${err instanceof Error ? err.message : err}`))
      }
    },

    message(ctx, msg) {
      const proc = ctx.locals.proc as Pty | undefined
      if (!proc?.terminal) return
      let frame: { i?: unknown, r?: unknown }
      try { frame = JSON.parse(String(msg)) } catch { return }
      if (!frame || typeof frame !== 'object') return
      if (typeof frame.i === 'string') proc.terminal.write(frame.i)
      if (Array.isArray(frame.r)) proc.terminal.resize(clampCols(frame.r[0]), clampRows(frame.r[1]))
    },

    close(ctx) {
      // tmux: the client goes and the session stays for the next socket.
      // SIGHUP, because an interactive bash (no tmux) ignores SIGTERM.
      const proc = ctx.locals.proc as Pty | undefined
      proc?.kill('SIGHUP')
      proc?.terminal?.close()
    },
  }

  app.ws(path, handlers, {
    // Typing and a held key are many small frames; the default 100/s would
    // close the socket under a key repeat.
    limits:  { maxFramesPerSecond: 0, maxInFlight: 0 },
    upgrade: req => {
      const no = refuse.upgrade?.(req)
      if (typeof no === 'string') return new Response(no, { status: 403 })
      if (no) return no
    },
  })
}
