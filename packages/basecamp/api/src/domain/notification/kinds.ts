// src/domain/notification/kinds.ts
// What a person can be told about, what it means, and what happens when they
// have never said.
//
// ─── Why there is a table here at all ─────────────────────────────────────
//
// `NotificationPreference` holds a row only where somebody has CHOSEN. That is
// deliberate — the alternative, writing seven rows for every account at signup,
// makes the meaning of a missing row ambiguous the first time a kind is added.
// The cost is that *no row* has to resolve to something, and the something is
// here: a default per kind, which is what the delivery path reads when it finds
// no row.
//
// The kinds are a COPY of the `NotificationKind` enum in db/schema.lite, which
// is where the column gets its CHECK. A copy on purpose, for `hub.service.ts`'s
// reason: a caller sending an unknown kind must get a sentence naming what is
// allowed, not a SQLite constraint message from three layers down. What keeps
// the two in step is `db/test/schema.test.ts`, which imports this and asserts
// the two lists match in both directions.

export interface NotificationKindDef {
  /** The enum value — the column's own word. */
  kind:        string
  label:       string
  description: string
  /** What a person who has never opened the screen gets. */
  email:       boolean
  inApp:       boolean
  /** Published once to the workspace's critical topic (`Workspace.pushTopic`),
   *  so every phone subscribed to it rings. Not a preference: a person opts
   *  out in the ntfy app by unsubscribing (`FJS-D1586`). */
  push:        boolean
}

/**
 * The defaults, and each one is a judgement rather than a shrug.
 *
 * The rule they follow: **in-app is cheap and email is an interruption**, so a
 * kind is emailed only where not knowing costs something — a failure, or
 * somebody joining who can now see the fleet. A success is in-app only.
 *
 * **A ping is an interruption louder than email**, so `push` is the failures
 * only (`FJS-D1587`): something is down NOW and a morning email is too late.
 * Once-a-day states (`HubPostureFailed`, `ReplicaFound`) and every recovery
 * stay off it.
 */
export const NOTIFICATION_KINDS: NotificationKindDef[] = [
  { kind: 'DeploySuccess', label: 'Deploy succeeded',
    description: 'A deployment reached its last step.',
    email: false, inApp: true, push: false },

  { kind: 'DeployFailed',  label: 'Deploy failed',
    description: 'A deployment stopped at a step that failed.',
    email: true,  inApp: true, push: true },

  { kind: 'ServerUnreachable', label: 'Server unreachable',
    description: 'A machine stopped checking in. Its apps may still be running — nobody here can tell.',
    email: true,  inApp: true, push: true },

  { kind: 'MonitorDown', label: 'Monitor down',
    description: 'A URL Basecamp probes stopped answering, past its retries.',
    email: true,  inApp: true, push: true },

  // Emailed although it is good news: `MonitorDown` was emailed, and without
  // its close the inbox says the monitor is still down.
  { kind: 'MonitorUp',   label: 'Monitor recovered',
    description: 'A monitor that was down is answering again.',
    email: true,  inApp: true, push: false },

  { kind: 'PostureFailed', label: 'Server posture failing',
    description: 'A security control on a machine stopped holding — password SSH, an unexpected listener, updates pending.',
    email: true,  inApp: true, push: true },

  { kind: 'HubPostureFailed', label: 'Installation needs attention',
    description: 'Once a day while a check on the box Basecamp runs on is failing — no backup, an unattested key, a localhost URL, no mailer. Sent to system admins.',
    email: true,  inApp: true, push: false },

  { kind: 'DependencyVulnerable', label: 'Dependency vulnerable',
    description: 'An installed version of a package gained a published advisory.',
    email: true,  inApp: true, push: false },

  { kind: 'AlertFiring',   label: 'Alert firing',
    description: 'An alert rule crossed its threshold.',
    email: true,  inApp: true, push: true },

  { kind: 'AlertResolved', label: 'Alert resolved',
    description: 'A firing alert came back inside its threshold.',
    email: false, inApp: true, push: false },

  { kind: 'MemberJoined',  label: 'Member joined',
    description: 'Somebody accepted an invitation to a workspace you are in.',
    email: true,  inApp: false, push: false },

  { kind: 'JobFailed',     label: 'Job failed',
    description: 'A scheduled or triggered job ended in failure.',
    email: true,  inApp: true, push: true },

  { kind: 'MonitorCertExpiring', label: 'Certificate expiring',
    description: 'A monitored site\'s TLS certificate is 14, 7 and then 3 days from expiring, or has expired. Once per threshold.',
    email: true,  inApp: true, push: false },

  { kind: 'AppBackupFailed', label: 'App backup failed',
    description: 'A scheduled backup or restore drill of an app failed, so the app\'s last good copy is getting older.',
    email: true,  inApp: true, push: false },

  // A crash is NOW and the restart hides it from every monitor, so it rings.
  { kind: 'AppCrashed',  label: 'App crashed',
    description: 'An app died of an uncaught error. It restarts on its own; the error is why it died.',
    email: true,  inApp: true, push: true },

  { kind: 'ReplicaFound',  label: 'Replica found',
    description: 'After Basecamp was restored, an app\'s replica was found in its bucket and can be restored.',
    email: true,  inApp: true, push: false },

  // One person's own note, so it never rings the workspace's shared topic
  // (`FJS-D2501`): push there would ring every phone subscribed to it.
  { kind: 'Reminder',  label: 'Reminder',
    description: 'A note you left yourself, sent at the time you chose.',
    email: true,  inApp: true, push: false },

  // Spend is NOT in it. `cloudSpend` is a declared adapter with nothing behind
  // it (docs/providers.md), and a digest reporting a figure it cannot source is
  // a number somebody would act on. The description says what is counted.
  { kind: 'WeeklyDigest',  label: 'Weekly digest',
    description: 'A summary of the week — deploys, alerts and job failures.',
    email: true,  inApp: false, push: false },
]

/** The enum's words, for validating what a caller sent. */
export const NOTIFICATION_KIND_NAMES = NOTIFICATION_KINDS.map(k => k.kind)

const BY_KIND = new Map(NOTIFICATION_KINDS.map(k => [k.kind, k]))

export function notificationKind(kind: string): NotificationKindDef | undefined {
  return BY_KIND.get(kind)
}
