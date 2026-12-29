
// src/jobs/server-destroy.job.ts
// Unmakes one machine at a cloud. Dispatched as `server:destroy`.
//
// The opposite safeguard to `server:provision.job.ts`, and the asymmetry is the
// point. A provision runs ONCE and never retries, because a retry is the queue
// deciding to spend money again. A destroy retries, because the failure mode is
// the other way round: a machine that is still running after the row says
// `destroying` is a bill, and every step of a destroy is idempotent — a vendor
// that has never heard of the id answers *destroyed*, which is the same outcome.
//
// A double-click is one job either way, by different means. A provision states
// its dispatch id, which is spent for all time. A destroy states `unique`, which
// is spent only while the job is live, so a person can ask again once the
// attempts have run out.

import { defineJob }    from '@frontierjs/caravan'
import { runsAsCaller } from '../domain/job/job-context.ts'

const ATTEMPTS = 3

export default defineJob<{ serverId: string; workspaceId: string }>({
  name: 'server:destroy',
  handler: async (ctx) => {
    const { app } = runsAsCaller(ctx, 'server:destroy')
    const log     = app.logger.child('server-destroy')

    try {
      await app.service('servers').call('destroyStep', ctx.data.serverId)
      log.info('machine destroyed', { id: ctx.data.serverId })
    } catch (err) {
      // Thrown so the queue applies its backoff. A machine that could not be
      // destroyed must keep being asked about — it is costing money until it
      // is gone, and a swallowed failure leaves a row at `destroying` that
      // nothing will ever move.
      log.error(ctx.attempts < ATTEMPTS ? 'destroy failed — will retry' : 'destroy failed — gave up', {
        id: ctx.data.serverId, error: (err as Error).message,
      })
      // Nothing asks after the last attempt, so the machine's own trail says so:
      // the row is still at `destroying`, which reads as work in progress.
      if (ctx.attempts >= ATTEMPTS) await app.service('servers').call('logEvent', ctx.data.serverId, {
        kind:     'destroyFailed',
        message:  `Gave up after ${ATTEMPTS} attempts: ${(err as Error).message}. The machine may still be running and billing`,
        metadata: { attempts: ctx.attempts },
      })
      throw err
    }
  },
  queue: 'fleet',
  // Three attempts with a widening backoff. A cloud having a bad minute is
  // the ordinary case, and the thing being retried cannot double-charge.
  maxAttempts: ATTEMPTS,
  retryDelay:  [10_000, 60_000],
})
