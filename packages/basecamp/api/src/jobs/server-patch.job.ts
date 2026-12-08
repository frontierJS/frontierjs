// src/jobs/server-patch.job.ts
// The patch run (`IDEAS/server-posture.md` § Patching, `FJS-D2498`): drain,
// upgrade, reboot if required, wait for the heartbeat, re-read posture,
// undrain, and record each package from and to. Dispatched as `server:patch`.
//
// The row is the payload, as `maintenance:run`'s is: the handler takes a run ID
// and re-reads it, so a run whose server is gone is a no-op.
//
// Every stop after the drain leaves the machine drained, with a `patchFailed`
// event saying so, except the Outpost's 409, which ran nothing. A box half-upgraded, or one that never came back from its
// reboot, put back in rotation by the run that broke it is the incident this
// ordering exists to prevent; a person undrains it after looking.

import { defineJob } from '@frontierjs/caravan'
import { outbound, outpostFor } from '../providers/outpost.ts'
import { recordServerEvent } from '../domain/job/outpost-run.ts'
import { runsAsCaller } from '../domain/job/job-context.ts'
import { hostServer } from '../domain/host/host-machine.ts'
import type { ServerEventKind } from '#db/schema.d.ts'
import type { App } from '@frontierjs/junction'

/** The Outpost bounds `apt-get update` at 10 minutes and the upgrade at 30. */
export const UPGRADE_TIMEOUT_MS = 42 * 60_000
/** How long a rebooted box has to check in before the run gives up on it. */
export const BACK_WITHIN_MS     = 15 * 60_000
const POLL_MS = 10_000

export interface PackageUpgrade { package: string; from: string | null; to: string }

interface UpgradeAnswer {
  upgrades?:        PackageUpgrade[]
  planned?:         number
  reboot_required?: boolean | null
  reboot_pkgs?:     string[]
  error?:           string
}

export interface PatchOptions {
  backWithinMs?: number
  pollMs?:       number
  sleep?:        (ms: number) => Promise<void>
}

