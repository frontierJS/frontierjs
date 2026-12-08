// src/jobs/reminder-sweep.job.ts — sends each reminder whose time has come.
//
// The time lives only on the `Reminder` row (`FJS-D2500`), so this reads the
// due rows on every fire and is correct on its first one after a restart. A row
// is stamped `firedAt` only AFTER `notifyPeople` returns: a crash between the
// two sends it twice, never zero times.

import { defineJob }      from '@frontierjs/caravan'
import { runsAsApp }      from '../domain/job/job-context.ts'
import { otherRunIsLive } from '../domain/job/singleton.ts'
import { notifyPeople }   from '../domain/notification/notify.ts'
import type { App }       from '@frontierjs/junction'

export interface ReminderSweepResult {
  sent:   string[]
  /** Due and still unstamped: tried again next minute. */
  unsent: string[]
}

export async function sweepReminders(app: App, opts: { at?: number } = {}): Promise<ReminderSweepResult> {
  // Every workspace in one pass: the row tenancy scopes to one and a cron has none.
  const db  = (app.db as any).asSystem()
  const now = new Date(opts.at ?? Date.now()).toISOString()
  const due = await db.reminder.findMany({
    where:   { at: { lte: now }, firedAt: null, cancelledAt: null },
    orderBy: { at: 'asc' },
  })

  const result: ReminderSweepResult = { sent: [], unsent: [] }
  for (const r of due) {
    // One row that throws must not hold back everybody else's reminder; it
    // stays unstamped and the next minute tries it again.
    try {
      // A send that threw is retried next minute. A person who turned both
      // transports off, or is suspended, is stamped: retrying would hand them
      // a weeks-old reminder the moment they turned one back on.
      const failed: string[] = []
      await notifyPeople(app, 'Reminder', [r.userId], {
        reminderId: r.id, note: r.note, subjectType: r.subjectType, subjectId: r.subjectId,
      }, r.workspaceId, { failed })
      if (failed.length) { result.unsent.push(r.id); continue }
      await db.reminder.update({ where: { id: r.id }, data: { firedAt: new Date().toISOString() } })
      result.sent.push(r.id)
    } catch (err) {
      result.unsent.push(r.id)
      console.error(`[reminder-sweep] reminder ${r.id} not sent: ${(err as Error)?.message ?? err}`)
    }
  }
  return result
}

export default defineJob({
  handler: async (ctx) => {
    const { app } = runsAsApp(ctx, 'reminder-sweep')
    if (otherRunIsLive(ctx, 'reminder-sweep')) return
    await sweepReminders(app)
  },
  cron: '* * * * *',
  timeout: 4 * 60_000,
})
