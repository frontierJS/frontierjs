// cli/src/routes/apps/rollback.js — `apps rollback <app>`: put back what the
// live release replaced, or the last release that worked where a newer one failed
// while replacing it. The app takes an administrator for this where a deploy
// takes a developer, so a developer's key is not offered the command.

import { ago, command, lines, planned, Stop, YES } from '../../lib/command.js'
import { APP, NARROW, findApp, labelOf } from '../../lib/apps.js'
import { finished, follow, refuseInFlight, rollbackOf, shipped } from '../../lib/releases.js'

export default command({
  description: 'Puts back the release before the live one, or the last that worked after a failed one, and waits. Says what would change unless given --yes.',
  uses:        ['apps_find', 'deployments_find', 'deployments_get', 'deployments_rollback', 'deployments_rollbackCopy'],
  input: {
    type: 'object',
    properties: {
      id: APP, ...NARROW,
      restoreVolume: { type: 'boolean', description: 'Also put back the data copied before the live release. Everything written since is lost.' },
      todaysSecrets: { type: 'boolean', description: 'Where a secret has been rotated since, start the old release with today\'s value.' },
      yes:           YES,
    },
    required: ['id'], additionalProperties: false,
  },

  async run(ctx) {
    const { args, call, err } = ctx
    const app = await findApp(call, args)
    await refuseInFlight(call, app)
    const { withdraws, target } = await rollbackOf(call, app)

    if (!args.yes) return plan(call, app, { withdraws, target, restoring: args.restoreVolume })

    const release = await call('deployments_rollback', { id: withdraws.id, data: {
      ...(args.restoreVolume ? { isRestoringVolume: true } : {}),
      ...(args.todaysSecrets ? { hasTodaysSecrets: true } : {}),
    } })
    err(`· release ${release.id} of ${labelOf(app)}`)
    return finished(await follow(ctx, release.id), app)
  },
})

async function plan(call, app, { withdraws, target, restoring }) {
  const copy = restoring ? await call('deployments_rollbackCopy', { id: withdraws.id }) : null
  if (copy && !copy.available) throw new Stop(copy.reason)
  // The app refuses these on the way in; a plan that offered one would be approved and then fail.
  if (!target.toImage && !target.builtImage)
    throw new Stop(`the release this would put back recorded no image, so ${app.name} cannot be rolled back — ${app.kind === 'static' ? 'revert the commit and deploy' : 'deploy the commit you want instead'}`)
  const data = {
    action: 'rollback', app: { id: app.id, slug: app.slug, name: app.name },
    project: app.environment?.project?.name ?? null, environment: app.environment?.name ?? null,
    isProtected: app.environment?.isProtected ?? false,
    withdraws: { id: withdraws.id, status: withdraws.status, commitSha: withdraws.commitSha, finishedAt: withdraws.finishedAt },
    putsBack: { id: target.id, commitSha: target.commitSha, finishedAt: target.finishedAt },
    volume: copy,
  }
  return planned(data, lines(
    `Roll back ${labelOf(app)}${data.isProtected ? ' (protected)' : ''}`,
    `  withdraws ${shipped(withdraws)}, ${withdraws.status === 'success' ? 'live since' : withdraws.status} ${ago(withdraws.finishedAt)}`,
    `  puts back ${shipped(target)}, first live ${ago(target.finishedAt)}, with the settings it had then`,
    `  data      ${copy ? copy.discards : 'kept as it is now'}`,
  ))
}