export async function runPatch(app: App, runId: string, opts: PatchOptions = {}): Promise<void> {
  const { backWithinMs = BACK_WITHIN_MS, pollMs = POLL_MS, sleep = (ms: number) => Bun.sleep(ms) } = opts
  const log     = app.logger.child('server-patch')
  const runs    = app.service('maintenanceRuns')
  const servers = app.service('servers')
  const sys     = (app.db as any).asSystem()

  let run: { runId: string; serverId: string }
  try {
    run = await runs.call('startRun', runId) as typeof run
  } catch (err) {
    log.warn('patch run not startable', { id: runId, error: (err as Error).message })
    return
  }
  const serverId = run.serverId
  const steps: { step: string; at: string }[] = []
  let upgrades: PackageUpgrade[] = []
  let rebooted = false

  const recordEvent = (id: string, kind: ServerEventKind, message: string, metadata: Record<string, unknown> = {}) =>
    recordServerEvent(app, id, kind, message, { run_id: runId, ...metadata })
  const done = (step: string) => steps.push({ step, at: new Date().toISOString() })
  const fail = async (step: string, error: string, drained: boolean) => {
    await runs.call('finishRun', runId, { status: 'failed', error: `${step}: ${error}`, upgrades, detail: { steps, rebooted, drained } })
    await recordEvent(serverId, 'patchFailed', drained
      ? `Patch run stopped at ${step} and the machine stays drained: ${error}`
      : `Patch run stopped at ${step}: ${error}`, { step, drained })
  }

  // The service refused this already; a run queued before the hub moved here
  // must not reboot the scheduler that is running it (`FJS-D2094`).
  if ((await hostServer(sys))?.id === serverId)
    return fail('start', 'this is the machine Basecamp runs on, which is patched by hand (FJS-D2094)', false)
  const target = await outpostFor(app, serverId)
  if (!target) return fail('start', 'no outpost is registered for this server', false)

  try { await servers.call('drain', serverId) }
  catch (err) { return fail('drain', (err as Error).message, false) }
  done('drain')

  const up = await outbound(app).send<UpgradeAnswer>({
    target, method: 'POST', path: '/system/upgrade', body: {}, timeout_ms: UPGRADE_TIMEOUT_MS,
  })
  if (up.error) {
    // An Outpost enrolled before patching existed has no OUTPOST_PATCH=1 and
    // says so with a 409; only a fresh install writes the line.
    const unpatchable = /OUTPOST_PATCH/.test(`${up.error.message} ${JSON.stringify(up.error.raw ?? '')}`)
    const why = unpatchable
      ? 'this machine\'s Outpost does not allow patching (OUTPOST_PATCH=1 is not set). Re-enroll this machine'
      : `${up.error.kind}: ${up.error.message}`
    // A 409 is the Outpost refusing before it ran anything, so the box is as
    // it was and keeping its apps drained would be an outage for nothing.
    if ((up as any).meta?.status === 409) {
      try { await servers.call('undrain', serverId) }
      catch (err) { return fail('upgrade', `${why}; undrain failed: ${(err as Error).message}`, true) }
      return fail('upgrade', why, false)
    }
    return fail('upgrade', why, true)
  }
  upgrades = Array.isArray(up.data?.upgrades) ? up.data!.upgrades! : []
  if (up.data?.error) return fail('upgrade', up.data.error, true)
  done('upgrade')
  const needsReboot = up.data?.reboot_required === true
  await recordEvent(serverId, 'patchUpgraded',
    `Upgraded ${upgrades.length} package(s)${needsReboot ? '; a reboot is required' : ''}`,
    { upgrades: upgrades.length, reboot_required: needsReboot, reboot_pkgs: up.data?.reboot_pkgs ?? [] })

  if (needsReboot) {
    const asked = new Date().toISOString()
    const rb = await outbound(app).send({ target, method: 'POST', path: '/system/reboot', body: {} })
    if (rb.error) return fail('reboot', `${rb.error.kind}: ${rb.error.message}`, true)
    const minutes = Math.round(backWithinMs / 60_000)
    await recordEvent(serverId, 'patchRebooting', `Rebooting; waiting up to ${minutes} minute(s) for the machine to check in`)
    // Back means a heartbeat with a new boot id, which is what files
    // `rebooted` (`domain/host/runtime.ts`). A heartbeat alone could be the
    // last one sent before the box went down.
    const deadline = Date.now() + backWithinMs
    let back = null
    while (!back && Date.now() < deadline) {
      await sleep(pollMs)
      back = await sys.serverEvent.findFirst({ where: { serverId, kind: 'rebooted', createdAt: { gt: asked } } })
    }
    if (!back) return fail('heartbeat', `the machine did not check in within ${minutes} minute(s) of the reboot`, true)
    rebooted = true
    done('reboot')
  }

  // A posture that did not answer is not a reason to keep apps down: the
  // six-hourly report reads it again, and the run already did its work.
  try { await app.service('serverPostures').call('check', serverId); done('posture') }
  catch (err) { log.warn('posture not re-read after patch', { runId, error: (err as Error).message }) }

  try { await servers.call('undrain', serverId) }
  catch (err) { return fail('undrain', (err as Error).message, true) }
  done('undrain')

  await runs.call('finishRun', runId, { status: 'success', upgrades, detail: { steps, rebooted } })
  await recordEvent(serverId, 'patchFinished',
    `Patch run finished: ${upgrades.length} package(s) upgraded${rebooted ? ', rebooted' : ''}, back in rotation`,
    { upgrades: upgrades.length, rebooted })
  log.info('patch run finished', { runId, upgrades: upgrades.length, rebooted })
}

// ── The job ───────────────────────────────────────────────────────
// One attempt: a retry would start with a drain the first attempt already made
// and be refused, and a run that died mid-upgrade wants a person, not a rerun.

export default defineJob<{ runId: string; workspaceId: string }>({
  name:        'server:patch',
  queue:       'fleet',
  maxAttempts: 1,
  handler: async (ctx) => {
    const { app } = runsAsCaller(ctx, 'server:patch')
    await runPatch(app, ctx.data.runId)
  },
})
