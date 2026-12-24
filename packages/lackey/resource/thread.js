// thread.js — the panel's state, folded from `get` and from the person's
// channel. Plain functions over plain objects, so everything the panel decides
// is testable without a DOM; the .mesa files beside this only draw it.
//
// The server is the truth: `get` answers the rows, and an event only says what
// happened since. A turn's end, a turn's error and a reconnect each re-read
// `get`, because an event a dropped socket never delivered leaves a thread that
// looks busy forever.
//
// Browser-only. Nothing here may import the package root, which is server code.

import { humanize } from '@frontierjs/toolbelt/inflect'

/** Every frame the plugin sends on `lackey:user:<id>`, as `<service> <type>`. */
export const EVENTS = [
  'turn.started', 'text.delta', 'message.added', 'tool.started', 'tool.finished',
  'turn.finished', 'turn.error', 'thread.removed', 'approval.requested', 'approval.resolved',
]

const METHODS = ['find', 'get', 'invoke', 'on', 'onReconnected']

/** The panel is handed the service proxy, never the client: the app names the service. */
export function assertLackey(service, where = 'LackeyPanel') {
  if (service && typeof service.service === 'function') {
    throw new TypeError(`${where} takes the lackey service proxy -- getClient().service('lackey') -- not the client itself`)
  }
  if (!service || METHODS.some(m => typeof service[m] !== 'function')) {
    throw new TypeError(`${where} needs lackey={getClient().service('lackey')} (or whatever the app renamed the service to)`)
  }
}

/** Listen to every event; answers the one function that stops them all. */
export function subscribe(service, fn) {
  const offs = EVENTS.map(type => service.on(type, data => fn({ ...(data ?? {}), type })))
  return () => { for (const off of offs) off?.() }
}

/**
 * A deploy drops every socket at once, so an unspread re-read is every open
 * panel asking in the same tick.
 */
export function onReconnect(service, fn, spreadMs = 2000) {
  let timer
  const off = service.onReconnected(() => {
    clearTimeout(timer)
    timer = setTimeout(fn, Math.random() * spreadMs)
  })
  return () => { clearTimeout(timer); off() }
}

/** What `sanitizeContext` reads; a page that shows one record adds `entity: { type, id, name? }`. */
export function pageContext() {
  if (typeof location === 'undefined') return null
  return { path: location.pathname, title: typeof document === 'undefined' ? '' : document.title }
}

/** `find`'s answer, the list envelope or the bare array. */
export const threadsOf = (answer) => Array.isArray(answer) ? answer : Array.isArray(answer?.data) ? answer.data : []

/**
 * Who a message opening with `@name` is for, and the rest of it; null where it
 * names none of `bots`. The longest name wins, so "@Penny Lane" is not Penny.
 */
export function addressed(text, bots) {
  const typed = String(text ?? '').trimStart()
  if (!typed.startsWith('@')) return null
  const said = typed.slice(1)
  const bot = [...(bots ?? [])].sort((a, b) => b.name.length - a.name.length).find(b =>
    said.slice(0, b.name.length).toLowerCase() === b.name.toLowerCase() && !/^[\p{L}\p{N}_-]/u.test(said.slice(b.name.length)))
  return bot ? { bot, text: said.slice(bot.name.length).replace(/^[\s,:]+/, '') } : null
}

/** The bot a conversation is held with, or null for the app's own assistant. One this person may no longer ask keeps its tag. */
export const botOf = (thread) => thread?.bot ? { ...thread.bot, name: thread.bot.name ?? 'Unavailable' } : null

export const dropThread = (threads, id) => threads.filter(t => t.id !== id)

/** A turn's end or error is when the rows changed under the panel; `get` is read again then. */
export const owesRead = (e) => e?.type === 'turn.finished' || e?.type === 'turn.error'

export const isConflict = (e) => e?.status === 409

/**
 * Wraps a read so only the newest call's answer lands. A thread switch, or a
 * second re-read, answers the older call null: drawn, it would put the wrong
 * thread or an older busy flag back on screen.
 */
export function latest(read) {
  let seq = 0
  return async (...args) => {
    const mine = ++seq
    const answer = await read(...args)
    return mine === seq ? answer : null
  }
}

// ─── the state ──────────────────────────────────────────────────────────────

export const empty = () => ({
  thread: null, messages: [], approvals: [], busy: false, usage: null,
  streaming: '', live: {}, error: null, removed: false,
})

const PENDING_FIRST = (a, b) => (a.status === 'pending' ? 0 : 1) - (b.status === 'pending' ? 0 : 1) || a.id - b.id

function upsert(list, approval) {
  const rest = list.filter(a => a.id !== approval.id)
  return [...rest, approval].sort(PENDING_FIRST)
}

