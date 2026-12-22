// src/notifications/MonitorDown.notification.ts

import { defineNotification, inApp, mail, push } from '@frontierjs/notifications'
import { declaredTransports, appUrl, marked, monitorPath } from './_shared.ts'

export interface MonitorDownPayload {
  monitorId:   string
  monitorName: string
  /** The App the monitor is about, or null for a URL that is no App's. */
  appId:       string | null
  /** What the last probe saw (`Request failed with status code 502`). */
  message:     string
  /** The monitor was already down and this is the reminder, not the outage. */
  resend:      boolean
}

export default defineNotification<MonitorDownPayload>({
  via: declaredTransports,

  inApp: (p) => {
    const path = monitorPath(p)
    const n = inApp()
      .title(p.resend ? 'Monitor still down' : 'Monitor down')
      .body(`${p.monitorName}: ${p.message}`)
      .context('Monitor', p.monitorId)
      .data({ monitorName: p.monitorName, message: p.message, resend: p.resend })
    return path ? n.action('View app', path) : n
  },

  // The outage rings through do-not-disturb; the reminder does not (`FJS-D1588`).
  push: (p) => {
    const path = monitorPath(p)
    const n = push()
      .title(p.resend ? 'Monitor still down' : 'Monitor down')
      .body(`${p.monitorName}: ${p.message}`)
      .priority(p.resend ? 4 : 5)
      .tags(p.resend ? 'warning' : 'rotating_light')
    if (path) n.url(appUrl(path))
    return n.build()
  },

  email: (p) => {
    const path = monitorPath(p)
    const m = mail()
      .subject(marked(p.resend ? 'warning' : 'error', `${p.resend ? 'Still down' : 'Down'} — ${p.monitorName}`))
      .line(`${p.monitorName} is not answering.`)
      .line(p.message)
    return path ? m.action('View app', appUrl(path)) : m
  },
})
