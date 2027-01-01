import { USES, load, postText, shape, within } from '../../lib/chat.js'
import { Stop, command, lines } from '../../lib/command.js'

export default command({
  description: 'Searches the team chat. Quote several words.',
  uses:        [...USES, 'posts_find', 'chat_search'],
  input: { type: 'object', properties: { id: { type: 'string', description: 'The text to search for.' } }, required: ['id'], additionalProperties: false },
  async run({ args, call }) {
    if (!args.id.trim()) throw new Stop('Say what to search for.')
    const world = await load(call)
    const { postExternalIds } = await call('chat_search', { data: { terms: args.id } })
    const found = new Map((await within(call, 'posts_find', 'externalId', postExternalIds)).map(p => [p.externalId, p]))
    const posts = postExternalIds.flatMap(id => {
      const p = found.get(id)
      if (!p) return []
      const room = world.rooms.find(r => r.id === p.channelExternalId)
      return [{ ...shape(world.byId, p), room: room?.name ?? p.channelExternalId }]
    })
    return { data: posts, text: posts.length ? lines(posts.map(p => postText(p, `  in ${p.room}`))) : 'Nothing found.' }
  },
})
