// cli/src/lib/chat.js -- what the chat commands share: the answer envelope, the
// caller's rooms and people, and reading `<to>`.

import { defineCommand } from '@frontierjs/mcp/client'

const PAGE = 100
const ID = /^[a-z0-9]{26}$/

/** A refusal of the command's own, printed the way one from the app is. */
export class Stop extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.extra = extra
  }
}

export function command(def) {
  return defineCommand({
    ...def,
    async run(ctx) {
      try {
        const { data, text } = await def.run(ctx)
        ctx.out(ctx.json ? JSON.stringify({ ok: true, data, target: ctx.target }) : text)
        return 0
      } catch (err) {
        if (!(err instanceof Stop)) throw err
        if (ctx.json) ctx.out(JSON.stringify({ ok: false, error: { message: err.message, ...err.extra }, target: ctx.target }))
        else ctx.err(err.message)
        return 1
      }
    },
  })
}

export const USES = ['chat_status', 'profiles_find', 'channels_find', 'channelMembers_find']

export const lines = (...parts) => parts.flat(9).filter(p => p != null && p !== false).join('\n')

export function table(rows) {
  const widths = []
  for (const r of rows) r.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, String(cell).length) })
  return rows.map(r => r.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd())
}

/** Every row of a list. A short read is refused, since one page reads as the whole. */
export async function all(call, tool, query = {}) {
  const rows = []
  for (;;) {
    const page = await call(tool, { query, directives: { limit: PAGE, offset: rows.length } })
    rows.push(...page.data)
    if (rows.length >= page.total) return rows
    if (!page.data.length) throw new Stop(`${tool} answered ${rows.length} of ${page.total} rows -- try again`)
  }
}

export async function within(call, tool, column, ids, query = {}) {
  const rows = []
  for (let i = 0; i < ids.length; i += PAGE) rows.push(...await all(call, tool, { ...query, [column]: { in: ids.slice(i, i + PAGE) } }))
  return rows
}

/** The caller's link to the chat, refused where there is none. */
export async function linked(call) {
  const status = await call('chat_status')
  if (!status.server) throw new Stop('Chat is off on this machine: the Workbench API has no CHAT_URL.')
  if (!status.profileExternalId) throw new Stop('This Workbench member is not linked to a chat account. Link it on the Messages screen.')
  return status.profileExternalId
}

export const fullName = p => [p.firstName, p.lastName].filter(Boolean).join(' ')
export const person = p => ({ id: p.externalId, nick: p.username, name: fullName(p), nickname: p.nickname, bot: p.isBot, deactivated: !!p.deletedAt })
export const nameOf = p => p ? `${fullName(p) || p.nickname || p.username} (@${p.username})` : 'someone unknown'

/** The caller, everyone, and the rooms the caller is in, each direct room naming who is on the other end. */
export async function load(call) {
  const me = await linked(call)
  const [people, mine] = await Promise.all([all(call, 'profiles_find'), all(call, 'channelMembers_find', { profileExternalId: me })])
  const channels = await within(call, 'channels_find', 'externalId', mine.map(m => m.channelExternalId))
  const byId = new Map(people.map(p => [p.externalId, p]))
  const direct = channels.filter(c => c.type === 'direct').map(c => c.externalId)
  const members = await within(call, 'channelMembers_find', 'channelExternalId', direct)
  const rooms = channels.map(c => {
    const other = c.type === 'direct' ? byId.get(members.find(m => m.channelExternalId === c.externalId && m.profileExternalId !== me)?.profileExternalId) : null
    return {
      id: c.externalId, type: c.type, archived: !!c.deletedAt, with: other?.externalId ?? null,
      name: other ? `@${other.username}` : c.name,
      title: other ? nameOf(other) : c.displayName,
    }
  })
  return { me, people, byId, rooms }
}

const roomLabel = r => `${r.type === 'direct' ? r.name : `~${r.name}`}  ${r.title} [${r.type}] ${r.id}`
const personLabel = p => `@${p.username}  ${fullName(p)} [person] ${p.externalId}`
const same = (a, b) => !!a && a.toLowerCase() === b.toLowerCase()

/**
 * `<to>` as one person or one room the caller is in: `@nick`, `~room`, an id, or
 * a bare name matched whole. Two matches are refused, never picked between.
 */
export function resolve(world, to) {
  const { me, people, rooms } = world
  const text = to.trim()
  const sigil = text[0] === '@' || text[0] === '~' ? text[0] : ''
  const want = sigil ? text.slice(1) : text
  let found
  if (!sigil && ID.test(want)) {
    found = [...people.filter(p => p.externalId === want).map(p => ({ person: p })), ...rooms.filter(r => r.id === want).map(r => ({ room: r }))]
  } else {
    found = [
      ...(sigil === '~' ? [] : people.filter(p => sigil ? same(p.username, want) : [p.username, p.nickname, fullName(p), p.firstName].some(n => same(n, want))).map(p => ({ person: p }))),
      ...(sigil === '@' ? [] : rooms.filter(r => r.type !== 'direct' && (same(r.name, want) || same(r.title, want))).map(r => ({ room: r }))),
    ]
  }
  if (!found.length) throw new Stop(`Nobody and no room you are in answers to '${to}'. Look with: chat people, chat rooms`)
  if (found.length > 1) {
    const matches = found.map(f => f.person ? personLabel(f.person) : roomLabel(f.room))
    throw new Stop(lines(`'${to}' is ambiguous. Say which by @nick, ~room or id:`, matches.map(m => `  ${m}`)), { matches })
  }
  const [hit] = found
  if (hit.room) return { room: hit.room, person: hit.room.with ? world.byId.get(hit.room.with) : null }
  if (hit.person.externalId === me) throw new Stop('That is you. Messages to yourself are not sent from here.')
  return { person: hit.person, room: rooms.find(r => r.with === hit.person.externalId) ?? null }
}

/** Posts as `{ id, at, author, message, thread, replies }`. */
export const shape = (byId, p) => ({
  id: p.externalId, at: p.createdAt, author: byId.get(p.profileExternalId)?.username ?? p.profileExternalId,
  thread: p.rootExternalId ?? null, replies: p.replyCount, edited: !!p.editedAt, message: p.message,
})

export const postText = (p, extra = '') => lines(
  `${new Date(p.at).toLocaleString('sv-SE').slice(0, 16)}  @${p.author}  ${p.id}${p.thread ? `  reply to ${p.thread}` : ''}${p.replies ? `  ${p.replies} replies` : ''}${extra}`,
  p.message.split('\n').map(l => `    ${l}`),
)
