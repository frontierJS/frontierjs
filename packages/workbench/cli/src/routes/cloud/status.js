import { mainText, runText, unpushedText } from '../../lib/cloud.js'
import { command, lines } from '../../lib/command.js'

const TRIES = 10

export default command({
  description: 'How main stands on GitHub, what can be started in the cloud, and the runs so far.',
  uses:        ['atlas_cloud'],
  async run({ call }) {
    let view = await call('atlas_cloud')
    // The first read only starts fetching a red run's log, which is megabytes.
    for (let i = 0; i < TRIES && view.main.ci?.reading; i++) {
      await new Promise(done => setTimeout(done, 2000))
      view = await call('atlas_cloud')
    }
    const { main, hunts, runs, strangers, setup } = view
    const missing = [!setup.reports && 'the reports repository', ...setup.tasks.filter(t => !t.set).map(t => `the ${t.name} task`)].filter(Boolean)
    return {
      data: view,
      text: lines(
        mainText(main), unpushedText(main),
        `Hunts       next: ${hunts.next ?? 'nothing named'}; last: ${hunts.last.slice(0, 3).map(h => `${h.pkg} ${h.date}`).join(', ') || 'none'}`,
        `Strangers   briefs: ${strangers.briefs.map(b => b.name).join(', ') || 'none'}; last: ${strangers.last ?? 'none'}`,
        missing.length > 0 && `Not set up  ${missing.join(', ')} (Setup on the Cloud tab)`,
        '', runs.length ? runs.map(runText) : 'No cloud run has been started.',
      ),
    }
  },
})
