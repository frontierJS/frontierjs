// src/domain/api-key/scopes.ts
// What an API key and an agent are allowed to do, and the hooks that hold them
// to it.
//
// Separate from the service because these run at APP level — before any
// service hook, on every request — while the service only serves /api-keys.
// Same file so that declaring a scope and granting one cannot drift: the
// string the screen shows in a checkbox is read off the declarations junction
// refuses by.

import { Forbidden, $ } from '@frontierjs/junction'
import type { App, Hook, ServiceContext } from '@frontierjs/junction'
import { tenantNamed } from '../../core/hooks.ts'
import { hubPolicy } from '../../core/session-auth.ts'

// ─── The vocabulary ──────────────────────────────────────────────────────
// A scope is `<service>:<read|write>`, declared on each workspace service by
// `keyScope` and refused by junction at the call (`FJS-D916`). What a key may
// be issued is read back off those declarations, so a scope the picker shows
// is one a service names, and a service declaring none is offered to no
// scoped key.

/** Services a key may never reach, whatever it was issued with. */
const OFF_LIMITS = new Set([
  // A key that can mint keys can escalate past its own scopes, and there is no
  // use for one that a session does not cover.
  'apiKeys',
  // Conduit's own management service — operational, not a workspace resource.
  'conduitTargets',
  // A start runs a command from the workspace's own tree on the operator's
  // machine, and a view reads a file there.
  'pages',
])

/**
 * Services an agent over `/mcp` is never handed, whoever it acts for.
 *
 * Pages: a start runs a command on the operator's machine, so an agent holding
 * the tool reaches a shell no level in a workspace describes. `agentGuard`
 * refuses the call and `narrowForAgent` withholds the tool, off this one set.
 */
const NOT_FOR_AGENTS = new Set(['pages'])

/**
 * Methods an agent over `/mcp` loses while keeping the rest of the service
 * (`FJS-D2038`): each destroys data or runs a stored script, and has a screen
 * for a person. An admin key holds every scope, so a scope cannot withhold them.
 */
const DESTROY_CLASS: Record<string, ReadonlySet<string>> = {
  servers: new Set(['destroy', 'discardArchive', 'retireApp']),
  apps: new Set(['remove']),
  volumes: new Set(['remove', 'prune']),
  maintenanceRuns: new Set(['run']),
  recipes: new Set(['run']),
}

const notForAgent = (service: string, method: string) =>
  NOT_FOR_AGENTS.has(service) || !!DESTROY_CLASS[service]?.has(method)

/** The scope a workspace service declares: read for `find`, `get` and a declared read, write for the rest. */
export const keyScope = (service: string) => ({ read: `${service}:read`, write: `${service}:write` })

/** The picker's word for a key issued whole: minted with no scopes, so held to none. */
export const WHOLE_KEY = 'admin'

/** Typed once. asSystem() answers `unknown`, so every accessor off it would
 *  otherwise be its own diagnostic — the class Invariant 14 is counting. */
const sysOf = (app: App): any => app.db!.asSystem()

export interface Scope { id: string; group: string; label: string }

/**
 * Offered to nobody: the site editor answers a scoped key only for the one site
 * its scope names, which only a preview's sign-in mints. A key issued here with
 * `drafts:read` would reach nothing.
 */
const MINTED_ELSEWHERE = new Set(['drafts'])

export function scopeVocabulary(app: App): Scope[] {
  const declared = new Map<string, string>()
  for (const name of app.services.list()) {
    if (OFF_LIMITS.has(name) || MINTED_ELSEWHERE.has(name)) continue
    const scopes = (app.services.get(name) as { describe?(): { scopes: Record<string, string | false> } } | undefined)
      ?.describe?.().scopes ?? {}
    for (const id of Object.values(scopes)) if (id) declared.set(id, name)
  }
  return [
    ...[...declared].sort(([a], [b]) => a.localeCompare(b)).map(([id, group]) => ({
      id, group,
      // A scope one method states for itself (`apps:preview`) is named, not
      // described: "act on apps" would read as every write the service has.
      label: id.endsWith(':read') ? `Read ${group}` : id.endsWith(':write') ? `Create, change and act on ${group}` : id,
    })),
    { id: WHOLE_KEY, group: 'admin', label: 'Everything, including services added later' },
  ]
}

/** The principal fields a key's standing is read off. */
interface KeyPrincipal { authMethod?: string; scopes?: string[]; credentialId?: string }

/**
 * Whether a key may reach `service` at all. A session is not a key and is held
 * to nothing here; a key's scopes are junction's to grade, at the call and in
 * the agent's tool list alike.
 */
