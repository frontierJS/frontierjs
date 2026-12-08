// src/notifications/Reminder.notification.ts

import { defineNotification, inApp, mail } from '@frontierjs/notifications'
import { declaredTransports, appUrl } from './_shared.ts'

export interface ReminderPayload {
  reminderId:   string
  note:         string
  subjectType?: string | null
  subjectId?:   string | null
}

/** Where a subject is opened. A type with no screen of its own answers null,
 *  and the reminder is sent without a link rather than with a dead one. */
const SUBJECT_PATH: Record<string, (id: string) => string> = {
  Deployment: id => `/deployments/${id}/`,
  Server:     id => `/servers/${id}/`,
  App:        id => `/apps/${id}/`,
  Monitor:    id => `/monitors/${id}/`,
  Alert:      () => '/alerts/',
}

export function subjectPath(p: ReminderPayload): string | null {
  if (!p.subjectType || !p.subjectId) return null
  return SUBJECT_PATH[p.subjectType]?.(p.subjectId) ?? null
}

export default defineNotification<ReminderPayload>({
  via: declaredTransports,

  inApp: (p) => {
    const path = subjectPath(p)
    const n = inApp().title('Reminder').body(p.note)
    if (path) n.action('Open', path)
    if (p.subjectType && p.subjectId) n.context(p.subjectType, p.subjectId)
    return n.data({ note: p.note, reminderId: p.reminderId })
  },

  email: (p) => {
    const path = subjectPath(p)
    const m = mail().subject(p.note).line('You asked to be reminded:').line(p.note)
    return path ? m.action('Open', appUrl(path)) : m
  },
})
