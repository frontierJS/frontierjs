// src/notifications/MonitorUp.notification.ts

import { defineNotification, inApp, mail } from '@frontierjs/notifications'
import { declaredTransports, appUrl, monitorPath } from './_shared.ts'

export interface MonitorUpPayload {
  monitorId:   string
  monitorName: string
  /** The App the monitor is about, or null for a URL that is no App's. */
  appId:       string | null
  message:     string
}

export default defineNotification<MonitorUpPayload>({
  via: declaredTransports,

  inApp: (p) => {
    const path = monitorPath(p)
    const n = inApp()
      .title('Monitor recovered')
      .body(`${p.monitorName}: ${p.message}`)
      .context('Monitor', p.monitorId)
      .data({ monitorName: p.monitorName, message: p.message })
    return path ? n.action('View app', path) : n
  },

  email: (p) => {
    const path = monitorPath(p)
    const m = mail()
      .subject(`Recovered — ${p.monitorName}`)
      .line(`${p.monitorName} is answering again.`)
      .line(p.message)
    return path ? m.action('View app', appUrl(path)) : m
  },
})
