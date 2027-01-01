// api/test/verify-chat.ts -- the team chat mirror in Workbench, on the sink
// (`IDEAS/workbench-messages.md` 1.6). Never the live server: the chat URL is
// the sink's, handed to the app, and CHAT_* from the environment is dropped.
//
//   bun run verify:chat
//
// Grades Phase 1's done-when: a member links (chat.connect on a sink token),
// their backfill lands the channels they can read, a post someone else makes
// on the server arrives through the member's socket, a post made here is
// forwarded to the server as its author, and a second member reads none of
// the first's private channels; then each verb a member has beyond posting
// (pin, mark unread, mute, follow, open a direct or group channel, join and
// leave), each asserted on the sink AND on the mirror row, done here and done
// on the server by someone else; and a private room's post reaching its member
// as a pushed /ws frame. The databases (main, chat, jobs) and the
// config folder are a temp directory; the sink and the app take OS ports.

import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const holds = []

for (const k of Object.keys(process.env)) if (k.startsWith('CHAT_') || k.startsWith('BASECAMP_')) delete process.env[k]
const WORK = mkdtempSync(join(tmpdir(), 'workbench-chat-'))
process.env.JOBS_DATABASE_URL = join(WORK, 'jobs.db')
process.env.XDG_CONFIG_HOME   = WORK
process.env.WORKBENCH_DIR     = join(WORK, 'workbench')
process.env.WORKBENCH_PUSH_FILE = join(WORK, 'push.json')

// A recap spawns CLAUDE_BIN; this stands in for it, so the real `claude` is never run. It keeps what it was handed.
const FAKE_CLAUDE = join(WORK, 'fake-claude')
const FAKE_STDIN  = join(WORK, 'fake-claude.stdin')
const FAKE_ARGV   = join(WORK, 'fake-claude.argv')
const FAKE_CALLS  = join(WORK, 'fake-claude.calls')
writeFileSync(FAKE_CLAUDE, `#!/usr/bin/env node
const fs = require('fs')
fs.writeFileSync(${JSON.stringify(FAKE_STDIN)}, fs.readFileSync(0, 'utf8'))
fs.writeFileSync(${JSON.stringify(FAKE_ARGV)}, JSON.stringify(process.argv.slice(2)))
fs.appendFileSync(${JSON.stringify(FAKE_CALLS)}, 'x\\n')
process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'STUB RECAP: they decided nothing.' }) + '\\n')
`)
chmodSync(FAKE_CLAUDE, 0o755)
process.env.CLAUDE_BIN = FAKE_CLAUDE

const { startMattermostSink } = await import('@frontierjs/conduit-mattermost/sink')
const { startBasecampSink } = await import('@frontierjs/conduit-37signals/sink')
const { createTestEnv, sessionContext } = await import('@frontierjs/testing')
const { createJunctionClient } = await import('@frontierjs/junction/client')
const { buildWorkbenchApp } = await import('../src/app.ts')
const { applyFrame } = await import('../src/providers/chat/sync.ts')

