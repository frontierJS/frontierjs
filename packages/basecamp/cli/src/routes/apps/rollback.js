// cli/src/routes/apps/rollback.js — `apps rollback <app>`: put back what the
// live release replaced. The app takes an administrator for this where a deploy
// takes a developer, so a developer's key is not offered the command.

import { ago, command, lines, planned, Stop, YES } from '../../lib/command.js'
import { APP, NARROW, findApp, labelOf } from '../../lib/apps.js'
import { finished, follow, liveRelease, refuseInFlight, shipped } from '../../lib/releases.js'

export default command({
  description: 'Puts back the release before the live one and waits. Says what would change unless given --yes.',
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
    const live = await liveRelease(call, app.id)
    if (!live) throw new Stop(`${app.name} has no live release to roll back`)
    if (!live.previousDeploymentId) throw new Stop(`the live release of ${app.name} was its first, so there is nothing to roll back to`)

    if (!args.yes) return plan(call, app, live, args.restoreVolume)

    const release = await call('deployments_rollback', { id: live.id, data: {
      ...(args.restoreVolume ? { isRestoringVolume: true } : {}),
      ...(args.todaysSecrets ? { hasTodaysSecrets: true } : {}),
    } })
    err(`· release ${release.id} of ${labelOf(app)}`)
    return finished(await follow(ctx, release.id), app)
  },
})

async function plan(call, app, live, restoring) {
  const [target, copy] = await Promise.all([
    call('deployments_get', { id: live.previousDeploymentId }),
    restoring ? call('deployments_rollbackCopy', { id: live.id }) : null,
  ])
  if (copy && !copy.available) throw new Stop(copy.reason)
  // The app refuses these on the way in; a plan that offered one would be approved and then fail.
  if (!target.toImage && !target.builtImage)
    throw new Stop(`the release before this one recorded no image, so ${app.name} cannot be rolled back — ${app.kind === 'static' ? 'revert the commit and deploy' : 'deploy the commit you want instead'}`)
  const data = {
    action: 'rollback', app: { id: app.id, slug: app.slug, name: app.name },
    project: app.environment?.project?.name ?? null, environment: app.environment?.name ?? null,
    isProtected: app.environment?.isProtected ?? false,
    withdraws: { id: live.id, commitSha: live.commitSha, finishedAt: live.finishedAt },
    putsBack: { id: target.id, commitSha: target.commitSha, finishedAt: target.finishedAt },
    volume: copy,
  }
  return planned(data, lines(
    `Roll back ${labelOf(app)}${data.isProtected ? ' (protected)' : ''}`,
    `  withdraws ${shipped(live)}, live since ${ago(live.finishedAt)}`,
    `  puts back ${shipped(target)}, first live ${ago(target.finishedAt)}, with the settings it had then`,
    `  data      ${copy ? copy.discards : 'kept as it is now'}`,
  ))
}
