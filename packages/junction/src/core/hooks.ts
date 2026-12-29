// core/hooks.ts
// Feathers-style hook pipeline with `around` hooks added.
//
// Execution order:
//   around enter  →  before  →  method  →  after  →  around exit
//
// Short-circuit: set ctx.result in a before hook to skip the method.
// Error hooks:   run when any stage inside the arounds throws, and the error
//                is then rethrown out of next(): an around's exit runs only
//                from a finally or catch around its await next().
//                An around's own throw reaches none of them, except the
//                transaction's (runErrorStage).

import type { ServiceContext, ServiceMethod } from './context.ts'
import { CRUD_METHODS } from './context.ts'
import { toFrameworkError, GeneralError } from './errors.ts'
import { answered, hookChainMessage } from '@frontierjs/toolbelt/hooks'

// ─── Hook definitions ─────────────────────────────────────────────────────

export type Hook        = (ctx: ServiceContext) => Promise<void> | void
export type AroundHook  = (ctx: ServiceContext, next: () => Promise<void>) => Promise<void>

// HookMap supports all five standard CRUD methods as typed keys (autocomplete),
// plus an index signature for arbitrary method names ('reboot', 'drain', etc.).
// The [method: string] signature must be compatible with the typed keys,
// so each stage uses a union of the known type and undefined.

export interface HookMap {
  around?: {
    all?:    AroundHook[]
    find?:   AroundHook[]
    get?:    AroundHook[]
    create?: AroundHook[]
    patch?:  AroundHook[]
    remove?: AroundHook[]
    [action: string]: AroundHook[] | undefined
  }
  before?: {
    all?:    Hook[]
    find?:   Hook[]
    get?:    Hook[]
    create?: Hook[]
    patch?:  Hook[]
    remove?: Hook[]
    [action: string]: Hook[] | undefined
  }
  // Runs after `before`, so after the derived layer — the gate has graded the
  // caller and the validator has coerced the payload. The slot an app rule that
  // READS the database belongs in: in `before` it runs for callers the model's
  // @@gate refuses, on data nothing has checked.
  validated?: {
    all?:    Hook[]
    find?:   Hook[]
    get?:    Hook[]
    create?: Hook[]
    patch?:  Hook[]
    remove?: Hook[]
    [action: string]: Hook[] | undefined
  }
  after?: {
    all?:    Hook[]
    find?:   Hook[]
    get?:    Hook[]
    create?: Hook[]
    patch?:  Hook[]
    remove?: Hook[]
    [action: string]: Hook[] | undefined
  }
  error?: {
    all?:    Hook[]
    find?:   Hook[]
    get?:    Hook[]
    create?: Hook[]
    patch?:  Hook[]
    remove?: Hook[]
    [action: string]: Hook[] | undefined
  }
}

// ─── Resolved (merged) pipeline ───────────────────────────────────────────
// Built once per method at registration time.

export interface ResolvedPipeline {
  around:    AroundHook[]
  before:    Hook[]
  validated: Hook[]
  after:     Hook[]
  error:     Hook[]
}

// The stages a hook map can carry. One list rather than four literals: a stage
// resolvePipelines walks and mergeHookMaps does not is a hook somebody declared
// that never runs, with nothing said.
export const HOOK_STAGES = ['around', 'before', 'validated', 'after', 'error'] as const

// ─── Merge hook map into resolved pipelines per method ──────────────────
// Processes every CRUD method plus any extra method names found in the map.

export function resolvePipelines(hooks: HookMap): Record<string, ResolvedPipeline> {

  const crudMethods: readonly ServiceMethod[] = CRUD_METHODS

  // Collect any custom method names from the hook map
  const customNames = new Set<string>()
  for (const stage of HOOK_STAGES) {
    if (!hooks[stage]) continue
    for (const key of Object.keys(hooks[stage]!)) {
      if (key !== 'all' && !crudMethods.includes(key as ServiceMethod)) {
        customNames.add(key)
      }
    }
  }

  const methods = [...crudMethods, ...customNames]
  const result: Record<string, ResolvedPipeline> = {}

  for (const method of methods) {
    result[method] = {
      around:    [...(hooks.around?.all    ?? []), ...(hooks.around?.[method]    ?? [])],
      before:    [...(hooks.before?.all    ?? []), ...(hooks.before?.[method]    ?? [])],
      validated: [...(hooks.validated?.all ?? []), ...(hooks.validated?.[method] ?? [])],
      after:     [...(hooks.after?.all     ?? []), ...(hooks.after?.[method]     ?? [])],
      error:     [...(hooks.error?.all     ?? []), ...(hooks.error?.[method]     ?? [])],
    }
  }

  // '*' — the all-hooks-only pipeline. callService falls back to this for
  // custom methods that declare no hooks of their own; without it they ran
  // with an EMPTY pipeline, silently skipping every app-level hook
  // (Litestone scoping, logging, error handlers).
  result['*'] = {
    around:    [...(hooks.around?.all    ?? [])],
    before:    [...(hooks.before?.all    ?? [])],
    validated: [...(hooks.validated?.all ?? [])],
    after:     [...(hooks.after?.all     ?? [])],
    error:     [...(hooks.error?.all     ?? [])],
  }

  return result
}

