import { USES, load } from '../../lib/chat.js'
import { command, lines, table } from '../../lib/command.js'

export default command({
  description: 'Rooms you are in: open, private, direct and group.',
  uses:        USES,
  input: { type: 'object', properties: { id: { type: 'string', description: 'Part of a room name.' } }, additionalProperties: false },
  async run({ args, call }) {
    const want = (args.id ?? '').toLowerCase()
    const data = (await load(call)).rooms
      .filter(r => !want || [r.name, r.title].some(n => n.toLowerCase().includes(want)))
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name))
    return { data, text: data.length ? lines(table(data.map(r => [r.type, r.type === 'direct' ? r.name : `~${r.name}`, r.title, r.id, r.archived ? 'archived' : '']))) : 'No room matches.' }
  },
})
