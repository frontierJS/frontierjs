// src/notifications/MonitorCertExpiring.notification.ts

import { defineNotification, inApp, mail } from '@frontierjs/notifications'
import { declaredTransports, appUrl, marked, monitorPath } from './_shared.ts'

export interface MonitorCertExpiringPayload {
  monitorId:   string
  monitorName: string
  /** The App the monitor is about, or null for a URL that is no App's. */
  appId:       string | null
  /** Whole days left; zero or less is a certificate that has already expired. */
  daysLeft:    number
  expiresAt:   string
}

const when = (p: MonitorCertExpiringPayload) =>
  p.daysLeft <= 0 ? 'has expired' : `expires in ${p.daysLeft} day${p.daysLeft === 1 ? '' : 's'}`

export default defineNotification<MonitorCertExpiringPayload>({
  via: declaredTransports,

  // The expiry is in the key: a renewed certificate is a new warning, and a
  // retried send of this one is not a second row.
  key: (p) => `cert:${p.monitorId}:${p.expiresAt}:${Math.max(0, p.daysLeft)}`,

  inApp: (p) => {
    const path = monitorPath(p)
    const n = inApp()
      .title('Certificate expiring')
      .body(`${p.monitorName}: the certificate ${when(p)}`)
      .context('Monitor', p.monitorId)
      .data({ monitorName: p.monitorName, daysLeft: p.daysLeft, expiresAt: p.expiresAt })
    return path ? n.action('View app', path) : n
  },

  email: (p) => {
    const path = monitorPath(p)
    const m = mail()
      .subject(marked(p.daysLeft <= 0 ? 'error' : 'warning', `Certificate ${p.daysLeft <= 0 ? 'expired' : 'expiring'} — ${p.monitorName}`))
      .line(`The TLS certificate ${p.monitorName} presents ${when(p)} (${p.expiresAt}).`)
      .line('Renew it before visitors see a browser warning.')
    return path ? m.action('View app', appUrl(path)) : m
  },
})
