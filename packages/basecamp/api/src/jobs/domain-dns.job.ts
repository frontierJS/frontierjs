// src/jobs/domain-dns.job.ts
// Pushes one Domain to its zone. Dispatched as `domain:dns`.
//
// Three things make a zone wrong, and each dispatches this: a `Domain` written
// (created, changed, deleted), a release landing on a machine the App's
// ingress record does not name, and a machine entering or leaving `online`
// without a release (`FJS-1614`) — a drain, a sweep finding it gone, a check-in
// bringing it back. Each one pushes twice: the zone, through `edge.syncStep`,
// and the App's hostnames to Caddy on every machine running it, through
// `/route` (`FJS-1610`) — a Domain written between releases otherwise answers
// nothing on the machine (no route, no certificate) until the next deploy. A
// route that leaves the container's port bound wrong (`rebind`) is followed by
// a release, `deployments.rebind` (`FJS-D577`). Otherwise this file decides
// only whether to try again.
//
// Each dispatch STATES its id — `dns:<domainId>:<version>` for a write,
// `dns:<domainId>:release:<deploymentId>` for a release,
// `dns:<domainId>:server:<serverId>:<status>:<at>` for a machine moving — so a
// replayed write is one push for all time, and a second release is a second
// push rather than a no-op keyed on a version that did not move.
//
// A write and a release are somebody's and run as them. A machine moving is
// the fleet's: the sweep and a check-in have no caller at all, and a person's
// drain is not a request to publish DNS as them. So those dispatch as the app,
// and `syncStep` confines itself to the Domain's own workspace.
//
// ─── Which failures are retried ──────────────────────────────────────────
//
// The vendor having a bad minute is a 502 and is retried: the write is one
// batch that applied whole or not at all, so a second attempt repeats it rather
// than finishing half of it. Anything below 500 is the same answer next time —
// a record somebody else made at the hostname, a Domain that is gone — so it is
// marked `retryable: false`, which caravan fails at once, and the job's error is the sentence a person reads. *Not
// yet* is neither: `syncStep` answers it as skipped, and the drift on `/dns/`
// still names the hostname as missing.
//
// A machine that cannot be reached — an outpost that refused, or one not yet
// registered since the API restarted — is retried: its heartbeat registers it
// within the delays below, and a route left stale is a hostname still served
// after it was deleted. The zone is pushed either way, and pushed again on the
// retry, which is no write when it is already true.

import { defineJob }     from '@frontierjs/caravan'
import { runsEitherWay } from '../domain/job/job-context.ts'
import { executorOn, isExecutor } from '../providers/executor.ts'
import { routedHosts, routedPaths, routedRedirects, routeRemovals, noindexHosts, copyServingMain } from '../domain/release/runtime.ts'
import { isInline, isGit } from '../domain/release/app-source.ts'
import type { App }         from '@frontierjs/junction'

const domainDns = defineJob<{ domainId: string }>({
  name: 'domain:dns',
  handler: async (ctx) => {
    const { app, mode } = runsEitherWay(ctx, 'domain:dns')
    const log     = app.logger.child('domain-dns')

    let dns: unknown = null
    let gone = false
    try {
      const out = await app.service('edge').call('syncStep', ctx.data.domainId) as { hostname: string; skipped?: string; removed?: unknown }
      gone = 'removed' in out
      if (out.skipped) log.info('not pushed', { id: ctx.data.domainId, hostname: out.hostname, reason: out.skipped })
      else             log.info('pushed', { id: ctx.data.domainId, hostname: out.hostname })
    } catch (err) {
      const code = Number((err as { status?: unknown }).status)
      if (code >= 400 && code < 500) (err as { retryable?: boolean }).retryable = false
      log.error('push failed', { id: ctx.data.domainId, error: (err as Error).message, retried: code >= 500 || !code })
      dns = err
    }

    const routes = await routeDomainApp(app, ctx.data.domainId)

    // The last Domain gone from an App that does not publish its ingress name
    // leaves a record nothing CNAMEs to; `ingressStep` removes it, and keeps
    // it otherwise. An App deleted with its Domains is 404 here, and `unpush`'s.
    if (gone && routes.appId) await app.service('edge').call('ingressStep', routes.appId).catch((err: Error & { status?: number }) => {
      if (err.status !== 404) log.warn('ingress record not settled after the Domain went', { appId: routes.appId, error: err.message })
    })
    if (routes.failed.length)
      log.error('route push failed', { id: ctx.data.domainId, failed: routes.failed })

    const rebound = await rebindStale(app, mode, log, routes)

    // A terminal zone refusal stops the retries only when every machine took
    // its route; otherwise the retry is owed to the machines.
    if (routes.failed.length)
      throw new Error(`route not pushed to ${routes.failed.map(f => `${f.server}: ${f.error}`).join('; ')}`)
    if (rebound) throw rebound
    if (dns) throw dns
  },
  // Its own queue, one wide (junction.config.js says why).
  queue:       'dns',
  maxAttempts: 5,
  retryDelay:  [10_000, 60_000],
  // A push is a few vendor calls, and the queue is one wide: a push hung on
  // a vendor that never answers would hold every push behind it.
  timeout:     120_000,
})

