// src/notifications/ReminderDue.notification.ts -- a reminder the member set on an action item or a free note has fallen due.
//
// Raised by `domain/clerk/reminders.ts`. Quiet hours do not apply: the member chose the time.

import { defineNotification, inApp, push } from '@frontierjs/notifications'
import { appUrl } from './AutopilotReport.notification.ts'

export interface ReminderDuePayload {
  reminderId: number
  note:       string
  link:       string
  phone:      boolean
}

export default defineNotification<ReminderDuePayload>({
  via: (p) => p.phone ? ['inApp', 'push'] : ['inApp'],
  key: (p) => `reminder:${p.reminderId}`,

  inApp: (p) => inApp()
    .title('Reminder')
    .body(p.note)
    .action('Open', p.link)
    .data({ ...p }),

  push: (p) => push()
    .title('Reminder')
    .body(p.note)
    .tags('alarm_clock')
    .url(appUrl(p.link))
    .build(),
})
