// cli/src/routes/fleet/health.js — `fleet health`: only what needs looking at.

import { ago, all, command, lines, table } from '../../lib/command.js'
import { placeOf } from '../../lib/apps.js'
import { isRunning, shipped } from '../../lib/releases.js'

// A build may take 30 minutes and a pull 15, so one an hour old is not going to finish.
const STUCK_MS = 60 * 60_000
const RELEASES = 100

export default command({
  description: 'What needs attention: unreachable servers, broken apps, failed or stuck releases, firing alerts, monitors that are down.',
  uses:        ['servers_find', 'apps_find', 'deployments_find', 'alerts_find', 'monitors_find'],
  input:       { type: 'object', properties: {}, additionalProperties: false },

  async run({ call }) {
    const [servers, apps, releases, alerts, monitors] = await Promise.all([
      all(call, 'servers_find', { status: 'unreachable' }),
      all(call, 'apps_find', { status: 'error' }),
      call('deployments_find', { directives: { limit: RELEASES } }),
      all(call, 'alerts_find', { status: 'firing' }),
      all(call, 'monitors_find', { status: 'down' }),
    ])
    const broken = brokenReleases(releases.data)
    const data = {
      ok: !(servers.length || apps.length || broken.length || alerts.length || monitors.length),
      servers:  servers.map(s => ({ id: s.id, name: s.name, status: s.status, lastHeartbeatAt: s.lastHeartbeatAt })),
      apps:     apps.map(a => ({ id: a.id, slug: a.slug, name: a.name, place: placeOf(a) })),
      releases: broken.map(r => ({ id: r.id, status: r.status, app: r.app?.name ?? null, appId: r.appId, queuedAt: r.queuedAt })),
      alerts:   alerts.map(a => ({ id: a.id, severity: a.severity, message: a.message, firedAt: a.firedAt, acknowledgedAt: a.acknowledgedAt })),
      monitors: monitors.map(m => ({ id: m.id, name: m.name, url: m.url, lastCheckedAt: m.lastCheckedAt })),
      releasesRead: releases.data.length,
    }
    const section = (title, rows) => rows.length > 0 && [`${title} (${rows.length})`, table(rows), '']
    return { data, text: data.ok
      ? 'Nothing needs attention: servers, apps, latest releases, alerts and monitors.'
      : lines(
        section('Unreachable servers', servers.map(s => [`  ${s.name}`, s.lastHeartbeatAt ? `last heard from ${ago(s.lastHeartbeatAt)}` : 'never heard from'])),
        section('Apps in error', apps.map(a => [`  ${a.slug}`, placeOf(a)])),
        section('Failed or stuck releases', broken.map(r => [`  ${r.app?.slug ?? r.appId}`, r.status, ago(r.queuedAt), shipped(r)])),
        section('Firing alerts', alerts.map(a => [`  ${a.severity}`, a.message, ago(a.firedAt), a.acknowledgedAt ? 'acknowledged' : `id ${a.id}`])),
        section('Monitors down', monitors.map(m => [`  ${m.name}`, m.url])),
      ).trimEnd() }
  },
})

/** Each App's newest release only: one that failed and has since been replaced is history. */
function brokenReleases(newestFirst) {
  const seen = new Set()
  const out  = []
  for (const r of newestFirst) {
    if (seen.has(r.appId)) continue
    seen.add(r.appId)
    const isStuck = isRunning(r) && Date.now() - Date.parse(r.queuedAt) > STUCK_MS
    if (r.status === 'failed' || isStuck) out.push(r)
  }
  return out
}