export default domainDns

/**
 * A stale bind is a release (`FJS-D577`), made by whoever changed the hosts.
 * A machine moving has nobody to own the restart, so there it stays a warning
 * until the next release. Answers the refusal to throw once the rest is done.
 */
export async function rebindStale(app: App, mode: string, log: ReturnType<App['logger']['child']>, routes: RoutePush): Promise<unknown> {
  const stale = routes.routed.filter(r => r.rebind)
  if (!stale.length || mode !== 'caller') {
    for (const r of stale) log.warn('routed, bind stale until the next release', { serverId: r.serverId, rebind: r.rebind })
    return null
  }
  try {
    const out = await app.service('deployments').call('rebind', routes.appId) as { id?: string; skipped?: string }
    if (out.skipped) log.warn('routed, bind stale until the next release', { appId: routes.appId, skipped: out.skipped, rebind: stale.map(r => r.rebind) })
    else log.info('bind stale, released to move it', { appId: routes.appId, deployment: out.id ?? null, rebind: stale.map(r => r.rebind) })
    return null
  } catch (err) {
    const code = Number((err as { status?: unknown }).status)
    if (code >= 400 && code < 500) (err as { retryable?: boolean }).retryable = false
    log.error('bind stale, and the release to move it was refused', { appId: routes.appId, error: (err as Error).message })
    return err
  }
}

/**
 * Push every Domain of every App running on `serverId`, because the machine
 * moved into or out of `online` and each of those Apps' ingress records now
 * names the wrong set. `at` is the move's own instant, so two moves are two
 * pushes and a replay of one is none.
 *
 * An App left on NO online machine is still dispatched: the push refuses it as
 * not-yet and the record stays where it last ran (`FJS-D567`).
 */
export async function pushAppsOn(app: App, serverId: string, status: string, at: string): Promise<number> {
  const sys    = (app.db as any).asSystem()
  const placed = await sys.appServer.findMany({ where: { serverId, status: 'running' }, select: { appId: true } }) as { appId: string }[]
  const appIds = [...new Set(placed.map(p => p.appId))]
  if (!appIds.length) return 0
  // An App with no Domain has an ingress record of its own to move (`FJS-D1952`).
  const { default: ingressDns, ownRecordHolders } = await import('./ingress-dns.job.ts')
  for (const appId of await ownRecordHolders(app, appIds))
    await app.jobs.dispatch(ingressDns, { appId }, { id: `ingress:${appId}:server:${serverId}:${status}:${at}`, actor: null })
  const own     = await sys.domain.findMany({ where: { appId: { in: appIds } }, select: { id: true } }) as { id: string }[]
  // An App holding only a path route on someone else's Domain is reached by that Domain.
  const held    = await sys.domainRoute.findMany({ where: { appId: { in: appIds } }, select: { domainId: true } }) as { domainId: string }[]
  const domains = [...new Map([...own, ...held.map(h => ({ id: h.domainId }))].map(d => [d.id, d])).values()]
  for (const d of domains)
    await app.jobs.dispatch(domainDns, { domainId: d.id },
      { id: `dns:${d.id}:server:${serverId}:${status}:${at}`, actor: null })
  return domains.length
}

