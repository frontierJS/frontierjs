// cli/src/routes/cloud/start.js -- `cloud start <kind>`: the plan, then with --yes one cloud session.

import { CallRefused } from '@frontierjs/mcp/client'
import { mainText, runName, unpushedText } from '../../lib/cloud.js'
import { Stop, command, lines } from '../../lib/command.js'

const DOES = {
  ci:       'finds why main is red on GitHub, fixes it, and opens a pull request',
  hunt:     'hunts the package for bugs and reports them; it fixes nothing',
  fix:      'fixes the worst bugs a hunt proved, and sends a patch to the private repository',
  stranger: 'follows the brief knowing nothing of this repository',
}

/** The choices for one kind, refused where a flag belongs to another or names nothing. */
function choose({ id: kind, package: pkg, paths, hunt, brief, agents }, { hunts, runs, strangers, setup, agents: limit }) {
  if (!Object.hasOwn(DOES, kind)) throw new Stop(`'${kind}' is not a cloud run. It is one of: ${Object.keys(DOES).join(', ')}`)
  if (pkg && kind !== 'hunt') throw new Stop('--package is for a hunt.')
  if (paths && kind !== 'hunt') throw new Stop('--paths is for a hunt.')
  if (hunt && kind !== 'fix') throw new Stop('--hunt is for a fix.')
  if (brief && kind !== 'stranger') throw new Stop('--brief is for a stranger run.')
  if (agents != null && kind === 'stranger') throw new Stop('A stranger run takes no --agents: it follows its brief alone.')

  const task = kind === 'stranger' ? 'stranger' : 'work'
  if (!setup.tasks.find(t => t.name === task)?.set) throw new Stop(`The ${task} task is not set up. That is done under Setup on the Cloud tab.`)
  if (kind !== 'stranger' && !setup.reports) throw new Stop('There is no reports repository. It is set under Setup on the Cloud tab.')

  if (kind === 'stranger') {
    const names = strangers.briefs.map(b => b.name)
    if (!names.includes(brief)) throw new Stop(lines(brief ? `There is no brief '${brief}'.` : 'Say which brief with --brief.', names.length ? names.map(n => `  ${n}`) : `  none in ${strangers.dir}`), { briefs: names })
    return { kind, brief }
  }
  const count = agents ?? limit.start
  if (count < 3 || count > limit.max) throw new Stop(`--agents is 3 to ${limit.max}`)
  if (kind === 'ci') return { kind, agents: count }
  if (kind === 'fix') {
    const ready = runs.filter(r => r.kind === 'hunt' && r.result && r.result.outcome !== 'stuck')
    const from  = ready.find(r => r.id === hunt)
    if (!from) throw new Stop(lines(hunt ? `'${hunt}' is not a hunt with a report.` : 'Say which hunt with --hunt.', ready.length ? ready.map(r => `  ${r.id}`) : '  none has reported'), { hunts: ready.map(r => r.id) })
    return { kind, hunt, pkg: from.pkg, agents: count }
  }
  if (!hunts.packages.includes(pkg)) throw new Stop(pkg ? `There is no package '${pkg}' to hunt.` : `Say which with --package.${hunts.next ? ` Next on the tracker: ${hunts.next}` : ''}`)
  return { kind, pkg, ...(paths && { paths }), agents: count }
}

export default command({
  description: 'Starts a Claude Code session in the cloud: ci, hunt, fix or stranger. Says what would start unless given --yes.',
  uses:        ['atlas_cloud', 'atlas_startCloud'],
  input: {
    type: 'object',
    properties: {
      id:      { type: 'string', description: 'ci, hunt, fix or stranger.' },
      package: { type: 'string', description: 'What to hunt, as its folder under packages/.' },
      paths:   { type: 'string', description: 'Only these folders or files of the package, with commas between.' },
      hunt:    { type: 'string', description: 'The finished hunt a fix works from, as cloud status names it.' },
      brief:   { type: 'string', description: 'The brief a stranger follows, by file name.' },
      agents:  { type: 'integer', description: 'The most agents it may start.' },
      yes:     { type: 'boolean', description: 'Start it. Without this nothing happens.' },
    },
    required: ['id'], additionalProperties: false,
  },

  async run({ args, call, target }) {
    const view = await call('atlas_cloud')
    const plan = choose(args, view)
    if (!args.yes) return {
      data: { applied: false, plan: { ...plan, main: view.main } },
      text: lines(
        `Start       ${runName({ ...plan, paths: null })} in the cloud`,
        `            ${DOES[plan.kind]}`,
        plan.paths && `Only        ${plan.paths}`,
        plan.hunt && `From        ${plan.hunt}`,
        plan.agents && `Agents      at most ${plan.agents}, on your plan's usage`,
        plan.kind !== 'stranger' && `Report to   ${view.setup.reports}`,
        plan.kind === 'ci' && mainText(view.main),
        plan.kind !== 'stranger' && unpushedText(view.main),
        '', `Nothing has been started. Run it again with ${target.profile ? `--profile ${target.profile} ` : ''}--yes to start it.`,
      ),
    }

    const { kind, ...data } = plan
    try {
      const { run } = await call('atlas_startCloud', { id: kind, data })
      return { data: { applied: true, run }, text: lines(`Started ${run.id}`, `Watch it at ${run.session}`) }
    } catch (err) {
      if (err instanceof CallRefused) throw new Stop(err.message)
      throw new Stop('No answer came back, so it may or may not have started. Look before starting it again: cloud status, and claude.ai/code')
    }
  },
})