const DB = join(import.meta.dir, '..', '..', 'db')
let failed = 0
const check = (ok: unknown, label: string, evidence: unknown = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}`)
  if (!ok) { failed++; if (evidence !== '') console.log(`    ${JSON.stringify(evidence).slice(0, 2400)}`) }
  return !!ok
}
async function until<T> (pred: () => Promise<T> | T, ms = 8000): Promise<T | null> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { const v = await pred(); if (v) return v } catch {}
    await new Promise(r => setTimeout(r, 100))
  }
  return null
}

const sink = startMattermostSink({ port: 0 })
// Basecamp, the 37signals product: the connector's sink, never 3.basecampapi.com.
const todoSink = startBasecampSink({ port: 0 })
const ids = sink.ids
const sinkCall = async (path: string, token: string, init: { method?: string, body?: unknown } = {}) => {
  const res = await fetch(`${sink.url}/api/v4${path}`, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: init.body ? JSON.stringify(init.body) : undefined,
  })
  return { status: res.status, json: await res.json().catch(() => null) as any }
}

// Every ntfy send the app makes lands here: a drive's push never leaves the machine.
const pushes: { url: string, title: string, body: string }[] = []
let env: any
try {
  env = await createTestEnv({
    schema: join(DB, 'schema.lite'), migrations: join(DB, 'migrations'), encryptionKey: '0'.repeat(64),
    api: ({ db }: any) => buildWorkbenchApp({ db, key: 'test-key', chatUrl: sink.url, callUrl: 'https://calls.test/meet/{room}', todos: { apiOrigin: todoSink.url, tokenOrigin: todoSink.url }, deliver: (async (url: string, init: any) => { pushes.push({ url, title: init?.headers?.Title ?? '', body: String(init?.body ?? '') }); return new Response('', { status: 200 }) }) as unknown as typeof fetch }),
    listen: true,
  } as any)
  // The backfill rides the queue, which createTestEnv leaves stopped (FJS-4584).
  await env.app.jobs.start()
  const sys = env.system
  const ada = await sys.member.create({ data: { nick: 'ada' } })
  const bo  = await sys.member.create({ data: { nick: 'bo' } })
  const as  = (m: { id: number }) => env.as(sessionContext({ id: String(m.id), isAdmin: true }))

  // ── link ──────────────────────────────────────────────────────────────
  // A save whose post the server no longer lists: Mattermost keeps the preference after the post goes.
  const stale = 'zz' + 'q'.repeat(24)
  await sinkCall(`/users/${ids.alice}/preferences`, sink.tokens.alice, { method: 'PUT', body: [{ user_id: ids.alice, category: 'flagged_post', name: stale, value: 'true' }] })
  const refused = await as(ada).service('chat').call('connect', null, { token: 'not-a-token' }).then(() => null, (e: any) => e)
  check(refused?.status === 422, 'a token the server refuses is 422 and is not kept', { ...refused, message: refused?.message, name: refused?.name })
  const linked = await as(ada).service('chat').call('connect', null, { token: sink.tokens.alice })
  check(linked?.profileExternalId === ids.alice, 'chat.connect links the member to the token\'s profile', linked)
  const row = await sys.member.findUnique({ where: { id: ada.id }, select: { profileExternalId: true } })
  check(row?.profileExternalId === ids.alice, 'Member.profileExternalId is the server\'s answer', row)
  const shown = await as(ada).service('chat').call('status', null, {})
  check(shown?.username === 'alice' && !('chatToken' in shown) && !JSON.stringify(shown).includes(sink.tokens.alice), 'chat.status names the link and never the token', shown)

  // ── backfill ──────────────────────────────────────────────────────────
  const synced = await until(async () => (await sys.member.findUnique({ where: { id: ada.id }, select: { chatSyncedAt: true } }))?.chatSyncedAt)
  check(synced, 'the socket\'s first connection queued a backfill that ran to its end')
  const rooms = (await sys.channel.findMany({ select: { externalId: true } })).map((c: any) => c.externalId).sort()
  check(rooms.includes(ids.open) && rooms.includes(ids.secret), 'the backfill landed the open channel and the private one alice is in', rooms)
  check(await sys.channelMember.findUnique({ where: { externalId: `${ids.secret}:${ids.alice}` } }), 'and alice\'s membership of the private one')
  check(await sys.savedPost.count({ where: { postExternalId: stale } }) === 0, 'the backfill lands no save the server\'s flagged list leaves out, so the Saved count does not come back after the page clears it')

  await as(bo).service('chat').call('connect', null, { token: sink.tokens.bob })
  check(await until(async () => (await sys.member.findUnique({ where: { id: bo.id }, select: { chatSyncedAt: true } }))?.chatSyncedAt), 'a second member links and backfills')

  // ── a socket frame ────────────────────────────────────────────────────
  const said = `from the server ${Date.now()}`
  const posted = await sinkCall('/posts', sink.tokens.bob, { method: 'POST', body: { channel_id: ids.open, message: said } })
  check(posted.status === 201, 'bob posts on the server, outside Workbench', posted)
  const arrived = await until(() => sys.post.findUnique({ where: { externalId: posted.json?.id } }))
  check(arrived?.message === said && arrived?.profileExternalId === ids.bob, 'the post arrives through a member\'s socket and lands', arrived)

  // ── a forward ─────────────────────────────────────────────────────────
  const mine = await as(ada).service('posts').create({ channelExternalId: ids.secret, message: 'from Workbench' }).catch((e: any) => e)
  check(mine?.externalId && mine.profileExternalId === ids.alice, 'posts.create forwards to the server as its author and lands the answer', mine?.message ?? mine)
  const page = await sinkCall(`/channels/${ids.secret}/posts`, sink.tokens.alice)
  const there = page.json?.posts?.[mine?.externalId]
  check(there?.message === 'from Workbench' && there?.user_id === ids.alice, 'the server holds the post, authored by alice', page)

  // ── privacy ───────────────────────────────────────────────────────────
  const boRooms = (await as(bo).service('channels').find({}) as any).data.map((c: any) => c.externalId)
  check(boRooms.includes(ids.open) && !boRooms.includes(ids.secret), 'bo lists the open channel and not alice\'s private one', boRooms)
  const boPosts = (await as(bo).service('posts').find({ channelExternalId: ids.secret }) as any).data
  check(boPosts.length === 0, 'bo reads no post of alice\'s private channel', boPosts)
  const boMembers = (await as(bo).service('channelMembers').find({ channelExternalId: ids.secret }) as any).data
  check(boMembers.length === 0, 'nor its members', boMembers)
  const boCall = await as(bo).service('chat').call('callLink', null, { channelExternalId: ids.secret }).catch((e: any) => e)
  check(boCall?.status === 404, 'nor its call link: the same 404 as a channel that is not here', { status: boCall?.status, url: boCall?.url })
  const boThreads = (await as(bo).service('threads').find({}) as any).data
  check(boThreads.every((t: any) => t.profileExternalId === ids.bob), 'nor anyone\'s threads but his own', boThreads)
  const adaPosts = (await as(ada).service('posts').find({ channelExternalId: ids.secret }) as any).data
  check(adaPosts.some((p: any) => p.externalId === mine?.externalId), 'alice reads her own private channel', adaPosts.length)
  const boWrite = await as(bo).service('posts').create({ channelExternalId: ids.secret, message: 'let me in' }).then(() => null, (e: any) => e)
  check(boWrite && boWrite.status >= 400, 'bo cannot post into it either', { ...boWrite, message: boWrite?.message })
  const spoof = await as(bo).service('profiles').find({ externalId: ids.alice }) as any
  check(spoof.data[0] && spoof.data[0].email == null, 'bo reads alice\'s profile without her address', spoof.data[0])


  // ── the verbs past posting ────────────────────────────────────────────
  // A third member on the bot's token: linked, backfilled, and in none of the
  // rooms made below, so what they cannot read is read off a real member.
  const cy = await sys.member.create({ data: { nick: 'cy' } })
  await as(cy).service('chat').call('connect', null, { token: sink.tokens.service })
  check(await until(async () => (await sys.member.findUnique({ where: { id: cy.id }, select: { chatSyncedAt: true } }))?.chatSyncedAt), 'a third member links and backfills')
  // Re-link the first member: the unlink above comes last, so this is still linked.
  const memberOn = async (channel: string, who: string) => (await sinkCall(`/channels/${channel}/members`, sink.tokens.alice)).json?.find((m: any) => m.user_id === who)
  const mirrorMember = (channel: string, who: string) => sys.channelMember.findUnique({ where: { externalId: `${channel}:${who}` } })
  const say = async (as_: string, channel: string, message: string, root_id = '') =>
    (await sinkCall('/posts', as_, { method: 'POST', body: { channel_id: channel, message, ...(root_id ? { root_id } : {}) } })).json
  const call = (m: { id: number }, method: string, data: unknown) => as(m).service('chat').call(method, null, data).then((r: any) => r, (e: any) => e)

  // pin: any member of the room, not the author alone
  const pinTarget = await say(sink.tokens.bob, ids.open, 'pin me')
  await until(() => sys.post.findUnique({ where: { externalId: pinTarget.id } }))
  const pinned = await call(ada, 'pin', { postExternalId: pinTarget.id, pinned: true })
  const pinnedThere = (await sinkCall(`/channels/${ids.open}/pinned`, sink.tokens.alice)).json?.posts?.[pinTarget.id]
  check(pinned?.isPinned === true && pinnedThere, 'chat.pin pins another author\'s post on the server as alice', { pinned, pinnedThere: !!pinnedThere })
  check((await sys.post.findUnique({ where: { externalId: pinTarget.id } }))?.isPinned === true, 'and the mirror\'s Post.isPinned is true')
  const unpinned = await call(ada, 'pin', { postExternalId: pinTarget.id, pinned: false })
  check(unpinned?.isPinned === false && !(await sinkCall(`/channels/${ids.open}/pinned`, sink.tokens.alice)).json?.posts?.[pinTarget.id], 'chat.pin unpins it on the server', unpinned)
  check((await sys.post.findUnique({ where: { externalId: pinTarget.id } }))?.isPinned === false, 'and the mirror\'s Post.isPinned is false')
  await sinkCall(`/posts/${pinTarget.id}/pin`, sink.tokens.bob, { method: 'POST' })
  check(await until(async () => (await sys.post.findUnique({ where: { externalId: pinTarget.id } }))?.isPinned === true), 'a pin by bob on the server reaches the mirror as a post_edited frame')
  await sinkCall(`/posts/${pinTarget.id}/unpin`, sink.tokens.bob, { method: 'POST' })
  check(await until(async () => (await sys.post.findUnique({ where: { externalId: pinTarget.id } }))?.isPinned === false), 'and his unpin does too')
  const pinRefused = await call(cy, 'pin', { postExternalId: await (async () => (await say(sink.tokens.alice, ids.secret, 'private')).id)(), pinned: true })
  check(pinRefused?.status === 403, 'a member outside the room is refused a pin by the server (403)', { ...pinRefused, message: pinRefused?.message })

  // mark unread: the counts move BACK
  const u1 = await say(sink.tokens.bob, ids.open, 'unread one @alice')
  const u2 = await say(sink.tokens.bob, ids.open, 'unread two')
  const u3 = await say(sink.tokens.bob, ids.open, 'unread three')
  await until(() => sys.post.findUnique({ where: { externalId: u3.id } }))
  await as(ada).service('chat').call('view', null, { channelExternalId: ids.open })
  const read = await until(async () => {
    const [m, room] = [await mirrorMember(ids.open, ids.alice), await sys.channel.findUnique({ where: { externalId: ids.open } })]
    return m && m.messageCount === room.totalMessageCount && m.mentionCount === 0 ? { m, room } : null
  })
  check(read, 'alice reads the room: the mirror\'s counts are the room\'s totals and no mention')
  const marked = await call(ada, 'markUnread', { postExternalId: u1.id })
  const serverMark = await memberOn(ids.open, ids.alice)
  const mirrorMark = await mirrorMember(ids.open, ids.alice)
  const roomNow = await sys.channel.findUnique({ where: { externalId: ids.open } })
  check(marked?.channelExternalId === ids.open && serverMark && serverMark.msg_count === roomNow.totalMessageCount - 3 && serverMark.mention_count === 1,
    'chat.markUnread marks the room unread from the post on the server (three posts, one mention)', { marked, serverMark })
  check(mirrorMark.messageCount === serverMark.msg_count && mirrorMark.mentionCount === 1 && mirrorMark.messageCount < roomNow.totalMessageCount
    && new Date(mirrorMark.lastViewedAt).getTime() === serverMark.last_viewed_at, 'and the mirror\'s ChannelMember counts and lastViewedAt are the server\'s', { mirrorMark, serverMark })
  await sinkCall(`/users/${ids.alice}/posts/${u3.id}/set_unread`, sink.tokens.alice, { method: 'POST', body: { collapsed_threads_supported: true } })
  const elsewhere = await until(async () => {
    const m = await mirrorMember(ids.open, ids.alice)
    return m.messageCount === roomNow.totalMessageCount - 1 && m.mentionCount === 0 ? m : null
  })
  check(elsewhere, 'alice marking unread from a phone lands as a post_unread frame (counts move to the later post)', await mirrorMember(ids.open, ids.alice))
  // a reply marks its thread, not the room
  const rep = await say(sink.tokens.bob, ids.open, 'a reply', u1.id)
  await until(() => sys.post.findUnique({ where: { externalId: rep.id } }))
  const replyMark = await call(ada, 'markUnread', { postExternalId: rep.id })
  const threadMirror = await sys.thread.findUnique({ where: { externalId: `${ids.alice}:${u1.id}` } })
  const threadServer = (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/threads/${u1.id}`, sink.tokens.alice)).json
  check(replyMark?.postExternalId === rep.id && threadServer?.unread_replies === 1 && threadMirror?.unreadReplies === 1,
    'marking a REPLY unread marks its thread: the server and the mirror\'s Thread both hold one unread reply', { replyMark, threadServer: threadServer?.unread_replies, threadMirror })

  // mute
  const muted = await call(ada, 'mute', { channelExternalId: ids.open, muted: true })
  check(muted?.muted === true && (await memberOn(ids.open, ids.alice))?.notify_props?.mark_unread === 'mention', 'chat.mute mutes the room on the server (mark_unread: mention)', muted)
  check((await mirrorMember(ids.open, ids.alice)).muted === true, 'and ChannelMember.muted is true')
  await call(ada, 'mute', { channelExternalId: ids.open, muted: false })
  check((await memberOn(ids.open, ids.alice))?.notify_props?.mark_unread === 'all' && (await mirrorMember(ids.open, ids.alice)).muted === false, 'chat.mute unmutes it on both')
  await sinkCall(`/channels/${ids.open}/members/${ids.alice}/notify_props`, sink.tokens.alice, { method: 'PUT', body: { mark_unread: 'mention' } })
  check(await until(async () => (await mirrorMember(ids.open, ids.alice)).muted === true), 'a mute from another client lands as a channel_member_updated frame')
  await sinkCall(`/channels/${ids.open}/members/${ids.alice}/notify_props`, sink.tokens.alice, { method: 'PUT', body: { mark_unread: 'all' } })
  check(await until(async () => (await mirrorMember(ids.open, ids.alice)).muted === false), 'and so does the unmute')

  // follow
  const root = await say(sink.tokens.bob, ids.open, 'a thread to follow')
  await say(sink.tokens.bob, ids.open, 'its reply', root.id)
  await until(() => sys.post.findUnique({ where: { externalId: root.id } }))
  check(await until(async () => (await sys.post.findUnique({ where: { externalId: root.id } }))?.replyCount === 1), 'a reply on the server raises its root\'s replyCount in the mirror, though alice does not follow the thread yet (the server tells only followers)')
  const { id: _rid, missingSince: _rgone, ...rootRow } = await sys.post.findUnique({ where: { externalId: root.id } }) as any
  await applyFrame(env.app, String(ada.id), ids.alice, { id: `recount-${root.id}`, type: 'post_edited', payload: { post: { ...rootRow, replyCount: 0, lastReplyAt: null }, files: [] } } as any)
  const recounted = await sys.post.findUnique({ where: { externalId: root.id } })
  check(recounted?.replyCount === 1 && !!recounted?.lastReplyAt, 'a root landing again with no count (a since-read, a socket edit) keeps the count of its replies here', recounted)
  const threadKeyOf = `${ids.alice}:${root.id}`
  const followed = await call(ada, 'follow', { rootExternalId: root.id, following: true })
  const followedThere = (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/threads/${root.id}`, sink.tokens.alice)).json
  check(followed?.following === true && followedThere?.is_following === true, 'chat.follow follows the thread on the server', { followed, followedThere })
  check((await sys.thread.findUnique({ where: { externalId: threadKeyOf } }))?.isFollowing === true, 'and the mirror lands a Thread row with isFollowing true')
  await call(ada, 'follow', { rootExternalId: root.id, following: false })
  check((await sinkCall(`/users/${ids.alice}/teams/${ids.team}/threads/${root.id}`, sink.tokens.alice)).json?.is_following === false
    && (await sys.thread.findUnique({ where: { externalId: threadKeyOf } }))?.isFollowing === false, 'chat.follow unfollows on both')
  await sinkCall(`/users/${ids.alice}/teams/${ids.team}/threads/${root.id}/following`, sink.tokens.alice, { method: 'PUT' })
  check(await until(async () => (await sys.thread.findUnique({ where: { externalId: threadKeyOf } }))?.isFollowing === true), 'a follow from another client lands as a thread_follow_changed frame')
  await sinkCall(`/users/${ids.alice}/teams/${ids.team}/threads/${root.id}/following`, sink.tokens.alice, { method: 'DELETE' })
  check(await until(async () => (await sys.thread.findUnique({ where: { externalId: threadKeyOf } }))?.isFollowing === false), 'and its unfollow too')

  // A deleted root's thread leaves every list: the server stops naming it, so its counts here would stand for good.
  const doomed = await say(sink.tokens.bob, ids.open, 'a thread whose root goes')
  await say(sink.tokens.bob, ids.open, 'a reply to it', doomed.id)
  await call(ada, 'follow', { rootExternalId: doomed.id, following: true })
  const doomedKey = `${ids.alice}:${doomed.id}`
  await until(() => sys.thread.findUnique({ where: { externalId: doomedKey } }))
  await call(ada, 'save', { postExternalId: doomed.id, saved: true })
  check(await sys.savedPost.count({ where: { postExternalId: doomed.id } }) === 1, 'the doomed root is saved before it goes')
  const { id: _id, missingSince: _gone, ...doomedRow } = await sys.post.findUnique({ where: { externalId: doomed.id } }) as any
  await applyFrame(env.app, String(ada.id), ids.alice, { id: `deleted-${doomed.id}`, type: 'post_deleted', payload: { post: { ...doomedRow, deletedAt: new Date() }, files: [] } } as any)
  check((await sys.thread.findUnique({ where: { externalId: doomedKey } }))?.missingSince != null, 'a root\'s post_deleted stamps its Thread rows missing')
  check(await sys.savedPost.count({ where: { postExternalId: doomed.id } }) === 0, 'and drops its saves, which the server deletes without a preference frame')
  // The frame above was handed in, so the sink still holds the save; chat.saved below counts it otherwise.
  await call(ada, 'save', { postExternalId: doomed.id, saved: false })

  // The answer's own landing, with the member's socket closed: nothing else can
  // have told the mirror, so what it holds is what the call put there.
  const { listen, unlisten } = await import('../src/providers/chat/index.ts')
  await unlisten(env.app, String(ada.id))
  await call(ada, 'pin', { postExternalId: pinTarget.id, pinned: true })
  await call(ada, 'mute', { channelExternalId: ids.open, muted: true })
  await call(ada, 'markUnread', { postExternalId: u2.id })
  await call(ada, 'follow', { rootExternalId: root.id, following: true })
  const direct = (await sinkCall(`/channels/${ids.open}/members`, sink.tokens.alice)).json?.find((m: any) => m.user_id === ids.alice)
  const afterMark = await mirrorMember(ids.open, ids.alice)
  check((await sys.post.findUnique({ where: { externalId: pinTarget.id } }))?.isPinned === true, 'with the socket closed, a pin lands from the call\'s own answer')
  check(afterMark.muted === true && afterMark.messageCount === direct.msg_count && afterMark.mentionCount === direct.mention_count, 'and so do a mute and a mark-unread', { afterMark, direct })
  check((await sys.thread.findUnique({ where: { externalId: threadKeyOf } }))?.isFollowing === true, 'and a follow')
  await call(ada, 'pin', { postExternalId: pinTarget.id, pinned: false })
  await call(ada, 'mute', { channelExternalId: ids.open, muted: false })
  await call(ada, 'follow', { rootExternalId: root.id, following: false })
  const dm0 = await call(ada, 'openDirect', { profileExternalIds: [ids.bob] })
  check(dm0?.channelExternalId && await mirrorMember(dm0.channelExternalId, ids.alice), 'and a direct channel, its memberships read back by the call')
  await listen(env.app, String(ada.id))

  // a direct channel: both people, nobody else
  const dm = await call(ada, 'openDirect', { profileExternalIds: [ids.bob] })
  const dmId = dm?.channelExternalId
  const bobSees = (await sinkCall(`/users/${ids.bob}/teams/${ids.team}/channels`, sink.tokens.bob)).json?.some((c: any) => c.id === dmId)
  check(dmId && dm.type === 'direct' && bobSees, 'chat.openDirect makes the direct channel on the server and bob has it', { dm, bobSees })
  const listed = async (m: { id: number }) => ((await as(m).service('channels').find({}) as any).data as any[]).map(c => c.externalId)
  check((await listed(ada)).includes(dmId) && (await listed(bo)).includes(dmId) && !(await listed(cy)).includes(dmId), 'the mirror shows it to alice and bob and not to the third member', { ada: (await listed(ada)).includes(dmId), bo: (await listed(bo)).includes(dmId), cy: (await listed(cy)).includes(dmId) })
  const dmMembers = (await sys.channelMember.findMany({ where: { channelExternalId: dmId } })).map((m: any) => m.profileExternalId).sort()
  check(dmMembers.join() === [ids.alice, ids.bob].sort().join(), 'with exactly the two memberships', dmMembers)
  const dmPost = await say(sink.tokens.bob, dmId, 'just us')
  const dmRead = async (m: { id: number }) => ((await as(m).service('posts').find({ channelExternalId: dmId }) as any).data as any[]).length
  await until(() => sys.post.findUnique({ where: { externalId: dmPost.id } }))
  check(await dmRead(ada) === 1 && await dmRead(bo) === 1 && await dmRead(cy) === 0, 'and its post is read by both and by no third')
  const again = await call(ada, 'openDirect', { profileExternalIds: [ids.bob] })
  check(again?.channelExternalId === dmId, 'opening it again answers the same channel', again)
  const group = await call(ada, 'openDirect', { profileExternalIds: [ids.bob, ids.bot] })
  const groupMembers = (await sys.channelMember.findMany({ where: { channelExternalId: group?.channelExternalId } })).map((m: any) => m.profileExternalId).sort()
  check(group?.type === 'group' && groupMembers.join() === [ids.alice, ids.bob, ids.bot].sort().join(), 'a group channel of three lands with its three memberships', { group, groupMembers })
  check((await listed(cy)).includes(group?.channelExternalId), 'and the third person in it reads it')
  const dmFromElsewhere = (await sinkCall('/channels/direct', sink.tokens.service, { method: 'POST', body: [ids.bot, ids.alice] })).json
  check(await until(async () => (await listed(ada)).includes(dmFromElsewhere?.id)), 'a direct channel the bot opens with alice lands through direct_added and her backfill', dmFromElsewhere)
  check((await mirrorMember(dmFromElsewhere?.id, ids.alice)) && !(await listed(bo)).includes(dmFromElsewhere?.id), 'with her membership, and bob cannot read it')
  const bad = await call(ada, 'openDirect', { profileExternalIds: [ids.alice] })
  check(bad?.status === 400, 'a direct channel with oneself is a 400', { ...bad, message: bad?.message })

  // join and leave an open room, by the mirrored model's own verbs
  const lounge = (await sinkCall('/channels', sink.tokens.bob, { method: 'POST', body: { team_id: ids.team, name: 'lounge', display_name: 'Lounge', type: 'O' } })).json
  check(await until(() => sys.channel.findUnique({ where: { externalId: lounge?.id } })), 'a room bob opens on the server lands (his channel_created frame and backfill)')
  const joined = await as(ada).service('channelMembers').create({ channelExternalId: lounge.id, profileExternalId: ids.alice }).catch((e: any) => e)
  check(joined?.externalId === `${lounge.id}:${ids.alice}` && await memberOn(lounge.id, ids.alice), 'channelMembers.create joins the open room on the server as alice and lands the answer', joined?.message ?? joined)
  check(await mirrorMember(lounge.id, ids.alice), 'and the mirror holds her membership')
  const left = await as(ada).service('channelMembers').remove(joined?.id).catch((e: any) => e)
  check(!(await memberOn(lounge.id, ids.alice)) && !(await mirrorMember(lounge.id, ids.alice)), 'channelMembers.remove leaves it on both', left?.message ?? left)

  // channels.create: a private room made as alice, who is its first member
  const made = await as(ada).service('channels').create({ teamExternalId: ids.team, name: 'made-by-create', displayName: 'Made by create', purpose: 'a purpose', type: 'private' }).catch((e: any) => e)
  const madeOnSink = (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels`, sink.tokens.alice)).json?.find((c: any) => c.name === 'made-by-create')
  // The answer is the row as the caller reads it, and a private room is readable by its members: the creator's own
  // membership arrives by the socket, so the answer is null until it lands and the screen finds the room by name.
  check(!made?.message && (made === null || made?.externalId === madeOnSink?.id) && madeOnSink?.type === 'P' && madeOnSink.purpose === 'a purpose' && madeOnSink.creator_id === ids.alice, 'channels.create makes a private room on the server as alice', { made, madeOnSink })
  check(await until(() => sys.channel.findUnique({ where: { externalId: madeOnSink?.id } })) && await until(() => mirrorMember(madeOnSink?.id, ids.alice)), 'and the room and its creator\'s membership land in the mirror')

  // browse: the team's open rooms she is not in, landed as rows she can open
  const browsed = await call(ada, 'browse', {})
  const browsedIds: string[] = (browsed?.channels ?? []).map((c: any) => c.externalId)
  check(browsedIds.includes(lounge.id) && !browsedIds.includes(ids.open) && !browsedIds.includes(ids.secret), 'chat.browse answers the open rooms alice is not in, and neither her own nor a private one', browsed)
  check(!!(await sys.channel.findUnique({ where: { externalId: lounge.id } })) && (browsed?.channels ?? []).every((c: any) => c.teamExternalId === ids.team && c.name), 'each landed in the mirror, carrying its team')
  await as(ada).service('channelMembers').create({ channelExternalId: lounge.id, profileExternalId: ids.alice })
  check(!((await call(ada, 'browse', {}))?.channels ?? []).some((c: any) => c.externalId === lounge.id), 'and once she joins, browse stops listing it')
  await sinkCall(`/channels/${lounge.id}/members`, sink.tokens.alice, { method: 'POST', body: { user_id: ids.alice } })
  check(await until(() => mirrorMember(lounge.id, ids.alice)), 'a join from another client lands as user_added and her backfill')
  await sinkCall(`/channels/${lounge.id}/members/${ids.alice}`, sink.tokens.alice, { method: 'DELETE' })
  check(await until(async () => !(await mirrorMember(lounge.id, ids.alice))), 'and a leave from another client drops the membership (user_removed)')

  // a private room's post reaches its member as a pushed frame
  const token = await (env.app as any).auth?.mint?.(ada.id)
  if (!token) check(false, 'the drive could not mint a session to hold a /ws connection', Object.keys(env.app))
  else {
    await sinkCall(`/channels/${ids.secret}/members`, sink.tokens.alice, { method: 'POST', body: { user_id: ids.bob } })
    check(await until(() => mirrorMember(ids.secret, ids.bob)), 'alice adds bob to her private room and the mirror holds both memberships')
    const tabs = (token: string) => createJunctionClient({ url: env.url, token, timeout: 8_000 })
    const live = tabs(token.token)
    live.connect()
    await until(() => (live as any)._wsReady)
    const seenPosts: string[] = []
    live.service('posts').on('created', (p: any) => { seenPosts.push(p?.externalId) })
    const secretPost = await say(sink.tokens.bob, ids.secret, `private ${Date.now()}`)
    check(await until(() => seenPosts.includes(secretPost.id)), 'bob\'s post in their private room reaches alice as a pushed /ws frame', { seenPosts, wsReady: (live as any)._wsReady })
    const cyToken = await (env.app as any).auth.mint(cy.id)
    const outsider = tabs(cyToken.token)
    outsider.connect()
    await until(() => (outsider as any)._wsReady)
    const cySaw: string[] = []
    outsider.service('posts').on('created', (p: any) => { cySaw.push(p?.externalId) })
    const secretPost2 = await say(sink.tokens.bob, ids.secret, `private again ${Date.now()}`)
    await until(() => seenPosts.includes(secretPost2.id))
    await new Promise(r => setTimeout(r, 500))
    check(!cySaw.includes(secretPost2.id) && !cySaw.includes(secretPost.id), 'and reaches no member outside it', cySaw)
    live.disconnect(); outsider.disconnect()
  }

  // ── the extras: a person's own, kept on the server ───────────────────
  // drafts
  const draftKeyOf = (channel: string, root = '') => `${ids.alice}:${channel}:${root}`
  const drafted = await call(ada, 'saveDraft', { channelExternalId: ids.open, message: 'half a thought' })
  const draftsThere = async () => (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/drafts`, sink.tokens.alice)).json as any[]
  check(drafted?.message === 'half a thought' && (await draftsThere())?.some(d => d.channel_id === ids.open && d.message === 'half a thought'), 'chat.saveDraft saves the draft on the server and answers the mirror row', drafted?.message ?? drafted)
  check((await sys.draft.findUnique({ where: { externalId: draftKeyOf(ids.open) } }))?.message === 'half a thought', 'and the mirror holds one Draft for the box')
  await call(ada, 'saveDraft', { channelExternalId: ids.open, message: 'a whole thought' })
  check((await sys.draft.findMany({ where: { profileExternalId: ids.alice, channelExternalId: ids.open, rootExternalId: null } })).length === 1, 'a second save replaces it: still one row for the box')
  check(((await as(bo).service('drafts').find({}) as any).data as any[]).every(d => d.profileExternalId === ids.bob), 'bo reads none of alice\'s drafts')
  const undrafted = await call(ada, 'deleteDraft', { channelExternalId: ids.open })
  check(undrafted?.channelExternalId === ids.open && !(await draftsThere())?.some(d => d.channel_id === ids.open && !d.delete_at)
    && !(await sys.draft.findUnique({ where: { externalId: draftKeyOf(ids.open) } })), 'chat.deleteDraft discards it on both', undrafted)
  await sinkCall('/drafts', sink.tokens.alice, { method: 'POST', body: { user_id: ids.alice, channel_id: ids.open, root_id: u1.id, message: 'typed on a phone' } })
  check(await until(async () => (await sys.draft.findUnique({ where: { externalId: draftKeyOf(ids.open, u1.id) } }))?.message === 'typed on a phone'), 'a reply draft saved on another client lands as a draft_created frame')
  await sinkCall(`/users/${ids.alice}/channels/${ids.open}/drafts/${u1.id}`, sink.tokens.alice, { method: 'DELETE' })
  check(await until(async () => !(await sys.draft.findUnique({ where: { externalId: draftKeyOf(ids.open, u1.id) } }))), 'and its discard as draft_deleted')

  // saved posts and favorite rooms
  const prefsThere = async (category: string) => ((await sinkCall(`/users/${ids.alice}/preferences/${category}`, sink.tokens.alice)).json ?? []) as any[]
  const savedRow = (post: string) => sys.savedPost.findUnique({ where: { externalId: `${ids.alice}:${post}` } })
  const saved = await call(ada, 'save', { postExternalId: u2.id, saved: true })
  check(saved?.saved === true && (await prefsThere('flagged_post')).some(p => p.name === u2.id && p.value === 'true') && await savedRow(u2.id), 'chat.save saves the post on the server and the mirror holds a SavedPost', saved)
  const savedList = await call(ada, 'saved', {})
  check(savedList?.postExternalIds?.[0] === u2.id && await sys.post.findUnique({ where: { externalId: u2.id } }), 'chat.saved answers the saved posts newest first, landed as Post rows', savedList)
  check(((await as(bo).service('savedPosts').find({}) as any).data as any[]).length === 0, 'bo reads none of alice\'s saved posts')
  await call(ada, 'save', { postExternalId: u2.id, saved: false })
  check(!(await prefsThere('flagged_post')).some(p => p.name === u2.id && p.value === 'true') && !(await savedRow(u2.id)), 'chat.save unsaves it on both')
  await sinkCall(`/users/${ids.alice}/preferences`, sink.tokens.alice, { method: 'PUT', body: [{ user_id: ids.alice, category: 'flagged_post', name: u3.id, value: 'true' }] })
  check(await until(() => savedRow(u3.id)), 'a save on another client lands as a preferences_changed frame')
  await sinkCall(`/users/${ids.alice}/preferences/delete`, sink.tokens.alice, { method: 'POST', body: [{ user_id: ids.alice, category: 'flagged_post', name: u3.id, value: '' }] })
  check(await until(async () => !(await savedRow(u3.id))), 'and an unsave as preferences_deleted')
  const fav = await call(ada, 'favorite', { channelExternalId: ids.open, favorite: true })
  check(fav?.favorite === true && (await prefsThere('favorite_channel')).some(p => p.name === ids.open && p.value === 'true') && (await mirrorMember(ids.open, ids.alice))?.isFavorite === true,
    'chat.favorite favorites the room on the server and ChannelMember.isFavorite is true', fav)
  await sinkCall(`/users/${ids.alice}/preferences/delete`, sink.tokens.alice, { method: 'POST', body: [{ user_id: ids.alice, category: 'favorite_channel', name: ids.open, value: '' }] })
  check(await until(async () => (await mirrorMember(ids.open, ids.alice))?.isFavorite === false), 'an unfavorite on another client lands as a frame')

  // presence and custom status
  const st = await call(ada, 'setStatus', { status: 'dnd', dndEndAt: new Date(Date.now() + 3_600_000).toISOString() })
  const stThere = (await sinkCall(`/users/${ids.alice}/status`, sink.tokens.alice)).json
  const alice = () => sys.profile.findUnique({ where: { externalId: ids.alice } })
  check(st?.status === 'dnd' && stThere?.status === 'dnd' && (await alice())?.status === 'dnd' && (await alice())?.statusManual === true, 'chat.setStatus sets dnd on the server and on alice\'s Profile', { st, stThere })
  await sinkCall(`/users/${ids.bob}/status`, sink.tokens.bob, { method: 'PUT', body: { user_id: ids.bob, status: 'away' } })
  check(await until(async () => (await sys.profile.findUnique({ where: { externalId: ids.bob } }))?.status === 'away'), 'bob going away on another client lands as a status_change frame')
  await sys.profile.updateMany({ where: { externalId: ids.bob }, data: { status: null } })
  const polled = await call(ada, 'statuses', { profileExternalIds: [ids.bob] })
  check(polled?.statuses?.[0]?.status === 'away' && (await sys.profile.findUnique({ where: { externalId: ids.bob } }))?.status === 'away', 'chat.statuses reads presence for the people on screen and lands it', polled)
  const cs = await call(ada, 'setCustomStatus', { emoji: 'coffee', text: 'back soon' })
  const csThere = (await sinkCall('/users/me', sink.tokens.alice)).json?.props?.customStatus ?? ''
  check(cs?.customText === 'back soon' && csThere.includes('back soon') && (await alice())?.customText === 'back soon' && (await alice())?.customEmoji === 'coffee', 'chat.setCustomStatus sets it on the server and on the Profile', { cs, csThere })
  await call(ada, 'setCustomStatus', {})
  check(!((await sinkCall('/users/me', sink.tokens.alice)).json?.props?.customStatus) && (await alice())?.customText == null, 'and an empty one clears it on both')
  const badStatus = await call(ada, 'setStatus', { status: 'asleep' })
  check(badStatus?.status === 400, 'a status the server has no name for is a 400', { ...badStatus, message: badStatus?.message })

  // search and activity
  const found = await call(ada, 'search', { terms: 'unread' })
  check([u1.id, u2.id, u3.id].every(id => found?.postExternalIds?.includes(id)) && await sys.post.findUnique({ where: { externalId: u3.id } }), 'chat.search answers the matching posts, landed', found)
  const act = await call(ada, 'activity', {})
  check(act?.mentions?.includes(u1.id) && !act.mentions.includes(u2.id), 'chat.activity answers the posts naming alice', act)
  const actThreads = await sys.thread.findMany({ where: { profileExternalId: ids.alice, rootExternalId: { in: act?.threads ?? [] } } })
  check(Array.isArray(act?.threads) && actThreads.every((t: any) => t.isFollowing && t.unreadReplies > 0), 'and only followed threads with unread replies', { threads: act?.threads, actThreads })

  // another person's custom status, live
  const bobRow = () => sys.profile.findUnique({ where: { externalId: ids.bob } })
  await sinkCall(`/users/${ids.bob}/status/custom`, sink.tokens.bob, { method: 'PUT', body: { emoji: 'palm_tree', text: 'On a beach' } })
  check((await sinkCall('/users/me', sink.tokens.bob)).json?.props?.customStatus?.includes('On a beach')
    && await until(async () => (await bobRow())?.customText === 'On a beach' && (await bobRow())?.customEmoji === 'palm_tree'), 'bob\'s custom status set on another client lands on his Profile as user_updated', await bobRow())
  await sinkCall(`/users/${ids.bob}/status/custom`, sink.tokens.bob, { method: 'DELETE' })
  check(await until(async () => (await bobRow())?.customText == null && (await bobRow())?.customEmoji == null), 'and his clear lands as null')

  // sidebar sections
  const sectionsThere = async () => (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels/categories`, sink.tokens.alice)).json as { order: string[], categories: any[] }
  const sections = () => sys.chatSection.findMany({ where: { profileExternalId: ids.alice, teamExternalId: ids.team }, orderBy: { sortOrder: 'asc' } })
  const kindsHere = (await sections()).map((c: any) => c.kind)
  check(['favorites', 'channels', 'direct'].every(k => kindsHere.includes(k)) && (await sections()).map((c: any) => c.externalId).join() === (await sectionsThere()).order.join(), 'the backfill lands alice\'s sections whole, in the server\'s order', kindsHere)
  const work = await call(ada, 'createSection', { teamExternalId: ids.team, name: 'Work', channelExternalIds: [ids.open] })
  const sectionThere = async (id: string) => (await sectionsThere()).categories.find(c => c.id === id)
  check(work?.kind === 'custom' && work?.name === 'Work' && work?.channelExternalIds?.join() === ids.open && (await sectionThere(work.externalId))?.display_name === 'Work',
    'chat.createSection makes the section on the server and answers its ChatSection row', work)
  check(!(await sections()).some((c: any) => c.kind === 'channels' && c.channelExternalIds.includes(ids.open)), 'and the room leaves the section that held it, here too')
  const renamed = await call(ada, 'renameSection', { sectionExternalId: work?.externalId, name: 'Projects' })
  check(renamed?.name === 'Projects' && (await sectionThere(work?.externalId))?.display_name === 'Projects', 'chat.renameSection renames it on both', renamed)
  const moved = await call(ada, 'moveToSection', { channelExternalId: ids.secret, sectionExternalId: work?.externalId, index: 0 })
  check(moved?.channelExternalIds?.join() === [ids.secret, ids.open].join() && (await sectionThere(work?.externalId))?.channel_ids?.join() === [ids.secret, ids.open].join(), 'chat.moveToSection puts a room at the place asked, on both', moved)
  const channelsSection = (await sections()).find((c: any) => c.kind === 'channels')
  const movedBack = await call(ada, 'moveToSection', { channelExternalId: ids.secret, sectionExternalId: channelsSection?.externalId })
  check(movedBack?.kind === 'channels' && movedBack.channelExternalIds?.includes(ids.secret) && (await sectionThere(channelsSection?.externalId))?.channel_ids?.includes(ids.secret)
    && !(await sectionThere(work?.externalId))?.channel_ids?.includes(ids.secret) && !(await sys.chatSection.findUnique({ where: { externalId: work?.externalId } }))?.channelExternalIds?.includes(ids.secret),
    'chat.moveToSection moves a room back into Channels, a system section, on both', { ...movedBack, message: movedBack?.message })
  const reversed = [...(await sectionsThere()).order].reverse()
  const reordered = await call(ada, 'reorderSections', { teamExternalId: ids.team, sectionExternalIds: reversed })
  check(reordered?.sectionExternalIds?.join() === reversed.join() && (await sectionsThere()).order.join() === reversed.join() && (await sections()).map((c: any) => c.externalId).join() === reversed.join(), 'chat.reorderSections orders them on both', reordered)
  check(((await as(bo).service('chatSections').find({}) as any).data as any[]).every(c => c.profileExternalId === ids.bob), 'bo reads none of alice\'s sections')
  const phone = (await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels/categories`, sink.tokens.alice, { method: 'POST', body: { user_id: ids.alice, team_id: ids.team, type: 'custom', display_name: 'Phone', channel_ids: [] } })).json
  check(await until(async () => (await sys.chatSection.findUnique({ where: { externalId: phone?.id } }))?.name === 'Phone'), 'a section work on another client lands as sidebar_category_created', phone)
  const phoneOrder = [phone.id, ...(await sectionsThere()).order.filter(id => id !== phone.id)]
  await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels/categories/order`, sink.tokens.alice, { method: 'PUT', body: phoneOrder })
  check(await until(async () => (await sections())[0]?.externalId === phone.id), 'its move to the top lands as sidebar_category_order_updated')
  await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels/categories/${work?.externalId}`, sink.tokens.alice, { method: 'PUT', body: { ...(await sectionThere(work?.externalId)), display_name: 'Elsewhere' } })
  check(await until(async () => (await sys.chatSection.findUnique({ where: { externalId: work?.externalId } }))?.name === 'Elsewhere'), 'a rename on another client lands as sidebar_category_updated')
  await sinkCall(`/users/${ids.alice}/teams/${ids.team}/channels/categories/${phone.id}`, sink.tokens.alice, { method: 'DELETE' })
  check(await until(async () => !(await sys.chatSection.findUnique({ where: { externalId: phone.id } }))), 'and a delete there as sidebar_category_deleted')
  const unmade = await call(ada, 'deleteSection', { sectionExternalId: work?.externalId })
  check(unmade?.sectionExternalId === work?.externalId && !(await sectionThere(work?.externalId)) && !(await sys.chatSection.findUnique({ where: { externalId: work?.externalId } }))
    && (await sections()).some((c: any) => c.kind === 'channels' && c.channelExternalIds.includes(ids.open)), 'chat.deleteSection deletes it on both and its rooms go back', unmade)
  const sysSection = (await sections()).find((c: any) => c.kind === 'favorites')
  const sysDelete = await call(ada, 'deleteSection', { sectionExternalId: sysSection?.externalId })
  check(sysDelete?.status === 400 && await sys.chatSection.findUnique({ where: { externalId: sysSection?.externalId } }), 'a system section\'s delete is the server\'s 400, and it stays', { ...sysDelete, message: sysDelete?.message })

  // edit history
  const edited = await say(sink.tokens.alice, ids.open, 'version one')
  await sinkCall(`/posts/${edited.id}/patch`, sink.tokens.alice, { method: 'PUT', body: { message: 'version two' } })
  await sinkCall(`/posts/${edited.id}/patch`, sink.tokens.alice, { method: 'PUT', body: { message: 'version three' } })
  const hist = await call(ada, 'editHistory', { postExternalId: edited.id })
  check(hist?.versions?.map((v: any) => v.message).join() === 'version two,version one' && hist.versions.every((v: any) => v.editedAt), 'chat.editHistory answers the earlier versions newest first, each stamped', hist)
  const notHers = await call(ada, 'editHistory', { postExternalId: u1.id })
  check(notHers?.status === 404, 'another person\'s post is the server\'s 404, not a 500', { ...notHers, message: notHers?.message })

  // link previews
  const linkPost = await say(sink.tokens.bob, ids.open, 'look at https://example.com/launch today')
  const embedded = await until(async () => { const p = await sys.post.findUnique({ where: { externalId: linkPost.id } }); return p?.embeds?.length ? p : null })
  check(embedded?.embeds?.[0]?.title === 'example.com page' && embedded.embeds[0].siteName === 'example.com' && embedded.embeds[0].image === 'https://example.com/og.png'
    && (await sinkCall(`/channels/${ids.open}/posts?per_page=5`, sink.tokens.alice)).json?.posts?.[linkPost.id]?.metadata?.embeds?.length === 1, 'a post with a link lands its preview on Post.embeds', embedded?.embeds)
  check(Array.isArray((await sys.post.findUnique({ where: { externalId: u2.id } }))?.embeds) && (await sys.post.findUnique({ where: { externalId: u2.id } }))?.embeds.length === 0, 'and one with none holds []')

  // reminders
  const remindAt = new Date(Date.now() + 3_600_000)
  const reminded = await call(ada, 'remind', { postExternalId: u1.id, at: remindAt.toISOString() })
  const remindWire = ((await (await fetch(`${sink.url}/_sink/seen`)).json()) as any).reminders.at(-1)
  check(reminded?.postExternalId === u1.id && remindWire?.post_id === u1.id && remindWire?.user_id === ids.alice && remindWire?.target_time === Math.floor(remindAt.getTime() / 1000), 'chat.remind sets the reminder on the server in whole seconds', { reminded, remindWire })
  const pastRemind = await call(ada, 'remind', { postExternalId: u1.id, at: new Date(Date.now() - 1000).toISOString() })
  check(pastRemind?.status === 400, 'a reminder in the past is a 400', { ...pastRemind, message: pastRemind?.message })

  // typing reaches the room's members' tabs, and no one else's
  const typingToken = await (env.app as any).auth.mint(ada.id), cyTyping = await (env.app as any).auth.mint(cy.id)
  const tab = (t: string) => createJunctionClient({ url: env.url, token: t, timeout: 8_000 })
  const adaTab = tab(typingToken.token), cyTab = tab(cyTyping.token)
  adaTab.connect(); cyTab.connect()
  await until(() => (adaTab as any)._wsReady && (cyTab as any)._wsReady)
  const adaHeard: any[] = [], cyHeard: any[] = []
  ;(adaTab as any).on('event', (name: string, data: any) => { if (name === 'chat typing') adaHeard.push(data) })
  ;(cyTab as any).on('event', (name: string, data: any) => { if (name === 'chat typing') cyHeard.push(data) })
  const bobWs = new WebSocket(`${sink.url.replace(/^http/, 'ws')}/api/v4/websocket`, { headers: { authorization: `Bearer ${sink.tokens.bob}` } } as any)
  await new Promise(r => { bobWs.onopen = r; setTimeout(r, 3000) })
  bobWs.send(JSON.stringify({ action: 'user_typing', seq: 1, data: { channel_id: ids.secret, parent_id: '' } }))
  check(await until(() => adaHeard.length > 0) && adaHeard[0]?.channelExternalId === ids.secret && adaHeard[0]?.profileExternalId === ids.bob && adaHeard[0]?.rootExternalId == null,
    'bob typing in their private room reaches alice\'s tab as a chat typing frame', adaHeard)
  await new Promise(r => setTimeout(r, 500))
  check(cyHeard.length === 0, 'and reaches no one outside the room', cyHeard)
  bobWs.close(); adaTab.disconnect(); cyTab.disconnect()

  // ── scheduled posts (local) ───────────────────────────────────────────
  const { sendDue } = await import('../src/domain/chat/scheduled.ts')
  const errOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => e)
  const codeOf = (e: any) => e?.status
  const shown_ = (e: any) => e && { ...e, message: e.message }
  const sched = (m: { id: number }) => as(m).service('scheduledPosts')
  const later = () => new Date(Date.now() + 3_600_000).toISOString()
  const schedRow = (id: number) => sys.scheduledPost.findUnique({ where: { id } })
  const s1 = await sched(ada).create({ channelExternalId: ids.open, message: 'later, from Workbench', sendAt: later() }).catch((e: any) => e)
  check(s1?.status === 'scheduled' && s1.profileExternalId === ids.alice && s1.memberId === ada.id, 'scheduledPosts.create keeps a scheduled row stamped with its member', shown_(s1))
  const pastSend = await errOf(sched(ada).create({ channelExternalId: ids.open, message: 'too late', sendAt: new Date(Date.now() - 60_000).toISOString() }))
  check(codeOf(pastSend) === 400, 'a send time in the past is a 400', shown_(pastSend))
  const emptySend = await errOf(sched(ada).create({ channelExternalId: ids.open, message: '  ', sendAt: later() }))
  check(codeOf(emptySend) === 400, 'and so is a post with no message and no file', shown_(emptySend))
  check(((await sched(bo).find({}) as any).data as any[]).length === 0, 'another member reads none of them')
  const boCancel = await errOf(sched(bo).patch(s1?.id, { status: 'cancelled' }))
  check(codeOf(boCancel) >= 400 && (await schedRow(s1?.id))?.status === 'scheduled', 'nor cancels one', shown_(boCancel))
  const dueRow = await sched(ada).create({ channelExternalId: ids.secret, message: 'scheduled for now', sendAt: later() })
  const badRow = await sched(ada).create({ channelExternalId: 'z'.repeat(26), message: 'into nowhere', sendAt: later() })
  const stopRow = await sched(ada).create({ channelExternalId: ids.open, message: 'never sent', sendAt: later() })
  const cyRow = await sched(cy).create({ channelExternalId: ids.open, message: 'from an old link', sendAt: later() })
  const cancelled = await sched(ada).patch(stopRow.id, { status: 'cancelled' })
  check(cancelled?.status === 'cancelled', 'a patch to cancelled cancels it', cancelled)
  await call(cy, 'disconnect', {})
  const dueNow = new Date(Date.now() - 1000).toISOString()
  for (const r of [dueRow, badRow, stopRow, cyRow]) await sys.scheduledPost.update({ where: { id: r.id }, data: { sendAt: dueNow } })
  const ran = await sendDue(env.app)
  const sentRow = await schedRow(dueRow.id)
  check(ran.sent === 1 && sentRow?.status === 'sent' && sentRow.sentPostExternalId && sentRow.sentAt, 'the job sends a due row as its member and marks it sent with the post', { ran, sentRow })
  const sentThere = (await sinkCall(`/channels/${ids.secret}/posts`, sink.tokens.alice)).json?.posts?.[sentRow?.sentPostExternalId]
  check(sentThere?.message === 'scheduled for now' && sentThere.user_id === ids.alice, 'the post is on the server, authored by alice', sentThere)
  check((await sys.post.findUnique({ where: { externalId: sentRow?.sentPostExternalId } }))?.message === 'scheduled for now', 'and in the mirror')
  const failedRow = await schedRow(badRow.id)
  check(failedRow?.status === 'failed' && !!failedRow.error, 'a refused send is kept failed with its error', failedRow)
  const cyFailed = await schedRow(cyRow.id)
  check(cyFailed?.status === 'failed' && /link/.test(cyFailed.error ?? ''), 'a member whose link is gone is failed with a plain reason', cyFailed)
  const openPosts = Object.values((await sinkCall(`/channels/${ids.open}/posts?per_page=200`, sink.tokens.alice)).json?.posts ?? {}) as any[]
  check((await schedRow(stopRow.id))?.status === 'cancelled' && !openPosts.some(p => p.message === 'never sent' || p.message === 'from an old link'), 'a cancelled row is not sent, nor an unlinked member\'s')
  const schedAgain = await sendDue(env.app)
  check(schedAgain.sent === 0 && schedAgain.failed === 0 && (await schedRow(badRow.id))?.status === 'failed' && (await schedRow(s1?.id))?.status === 'scheduled', 'a failed row is not retried, and a future one waits', schedAgain)
  const editSent = await errOf(sched(ada).patch(dueRow.id, { message: 'too late to edit' }))
  check(codeOf(editSent) === 409, 'a sent row cannot be changed', shown_(editSent))

  // ── groups (local) ────────────────────────────────────────────────────
  const grp = (m: { id: number }) => as(m).service('chatGroups')
  const chatGroup = await grp(ada).create({ handle: 'Design-Team', name: 'Design', profileExternalIds: [ids.alice, ids.bob] }).catch((e: any) => e)
  check(chatGroup?.handle === 'design-team' && chatGroup.createdByProfileExternalId === ids.alice && chatGroup.profileExternalIds?.join() === [ids.alice, ids.bob].join(), 'chatGroups.create keeps the chatGroup, its handle lowercased, stamped with its creator', shown_(chatGroup))
  check(((await grp(bo).find({}) as any).data as any[]).some(g => g.id === chatGroup?.id), 'every member reads it')
  const boRename = await errOf(grp(bo).patch(chatGroup?.id, { name: 'Mine now' }))
  const boUnmake = await errOf(grp(bo).remove(chatGroup?.id))
  check(codeOf(boRename) >= 400 && codeOf(boUnmake) >= 400 && (await sys.chatGroup.findUnique({ where: { id: chatGroup?.id } }))?.name === 'Design', 'a member who did not make it can neither change nor remove it', { rename: shown_(boRename), remove: shown_(boUnmake) })
  const dupGroup = await errOf(grp(bo).create({ handle: 'design-team', name: 'Other' }))
  check(codeOf(dupGroup) >= 400 && codeOf(dupGroup) < 500, 'a handle already taken is refused', shown_(dupGroup))
  const badHandle = await errOf(grp(ada).create({ handle: 'no spaces!', name: 'Bad' }))
  check(codeOf(badHandle) >= 400 && codeOf(badHandle) < 500, 'a handle outside [a-z0-9-] is refused', shown_(badHandle))
  const regrouped = await grp(ada).patch(chatGroup?.id, { name: 'Designers', profileExternalIds: [ids.bob] }).catch((e: any) => e)
  check(regrouped?.name === 'Designers' && regrouped.profileExternalIds?.join() === ids.bob, 'its creator changes it', shown_(regrouped))
  await grp(ada).remove(chatGroup?.id)
  check(!(await sys.chatGroup.findUnique({ where: { id: chatGroup?.id } })), 'and removes it')

  // ── quiet hours (local) ───────────────────────────────────────────────
  const quiet = (m: { id: number }) => as(m).service('quietSchedules')
  const qh = await quiet(ada).create({ days: [5, 1, 2, 3, 4], fromMinute: 1320, toMinute: 420, timezone: 'America/Chicago' }).catch((e: any) => e)
  check(qh?.profileExternalId === ids.alice && qh.days?.join() === '1,2,3,4,5' && qh.isEnabled === true, 'quietSchedules.create keeps the caller\'s own row', shown_(qh))
  const qh2 = await quiet(ada).patch(qh?.id, { isEnabled: false, toMinute: 480 }).catch((e: any) => e)
  const qhMine = (await quiet(ada).find({}) as any).data
  check(qh2?.isEnabled === false && qh2.toMinute === 480 && qhMine.length === 1 && qhMine[0].isEnabled === false, 'a patch round-trips', { qh2: shown_(qh2), qhMine })
  check(((await quiet(bo).find({}) as any).data as any[]).length === 0, 'another member reads none of it')
  const qhSecond = await errOf(quiet(ada).create({ fromMinute: 0, toMinute: 60, timezone: 'UTC' }))
  check(codeOf(qhSecond) >= 400 && codeOf(qhSecond) < 500, 'a second row for the same member is refused', shown_(qhSecond))
  const qhZone = await errOf(quiet(bo).create({ fromMinute: 0, toMinute: 60, timezone: 'Mars/Olympus' }))
  check(codeOf(qhZone) === 400, 'a timezone that is not one is a 400', shown_(qhZone))

  // ── chat notifications (4.1) ──────────────────────────────────────────
  const noteSettle = () => new Promise(r => setTimeout(r, 600))
  const noteBellOf = (post: string) => sys.notification.findMany({ where: { userId: ada.id, deliveryKey: `chat:${post}` } })
  const notePushesOf = (text: string) => pushes.filter(p => p.body.includes(text))
  const noteSetMute = async (on: boolean) => {
    await sinkCall(`/channels/${ids.open}/members/${ids.alice}/notify_props`, sink.tokens.alice, { method: 'PUT', body: { mark_unread: on ? 'mention' : 'all' } })
    return until(async () => (await mirrorMember(ids.open, ids.alice))?.muted === on)
  }
  check(await noteSetMute(false), 'the open room starts unmuted for alice')
  const noteStamp = Date.now()
  const noteOpenRoom = await sys.channel.findUnique({ where: { externalId: ids.open }, select: { name: true } })
  const noteNamed = await say(sink.tokens.bob, ids.open, `look here @alice n${noteStamp}`)
  const noteNamedRows = await until(async () => { const r = await noteBellOf(noteNamed.id); return r.length ? r : null })
  check(noteNamedRows?.length === 1 && noteNamedRows[0].type === 'ChatMention' && noteNamedRows[0].data?.title === `bob in #${noteOpenRoom?.name}` && noteNamedRows[0].data?.action?.url === `/messages/${ids.open}/`, 'a sink post naming alice raises one ChatMention bell row for her, titled with the author and room, linked to the room', noteNamedRows)
  check(await until(() => notePushesOf(`n${noteStamp}`).length === 1) && notePushesOf(`n${noteStamp}`)[0].title === `bob in #${noteOpenRoom?.name}`, 'and one push, caught here and never sent', notePushesOf(`n${noteStamp}`))

  const noteDm = (await sinkCall('/channels/direct', sink.tokens.bob, { method: 'POST', body: [ids.bob, ids.alice] })).json
  check(await until(() => mirrorMember(noteDm?.id, ids.alice)), 'a direct room bob opens lands alice\'s membership', noteDm)
  const noteDmPushesBefore = pushes.length
  const noteDirect = await say(sink.tokens.bob, noteDm?.id, `just us d${noteStamp}`)
  const noteDmRows = await until(async () => { const r = await noteBellOf(noteDirect.id); return r.length ? r : null })
  check(noteDmRows?.length === 1 && noteDmRows[0].type === 'ChatDm' && noteDmRows[0].data?.title === 'bob' && noteDmRows[0].data?.body === 'Sent you a message' && !JSON.stringify(noteDmRows[0]).includes(`d${noteStamp}`), 'a DM from bob raises one ChatDm row, holding none of the post\'s text', noteDmRows)
  const noteDmPushes = () => pushes.slice(noteDmPushesBefore).filter(p => p.title === 'bob' && p.body === 'Sent you a message')
  check(await until(() => noteDmPushes().length === 1) && notePushesOf(`d${noteStamp}`).length === 0, 'and one push, saying only that bob wrote', noteDmPushes())

  const noteOwn = await say(sink.tokens.alice, ids.open, `@channel @alice mine o${noteStamp}`)
  await until(() => sys.post.findUnique({ where: { externalId: noteOwn.id } })); await noteSettle()
  check((await noteBellOf(noteOwn.id)).length === 0, 'alice\'s own post raises nothing for her', await noteBellOf(noteOwn.id))

  check(await noteSetMute(true), 'alice mutes the open room')
  const noteWide = await say(sink.tokens.bob, ids.open, `@channel heads up w${noteStamp}`)
  await until(() => sys.post.findUnique({ where: { externalId: noteWide.id } })); await noteSettle()
  check((await noteBellOf(noteWide.id)).length === 0, 'an @channel in a muted room raises nothing for her', await noteBellOf(noteWide.id))
  const notePointed = await say(sink.tokens.bob, ids.open, `@alice still you m${noteStamp}`)
  check(await until(async () => (await noteBellOf(notePointed.id)).length === 1), 'a direct @mention there still raises one')
  check(await noteSetMute(false), 'and the room is unmuted again')

  const noteLanded = await sys.post.findUnique({ where: { externalId: noteNamed.id } })
  const noteAgain = { externalId: noteLanded.externalId, channelExternalId: noteLanded.channelExternalId, profileExternalId: noteLanded.profileExternalId, rootExternalId: noteLanded.rootExternalId, message: noteLanded.message, createdAt: noteLanded.createdAt }
  await applyFrame(env.app, String(ada.id), ids.alice, { id: `again-${noteStamp}`, type: 'posted', payload: { post: noteAgain, files: [], mentions: [ids.alice], channelType: 'O', senderName: '@bob' } } as any)
  await noteSettle()
  check((await noteBellOf(noteNamed.id)).length === 1 && notePushesOf(`n${noteStamp}`).length === 1, 'the same frame twice raises one', { rows: (await noteBellOf(noteNamed.id)).length, pushes: notePushesOf(`n${noteStamp}`).length })

  await quiet(ada).patch(qh?.id, { isEnabled: true, days: [0, 1, 2, 3, 4, 5, 6], fromMinute: 0, toMinute: 0, timezone: 'UTC' })
  const noteHushed = await say(sink.tokens.bob, ids.open, `@alice at night q${noteStamp}`)
  const noteHushedRows = await until(async () => { const r = await noteBellOf(noteHushed.id); return r.length ? r : null })
  await noteSettle()
  check(noteHushedRows?.length === 1 && noteHushedRows[0].data?.held === true && notePushesOf(`q${noteStamp}`).length === 0, 'inside quiet hours the bell row is written and no push is sent', { noteHushedRows, pushes: notePushesOf(`q${noteStamp}`) })
  await quiet(ada).patch(qh?.id, { isEnabled: false })

  const noteBoPost = await say(sink.tokens.alice, ids.open, `@bob not the owner b${noteStamp}`)
  const noteBoRows = await until(async () => { const r = await sys.notification.findMany({ where: { userId: bo.id, deliveryKey: `chat:${noteBoPost.id}` } }); return r.length ? r : null })
  await noteSettle()
  check(noteBoRows?.length === 1 && noteBoRows[0].type === 'ChatMention' && notePushesOf(`b${noteStamp}`).length === 0, 'a mention of bo, who is not the owner, writes his bell row and sends no push', { noteBoRows, pushes: notePushesOf(`b${noteStamp}`) })

  // ── waiting on me, waiting on others, and the nudge (6.1, 6.2) ─────────
  const { raiseDue } = await import('../src/domain/chat/followup.ts')
  const waitOf = async (m: { id: number }) => await call(m, 'waiting', {}) as { onMe: string[], onOthers: { postExternalId: string, followUpId: number | null, remindAt: string | null }[] }
  const waitLanded = (id: string) => until(() => sys.post.findUnique({ where: { externalId: id } }))
  const waitPause = () => new Promise(r => setTimeout(r, 30))
  const followUps = (m: { id: number }) => as(m).service('followUps')
  const waitDue = (id: number) => sys.followUp.update({ where: { id }, data: { remindAt: new Date(Date.now() - 1000).toISOString() } })
  const waitBell = (id: number) => sys.notification.findMany({ where: { userId: ada.id, deliveryKey: `followup:${id}` } })

  const wait0 = await waitOf(ada)
  check(wait0.onMe.includes(noteDirect.id) && !wait0.onMe.includes(noteNamed.id) && !wait0.onMe.includes(notePointed.id), 'waiting: a DM alice never answered is on her; mentions she posted after are not', wait0)
  await waitPause()
  const waitMention = await say(sink.tokens.bob, ids.open, `@alice any word on this? m${noteStamp}`)
  await waitLanded(waitMention.id)
  const wait1 = await waitOf(ada)
  check(wait1.onMe.includes(waitMention.id) && wait1.onMe.indexOf(noteDirect.id) < wait1.onMe.indexOf(waitMention.id), 'a new @mention joins it, after the older DM (oldest first)', wait1)
  await waitPause()
  const waitReply = await say(sink.tokens.alice, ids.open, 'on it')
  await waitLanded(waitReply.id)
  const wait2 = await waitOf(ada)
  check(!wait2.onMe.includes(waitMention.id) && !wait2.onOthers.some(o => o.postExternalId === waitReply.id), 'her own later post in the room clears it, and a plain room post is not "waiting on others"', wait2)

  const waitRoot = await say(sink.tokens.bob, ids.open, `a thread to answer t${noteStamp}`)
  await waitLanded(waitRoot.id); await waitPause()
  const waitInThread = await say(sink.tokens.alice, ids.open, 'my reply in the thread', waitRoot.id)
  await waitLanded(waitInThread.id)
  check((await waitOf(ada)).onOthers.some(o => o.postExternalId === waitInThread.id), 'her last reply in a thread nobody has answered is waiting on others')
  await waitPause()
  const waitAnswer = await say(sink.tokens.bob, ids.open, 'got it', waitRoot.id)
  await waitLanded(waitAnswer.id)
  check(!(await waitOf(ada)).onOthers.some(o => o.postExternalId === waitInThread.id), 'and a reply by someone else removes it')

  await waitPause()
  const ask1 = await say(sink.tokens.alice, noteDm?.id, `ask one a${noteStamp}`)
  await waitLanded(ask1.id)
  const wait3 = await waitOf(ada)
  check(!wait3.onMe.includes(noteDirect.id) && wait3.onOthers.some(o => o.postExternalId === ask1.id && o.followUpId === null), 'her own post in the DM answers bob\'s and waits on him, with no reminder yet', wait3)
  const waitBo = await waitOf(bo)
  check(!waitBo.onMe.includes(noteDirect.id) && !waitBo.onOthers.some(o => o.postExternalId === ask1.id), 'bo, who is not in the DM, sees none of it', waitBo)

  // the nudge
  const f1 = await followUps(ada).create({ postExternalId: ask1.id, remindAt: later() }).catch((e: any) => e)
  check(f1?.status === 'pending' && f1.memberId === ada.id && f1.profileExternalId === ids.alice, 'followUps.create keeps a pending row stamped with its member', shown_(f1))
  check((await waitOf(ada)).onOthers.some(o => o.postExternalId === ask1.id && o.followUpId === f1?.id && !!o.remindAt), 'the waiting-on-others row carries the pending reminder')
  const foreign = await errOf(followUps(ada).create({ postExternalId: noteDirect.id, remindAt: later() }))
  check(codeOf(foreign) === 403, 'a reminder on someone else\'s post is a 403', shown_(foreign))
  const twice = await errOf(followUps(ada).create({ postExternalId: ask1.id, remindAt: later() }))
  check(codeOf(twice) === 409, 'a second pending reminder on one post is a 409', shown_(twice))
  const pastNudge = await errOf(followUps(ada).create({ postExternalId: ask1.id, remindAt: new Date(Date.now() - 60_000).toISOString() }))
  check(codeOf(pastNudge) === 400, 'a reminder time in the past is a 400', shown_(pastNudge))
  check(((await followUps(bo).find({}) as any).data as any[]).length === 0 && codeOf(await errOf(followUps(bo).patch(f1?.id, { status: 'cancelled' }))) != null, 'bo reads none of her reminders and cannot cancel one')

  const nudgePushes = pushes.filter(p => p.title === 'Nobody has replied').length
  await waitDue(f1.id)
  const due1 = await raiseDue(env.app)
  const f1Bell = await waitBell(f1.id)
  check(due1.raised === 1 && due1.cleared === 0 && (await sys.followUp.findUnique({ where: { id: f1.id } }))?.status === 'raised', 'a due reminder on an unanswered post is raised and settled', due1)
  check(f1Bell.length === 1 && f1Bell[0].type === 'ChatFollowUp' && f1Bell[0].data?.title === 'Nobody has replied' && f1Bell[0].data?.action?.url === `/messages/${noteDm?.id}/` && !JSON.stringify(f1Bell[0]).includes(`a${noteStamp}`), 'it writes one ChatFollowUp bell row linked to the room, holding none of the post\'s text', f1Bell)
  check(pushes.filter(p => p.title === 'Nobody has replied').length === nudgePushes + 1, 'and one push to the owner\'s phone, caught here')
  check((await raiseDue(env.app)).raised === 0 && (await waitBell(f1.id)).length === 1, 'a second pass raises nothing more')
  check((await waitOf(ada)).onOthers.find(o => o.postExternalId === ask1.id)?.followUpId === null, 'a raised reminder no longer shows on the row')

  await waitPause()
  const ask2 = await say(sink.tokens.alice, noteDm?.id, `ask two b${noteStamp}`)
  await waitLanded(ask2.id)
  const f2 = await followUps(ada).create({ postExternalId: ask2.id, remindAt: later() }).catch((e: any) => e)
  await waitPause()
  const bobAnswers = await say(sink.tokens.bob, noteDm?.id, 'here you go')
  await waitLanded(bobAnswers.id)
  await waitDue(f2.id)
  const due2 = await raiseDue(env.app)
  check(due2.raised === 0 && due2.cleared === 1 && (await sys.followUp.findUnique({ where: { id: f2.id } }))?.status === 'cleared' && (await waitBell(f2.id)).length === 0, 'a reply by someone else before the time clears the reminder and notifies nobody', { due2, f2 })
  const wait4 = await waitOf(ada)
  check(!wait4.onOthers.some(o => o.postExternalId === ask2.id) && wait4.onMe.includes(bobAnswers.id), 'and the answer is now on her', wait4)

  await waitPause()
  const ask3 = await say(sink.tokens.alice, noteDm?.id, `ask three c${noteStamp}`)
  await waitLanded(ask3.id)
  const f3 = await followUps(ada).create({ postExternalId: ask3.id, remindAt: later() }).catch((e: any) => e)
  const nudgeCancelled = await followUps(ada).patch(f3?.id, { status: 'cancelled' }).catch((e: any) => e)
  await waitDue(f3.id)
  const due3 = await raiseDue(env.app)
  check(nudgeCancelled?.status === 'cancelled' && due3.raised === 0 && due3.cleared === 0 && (await waitBell(f3.id)).length === 0, 'a cancelled reminder is never raised', { cancelled: shown_(nudgeCancelled), due3 })

  // ── catch-up and recap (6.3, 6.4) ──────────────────────────────────────
  const { recapPrompt, RECAP_CHARS_MAX, RECAP_POST_CHARS } = await import('../src/domain/chat/catchup.ts')
  type Group = { key: string, channelExternalId: string, rootExternalId: string | null, since: string, postExternalIds: string[], more: boolean }
  const catchOf = async (m: { id: number }) => (await call(m, 'catchUp', {}) as { groups: Group[] }).groups
  const recapCalls = () => existsSync(FAKE_CALLS) ? readFileSync(FAKE_CALLS, 'utf8').split('\n').filter(Boolean).length : 0

  await call(ada, 'view', { channelExternalId: ids.open })
  await waitPause()
  const cuTag = `cu${Date.now()}`
  const cuOne = await say(sink.tokens.bob, ids.open, `catch-up one ${cuTag}`)
  const cuMine = await say(sink.tokens.alice, ids.open, `catch-up my own ${cuTag}`)
  const cuTwo = await say(sink.tokens.bob, ids.open, `catch-up two ${cuTag}`)
  for (const p of [cuOne, cuMine, cuTwo]) await waitLanded(p.id)
  const cuRoot = await say(sink.tokens.bob, ids.open, `catch-up thread root ${cuTag}`)
  await waitLanded(cuRoot.id)
  await call(ada, 'follow', { rootExternalId: cuRoot.id, following: true })
  await waitPause()
  const cuReply = await say(sink.tokens.bob, ids.open, `catch-up thread reply ${cuTag}`, cuRoot.id)
  await waitLanded(cuReply.id)
  await until(async () => (await sys.thread.findUnique({ where: { externalId: `${ids.alice}:${cuRoot.id}` } }))?.unreadReplies > 0)

  const cu0 = await catchOf(ada)
  const cuOpen = cu0.find(g => g.key === `c:${ids.open}`)
  check(!!cuOpen && [cuOne.id, cuTwo.id, cuRoot.id].every(id => cuOpen.postExternalIds.includes(id)), 'catch-up: a room\'s unread root posts by others are one group', cu0)
  check(!!cuOpen && !cuOpen.postExternalIds.includes(cuMine.id) && !cuOpen.postExternalIds.includes(cuReply.id) && cuOpen.postExternalIds.indexOf(cuOne.id) < cuOpen.postExternalIds.indexOf(cuTwo.id), 'her own post and a thread reply are not in the room\'s group, and the group runs oldest first', cuOpen)
  const cuThread = cu0.find(g => g.key === `t:${cuRoot.id}`)
  check(!!cuThread && cuThread.rootExternalId === cuRoot.id && cuThread.postExternalIds.join() === cuReply.id && cuThread.channelExternalId === ids.open, 'a followed thread with an unread reply is its own group, holding the reply alone', { cu0: cu0.map(g => g.key), row: JSON.stringify(await sys.thread.findUnique({ where: { externalId: `${ids.alice}:${cuRoot.id}` } })) })
  const boGroups = await catchOf(bo)
  check(!boGroups.some(g => g.key === `t:${cuRoot.id}`), 'bo, who does not follow her thread, has no group for it', boGroups.map(g => g.key))
  check(recapCalls() === 0 && !existsSync(FAKE_STDIN), 'nothing went to Claude for any of that')

  const recap1 = await call(ada, 'recap', { channelExternalId: ids.open, since: cuOpen!.since }) as { text: string, posts: number, omitted: number }
  const sentStdin = existsSync(FAKE_STDIN) ? readFileSync(FAKE_STDIN, 'utf8') : ''
  const sentArgv: string[] = existsSync(FAKE_ARGV) ? JSON.parse(readFileSync(FAKE_ARGV, 'utf8')) : []
  check(recap1.text === 'STUB RECAP: they decided nothing.' && recap1.posts >= 3 && recapCalls() === 1, 'recap: one press is one run, and the answer is the stub\'s text', recap1)
  check(sentStdin.includes(`catch-up one ${cuTag}`) && sentStdin.includes(`catch-up two ${cuTag}`) && !sentStdin.includes(`catch-up my own ${cuTag}`) && !sentStdin.includes(`catch-up thread reply ${cuTag}`) && /\] \S.*: catch-up one/.test(sentStdin), 'the group\'s posts go in as author: text lines on stdin, and no other post does', sentStdin.slice(0, 400))
  check(!sentArgv.some(a => a.includes(cuTag)) && sentArgv[sentArgv.indexOf('--tools') + 1] === '' && sentArgv.includes('-p') && sentArgv.includes('--strict-mcp-config'), 'the prompt is not in argv, and the run is offered no tool', sentArgv)
  const recapThread = await call(ada, 'recap', { channelExternalId: ids.open, rootExternalId: cuRoot.id, since: cuThread!.since }) as { posts: number }
  check(recapThread.posts === 1 && (readFileSync(FAKE_STDIN, 'utf8')).includes(`catch-up thread reply ${cuTag}`) && !readFileSync(FAKE_STDIN, 'utf8').includes(`catch-up one ${cuTag}`), 'a thread\'s recap is its replies alone', recapThread)
  const bobsOwn = (await sinkCall('/channels', sink.tokens.bob, { method: 'POST', body: { team_id: ids.team, name: `bobs-own-${cuTag}`, display_name: 'Bob only', type: 'P' } })).json
  const bobsOnly = bobsOwn?.id ? await say(sink.tokens.bob, bobsOwn.id, `nobody else reads this ${cuTag}`) : null
  const recapSecret = await call(ada, 'recap', { channelExternalId: bobsOwn?.id ?? ids.secret, since: new Date(Date.now() - 86_400_000).toISOString() }) as { text: string, posts: number }
  check(!!bobsOnly?.id && recapSecret.text === '' && recapSecret.posts === 0 && recapCalls() === 2, 'a room the caller is not in recaps as nothing and runs nothing', { recapSecret, bobsOwn, calls: recapCalls() })
  check(codeOf(await call(ada, 'recap', { channelExternalId: ids.open, since: 'yesterday-ish' })) === 400 && recapCalls() === 2, 'a since that is not a time is a 400')
  check(!(await sys.post.findFirst({ where: { message: { contains: 'STUB RECAP' } } })), 'the summary is stored nowhere')

  const longLines = Array.from({ length: 100 }, (_, i) => ({ at: '2026-01-01 00:00', author: `A${i}`, text: 'x'.repeat(RECAP_POST_CHARS * 5) }))
  const bounded = recapPrompt('#room', longLines)
  check(bounded.prompt.length < RECAP_CHARS_MAX + 200 && bounded.kept < 100 && bounded.prompt.includes('A99:') && !bounded.prompt.includes('A0:'), 'the prompt is bounded: each post is cut, the oldest give way past the character cap', { length: bounded.prompt.length, kept: bounded.kept })

  const readNow = await call(ada, 'view', { channelExternalId: ids.open })
  const cu1 = await until(async () => { const g = await catchOf(ada); return g.some(x => x.key === `c:${ids.open}`) ? null : g })
  check(!!readNow && cu1 !== null, 'passing a room\'s group is chat.view, and the group is then gone', cu1)
  const readThreadNow = await call(ada, 'readThread', { rootExternalId: cuRoot.id })
  const cu2 = await until(async () => { const g = await catchOf(ada); return g.some(x => x.key === `t:${cuRoot.id}`) ? null : g })
  check(!!readThreadNow && cu2 !== null, 'passing a thread\'s group is chat.readThread, and the group is then gone', cu2)
  const recapAfter = await call(ada, 'recap', { channelExternalId: ids.open, since: cuOpen!.since }) as { posts: number }
  check(recapAfter.posts >= 3, 'a recap asked after the group was read still has its posts, since the screen sends the group\'s own since', recapAfter)

  // ── a post as a Basecamp to-do ────────────────────────────────────────
  const todoSeen = async () => ((await (await fetch(`${todoSink.url}/_sink/seen`)).json()) as any).requests as { method: string, path: string, body: any }[]
  const todoPosts = async () => (await todoSeen()).filter(r => r.method === 'POST')
  const todoArm = (a: unknown) => fetch(`${todoSink.url}/_sink/arm`, { method: 'POST', body: JSON.stringify(a) })
  // The owner's grant: an authorization code with PKCE on the sink, whose
  // authorize approves at once and redirects as the person's browser would, to
  // this API's /todos-connected, and kept in basecamp.json.
  const grantPath = join(process.env.WORKBENCH_DIR!, 'basecamp.json')
  const offBefore = await call(ada, 'todoProjects', {})
  check((await call(ada, 'status', {}) as any).todos === false && codeOf(offBefore) === 503 && /not connected/.test(offBefore?.message ?? ''), 'before a sign-in, to-dos are off and a to-do call is a plain 503 not connected', offBefore?.message)
  const todoShown = await call(ada, 'todoConnect', {}) as { url: string, expiresAt: number }
  const authUrl = new URL(todoShown.url ?? 'http://x')
  const apiPort = new URL(env.url).port
  check(authUrl.pathname === '/oauth/authorizations/new' && /^dcr_/.test(authUrl.searchParams.get('client_id') ?? '') && authUrl.searchParams.get('redirect_uri') === `http://127.0.0.1:${apiPort}/todos-connected` &&
    !!authUrl.searchParams.get('state') && !!authUrl.searchParams.get('code_challenge') && authUrl.searchParams.get('code_challenge_method') === 'S256' && Object.keys(todoShown).sort().join() === 'expiresAt,url' && !/verifier|device/i.test(JSON.stringify(todoShown)),
    'todoConnect answers the authorize URL with client_id, the loopback redirect_uri, state and an S256 challenge, and never the verifier', todoShown)
  check((await call(ada, 'todoConnect', {}) as any).url === todoShown.url, 'a second Connect while one waits shows the same URL')
  check((await call(ada, 'status', {}) as any).todoSignIn?.signIn?.url === todoShown.url && (await call(ada, 'status', {}) as any).todos === false, 'chat.status shows the waiting URL, and to-dos stay off until it lands')
  const backTo = new URL((await fetch(todoShown.url, { redirect: 'manual' })).headers.get('location') ?? 'http://x')
  const forged = new URL(backTo); forged.searchParams.set('state', 'not-the-state')
  const forgedRes = await fetch(forged)
  check(forgedRes.status === 400 && /not waiting/.test(await forgedRes.text()) && (!existsSync(grantPath) || !JSON.parse(readFileSync(grantPath, 'utf8')).refreshToken),
    'a return with the wrong state is refused and lands nothing', forgedRes.status)
  check((await call(ada, 'status', {}) as any).todoSignIn?.signIn?.url === todoShown.url, 'and the real sign-in is still waiting')
  const landed = await fetch(backTo)
  const landedPage = await landed.text()
  check(landed.status === 200 && /Connected/.test(landedPage) && !landedPage.includes(backTo.searchParams.get('code') ?? '-') && landed.headers.get('cache-control') === 'no-store', 'the browser\'s return lands the grant and says so, without the code', { status: landed.status, landedPage })
  check((await call(ada, 'status', {}) as any).todos === true, 'and chat.status says to-dos are on')
  const grantKept = JSON.parse(readFileSync(grantPath, 'utf8'))
  check(/^dcr_/.test(grantKept.clientId) && grantKept.redirectUri === authUrl.searchParams.get('redirect_uri') && grantKept.accountId === Number(todoSink.account) && /^bc_refresh_code_/.test(grantKept.refreshToken) && (statSync(grantPath).mode & 0o777) === 0o600,
    'basecamp.json holds the client id, its redirect URI, the account derived from authorization.json and the refresh token, mode 0600', { ...grantKept, mode: (statSync(grantPath).mode & 0o777).toString(8) })
  const replayed = await fetch(backTo)
  check(replayed.status === 400, 'the same return again is refused: the sign-in it proved is spent', replayed.status)
  const registered = (await todoSeen()).find(r => r.path === '/oauth/clients')
  check(registered?.body?.token_endpoint_auth_method === 'none' && !JSON.stringify(registered).includes('secret'), 'the client registered is public: no secret is asked for or kept', registered?.body)
  const todoProjects = await call(ada, 'todoProjects', {}) as { projects: { id: number, name: string }[] }
  check(todoProjects.projects?.length > 1 && todoProjects.projects.every(p => typeof p.id === 'number' && typeof p.name === 'string' && Object.keys(p).length === 2), 'todoProjects walks the connector\'s projects, an id and a name each', todoProjects)
  const todoLists = await call(ada, 'todoLists', { projectId: todoProjects.projects[0].id }) as { lists: { id: number, name: string }[] }
  check(todoLists.lists?.length > 0, 'todoLists reads a project\'s to-do lists', todoLists)
  check(codeOf(await call(ada, 'todoLists', { projectId: 'x' })) === 400, 'a project id that is not a number is a 400')

  const todoSecret = `a direct message, not for Basecamp ${Date.now()}`
  const todoPost = await say(sink.tokens.bob, ids.open, todoSecret)
  check(await until(() => sys.post.findUnique({ where: { externalId: todoPost.id } })), 'the post to be turned into a to-do lands in the mirror')
  const permalink = `${sink.url}/town/pl/${todoPost.id}`
  check((await call(ada, 'todoNotes', { postExternalId: todoPost.id }) as any).notes === permalink, 'todoNotes is the Mattermost permalink: server, team name, pl, post id')
  const openName = (await sys.channel.findUnique({ where: { externalId: ids.open }, select: { name: true } }))?.name
  const callUrl = (await call(ada, 'callLink', { channelExternalId: ids.open }) as any).url
  check(!!openName && callUrl === `https://calls.test/meet/${encodeURIComponent(openName)}`, 'callLink is CALL_URL with the channel\'s name for {room}', { openName, callUrl })
  check((await call(ada, 'callLink', { channelExternalId: ids.open }) as any).url === callUrl, 'and the same link the second time')
  check(codeOf(await call(ada, 'callLink', { channelExternalId: 'x' })) === 400, 'a channel id that is not a chat id is a 400')
  const todoBefore = (await todoPosts()).length
  const madeTodo = await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: 'Ring the client' }) as { id: number, appUrl: string }
  check(typeof madeTodo.id === 'number' && /^https?:\/\//.test(madeTodo.appUrl ?? ''), 'makeTodo answers the to-do\'s id and its app_url', madeTodo)
  const sentTodos = (await todoPosts()).slice(todoBefore)
  const sentTodo = sentTodos[0]
  const refreshed = (await todoSeen()).filter(r => r.path === '/oauth/tokens' && r.body?.grant_type === 'refresh_token')
  check(refreshed.length === 1 && refreshed[0].body.refresh_token === grantKept.refreshToken && refreshed[0].body.client_id === grantKept.clientId, 'the to-do went out on an access token refreshed from the kept grant, under the registered client', refreshed.map(r => r.body))
  check(sentTodos.length === 1 && sentTodo.path.endsWith(`/buckets/${todoProjects.projects[0].id}/todolists/${todoLists.lists[0].id}/todos.json`), 'exactly one create reached the sink, on the project and list picked', sentTodos.map(r => r.path))
  check(sentTodo.body.content === 'Ring the client' && String(sentTodo.body.description).replace(/<[^>]+>/g, '') === permalink, 'its title is the one sent and its notes are the permalink alone', sentTodo.body)
  check(!JSON.stringify(sentTodo).includes(todoSecret) && !JSON.stringify(sentTodo).includes(ids.bob) && !JSON.stringify(sentTodo).includes(ids.open), 'the post\'s text, author and channel appear nowhere in the request', sentTodo)
  const tryText = await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: 'Again', notes: todoSecret, description: todoSecret, message: todoSecret }) as any
  const lastTodo = (await todoPosts()).slice(-1)[0]
  check(typeof tryText.id === 'number' && !JSON.stringify(lastTodo).includes(todoSecret), 'a notes, description or message key in the call is ignored: the notes are only ever the permalink', lastTodo)

  const unreadable = await call(ada, 'makeTodo', { postExternalId: bobsOnly?.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: 'Peek' })
  check(codeOf(unreadable) === 404 && codeOf(await call(ada, 'todoNotes', { postExternalId: bobsOnly?.id })) === 404, 'a post the caller cannot read is a 404, for the notes and for the to-do', unreadable?.message)
  check((await todoPosts()).length === todoBefore + 2, 'and nothing was sent for it')
  check(codeOf(await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: '   ' })) === 400, 'a blank title is a 400')
  check(codeOf(await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, title: 'x' })) === 400, 'a missing list is a 400')
  await todoArm({ forbidden: true })
  const todoDenied = await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: 'Refused' })
  check(codeOf(todoDenied) === 403 && /forbidden/.test(todoDenied?.message ?? ''), 'Basecamp\'s refusal comes back as its kind, forbidden', todoDenied?.message)

  // A lost grant: Basecamp refuses the refresh, the person is told auth_failed,
  // the refresh token is cleared, and Connect is offered again.
  await todoArm({ expire: true, refuseRefresh: true })
  const lostTodo = await call(ada, 'makeTodo', { postExternalId: todoPost.id, projectId: todoProjects.projects[0].id, listId: todoLists.lists[0].id, title: 'After the grant died' })
  const afterLost = JSON.parse(readFileSync(grantPath, 'utf8'))
  check(/auth_failed/.test(lostTodo?.message ?? '') && !('refreshToken' in afterLost) && afterLost.clientId === grantKept.clientId, 'a refused refresh is auth_failed to the caller, and basecamp.json keeps the client but not the dead token', { message: lostTodo?.message, afterLost })
  check((await call(ada, 'status', {}) as any).todos === false && codeOf(await call(ada, 'todoProjects', {})) === 503, 'after a lost grant to-dos are off, so the card offers Connect again')
  await fetch(`${todoSink.url}/_sink/reset`)

  // ── a profile picture ─────────────────────────────────────────────────
  // The route is the only door to it: the browser never asks the chat server.
  const picToken = await (env.app as any).auth.mint(ada.id)
  const picOf = (id: string, bearer?: string) => fetch(`${env.url}/profiles/${id}/image`, { headers: bearer ? { authorization: `Bearer ${bearer}` } : {} })
  const picUnsigned = await picOf(ids.bob)
  const pic = await picOf(ids.bob, picToken.token)
  const picBytes = new Uint8Array(await pic.arrayBuffer())
  const picNobody = await picOf('zzzzzzzzzzzzzzzzzzzzzzzzzz', picToken.token)
  check(picUnsigned.status === 401 && pic.status === 200 && /^image\//.test(pic.headers.get('content-type') ?? '') && picBytes[1] === 0x50 &&
    pic.headers.get('cache-control') === 'private, max-age=3600' && pic.headers.get('x-content-type-options') === 'nosniff' && picNobody.status === 404,
    'GET /profiles/{id}/image is 401 unsigned, the picture\'s bytes to a member, and 404 for a person the mirror does not hold',
    { unsigned: picUnsigned.status, status: pic.status, type: pic.headers.get('content-type'), cache: pic.headers.get('cache-control'), nobody: picNobody.status })

  // ── the command line ──────────────────────────────────────────────────
  const CLI = join(import.meta.dir, '..', '..', 'cli', 'src', 'main.js')
  const cliEnv = { ...process.env, XDG_CONFIG_HOME: join(WORK, 'cli-config'), XDG_CACHE_HOME: join(WORK, 'cli-cache'), FRONTIER_MCP_URL: '', FRONTIER_MCP_TOKEN: '', FRONTIER_WORKBENCH_PROFILE: '' }
  const cli = async (args: string[], stdin = '') => {
    const child = Bun.spawn([process.execPath, CLI, ...args], { env: cliEnv, stdin: new TextEncoder().encode(stdin), stdout: 'pipe', stderr: 'pipe' })
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    let json: any = null
    try { json = JSON.parse(out) } catch {}
    return { code, out, err, json }
  }
  {
  const cliKey = await (env.app as any).auth.mint(ada.id)
  const signedIn = await cli(['login', '--api-key', '-', '--url', `${env.url}/mcp`], cliKey.token + '\n')
  check(signedIn.code === 0, 'workbench login takes the key on stdin', signedIn)

  const cliPeople = await cli(['chat', 'people', 'bo', '--json'])
  check(cliPeople.json?.data?.some((p: any) => p.id === ids.bob && p.nick === 'bob'), 'chat people finds bob with his id', cliPeople)

  // A private room of bob's that alice is not in.
  const cliTeam = (await sys.team.findFirst({ orderBy: { id: 'asc' }, select: { externalId: true, name: true } }))
  const cliHidden = await sinkCall('/channels', sink.tokens.bob, { method: 'POST', body: { team_id: cliTeam.externalId, name: 'bobs-den', display_name: 'Bobs Den', type: 'P' } })
  const cliDen = await until(() => sys.channel.findUnique({ where: { externalId: cliHidden.json?.id } }))
  check(cliDen, 'bob\'s private room is in the mirror', cliHidden)
  const rooms2 = await cli(['chat', 'rooms', '--json'])
  const openRoom = rooms2.json?.data?.find((r: any) => r.id === ids.open)
  check(openRoom?.type === 'open' && rooms2.json.data.some((r: any) => r.id === ids.secret && r.type === 'private') && !rooms2.out.includes('bobs-den'), 'chat rooms lists alice\'s rooms marked open or private, and not bob\'s', rooms2)
  const peek = await cli(['chat', 'read', cliHidden.json?.id])
  const peekName = await cli(['chat', 'read', '~bobs-den'])
  check(peek.code === 1 && peekName.code === 1, 'a room alice is not in cannot be read', { peek, peekName })
  const intrude = await cli(['chat', 'send', '~bobs-den', '--message', 'hi', '--yes'])
  check(intrude.code === 1, 'nor sent to', intrude)

  const unreadBefore = JSON.stringify(await sys.channelMember.findUnique({ where: { externalId: `${ids.open}:${ids.alice}` } }))
  const cliRead = await cli(['chat', 'read', `~${openRoom?.name}`, '--limit', '5', '--json'])
  const times = cliRead.json?.data?.posts.map((p: any) => p.at) ?? []
  check(times.length && times.length <= 5 && JSON.stringify(times) === JSON.stringify([...times].sort()) && cliRead.json.data.posts.every((p: any) => p.id && p.author), 'chat read answers the newest posts oldest first, with author and id', cliRead)
  check(JSON.stringify(await sys.channelMember.findUnique({ where: { externalId: `${ids.open}:${ids.alice}` } })) === unreadBefore, 'reading marks nothing')
  const cliSearch = await cli(['chat', 'search', said, '--json'])
  check(cliSearch.json?.data?.some((p: any) => p.message === said), 'chat search finds a post', cliSearch)

  const onServer = async (channel: string, post: string) => (await sinkCall(`/channels/${channel}/posts?per_page=200`, sink.tokens.alice)).json.posts[post]
  const census = async () => {
    const mine = await sinkCall(`/users/${ids.alice}/teams/${cliTeam.externalId}/channels`, sink.tokens.alice)
    const posts: Record<string, number> = {}
    for (const c of mine.json) posts[c.id] = Object.keys((await sinkCall(`/channels/${c.id}/posts?per_page=200`, sink.tokens.alice)).json.posts).length
    return { channels: mine.json.length, posts: Object.values(posts).reduce((a, b) => a + b, 0) }
  }
  const cliBefore = await census()
  const cliPlan = await cli(['chat', 'send', '@bob', '--message', 'a plan only @all'])
  check(cliPlan.code === 0 && cliPlan.out.includes('@bob') && cliPlan.out.includes('a plan only @all') && /notifies everyone/.test(cliPlan.out), 'send without --yes prints the plan and warns of @all', cliPlan)
  const cliAfter = await census()
  check(JSON.stringify(cliBefore) === JSON.stringify(cliAfter), 'and leaves the sink\'s posts and channels as they were', { cliBefore, cliAfter })

  const cliSent = await cli(['chat', 'send', '~' + openRoom?.name, '--message', '-', '--yes', '--json'], '@bob from the command line\n')
  const onSink = await onServer(ids.open, cliSent.json?.data?.postId)
  const sentCensus = await census()
  check(cliSent.code === 0 && sentCensus.posts === cliBefore.posts + 1 && onSink?.user_id === ids.alice && onSink?.message === '@bob from the command line' && cliSent.json.data.url === `${sink.url}/${cliTeam.name}/pl/${onSink?.id}`,
    'send --yes posts exactly once, as the member, and answers the permalink', { cliSent, onSink, cliBefore, sentCensus })
  const again = await cli(['chat', 'send', '~' + openRoom?.name, '--message', '@bob from the command line', '--yes', '--json'])
  check(again.json?.data?.postId === onSink?.id && (await census()).posts === sentCensus.posts, 'the same send retried posts nothing more', again)
  await until(() => sys.post.findUnique({ where: { externalId: onSink?.id } }))
  const cliReply = await cli(['chat', 'send', '~' + openRoom?.name, '--message', 'a reply', '--thread', onSink?.id, '--yes', '--json'])
  const replied = await onServer(ids.open, cliReply.json?.data?.postId)
  check(replied?.root_id === onSink?.id, 'send --thread replies in the thread', { cliReply, replied })
  await until(() => sys.post.findUnique({ where: { externalId: replied?.id } }))
  const cliThread = await cli(['chat', 'read', ids.open, '--thread', replied?.id, '--json'])
  check(cliThread.json?.data?.posts.map((p: any) => p.id).join() === [onSink?.id, replied?.id].join(), 'read --thread answers the root then its replies', cliThread)

  const cliDm = await cli(['chat', 'send', 'bob', '--message', 'direct hello', '--yes', '--json'])
  const cliDmPost = await onServer((await sinkCall('/channels/direct', sink.tokens.alice, { method: 'POST', body: [ids.alice, ids.bob] })).json.id, cliDm.json?.data?.postId)
  check(cliDm.code === 0 && cliDmPost?.message === 'direct hello', 'send to a bare nick opens the direct room and posts', { cliDm, cliDmPost })

  // A room named as bob is: the bare name then answers twice.
  await sinkCall('/channels', sink.tokens.alice, { method: 'POST', body: { team_id: cliTeam.externalId, name: 'bob', display_name: 'bob', type: 'O' } })
  await until(async () => (await cli(['chat', 'rooms', 'bob'])).out.includes('~bob'))
  const both = await cli(['chat', 'send', 'bob', '--message', 'which', '--yes'])
  check(both.code === 1 && /ambiguous/.test(both.err) && both.err.includes('@bob') && both.err.includes('~bob'), 'an ambiguous name is refused with the matches', both)
  const self = await cli(['chat', 'send', '@alice', '--message', 'me', '--yes'])
  check(self.code === 1 && /yourself/.test(self.err), 'sending to yourself is refused', self)
  const derived = await cli(['chat', 'post', '--data', JSON.stringify({ channelExternalId: ids.open, message: 'no plan', pendingPostId: 'x' })])
  check(derived.code !== 0, 'the derived post command does not send', derived)

  // ── /mcp itself ───────────────────────────────────────────────────────
  const rpc = async (headers: Record<string, string>) => {
    const res = await fetch(`${env.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) })
    const text = await res.text()
    return { status: res.status, text }
  }
  const bearer = { authorization: `Bearer ${cliKey.token}` }
  const mcpListed = await rpc(bearer)
  const mcpNames = JSON.parse(mcpListed.text.startsWith('{') ? mcpListed.text : mcpListed.text.split('data: ')[1]).result?.tools.map((t: any) => t.name).sort()
  check(JSON.stringify(mcpNames) === JSON.stringify(['atlas_closeCloud', 'atlas_cloud', 'atlas_startCloud', 'channelMembers_find', 'channels_find', 'chat_openDirect', 'chat_permalink', 'chat_post', 'chat_search', 'chat_status', 'posts_find', 'profiles_find']), '/mcp offers the chat and cloud-run tools and nothing else', mcpNames)
  const mcpNobody = await rpc({})
  const mcpForeign = await rpc({ ...bearer, origin: 'https://evil.test' })
  const mcpRebound = await rpc({ ...bearer, host: 'evil.test' })
  check(mcpNobody.status === 401 && mcpForeign.status === 403 && mcpRebound.status === 403, '/mcp refuses no bearer, a mcpForeign Origin and a repointed Host', { mcpNobody, mcpForeign, mcpRebound })
  const down = await cli(['chat', 'rooms', '--profile', 'gone'])
  const off = await cli(['login', '--api-key', '-', '--url', 'http://127.0.0.1:1/mcp', '--profile', 'gone'], cliKey.token)
  check(off.code === 3, 'an API that is not there is exit 3', { off, down })
  }

  // ── unlink ────────────────────────────────────────────────────────────
  await as(ada).service('chat').call('disconnect', null, {})
  const gone = await sys.member.findUnique({ where: { id: ada.id }, select: { profileExternalId: true, chatSyncedAt: true } })
  check(gone?.profileExternalId == null && gone?.chatSyncedAt == null, 'chat.disconnect forgets the link', gone)
  const unlinked = await cli(['chat', 'rooms', '--profile', 'default'])
  check(unlinked.code === 1 && /not linked/.test(unlinked.err), 'an unlinked member is told so', unlinked)
} catch (err) {
  failed++
  console.log('✗ the drive threw:', (err as Error)?.stack ?? err)
} finally {
  await env?.close().catch(() => {})
  sink.stop()
  todoSink.stop()
  rmSync(WORK, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} failed` : '\nall green')
process.exit(failed ? 1 : 0)
