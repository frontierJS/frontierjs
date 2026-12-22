// src/notifications/_shared.ts — what every notification here has in common.
//
// The loader globs `*.notification.ts` and stamps each file's name as the
// persisted type, so this is skipped by its extension. The underscore is for a
// reader: it says the file is not one of the seven.
//
// ─── Why every one of them implements BOTH transports ────────────────────
//
// A person may turn email ON for a kind whose default is in-app only —
// `kinds.ts` holds defaults, not a ceiling — and `notify()` throws
// `NotificationTransportNotImplementedError` for a requested transport with no
// formatter, BEFORE delivering anything. So a missing email formatter does not
// mean *no email*, it means that person gets neither. Both, always.

import type { Recipient } from '@frontierjs/notifications'

/** Every definition's `via`. The answer was resolved per person by
 *  `domain/notification/notify.ts` against `NotificationPreference` and stamped on the
 *  recipient — a `via` cannot read a row, and a preference is per PERSON, so
 *  two recipients of one send legitimately differ. */
export const declaredTransports = (_: unknown, r: Recipient): string[] =>
  (r.transports as string[] | undefined) ?? ['inApp']

/** The console's own base URL, for a link in an email. An in-app action is a
 *  path because the reader is already in the app; an email is read somewhere
 *  else and a bare path is a dead link. */
export function appUrl(path: string): string {
  return `${appBase().replace(/\/+$/, '')}${path}`
}

/** What a monitor's notice opens: the page of the App it is about. A monitor has
 *  no screen of its own, so one about no App answers null and its notice is sent
 *  without a link rather than with a dead one. The page's Uptime card draws one
 *  monitor per App, the managed one first, so a second monitor's notice opens
 *  the right App and not its own reading. */
export const monitorPath = (p: { appId: string | null }): string | null =>
  p.appId ? `/apps/${p.appId}/` : null

/** Which Basecamp an email is about. A hub has no name (`FJS-D1591`) and two
 *  hubs may send from one address, so the From line cannot say it. */
export function appHost(): string {
  try { return new URL(appBase()).host } catch { return appBase() }
}

const appBase = (): string => process.env.FRONTIER_APP_URL ?? 'http://localhost:8020'

/** How bad a failure is — the same two levels the push tags carry
 *  (`rotating_light` for down now, `warning` for the rest). */
export type Severity = 'error' | 'warning'

const MARK: Record<Severity, string> = { error: '🚨', warning: '⚠️' }

/** A failure's email subject, led by its severity. The renderer copies the
 *  subject into the body's heading, so the mark lands in both, and an inbox
 *  of these sorts at a glance. A success or recovery carries no mark. */
export const marked = (severity: Severity, subject: string): string =>
  `${MARK[severity]} ${subject}`
