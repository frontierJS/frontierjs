import { all, fullName, linked, person } from '../../lib/chat.js'
import { command, lines, table } from '../../lib/command.js'

export default command({
  description: 'People on the team chat, by nick or name, with their id.',
  uses:        ['chat_status', 'profiles_find'],
  input: { type: 'object', properties: { id: { type: 'string', description: 'Part of a nick or name.' } }, additionalProperties: false },
  async run({ args, call }) {
    await linked(call)
    const want = (args.id ?? '').toLowerCase()
    const data = (await all(call, 'profiles_find'))
      .filter(p => !want || [p.username, p.nickname, fullName(p)].some(n => n?.toLowerCase().includes(want)))
      .map(person)
      .sort((a, b) => a.nick.localeCompare(b.nick))
    return { data, text: data.length ? lines(table(data.map(p => [`@${p.nick}`, p.name, p.id, p.deactivated ? 'deactivated' : p.bot ? 'bot' : '']))) : 'Nobody matches.' }
  },
})