/** `get`'s `{ thread, messages, busy, usage, approvals }`. A busy turn keeps what streamed since. */
export function fromGet(prev, answer) {
  const busy = !!answer?.busy
  const same = !!prev?.thread && prev.thread.id === answer?.thread?.id
  return {
    thread:    answer?.thread ?? null,
    messages:  answer?.messages ?? [],
    approvals: [...(answer?.approvals ?? [])].sort(PENDING_FIRST),
    busy,
    usage:     answer?.usage ?? null,
    streaming: busy && same ? prev.streaming : '',
    live:      busy && same ? prev.live : {},
    error:     same && !busy ? prev.error : null,
    removed:   false,
  }
}

/** `send`'s `{ thread, message }`: the person's row at once, and a turn running. */
export function afterSend(prev, answer) {
  const base = prev?.thread?.id === answer.thread.id ? prev : { ...empty(), thread: answer.thread }
  const messages = base.messages.some(m => m.id === answer.message?.id) || !answer.message ? base.messages : [...base.messages, answer.message]
  return { ...base, thread: answer.thread, messages, busy: true, error: null }
}

/** One event. Another thread's is the same state back, so a caller can compare by identity. */
export function fold(s, e) {
  if (!e || !s.thread || Number(e.threadId) !== s.thread.id) return s
  switch (e.type) {
    case 'turn.started':
      return { ...s, busy: true, streaming: '', error: null }
    case 'text.delta':
      return { ...s, streaming: s.streaming + String(e.text ?? '') }
    case 'message.added': {
      // The answer that streamed is now a row; it stays drawn until a re-read brings the row.
      if (e.role !== 'assistant' || !s.streaming || s.messages.some(m => m.id === e.messageId)) return s
      const row = { id: e.messageId, role: 'assistant', text: s.streaming, steps: [], provisional: true }
      return { ...s, streaming: '', messages: [...s.messages, row] }
    }
    case 'tool.started':
      return { ...s, live: { ...s.live, [e.toolUseId]: { name: e.name, summary: e.summary, status: 'running' } } }
    case 'tool.finished':
      return { ...s, live: { ...s.live, [e.toolUseId]: { ...s.live[e.toolUseId], name: e.name ?? s.live[e.toolUseId]?.name, status: e.ok ? 'ok' : 'error' } } }
    case 'turn.finished':
      return { ...s, busy: false }
    case 'turn.error':
      return { ...s, busy: false, error: { kind: e.kind ?? null, message: String(e.message ?? '') } }
    case 'thread.removed':
      return { ...s, removed: true, busy: false }
    case 'approval.requested':
    case 'approval.resolved':
      return e.approval ? { ...s, approvals: upsert(s.approvals, e.approval) } : s
    default:
      return s
  }
}

// ─── what the panel draws ───────────────────────────────────────────────────

const CALL_STATUS = { ok: 'done', error: 'failed', running: 'running', interrupted: 'interrupted', waiting: 'waiting' }

/** A rendered step still open on the server is overridden by what the channel said since. */
const settledOnServer = (status) => status === 'ok' || status === 'error' || status === 'interrupted'

/**
 * Lackey's `Step` to ToolCalls' `{ id, name, status }`: what it did, in words.
 * What came back is the model's to read and never drawn, since it is raw data
 * to the person. An interrupted call may still have run, and says so.
 */
export function toCall(step) {
  const status = CALL_STATUS[step.status] ?? 'done'
  const did = step.summary || step.name
  const name = status === 'failed' ? `${did}: did not work` : status === 'interrupted' ? `${did}: stopped before it answered, and may have run` : did
  return { id: step.toolUseId, name, status }
}

export function stepsWithLive(steps, live) {
  return (steps ?? []).map(step => {
    const heard = live?.[step.toolUseId]
    return heard && !settledOnServer(step.status) ? { ...step, status: heard.status } : step
  })
}

/**
 * The rows to draw: each assistant row with its calls, the channel's word on a
 * step the rows have not caught up with, and the answer streaming now as a last
 * row. A call the rows do not hold yet joins the newest assistant row after the
 * person's last message, or the streaming row.
 */
export function viewRows(s) {
  const known = new Set(s.messages.flatMap(m => (m.steps ?? []).map(x => x.toolUseId)))
  const loose = Object.entries(s.live ?? {}).filter(([id]) => !known.has(id))
    .map(([toolUseId, c]) => ({ toolUseId, name: c.name ?? '', summary: c.summary ?? '', status: c.status }))
  const rows = s.messages.map(m => m.role === 'assistant' ? { ...m, calls: stepsWithLive(m.steps, s.live).map(toCall) } : m)
  const lastUser = rows.map(r => r.role).lastIndexOf('user')
  const host = rows.findLastIndex((r, i) => r.role === 'assistant' && i > lastUser)
  if (loose.length && host >= 0 && !s.streaming) {
    rows[host] = { ...rows[host], calls: [...rows[host].calls, ...loose.map(toCall)] }
  } else if (s.streaming || loose.length) {
    rows.push({ id: 'streaming', role: 'assistant', text: s.streaming, calls: loose.map(toCall), streaming: true })
  }
  return rows
}

