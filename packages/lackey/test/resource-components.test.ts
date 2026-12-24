// The panel the package ships through `./resource/*.mesa` (Phase 3). Three
// things go wrong quietly and are graded here: a file the export map does not
// reach, a clean compile whose module does not parse (Invariant 15), and a
// fold of the channel's events that leaves a thread busy, drops a streamed
// answer, or shows an approval the server already decided. The browser half
// (a Window at 390px, a click on Approve) is the drive's.

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dir, '..')
const pkg  = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

const exported = (name: string) => join(root, pkg.exports['./resource/*.mesa'].replace('*', name))

// The workspace's compiler by path: `@frontierjs/mesa` resolves to an install-time copy.
const { compileSource } = await import(join(root, '..', 'mesa', 'src', 'compiler.js'))
const transpiler = new Bun.Transpiler({ loader: 'js' })
const T: any = await import(join(root, 'resource', 'thread.js'))

const COMPONENTS = ['LackeyPanel', 'ApprovalCard', 'MessageMenu', 'ThreadList']
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

describe('resource/ export map', () => {
  test('exports ./resource/*.mesa, ships resource/, and peers on mesa and ui', () => {
    expect(pkg.exports['./resource/*.mesa']).toBe('./resource/*.mesa')
    expect(pkg.files).toContain('resource')
    expect(Object.keys(pkg.peerDependencies)).toEqual(expect.arrayContaining(['@frontierjs/mesa', '@frontierjs/ui']))
  })

  test('every .mesa in resource/ is one this suite compiles', () => {
    const found = readdirSync(join(root, 'resource')).filter(f => f.endsWith('.mesa')).map(f => f.slice(0, -5)).sort()
    expect(found).toEqual([...COMPONENTS].sort())
  })
})

