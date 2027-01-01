import { runName } from '../../lib/cloud.js'
import { Stop, command, lines } from '../../lib/command.js'

export default command({
  description: 'Marks a run finished here, so another can start. Says which unless given --yes. It does not stop the session.',
  uses:        ['atlas_cloud', 'atlas_closeCloud'],
  input: {
    type: 'object',
    properties: {
      id:  { type: 'string', description: 'The run, as cloud status names it.' },
      yes: { type: 'boolean', description: 'Mark it. Without this nothing happens.' },
    },
    required: ['id'], additionalProperties: false,
  },
  async run({ args, call, target }) {
    const run = (await call('atlas_cloud')).runs.find(r => r.id === args.id)
    if (!run) throw new Stop(`No recent cloud run is called '${args.id}'. Look with: cloud status`)
    if (run.state === 'closed') throw new Stop(`${run.id} is already marked finished.`)
    if (!args.yes) return {
      data: { applied: false, plan: { run } },
      text: lines(
        `Mark as finished  ${runName(run)}  ${run.id}, now ${run.state}`,
        `The session itself is not stopped. That is done at ${run.session}`,
        '', `Nothing has changed. Run it again with ${target.profile ? `--profile ${target.profile} ` : ''}--yes to mark it.`,
      ),
    }
    await call('atlas_closeCloud', { id: run.id })
    return { data: { applied: true, run: run.id }, text: `Marked ${run.id} finished.` }
  },
})