export interface RoutePush {
  appId:  string | null
  routed: { serverId: string; appId: string; hosts: string[]; paths: { host: string; prefix: string }[]; redirects: { host: string; to: string }[]; rebind: string | null }[]
  failed: { server: string; error: string }[]
}

/**
 * Send the App's hostnames to Caddy on every machine it runs on: each
 * `running` placement on an `online` server, the set `servingAddresses` puts
 * in the ingress record, so a name the zone sends to a machine is a name that
 * machine routes. The hosts are the live rows (`routedHosts`), so a deleted
 * Domain drops out, and an App with none left is unrouted. A redirecting Domain
 * rides beside them as `redirects`, answered by Caddy itself (`FJS-1615`).
 *
 * The Domain's own App is pushed, and so is every App holding a path route on
 * it (`FJS-D1040`): the route those Apps answer changed with the row that
 * brought us here, and their machine is the only one that can serve it.
 *
 * An inline App is routed to the static origin (`static: true`), as its
 * release's Activate does, so a Domain changed between releases does not wait
 * for the next one. A static App built from git is routed nowhere: Cloudflare
 * serves its hostnames, and the machine it is placed on only builds it, so a
 * `/route` there is refused for want of a container (`FJS-4152`).
 */
export async function routeDomainApp(app: App, domainId: string): Promise<RoutePush> {
  const out: RoutePush = { appId: null, routed: [], failed: [] }
  const sys    = (app.db as any).asSystem()
  const domain = await sys.domain.findFirst({ where: { id: domainId }, withDeleted: true, select: { appId: true } }) as { appId: string } | null
  if (!domain) return out
  out.appId = domain.appId
  // A removed prefix's former holder too: it still holds the route on Caddy, and
  // only a push to it takes the route off.
  const routes = await sys.domainRoute.findMany({ where: { domainId }, withDeleted: true, select: { appId: true } }) as { appId: string }[]

  for (const appId of new Set([domain.appId, ...routes.map(r => r.appId)])) await routeApp(app, appId, out)
  return out
}

/** One App's hostnames to Caddy on every online machine running it — the
 *  half of `routeDomainApp` an App's own change needs too (`ingress:dns`).
 *  While its read-only copy serves the main address the copy's machine is
 *  one of them, since the record sends every hostname there. */
export async function routeApp(app: App, appId: string, out: RoutePush): Promise<void> {
  const sys = (app.db as any).asSystem()
  const row = await sys.app.findFirst({ where: { id: appId }, select: { kind: true, source: true } }) as { kind: string; source: unknown } | null
  if (!row) return
  if (row.kind === 'static' && isGit(row.source)) return

  const isStatic  = isInline(row.source)
  const hosts     = await routedHosts(app.db, appId)
  const paths     = await routedPaths(app.db, appId)
  const redirects = await routedRedirects(app.db, appId)
  const noindex   = await noindexHosts(app.db, appId)
  const removing  = await routeRemovals(app.db, appId, { hosts, redirects, paths })
  const placed = await sys.appServer.findMany({ where: { appId, status: 'running' }, include: { server: true } }) as any[]
  const servers = new Map<string, string>()
  for (const p of placed) if (p.server?.status === 'online') servers.set(p.serverId, p.server.name ?? p.serverId)

  for (const [serverId, name] of servers) {
    const executor = await executorOn(app, serverId, name)
    if (!isExecutor(executor)) { out.failed.push({ server: name, error: executor.reason }); continue }
    const reply = await executor.call('/route', { app_id: appId, hosts, paths, redirects, noindex, removing, ...(isStatic ? { static: true } : {}) })
    if (reply.error) { out.failed.push({ server: name, error: reply.error.message }); continue }
    out.routed.push({ serverId, appId, hosts, paths, redirects, rebind: (reply.data?.rebind as string | null | undefined) ?? null })
    app.logger.child('routes').info('routed', { appId, server: name, hosts: hosts.join(','),
      redirects: redirects.map(r => `${r.host}>${r.to}`).join(','), noindex: noindex.join(',') })
  }

  if (await copyServingMain(sys, appId)) {
    const { routeCopyHosts } = await import('./app-copy-refresh.job.ts')
    const refused = await routeCopyHosts(app, appId, true)
    if (refused) out.failed.push(refused)
  }
}