describe('resource/*.mesa compile', () => {
  for (const name of COMPONENTS) {
    test(`${name}.mesa compiles clean and its output parses as JS`, async () => {
      const warnings: string[] = []
      const ctx = await compileSource(readFileSync(exported(name), 'utf8'), {
        filename: `resource/${name}.mesa`,
        warning:  (w: any) => warnings.push(w.message ?? String(w)),
      })
      expect(ctx.analysis?.errors ?? []).toEqual([])
      expect(warnings).toEqual([])
      expect(() => transpiler.transformSync(ctx.result)).not.toThrow()
    })
  }

  test('no component holds a resource or reaches past the proxy it was handed', () => {
    const code = readdirSync(join(root, 'resource')).map(f => stripComments(readFileSync(join(root, 'resource', f), 'utf8'))).join('\n')
    expect(code).not.toMatch(/createResource|tethered\(|import[^\n]*getClient/)
    // The package root is server code; a browser import of it pulls the loop into the bundle.
    expect(code).not.toMatch(/from '\.\.\/src|@frontierjs\/lackey'/)
  })
})

// ─── the helper ────────────────────────────────────────────────────────────

const THREAD = { id: 7, title: 'Milk', isPinned: false, archivedAt: null, busy: false }
const ev = (type: string, more: Record<string, unknown> = {}) => ({ type, userId: 'alice', threadId: 7, ...more })
const approval = (status: string, more: Record<string, unknown> = {}) => ({
  id: 3, threadId: 7, toolUseId: 'toolu-2', toolName: 'notes_create', args: { data: { body: 'x' } },
  summary: 'Create a note', costNote: null, status, outcome: null, createdAt: '2026-01-01T00:00:00.000Z', decidedAt: null, ...more,
})
const getAnswer = (more: Record<string, unknown> = {}) => ({
  thread: THREAD, busy: false, usage: { today: 0 }, approvals: [],
  messages: [{ id: 1, role: 'user', text: 'Find my milk note', context: null, createdAt: '' }],
  ...more,
})
const proxy = () => {
  const handlers = new Map<string, Set<Function>>()
  const reconnects = new Set<Function>()
  return {
    handlers,
    reconnects,
    onReconnected(fn: Function) { reconnects.add(fn); return () => reconnects.delete(fn) },
    reconnect() { for (const fn of [...reconnects]) fn({ downMs: 1 }) },
    find: async () => [], get: async () => getAnswer(), invoke: async () => ({}),
    on(type: string, fn: Function) { if (!handlers.has(type)) handlers.set(type, new Set()); handlers.get(type)!.add(fn); return () => handlers.get(type)!.delete(fn) },
    fire(type: string, data: unknown) { for (const fn of handlers.get(type) ?? []) fn(data) },
  }
}

describe('thread.js: the service proxy', () => {
  test('the whole client is refused by name, and so is nothing', () => {
    expect(() => T.assertLackey({ service: () => ({}) })).toThrow(/service proxy.*not the client/)
    expect(() => T.assertLackey(null)).toThrow(TypeError)
    expect(() => T.assertLackey(proxy())).not.toThrow()
  })

  test('subscribe hears every event the plugin sends, typed, and one call stops them all', () => {
    const p = proxy()
    const heard: any[] = []
    const off = T.subscribe(p, (e: any) => heard.push(e))
    expect([...p.handlers.keys()].sort()).toEqual([...T.EVENTS].sort())
    p.fire('text.delta', ev('text.delta', { text: 'Hi' }))
    expect(heard).toEqual([expect.objectContaining({ type: 'text.delta', threadId: 7, text: 'Hi' })])
    off()
    p.fire('text.delta', ev('text.delta', { text: 'again' }))
    expect(heard.length).toBe(1)
  })

  test('a reconnect is heard through the proxy, spread, and stopping drops a re-read still waiting', async () => {
    const p = proxy()
    let heard = 0
    const off = T.onReconnect(p, () => { heard++ }, 5)
    p.reconnect()
    expect(heard).toBe(0)
    await new Promise(r => setTimeout(r, 20))
    expect(heard).toBe(1)

    p.reconnect()
    off()
    await new Promise(r => setTimeout(r, 20))
    expect(heard).toBe(1)
    expect(p.reconnects.size).toBe(0)
  })

  test('a proxy that cannot say the socket came back is refused', () => {
    const { onReconnected, ...old } = proxy()
    expect(() => T.assertLackey(old)).toThrow(TypeError)
  })

  test('only the newest read lands', async () => {
    const answers: Array<(v: string) => void> = []
    const read = T.latest(() => new Promise<string>(r => answers.push(r)))
    const first = read(7), second = read(8)
    answers[1]!('eight'); answers[0]!('seven')
    expect(await second).toBe('eight')
    expect(await first).toBeNull()
  })

  test('find answers the envelope or the array', () => {
    expect(T.threadsOf([THREAD])).toEqual([THREAD])
    expect(T.threadsOf({ data: [THREAD], total: 1 })).toEqual([THREAD])
    expect(T.threadsOf(null)).toEqual([])
  })
})

describe('thread.js: who a message is for', () => {
  const bots = [{ id: 'a', name: 'Penny' }, { id: 'b', name: 'Penny Lane' }]
  test('@name at the start names a bot, the longest first; anywhere else, or part of a word, names none', () => {
    expect(T.addressed('@penny what is due?', bots)).toEqual({ bot: bots[0], text: 'what is due?' })
    expect(T.addressed('@Penny Lane, hello', bots)).toEqual({ bot: bots[1], text: 'hello' })
    expect(T.addressed('@penny', bots)).toEqual({ bot: bots[0], text: '' })
    for (const text of ['ask @penny', '@pennywise hi', '@nobody hi', 'penny hi', '']) expect(T.addressed(text, bots)).toBeNull()
    expect(T.addressed('@penny hi', [])).toBeNull()
  })
  test('a thread keeps its bot tag when the bot can no longer be asked', () => {
    expect(T.botOf(THREAD)).toBeNull()
    expect(T.botOf({ ...THREAD, bot: { id: 'a', name: null } })).toEqual({ id: 'a', name: 'Unavailable' })
  })
})

describe('thread.js: a scripted turn', () => {
  test('a streamed answer: the person\'s row at once, the deltas as a last row, the row once written, idle at the end', () => {
    let s = T.afterSend(T.empty(), { thread: THREAD, message: { id: 1, role: 'user', text: 'Find my milk note' } })
    expect(s).toMatchObject({ busy: true, thread: { id: 7 } })
    expect(T.viewRows(s).map((r: any) => r.role)).toEqual(['user'])
    s = T.fold(s, ev('turn.started', { messageId: 1 }))
    s = T.fold(s, ev('text.delta', { text: 'You have ' }))
    s = T.fold(s, ev('text.delta', { text: 'one.' }))
    expect(T.viewRows(s).at(-1)).toMatchObject({ role: 'assistant', text: 'You have one.', streaming: true })
    s = T.fold(s, ev('message.added', { messageId: 2, role: 'assistant' }))
    expect(s.streaming).toBe('')
    expect(T.viewRows(s).at(-1)).toMatchObject({ id: 2, text: 'You have one.', provisional: true })
    const done = ev('turn.finished', { status: 'done' })
    expect(T.owesRead(done)).toBe(true)
    s = T.fold(s, done)
    expect(s.busy).toBe(false)
  })

  test('a turn is one row: its calls together, its texts in order, and the same key while it streams and once it is stored', () => {
    const step = (id: string, status: string) => ({ toolUseId: id, name: 'notes_find', summary: 'Searching notes', status })
    const messages = [
      { id: 1, role: 'user', text: 'Find it' },
      { id: 2, role: 'assistant', text: 'Looking.', steps: [step('a', 'ok'), step('b', 'error')] },
      { id: 3, role: 'assistant', text: '', steps: [step('c', 'ok')] },
    ]
    const live = T.turnRows(T.viewRows({ ...T.fromGet(T.empty(), getAnswer({ busy: true, messages })), streaming: 'You have' }))
    const kept = T.turnRows(T.viewRows(T.fromGet(T.empty(), getAnswer({ messages: [...messages, { id: 4, role: 'assistant', text: 'You have one.', steps: [] }, { id: 5, role: 'user', text: 'Thanks' }] }))))
    expect(live.map((r: any) => r.role)).toEqual(['user', 'turn'])
    expect(kept.map((r: any) => r.role)).toEqual(['user', 'turn', 'user'])
    expect(live[1].id).toBe(kept[1].id)
    expect(kept[1].calls.map((c: any) => c.id)).toEqual(['a', 'b', 'c'])
    expect(kept[1].texts.map((t: any) => t.text)).toEqual(['Looking.', 'You have one.'])
    expect(T.stepsLine(kept[1].calls)).toBe('3 steps, 1 did not work')
    expect(T.stepsLine([{ name: 'Searching notes', status: 'done' }])).toBe('1 step')
    expect(T.stepsLine([{ name: 'A', status: 'done' }, { name: 'Searching notes', status: 'running' }])).toBe('Searching notes…')
    expect(T.stepsLine([{ name: 'Creating notes', status: 'waiting' }])).toBe('Creating notes: waiting for you')
  })

  test('copying a turn takes its answers in order and none of its steps; a person\'s message is their words', () => {
    expect(T.copyOf({ role: 'turn', calls: [{ name: 'Reading notes' }], texts: [{ id: 1, text: 'Let me look.' }, { id: 2, text: '**Two** notes.' }] })).toBe('Let me look.\n\n**Two** notes.')
    expect(T.copyOf({ role: 'user', text: 'What notes?' })).toBe('What notes?')
  })

  test('thinking: shown while a turn runs and nothing else says so', () => {
    let s = T.afterSend(T.empty(), { thread: THREAD, message: { id: 1, role: 'user', text: 'Find it' } })
    expect(T.isThinking(s)).toBe(true)
    s = T.fold(s, ev('tool.started', { toolUseId: 'toolu-1', name: 'notes_find' }))
    expect(T.isThinking(s)).toBe(false)
    s = T.fold(s, ev('tool.finished', { toolUseId: 'toolu-1', name: 'notes_find', ok: true }))
    expect(T.isThinking(s)).toBe(true)
    expect(T.isThinking(T.fold(s, ev('approval.requested', { approval: approval('pending') })))).toBe(false)
    s = T.fold(s, ev('text.delta', { text: 'You have ' }))
    expect(T.isThinking(s)).toBe(false)
    s = T.fold(s, ev('turn.finished', { status: 'done' }))
    expect(T.isThinking(s)).toBe(false)
  })

  test('a tool step: running from the channel, done when it finishes, and the server\'s word once the rows have it', () => {
    let s = T.fromGet(T.empty(), getAnswer({ busy: true, messages: [
      { id: 1, role: 'user', text: 'Find it' },
      { id: 2, role: 'assistant', text: '', steps: [{ toolUseId: 'toolu-1', name: 'notes_find', summary: 'Searching notes', status: 'running' }] },
    ] }))
    expect(T.viewRows(s)[1].calls).toEqual([{ id: 'toolu-1', name: 'Searching notes', status: 'running' }])
    s = T.fold(s, ev('tool.finished', { toolUseId: 'toolu-1', name: 'notes_find', ok: true }))
    expect(T.viewRows(s)[1].calls[0].status).toBe('done')
    // A call the rows do not hold yet joins the newest assistant row.
    s = T.fold(s, ev('tool.started', { toolUseId: 'toolu-9', name: 'notes_get' }))
    expect(T.viewRows(s)[1].calls.map((c: any) => [c.id, c.status])).toEqual([['toolu-1', 'done'], ['toolu-9', 'running']])
    s = T.fold(s, ev('tool.started', { toolUseId: 'toolu-10', name: 'oldNotes_tables', summary: 'Using old notes' }))
    s = T.fold(s, ev('tool.finished', { toolUseId: 'toolu-10', name: 'oldNotes_tables', ok: true }))
    expect(T.viewRows(s)[1].calls.at(-1)).toEqual({ id: 'toolu-10', name: 'Using old notes', status: 'done' })
    // The server's settled word beats the channel's.
    s = T.fromGet(s, getAnswer({ busy: true, messages: [
      { id: 1, role: 'user', text: 'Find it' },
      { id: 2, role: 'assistant', text: '', steps: [{ toolUseId: 'toolu-1', name: 'notes_find', summary: 'Searching notes', status: 'error', result: 'refused' }] },
    ] }))
    expect(T.viewRows(s)[1].calls[0]).toEqual({ id: 'toolu-1', name: 'Searching notes: did not work', status: 'failed' })
  })

  test('Step to ToolCalls: waiting and interrupted pass through as ToolCalls states, and interrupted says why', () => {
    expect(T.toCall({ toolUseId: 'a', name: 'n', summary: 'Create a note', status: 'waiting' })).toEqual({ id: 'a', name: 'Create a note', status: 'waiting' })
    expect(T.toCall({ toolUseId: 'b', name: 'n', summary: 'S', status: 'interrupted' })).toMatchObject({ status: 'interrupted', name: expect.stringContaining('may have run') })
    expect(T.toCall({ toolUseId: 'c', name: 'n', summary: 'S', status: 'ok', result: '3 rows' })).toEqual({ id: 'c', name: 'S', status: 'done' })
  })

  test('a parked approval, then resolved: pending first, the decided card says what became of it', () => {
    let s = T.fromGet(T.empty(), getAnswer())
    s = T.fold(s, ev('approval.requested', { approval: approval('pending') }))
    expect(s.approvals).toEqual([approval('pending')])
    s = T.fold(s, ev('approval.resolved', { approval: approval('approved', { outcome: 'Done: created #4' }) }))
    expect(s.approvals.length).toBe(1)
    expect(T.decidedLine(s.approvals[0])).toBe('Done.')
    expect(T.decidedLine(approval('failed', { outcome: 'Failed: stopped before it ran.' }))).toBe('Failed: stopped before it ran.')
    expect(T.decidedLine(approval('expired'))).toMatch(/did not run/)
    // Another thread's approval is not this card.
    expect(T.fold(s, { ...ev('approval.requested', { approval: approval('pending', { id: 9 }) }), threadId: 8 })).toBe(s)
  })

  test('a card\'s arguments: every one is a line, whole and in words, and never JSON (FJS-4953)', () => {
    const long = 'Gate code is 4471.\n' + 'x'.repeat(5000)
    const lines = T.argLines({ id: 12, data: { id: 9, clientId: 8, body: long, isPinned: false, dueAt: null, title: '', tagIds: [3, 4], address: { city: 'Mesa', geo: {} }, items: [{ name: 'Mow', qty: 2 }], none: [] } })
    expect(lines.map((l: any) => [l.label, l.text])).toEqual([
      ['Record', '#12'], ['Record', '#9'], ['Client', '#8'], ['Body', long], ['Pinned', 'No'], ['Due At', 'Empty'], ['Title', 'Empty'],
      ['Tag Ids', '3, 4'], ['Address › City', 'Mesa'], ['Address › Geo', 'Empty'], ['Items › 1 › Name', 'Mow'], ['Items › 1 › Qty', '2'], ['None', 'None'],
    ])
    expect(new Set(lines.map((l: any) => l.key)).size).toBe(lines.length)
    expect(T.argLines({ ownerId: 'alice', body: 'x' }).map((l: any) => [l.label, l.text])).toEqual([['Owner', 'alice'], ['Body', 'x']])
    expect(T.argLines({ data: 'raw' })).toEqual([{ key: 'data', label: 'Data', text: 'raw' }])
    expect(T.argLines('raw')).toEqual([{ key: '', label: 'Details', text: 'raw' }])
    for (const none of [null, undefined, {}, { data: {} }]) expect(T.argLines(none)).toEqual([])
  })

  test('a stop: the turn ends stopped and the next read drops what streamed', () => {
    let s = T.fromGet(T.empty(), getAnswer({ busy: true }))
    s = T.fold(s, ev('text.delta', { text: 'Half an ans' }))
    s = T.fold(s, ev('turn.finished', { status: 'stopped' }))
    expect(s.busy).toBe(false)
    s = T.fromGet(s, getAnswer({ messages: [...getAnswer().messages, { id: 3, role: 'systemNote', text: 'Stopped.' }] }))
    expect(s.streaming).toBe('')
    expect(T.viewRows(s).map((r: any) => r.role)).toEqual(['user', 'systemNote'])
  })

  test('a reconnect re-read: a turn that finished while the socket was down is not left busy', () => {
    let s = T.fromGet(T.empty(), getAnswer({ busy: true }))
    s = T.fold(s, ev('tool.started', { toolUseId: 'toolu-1', name: 'notes_find' }))
    // turn.finished was never delivered; the re-read is the truth.
    s = T.fromGet(s, getAnswer({ busy: false }))
    expect(s).toMatchObject({ busy: false, live: {}, streaming: '' })
  })

  test('an error ends the turn and keeps its sentence until the next turn starts', () => {
    let s = T.fromGet(T.empty(), getAnswer({ busy: true }))
    s = T.fold(s, ev('turn.error', { kind: 'unavailable', message: 'Try again in a moment.' }))
    expect(s).toMatchObject({ busy: false, error: { kind: 'unavailable', message: 'Try again in a moment.' } })
    s = T.fromGet(s, getAnswer())
    expect(s.error?.message).toBe('Try again in a moment.')
    s = T.fold(s, ev('turn.started'))
    expect(s.error).toBeNull()
  })

  test('a removed thread is marked, and dropped from the list', () => {
    const s = T.fold(T.fromGet(T.empty(), getAnswer()), ev('thread.removed'))
    expect(s.removed).toBe(true)
    expect(T.dropThread([THREAD, { ...THREAD, id: 8 }], 7).map((t: any) => t.id)).toEqual([8])
  })

  test('a Conflict is told apart from any other refusal', () => {
    expect(T.isConflict(Object.assign(new Error('already approved'), { status: 409 }))).toBe(true)
    expect(T.isConflict(Object.assign(new Error('nope'), { status: 403 }))).toBe(false)
  })
})