/**
 * `viewRows` with each run of assistant rows made one `turn`: every call it
 * made, for a single line above the answer, and its texts in order. Keyed by
 * the row before it, so the steps a person opened stay open while the answer
 * streams and is then stored under its own id.
 */
export function turnRows(rows) {
  const out = []
  let before = 'start'
  for (const row of rows) {
    if (row.role !== 'assistant') { out.push(row); before = row.id; continue }
    let turn = out.at(-1)
    if (turn?.role !== 'turn') out.push(turn = { id: `turn-${before}`, role: 'turn', calls: [], texts: [] })
    turn.calls.push(...(row.calls ?? []))
    if (row.text) turn.texts.push({ id: row.id, text: row.text })
  }
  return out
}

/** What Copy takes from a drawn row: the person's words, or a turn's answer as it was written (Markdown), without its steps. */
export const copyOf = (row) => row.texts ? row.texts.map(t => t.text).join('\n\n') : row.text ?? ''

/** How many of a turn's calls did not work. */
export const failedIn = (calls) => calls.filter(c => c.status === 'failed' || c.status === 'interrupted').length

/** What a turn is doing now, or null when nothing runs or waits. */
export function nowLine(calls) {
  const running = calls.findLast(c => c.status === 'running')
  if (running) return `${running.name}…`
  const waiting = calls.findLast(c => c.status === 'waiting')
  return waiting ? `${waiting.name}: waiting for you` : null
}

/** What a turn's count badge says in words: what is happening now, or how many there were and how many did not work. */
export function stepsLine(calls) {
  const now = nowLine(calls)
  if (now) return now
  const failed = failedIn(calls)
  const steps = calls.length === 1 ? '1 step' : `${calls.length} steps`
  return failed ? `${steps}, ${failed} did not work` : steps
}

/**
 * A turn is running and nothing drawn says so: no text arriving, no call in
 * progress, and no card the turn is waiting on the person to decide.
 */
export function isThinking(s, rows = viewRows(s)) {
  return s.busy && !s.streaming
    && !rows.some(r => r.calls?.some(c => c.status === 'running'))
    && !s.approvals.some(a => a.status === 'pending')
}

// Junction's own envelopes: a person reads the fields inside, not the wrapper.
const WRAPPERS = new Set(['data', 'query'])

/** `clientId` → "Client", `isPinned` → "Pinned", `dueAt` → "Due At"; a row's own `id` → "Record". */
const argLabel = (key) => key === 'id' ? 'Record' : humanize(key).replace(/^(Is|Has) (?=.)/, '').replace(/ I[dD]$/, '')

function argText(key, value) {
  if (value == null || value === '') return 'Empty'
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (typeof value === 'number' && /(^id|I[dD]|_id)$/.test(key)) return `#${value}`
  return String(value)
}

/**
 * What a pending call would write, as `{ key, label, text }` lines (FJS-4953).
 * The person signs these, so every argument is a line and none is cut short: a
 * nested value is a line per leaf under its whole path ("Address › City"), and
 * no value is drawn as JSON. `key` is that path, so a wrapped `data.id` and an
 * `id` beside it stay two lines.
 */
export function argLines(args) {
  const out = []
  const walk = (value, key, path, labels) => {
    const here = path.join('.')
    const line = (text) => out.push({ key: here, label: labels.join(' › ') || 'Details', text })
    if (value === null || typeof value !== 'object') return line(argText(key, value))
    if (Array.isArray(value)) {
      if (!value.length) return line('None')
      if (value.every(v => v === null || typeof v !== 'object')) return line(value.map(v => argText(key, v)).join(', '))
      return value.forEach((v, i) => walk(v, key, [...path, i], [...labels, String(i + 1)]))
    }
    const entries = Object.entries(value)
    if (!entries.length && labels.length) return line('Empty')
    for (const [k, v] of entries) {
      const opened = !path.length && WRAPPERS.has(k) && v !== null && typeof v === 'object' && !Array.isArray(v)
      walk(v, k, [...path, k], opened ? labels : [...labels, argLabel(k)])
    }
  }
  if (args != null) walk(args, '', [], [])
  return out
}

/** The words for a decided card. `outcome` says what the call did, when it ran. */
export function decidedLine(a) {
  switch (a.status) {
    // The outcome is `Done: ` and the call's own answer, which is data for the model.
    case 'approved': return !a.outcome ? 'Approved. Running it now.' : a.outcome.startsWith('Done: ') ? 'Done.' : a.outcome
    case 'declined': return 'Declined. It did not run.'
    case 'expired':  return 'Expired. It did not run.'
    case 'failed':   return a.outcome ?? 'Failed.'
    default:         return ''
  }
}

export const DECIDED_TONE = { approved: 'success', declined: '', expired: 'warning', failed: 'danger' }