// ─── Merge multiple hook maps (service-level + app-level) ────────────────

export function mergeHookMaps(...maps: HookMap[]): HookMap {
  const merged: Required<HookMap> = {
    around:    { all: [] },
    before:    { all: [] },
    validated: { all: [] },
    after:     { all: [] },
    error:     { all: [] },
  }

  for (const map of maps) {
    for (const stage of HOOK_STAGES) {
      if (!map[stage]) continue
      for (const method of Object.keys(map[stage]!)) {
        const hooks = map[stage]![method]
        if (!hooks?.length) continue

        if (!merged[stage][method]) merged[stage][method] = []
        ;(merged[stage][method] as unknown[]).push(...hooks)
      }
    }
  }

  return merged
}

// ─── Pipeline runner ──────────────────────────────────────────────────────

// Minimal telemetry emitter interface — avoids importing IEventBus
interface TelemetryEmitter { emit(event: string, data: unknown): void | Promise<void> }

// The app's data hook: the one that settles which tenant a call is for. What
// must know the tenant and must run ahead of every other hook goes right after it.
const _dataHooks = new WeakSet<AroundHook>()
export function dataHook(hook: AroundHook): AroundHook { _dataHooks.add(hook); return hook }
/** `around` with `hook` placed right after the data hook, or first where there is none. */
export function afterDataHook(around: AroundHook[], hook: AroundHook): AroundHook[] {
  const at = around.findIndex(h => _dataHooks.has(h)) + 1
  return [...around.slice(0, at), hook, ...around.slice(at)]
}

// The error stage of the pipeline a context is running, for the one around that
// raises refusals the app's hooks are owed: a COMMIT is graded after next() has
// returned, past the catch in runWithError.
const _errorStages = new WeakMap<ServiceContext, (err: unknown) => Promise<void>>()

/** Hand `err` to the call's error hooks: throws what they leave, or returns if they recovered. */
export async function runErrorStage(ctx: ServiceContext, err: unknown): Promise<void> {
  const stage = _errorStages.get(ctx)
  if (!stage) throw err
  await stage(err)
}

export async function runPipeline(
  ctx:       ServiceContext,
  pipeline:  ResolvedPipeline,
  method:    () => Promise<void>,
  telemetry?: TelemetryEmitter
): Promise<void> {

  // Wrap everything in around hooks
  const runCore = async (): Promise<void> => {
    // ── Before hooks ─────────────────────────────────────────────
    ctx.type = 'before'
    if (pipeline.before.length) {
      await runHooks(ctx, pipeline.before, 'before', telemetry)
    }

    // ── Validated hooks ──────────────────────────────────────────
    // The derived layer lives in `before`, so a hook here sees a caller the
    // model's @@gate admitted and a payload autoValidate has coerced. A before
    // hook that answered the call skips these for the same reason it skips the
    // method — there is nothing left to check.
    if (ctx.result === null && pipeline.validated?.length) {
      ctx.type = 'validated'
      await runHooks(ctx, pipeline.validated, 'validated', telemetry)
    }

    // Short-circuit: if a before hook already set result, skip the method.
    // The normal case is ctx.result === null (not yet set) → run method().
    if (ctx.result !== null) {
      // Before hook pre-populated the result — skip the actual method call
    } else {
      ctx.type = 'method'
      await method()
    }

    // ── After hooks ───────────────────────────────────────────────
    ctx.type = 'after'
    if (pipeline.after.length) {
      await runHooks(ctx, pipeline.after, 'after', telemetry)
    }
  }

  // The error this pipeline last threw out of next(). An around that catches it
  // and retries, or answers in its place, has recovered the call.
  let thrown: ServiceContext['error'] = null

  const errorStage = async (err: unknown): Promise<void> => {
    ctx.type  = 'error'
    ctx.error = toFrameworkError(err, ctx.app)

    if (pipeline.error.length) {
      try {
        await runHooks(ctx, pipeline.error, 'error', telemetry)
        // If error hook cleared ctx.error, treat as recovered
        if (!ctx.error) return
      } catch (hookErr) {
        // The original error still wins: it is what the caller needs, and an
        // error hook is the last place a second failure should replace the
        // first. But swallowing it whole meant an app whose error REPORTING
        // is broken reports nothing and nobody finds out — at any log level,
        // measured. Same answer `afterCommit` already gives a throwing
        // effect: say it, emit it, do not change the call's verdict.
        const e = hookErr as Error
        console.error(
          `[Junction] an 'error' hook threw while handling '${ctx.service}.${ctx.method}': ` +
          `${e?.message}. The original error is what the caller is told; this hook did not run to completion.`
        )
        telemetry?.emit('junction.errorhook.error', {
          service:  ctx.service,
          method:   ctx.method,
          error:    { name: e?.name, message: e?.message },
          original: { name: ctx.error?.name, message: ctx.error?.message },
        })
      }
    }

    thrown = ctx.error
    throw thrown
  }

  const runWithError = async (): Promise<void> => {
    try { await runCore() }
    catch (err) { await errorStage(err) }
  }

  // ── Around hooks ─────────────────────────────────────────────────
  if (!pipeline.around.length) {
    await runWithError()
    return
  }

  _errorStages.set(ctx, errorStage)

  // An around's own throw (gateAuth's method-gate refusal) is outside
  // `runWithError`, so without this it left raw and only the wire's bridge
  // mapped it: an in-process caller got the app's words for a refusal from
  // inside the method and the framework's for the gate's.
  try {
    await runAroundHooks(ctx, pipeline.around, 0, runWithError, telemetry)
  } catch (err) {
    throw toFrameworkError(err, ctx.app)
  }

  // The arounds returned, so the error they caught is not the call's verdict.
  // Left set, HTTP answered it over the result, the queued effects were dropped
  // and the Idempotency-Key was released. An error a hook assigned itself is
  // not `thrown`, and still fails the call.
  if (thrown && ctx.error === thrown) ctx.error = null

  // `null` is a legitimate answer, so the value cannot tell an around that
  // forgot next() from one that answered nothing on purpose: only an
  // assignment can. `answered` is false for any context `hookContext` did not
  // make, and a hand-built one in a test is not broken for that, so only an
  // accessor `result` is graded.
  if (!answered(ctx) && Object.getOwnPropertyDescriptor(ctx, 'result')?.get) {
    throw new GeneralError(hookChainMessage(ctx.service, String(ctx.method), 'around'))
  }
}

