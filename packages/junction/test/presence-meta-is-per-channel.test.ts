import { test, expect, afterEach } from 'bun:test'
import { mkApp, ws, sleep, stopAll } from './request-path-kit.ts'
afterEach(stopAll)

const META = { cursor: 'private-doc-1' }

/** The member entry for `userId` in `channel`, as told to socket `s` by its presence frames. Polls up to 2s. */
async function told(s: any, channel: string, userId: string) {
  for (const end = Date.now() + 2000; Date.now() < end; await sleep(10))
    for (const f of s.frames) {
      if (f.type !== 'event' || f.event !== 'presence:diff' || f.data.channelId !== channel) continue
      const m = f.data.joined.find((m: any) => m.userId === userId)
      if (m) return m
    }
  return undefined
}

// u5 joins doc:1 (with meta when `withMeta`) then lobby, without meta. u6 is in the lobby only, u7 in doc:1 only.
async function run(withMeta: boolean) {
  const { app, port } = await mkApp({
    channels: { presence: true },
    join: (app, conn, session) => {
      if (session?.id === '6') app.channel('lobby').join(conn)
      if (session?.id === '7') app.channel('doc:1').join(conn)
      if (session?.id === '5') {
        app.channel('doc:1').join(conn, withMeta ? { meta: META } : undefined)
        app.channel('lobby').join(conn)
      }
    },
  })
  const lobbyWatcher = await ws(port, 'u6'), docWatcher = await ws(port, 'u7')
  await ws(port, 'u5')
  return { app, lobbyWatcher, docWatcher }
}

test('form a: meta given for doc:1 is not published in the lobby, joined after it with no meta', async () => {
  // Control: with no meta anywhere, the lobby is told {}.
  const plain = await run(false)
  expect((await told(plain.lobbyWatcher, 'lobby', '5'))?.meta).toEqual({})

  const { app, lobbyWatcher, docWatcher } = await run(true)
  // Controls: doc:1's own member gets the meta, and the lobby watcher gets nothing about doc:1.
  expect((await told(docWatcher, 'doc:1', '5'))?.meta).toEqual(META)
  const seen = await told(lobbyWatcher, 'lobby', '5')
  expect(seen).toBeDefined()
  expect(lobbyWatcher.frames.filter((f: any) => f.data?.channelId === 'doc:1')).toEqual([])
  expect(app.channel('doc:1').connections.size).toBe(2)   // u6 is not in it

  // The lobby join named no meta.
  expect(seen.meta).toEqual({})
}, 20000)
