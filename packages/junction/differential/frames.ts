// The sockets of the differential run's frames layer: one per principal, each
// joined to every channel, and a barrier that says when everything a write
// owed has arrived.
//
// A frame is graded per recipient in its own async work, so a later write's
// frame can leave before an earlier one's. The barrier therefore waits twice:
// for every graded send the app has started to finish, then for a marker row
// written after them to reach every socket. No frame is waited for by time.

export const MARK = '\n\nmodel Mark {\n  id Int @id\n  n  Int @default(0)\n  @@gate(0.0.0.0)\n}'
export const MARK_SERVICE = 'mark'

export type Frame = { event: string; data: unknown }

const turn = () => new Promise<void>(resolve => setImmediate(resolve))

// Every graded send the manager starts, so the barrier can wait for them.
function watchSends(manager: any) {
  const pending = new Set<Promise<unknown>>()
  for (const name of ['sendGraded', 'announce']) {
    const real = manager[name].bind(manager)
    manager[name] = (...args: unknown[]) => {
      const sent = Promise.resolve(real(...args)).catch(() => {})
      pending.add(sent)
      sent.then(() => pending.delete(sent))
      return sent
    }
  }
  return async () => {
    // Three quiet turns: litestone hands the tap a write a turn after it, and a
    // regrade is sent a turn after that.
    for (let quiet = 0; quiet < 3;) {
      if (pending.size) { await Promise.all(pending); quiet = 0 } else { await turn(); quiet++ }
    }
  }
}

export type Listener = { as: unknown; only?: string }

async function socketFor(port: number, token: string | null, only?: string) {
  const url  = `ws://127.0.0.1:${port}/ws${only ? `?only=${only}` : ''}`
  const sock = new WebSocket(url, { protocols: token ? ['fjs', `fjs.bearer.${token}`] : ['fjs'] } as any)
  const events: Frame[] = []
  let connected = false, closed: string | null = null
  sock.onmessage = (e: MessageEvent) => {
    const f = JSON.parse(String(e.data))
    if (f.type === 'connected') connected = true
    if (f.type === 'event') events.push({ event: f.event, data: f.data })
  }
  sock.onclose = (e: CloseEvent) => { closed = `${e.code} ${e.reason}` }
  for (let i = 0; i < 4000 && !connected && !closed; i++) await turn()
  if (!connected) throw new Error(`a socket did not connect: ${closed ?? 'no connected frame'}`)
  return { sock, events }
}

/** The connection hook: every channel, or the one the socket asked for, and the marker's always. */
export function joinAs(names: string[]) {
  return (a: any) => {
    a.channels.on('connection', (_session: unknown, conn: any) => {
      const only = conn.data?.query?.only
      for (const name of names) if (!only || name === only || name === MARK_SERVICE) a.channel(name).join(conn)
    })
  }
}

// `tokenOf` is how a principal travels.
export async function openSockets(o: { app: any; db: any; port: number; listeners: Listener[]; tokenOf: (as: unknown) => string }) {
  const drained = watchSends(o.app.channels)
  const sys = o.db.asSystem()
  await sys.mark.create({ data: { id: 1 } })
  const socks = []
  for (const l of o.listeners) socks.push(await socketFor(o.port, l.as == null ? null : o.tokenOf(l.as), l.only))
  let n = 0

  const isMark = (f: Frame, mine: number) => f.event === `${MARK_SERVICE} updated` && (f.data as any)?.n === mine

  // Answers the marker's number, which a client of its own can wait to hear.
  async function settle(): Promise<number> {
    await drained()
    const mine = ++n
    await sys.mark.update({ where: { id: 1 }, data: { n: mine } })
    for (let i = 0; i < 20000; i++) {
      if (socks.every(s => s.events.some(f => isMark(f, mine)))) return mine
      await turn()
    }
    throw new Error('the marker frame did not reach every socket')
  }

  return {
    settle,
    clear() { for (const s of socks) s.events.length = 0 },
    // What each socket was sent, in the order of `listeners`, the marker left out.
    heard: () => socks.map(s => s.events.filter(f => !f.event.startsWith(`${MARK_SERVICE} `))),
    close() { for (const s of socks) s.sock.close() },
  }
}