// ─── Sequential around hook runner ───────────────────────────────────────

async function runAroundHooks(
  ctx:       ServiceContext,
  hooks:     AroundHook[],
  index:     number,
  core:      () => Promise<void>,
  telemetry?: TelemetryEmitter
): Promise<void> {

  if (index >= hooks.length) {
    await core()
    return
  }

  if (!telemetry) {
    await hooks[index](ctx, () => runAroundHooks(ctx, hooks, index + 1, core))
    return
  }

  // Around hooks: single event at exit with full duration (covers everything inside)
  const hook  = hooks[index]
  const start = Date.now()
  let   status: 'ok' | 'error' = 'ok'
  let   hookErr: { name: string; message: string } | undefined

  try {
    await hook(ctx, () => runAroundHooks(ctx, hooks, index + 1, core, telemetry))
  } catch (err) {
    status  = 'error'
    const e = err as Record<string, unknown>
    hookErr = { name: String(e?.name ?? 'Error'), message: String(e?.message ?? err) }
    throw err
  } finally {
    telemetry.emit('junction.hook', {
      telemetryId: ctx.telemetryId,
      service:     ctx.service,
      method:      ctx.method,
      phase:       'around',
      hookName:    hook.name || 'anonymous',
      index,
      durationMs:  Date.now() - start,
      status,
      ...(hookErr ? { error: hookErr } : {}),
    })
  }
}

// ─── Sequential hook runner ───────────────────────────────────────────────
// Stops early if a before or validated hook sets ctx.result — the rest of the
// chain is skipped just as the method itself is. This is the correct Feathers
// short-circuit behavior.

async function runHooks(
  ctx:        ServiceContext,
  hooks:      Hook[],
  phase:      'before' | 'validated' | 'after' | 'error',
  telemetry?: TelemetryEmitter
): Promise<void> {
  for (let i = 0; i < hooks.length; i++) {
    const hook = hooks[i]

    if (!telemetry) {
      await hook(ctx)
      if ((phase === 'before' || phase === 'validated') && ctx.result !== null) break
      continue
    }

    const start = Date.now()
    let   status: 'ok' | 'error' = 'ok'
    let   hookErr: { name: string; message: string } | undefined

    try {
      await hook(ctx)
    } catch (err) {
      status  = 'error'
      const e = err as Record<string, unknown>
      hookErr = { name: String(e?.name ?? 'Error'), message: String(e?.message ?? err) }
      throw err
    } finally {
      telemetry.emit('junction.hook', {
        telemetryId: ctx.telemetryId,
        service:     ctx.service,
        method:      ctx.method,
        phase,
        hookName:    hook.name || 'anonymous',
        index:       i,
        durationMs:  Date.now() - start,
        status,
        ...(hookErr ? { error: hookErr } : {}),
      })
    }

    // Short-circuit: if a before hook populated ctx.result, stop the chain.
    if ((phase === 'before' || phase === 'validated') && ctx.result !== null) break
  }
}


// BridgeHook is the rate limiter's shape, read by the main entry's types.
export type { BridgeHook } from './hooks-resilience.ts'
