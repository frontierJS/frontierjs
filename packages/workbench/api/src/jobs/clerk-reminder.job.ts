// api/src/jobs/clerk-reminder.job.ts
//
// Raises the reminders that are due (`domain/clerk/reminders.ts`). Every minute,
// and a due row waits in the database across a restart.

import { defineJob } from '@frontierjs/caravan'
import { runsAsApp } from '../domain/job/job-context.ts'
import { raiseReminders } from '../domain/clerk/reminders.ts'

export default defineJob({
  name: 'clerk-reminder',
  cron: '* * * * *',
  timeout: 300_000,
  handler: async (ctx) => {
    const { app } = runsAsApp(ctx, 'clerk-reminder')
    const r = await raiseReminders(app)
    if (r.raised || r.cleared || r.failed) console.log(`[clerk-reminder] raised ${r.raised}, cleared ${r.cleared}, failed ${r.failed}`)
  },
})
