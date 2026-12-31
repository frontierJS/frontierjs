// api/src/jobs/research-check.job.ts
//
// Checks the report sources that are due (`domain/research/research.ts`).
// Hourly, and due-ness is the stored time of the last attempt, so a laptop that
// slept through a day catches up. No AI here: a search spends the owner's quota.

import { defineJob } from '@frontierjs/caravan'
import { runsAsApp } from '../domain/job/job-context.ts'

export default defineJob({
  name: 'research-check',
  cron: '0 * * * *',
  timeout: 600_000,
  handler: async (ctx) => {
    const { app } = runsAsApp(ctx, 'research-check')
    const r = await app.research.checkDue()
    if (r.checked || r.errors.length) console.log(`[research-check] checked ${r.checked}${r.errors.length ? `, ${r.errors.join('; ')}` : ''}`)
  },
})