export function keyAllows(user: KeyPrincipal | null | undefined, service: string): boolean {
  return user?.authMethod !== 'apiKey' || !OFF_LIMITS.has(service)
}

/**
 * `mcp({ narrow })`: no caller's list holds a service in
 * `NOT_FOR_AGENTS`, and no key's holds one in `OFF_LIMITS`. A key's scopes
 * withhold the rest in mcp itself (`FJS-D916`); the record checks — revoked,
 * another workspace — stay the guard's, at the call.
 */
export function narrowForAgent(tool: { service: string; method: string }, principal: unknown): boolean {
  if (notForAgent(tool.service, tool.method)) return false
  return keyAllows(principal as KeyPrincipal | null, tool.service)
}

// ─── agentGuard ──────────────────────────────────────────────────────────
// App-level before hook. `narrowForAgent` only withholds the tool, and a
// withheld tool is an affordance (Invariant 6); this is the refusal. Read off
// `ctx.transport`, which mcp sets on every call (`FJS-D609`).

export function agentGuard(): Hook {
  return function agentGuard(ctx: ServiceContext): void {
    if (ctx.transport === 'mcp' && notForAgent($.service, $.method))
      throw new Forbidden(`${$.service}.${$.method} is not offered to an agent`)
  }
}

// ─── apiKeyGuard ─────────────────────────────────────────────────────────
// App-level before hook. A session passes straight through; a key is held to
// what it was issued with.

export function apiKeyGuard(): Hook {
  return async function apiKeyGuard(ctx: ServiceContext): Promise<void> {
    const user = $.user as KeyPrincipal | undefined

    if (user?.authMethod !== 'apiKey') return

    if (OFF_LIMITS.has($.service))
      throw new Forbidden(`An API key cannot reach ${$.service}`)

    // asSystem(): whether this key may act is what DECIDES the caller's
    // access, so it cannot be read through a client already scoped by it.
    const sys = sysOf(ctx.app)
    const key = user.credentialId
      ? await sys.apiKey.findFirst({ where: { credentialId: user.credentialId } })
      : null

    // auth verified the credential, so the token is real — but Basecamp has no
    // record of it, which means it was issued outside this app or its record
    // was deleted. Fail closed: a key nothing can revoke is worse than no key.
    if (!key)
      throw new Forbidden('This API key has no record in Basecamp and cannot be used')

    if (key.revokedAt) throw new Forbidden('This API key has been revoked')

    if (!(await hubPolicy(sys)).isApiKeyAuthAllowed)
      throw new Forbidden('API key authentication is turned off for this installation (HubConfig.isApiKeyAuthAllowed)')

    // The key belongs to a workspace and may not be pointed at another one.
    // The user behind it may well be a member of both — that is exactly the
    // case this stops, because a CI token scoped to staging should not become
    // a production token by changing one header.
    const workspaceId = tenantNamed(ctx)
    if (workspaceId && workspaceId !== key.workspaceId)
      throw new Forbidden('This API key belongs to a different workspace')

    // For the usage hook, so it does not repeat the lookup.
    $.locals.apiKeyId = key.id
  }
}

// ─── apiKeyUsage ─────────────────────────────────────────────────────────
// App-level after hook. One write per authenticated key request, which is what
// "last used" costs — there is no cheaper way to answer it that is still true.
//
// After, not around: a refused call is not something the key did. A key that
// is being rejected all day shows up as a key that stopped being used, which
// is the same signal read from the other end.

export function apiKeyUsage(): Hook {
  return async function apiKeyUsage(): Promise<void> {
    const id = $.locals.apiKeyId as string | undefined
    if (!id) return

    const now   = new Date().toISOString()
    const today = now.slice(0, 10)

    // The counts are added inside the UPDATE, never read and written back: two
    // requests on one key both read the same count and both wrote count + 1,
    // losing one (FJS-4669). The counter carries the day it counts, so the
    // rollover is a WHERE on that day rather than a scheduled job — and two
    // requests racing across midnight cannot both reset it, because only one
    // of them still matches the old day.
    try {
      const keys = sysOf($.app).apiKey
      const sameDay = () => keys.updateMany({
        where: { id, usageDate: today },
        data:  { lastUsedAt: now, totalUses: { increment: 1 }, usesOnDate: { increment: 1 } },
      })

      if ((await sameDay()).count) return
      const rolled = await keys.updateMany({
        where: { id, OR: [{ usageDate: null }, { usageDate: { not: today } }] },
        data:  { lastUsedAt: now, totalUses: { increment: 1 }, usageDate: today, usesOnDate: 1 },
      })
      if (!rolled.count) await sameDay()
    } catch {
      // Swallowed for the same reason the audit hook swallows: a usage counter
      // must never be the thing that fails somebody's deploy.
    }
  }
}
