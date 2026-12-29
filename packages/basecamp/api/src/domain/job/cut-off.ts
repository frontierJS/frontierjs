// src/domain/job/cut-off.ts — runs whose process died on their last attempt.
//
// Caravan marks such a job dead and never calls its handler again, so nothing
// the handler would have written is written: the row a screen reads stays in
// progress for good. A release has its own sweep (`sweepStuckReleases`), and a
// backup, a drill, a copy and an ask are each re-read past a bound of their own
// or replaced by the next fire. These three had only the replay.

import type { App } from '@frontierjs/junction'
import { announce } from '../../core/channels.ts'
import { markPreview, previewStatuses } from '../site/site-preview.ts'

const CUT_OFF = 'interrupted — Basecamp stopped before this finished'

type DeadJob = { finished_at: number | null, data: Record<string, any> }

/** Settle every row a dead job left in progress. Answers what it settled, for the log. */
export async function settleCutOffRuns(app: App): Promise<string[]> {
  return [
    ...await settlePatches(app),
    ...await settleProvisions(app),
    ...settlePreviews(app),
  ]
}

async function settlePatches(app: App): Promise<string[]> {
  const sys     = (app.db as any).asSystem()
  const settled = []
  const runIds  = [...deadJobs(app, 'server:patch'), ...deadJobs(app, 'maintenance:run')].map(j => j.data.runId)
  if (!runIds.length) return []

  const runs = await sys.maintenanceRun.findMany({
    where: { id: { in: runIds }, status: { in: ['pending', 'running'] } }, include: { server: true } })
  for (const { server, ...run } of runs) {
    const finishedAt = new Date().toISOString()
    const row = await sys.maintenanceRun.update({ where: { id: run.id }, data: {
      status: 'failed', error: CUT_OFF, finishedAt,
      durationMs: run.startedAt ? Date.parse(finishedAt) - Date.parse(run.startedAt) : 0,
    } })
    await announce(app, server.workspaceId, 'MaintenanceRun', 'cleanup patched', row)
    // The run drains before anything else and undrains last, so where it
    // stopped is unknown and the machine is left as it is for a person.
    if (run.kind === 'patch') await sys.serverEvent.create({ data: {
      serverId: run.serverId, kind: 'patchFailed', metadata: { run_id: run.id },
      message: 'Patch run was cut off when Basecamp stopped. The machine may still be drained, or part way through its upgrade',
    } })
    settled.push(`maintenance run ${run.id}`)
  }
  return settled
}

// The row keeps its status, as it does at the job's own deadline: a machine may
// well exist at the provider, and a person has to decide. What is owed is the
// event that says the wait is over, once.
async function settleProvisions(app: App): Promise<string[]> {
  const sys     = (app.db as any).asSystem()
  const settled = []
  for (const { data } of deadJobs(app, 'server:provision')) {
    const server = await sys.server.findFirst({ where: { id: data.serverId, status: 'provisioning' }, select: { id: true, providerServerId: true } })
    if (!server) continue
    const said = await sys.serverEvent.findFirst({ where: { serverId: server.id, kind: 'provisionTimeout' }, select: { id: true } })
    if (said) continue
    await sys.serverEvent.create({ data: {
      serverId: server.id, kind: 'provisionTimeout', metadata: { provider_server_id: server.providerServerId },
      message: 'Basecamp stopped while it was building this machine — it may still exist at the provider',
    } })
    settled.push(`provisioning of ${server.id}`)
  }
  return settled
}

function settlePreviews(app: App): string[] {
  const settled = []
  for (const { data, finished_at } of deadJobs(app, 'site:preview')) {
    const status = previewStatuses(data.appId)[data.draft]
    if (status?.state !== 'queued' && status?.state !== 'building') continue
    // A save since then queued a build of its own, and that one is not dead.
    if (Date.parse(status.at) > (finished_at ?? 0)) continue
    markPreview(data.appId, data.draft, { state: 'failed', error: CUT_OFF })
    settled.push(`preview of ${data.appId} ${data.draft}`)
  }
  return settled
}

function deadJobs(app: App, name: string): DeadJob[] {
  const dead = (app as any).jobs.list({ status: 'dead', limit: 10_000 }) as Array<{ name: string, data: string, finished_at: number | null }>
  return dead.filter(j => j.name === name).map(j => ({ finished_at: j.finished_at, data: JSON.parse(j.data) }))
}
