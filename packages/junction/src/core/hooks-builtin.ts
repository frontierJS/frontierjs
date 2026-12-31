// core/hooks-builtin.ts
// The built-in hooks — `@frontierjs/junction/hooks` (FJS-D1333). Bare verbs
// (`protect`, `allow`, `paginate`) that read as hooks only under a path that
// says so, which is why the main entry does not carry them. hooks.ts is the
// pipeline engine; circuitBreaker and rateLimitHook are hooks-resilience.ts,
// forwarded here so the subpath is every built-in hook.

import { standingsOf } from '../auth/delegation.ts'
import { noteProtected, type ServiceContext } from './context.ts'
import { resultData } from './envelope.ts'
import { Unauthorized, Forbidden } from './errors.ts'
import type { Hook, AroundHook } from './hooks.ts'
import { clampPagination } from './directives.ts'

// Named rateLimitHook beside the transport's `rateLimit` middleware: it answers
// for either context (BridgeHook), and an app importing both needs two names.
export {
  circuitBreaker, rateLimit as rateLimitHook,
  type CircuitBreakerOptions, type RateLimitHookOptions,
} from './hooks-resilience.ts'

// ─── Common built-in hooks ────────────────────────────────────────────────

/** Reject unauthenticated requests */
export function authenticate(ctx: ServiceContext): void {
  if (!ctx.user)
    throw new Unauthorized('Authentication required')
}

/** Require specific role */
export function requireRole(...roles: string[]): Hook {
  return (ctx: ServiceContext): void => {
    // Of both where a bot is acting for somebody.
    const sides = standingsOf(ctx.user) ?? [ctx.user]
    if (!sides.every(u => u?.role && roles.includes(u.role as string)))
      throw new Forbidden(`Role required: ${roles.join(' | ')}`)
  }
}

/**
 * Declare this service's page size, and hold callers to it.
 *
 * It NARROWS `ctx.directives` rather than publishing a second copy of the same
 * fact. `$` is transport syntax and the bridge is its one owner (Invariant 10):
 * it moves every `$` key onto `ctx.directives`, so `ctx.query.$limit` is never
 * there past it — which this hook read for its whole life, falling back to its
 * defaults on every request and silently ignoring the caller's page size. A
 * parallel `ctx.locals.paginate` is exactly how the two came to disagree.
 *
 * Narrowing the directives is also what makes the ceiling reach anything: a
 * custom `find` that hands `ctx.directives` to Litestone now gets it without
 * threading a second value. `ctx.locals.paginate` is still written, for the
 * callers that read it.
 *
 * A MODEL service does not need this — `paginate: { default, max }` is a
 * service option and `parseListQuery` has always applied it correctly. This is for
 * a service that builds its own query.
 */
export function paginate(defaultLimit = 20, maxLimit = 100): Hook {
  return (ctx: ServiceContext): void => {
    // `ctx.query` as the fallback: an internal caller may pass `{ limit: 50 }`
    // plainly, having never gone through a bridge.
    const q          = ctx.query as Record<string, unknown> | undefined
    const pagination = clampPagination(ctx.directives, defaultLimit, maxLimit,
      { limit: q?.limit, offset: q?.offset })

    if (ctx.directives) {
      ctx.directives.limit  = pagination.limit
      ctx.directives.offset = pagination.offset
    }
    ctx.locals.paginate = pagination
  }
}

/** Strip fields from result.
 *  Supports dot-path notation for nested fields: protect('user.password', 'meta.internal')
 */
export function protect(...fields: string[]): Hook {
  return markFrameHook((ctx: ServiceContext): void => {
    if (!ctx.result) return

    function stripField(value: unknown, path: string): void {
      // A to-many relation is a list, and each element holds its own copy.
      if (Array.isArray(value)) {
        for (const item of value) stripField(item, path)
        return
      }
      if (!value || typeof value !== 'object') return

      const obj = value as Record<string, unknown>
      const dot = path.indexOf('.')
      if (dot === -1) {
        delete obj[path]
        return
      }
      stripField(obj[path.slice(0, dot)], path.slice(dot + 1))
    }

    const strip = (obj: Record<string, unknown>) => {
      for (const f of fields) stripField(obj, f)
    }
    noteProtected(ctx, strip)

    // Always strip the RECORDS, never the envelope. resultData() reaches
    // through either kind, and returns a bare value untouched — so envelope,
    // bare array and bare object all land in the same two lines.
    //
    // This was four hand-rolled branches inspecting `.data` and `'object' in
    // result`, and the reason to care is on the record: the July password leak
    // was protect() stripping fields off the WRAPPER instead of the record,
    // which removed nothing and reported success.
    const target = resultData(ctx.result)

    if (Array.isArray(target)) {
      (target as Record<string, unknown>[]).forEach(strip)
    } else if (target && typeof target === 'object') {
      strip(target as Record<string, unknown>)
    }
  })
}

// A streaming method's frames leave before the after chain runs, which is once,
// on the final record (FJS-D854). A hook marked here runs on every frame as
// well, or a field it strips reaches the caller in each frame but the last.
const FRAME_HOOK = Symbol.for('junction.frameHook')

/** Mark an `after` hook as one that must also run on each frame of a stream. */
export function markFrameHook<H extends Hook>(hook: H): H {
  Object.defineProperty(hook, FRAME_HOOK, { value: true })
  return hook
}

export function isFrameHook(hook: unknown): boolean {
  return typeof hook === 'function' && (hook as unknown as Record<symbol, unknown>)[FRAME_HOOK] === true
}

/** Keep only permitted fields from request data */
export function allow(...fields: string[]): Hook {
  const pick = (row: Record<string, unknown>): Record<string, unknown> => {
    const kept: Record<string, unknown> = {}
    for (const f of fields) if (f in row) kept[f] = row[f]
    return kept
  }
  return (ctx: ServiceContext): void => {
    if (!ctx.data) return
    // `ctx.data` is a row OR an array of rows — bulk create sends the second.
    // Indexing the union was a type error, and the shape it hid is that this
    // hook did nothing useful on a bulk payload.
    ctx.data = Array.isArray(ctx.data) ? ctx.data.map(pick) : pick(ctx.data)
  }
}

/** Attach timestamp fields */
export function timestamps(opts: { created?: string; updated?: string } = {}): Hook {
  const created = opts.created ?? 'created_at'
  const updated = opts.updated ?? 'updated_at'
  return (ctx: ServiceContext): void => {
    if (!ctx.data) return
    const now   = new Date().toISOString()
    const stamp = (row: Record<string, unknown>) => {
      if (ctx.method === 'create') row[created] = now
      row[updated] = now
    }
    // On a bulk create `ctx.data` is an ARRAY, and the un-narrowed version set
    // the two columns as properties OF THE ARRAY — so every row in a bulk
    // create went in with no timestamps and nothing said so.
    if (Array.isArray(ctx.data)) ctx.data.forEach(stamp)
    else                         stamp(ctx.data)
  }
}

/** Log method + timing — around hook */
export function logTiming(logger: { info: (...a: unknown[]) => void }): AroundHook {
  return async (ctx: ServiceContext, next: () => Promise<void>): Promise<void> => {
    const start = Date.now()
    await next()
    logger.info(`${ctx.service}.${ctx.method} ${Date.now() - start}ms`)
  }
}

