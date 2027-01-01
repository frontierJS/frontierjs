// cli/src/routes/chat/send.js -- `chat send <to>`: the plan, then with --yes one post.

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { CallRefused } from '@frontierjs/mcp/client'
import { USES, all, load, nameOf, resolve } from '../../lib/chat.js'
import { Stop, command, lines } from '../../lib/command.js'

export default command({
  description: 'Sends a message as you. Says what would be sent unless given --yes.',
  uses:        [...USES, 'posts_find', 'chat_openDirect', 'chat_post'],
  input: {
    type: 'object',
    properties: {
      id:      { type: 'string', description: 'Who or where: @nick, ~room, an id or a name.' },
      message: { type: 'string', description: 'The message, or - to read it from stdin.' },
      thread:  { type: 'string', description: 'A post id: reply in its thread.' },
      yes:     { type: 'boolean', description: 'Send it. Without this nothing happens.' },
    },
    required: ['id', 'message'], additionalProperties: false,
  },

  async run({ args, call, target }) {
    const message = args.message === '-' ? readFileSync(0, 'utf8').replace(/\n$/, '') : args.message
    if (!message.trim()) throw new Stop('The message is empty.')
    const world = await load(call)
    const { room, person } = resolve(world, args.id)
    if (room?.archived) throw new Stop(`${room.name} is archived, so nothing can be sent there.`)
    if (person?.deletedAt) throw new Stop(`${nameOf(person)} is deactivated, so nothing would reach them.`)

    let root = null
    if (args.thread) {
      const [post] = room ? (await call('posts_find', { query: { channelExternalId: room.id, externalId: args.thread, deletedAt: null } })).data : []
      if (!post) throw new Stop(`No post ${args.thread} in that room, so there is no thread to reply in.`)
      root = post.rootExternalId || post.externalId
    }

    const count = room ? (await all(call, 'channelMembers_find', { channelExternalId: room.id })).length : 2
    const loud = [...new Set(message.match(/@(channel|all|here)\b/gi) ?? [])]
    const to = person
      ? { kind: 'direct', id: room?.id ?? null, name: nameOf(person), nick: person.username }
      : { kind: room.type, id: room.id, name: room.title, nick: room.name }
    const plan = { to, seenBy: count - 1, thread: root, notifiesEveryone: loud, message }

    if (!args.yes) return {
      data: { applied: false, plan },
      text: lines(
        `Send to     ${person ? `${to.name}, direct message` : `${to.name} (~${to.nick}), ${to.kind} room ${to.id}`}`,
        !room && '            no conversation yet; sending opens one',
        `Seen by     ${plan.seenBy} other${plan.seenBy === 1 ? '' : 's'}`,
        root && `Thread      reply under ${root}`,
        loud.length > 0 && `WARNING     ${loud.join(' ')} notifies everyone in the room`,
        'Message     (between the lines, as it will be sent)', '---', message, '---',
        '', `Nothing has been sent. Run it again with ${target.profile ? `--profile ${target.profile} ` : ''}--yes to send it.`,
      ),
    }

    const channel = room?.id ?? (await call('chat_openDirect', { data: { profileExternalIds: [person.externalId] } })).channelExternalId
    // The server collapses a repeat of this key for a short while, so a run retried after a lost answer posts once.
    const pendingPostId = createHash('sha256').update([world.me, channel, root ?? '', message].join('\0')).digest('hex').slice(0, 32)
    let sent
    try {
      sent = await call('chat_post', { data: { channelExternalId: channel, message, pendingPostId, ...(root ? { rootExternalId: root } : {}) } })
    } catch (err) {
      if (err instanceof CallRefused) throw new Stop(`${err.message}\nRead the conversation before sending again: chat read ${args.id}`)
      throw new Stop(`No answer came back, so the message may or may not have been sent. Read the conversation before sending again: chat read ${args.id}`)
    }
    return { data: { applied: true, plan, postId: sent.postExternalId, url: sent.url }, text: `Sent. ${sent.url ?? sent.postExternalId}` }
  },
})
