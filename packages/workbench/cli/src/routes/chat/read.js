import { USES, load, postText, resolve, shape } from '../../lib/chat.js'
import { Stop, command, lines } from '../../lib/command.js'

export default command({
  description: 'Reads a conversation, oldest first. Marks nothing as read.',
  uses:        [...USES, 'posts_find'],
  input: {
    type: 'object',
    properties: {
      id:     { type: 'string', description: 'Who or where: @nick, ~room, an id or a name.' },
      limit:  { type: 'integer', description: 'The newest N posts (default 30, at most 500).' },
      thread: { type: 'string', description: 'A post id: read its thread.' },
    },
    required: ['id'], additionalProperties: false,
  },
  async run({ args, call }) {
    const limit = args.limit ?? 30
    if (limit < 1 || limit > 500) throw new Stop('--limit is 1 to 500')
    const world = await load(call)
    const { room } = resolve(world, args.id)
    if (!room) throw new Stop(`You have no direct conversation with ${args.id} yet.`)
    const where = { channelExternalId: room.id, deletedAt: null }
    let root = null
    if (args.thread) {
      const [post] = (await call('posts_find', { query: { ...where, externalId: args.thread } })).data
      if (!post) throw new Stop(`No post ${args.thread} in ${room.name}.`)
      root = post.rootExternalId || post.externalId
    }
    const page = await call('posts_find', { query: { ...where, ...(root ? { rootExternalId: root } : {}) }, directives: { limit, orderBy: { createdAt: 'desc' } } })
    const rows = [...page.data].reverse()
    if (root) rows.unshift(...(await call('posts_find', { query: { ...where, externalId: root } })).data)
    const posts = rows.map(p => shape(world.byId, p))
    return {
      data: { room, total: page.total, posts },
      text: lines(`${room.title} [${room.type}]${page.total > page.data.length ? ` -- the newest ${page.data.length} of ${page.total}` : ''}`, posts.length ? posts.map(p => postText(p)) : 'No posts.'),
    }
  },
})
