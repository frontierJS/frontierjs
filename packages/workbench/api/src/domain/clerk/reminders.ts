// api/src/domain/clerk/reminders.ts -- raises the reminders that are due, on the
// bell and the phone. Quiet hours do not hold one: the member chose the time.
// The clerk-reminder job runs it every minute.

import type { App } from '@frontierjs/junction'
import { phoneOf } from '../chat/notice.ts'
import reminderDue from '../../notifications/ReminderDue.notification.ts'

export async function raiseReminders (app: App, now = new Date()): Promise<{ raised: number, cleared: number, failed: number }> {
  const sys = (app.db as any).asSystem()
  let raised = 0, cleared = 0, failed = 0

  const due: any[] = await sys.reminder.findMany({ where: { status: 'pending', remindAt: { lte: now.toISOString() } }, orderBy: { remindAt: 'asc' } })
  for (const row of due) {
    // A row whose notice fails stays pending for the next pass and does not stop the others. The bell row
    // is keyed reminder:<id>, so the retry rings the phone again without writing a second one.
    try {
      const item = row.actionItemId ? await sys.actionItem.findUnique({ where: { id: row.actionItemId }, select: { status: true } }) : null
      // "Looks done" leaves the item open, so it still rings.
      const quiet = !!row.actionItemId && item?.status !== 'open'
      if (!quiet) {
        const { phone, recipient } = await phoneOf(app, sys, row.memberId)
        await (app as any).notify(recipient, reminderDue({ reminderId: row.id, note: row.note, link: '/clerk/recap/', phone }))
      }
      // Conditional, so a cancel that landed meanwhile stands.
      const settled = await sys.reminder.updateMany({ where: { id: row.id, status: 'pending' }, data: { status: quiet ? 'cleared' : 'raised' } })
      if (settled?.count === 1) quiet ? cleared++ : raised++
    } catch (err) {
      failed++
      app.logger?.warn?.(`reminder ${row.id} not raised: ${(err as Error)?.message ?? err}`)
    }
  }
  return { raised, cleared, failed }
}
