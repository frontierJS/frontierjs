// api/test/notify.test.ts
//
// FJS-967: seven kinds were declared, a screen honoured them, and nothing had
// ever sent one — so a person could switch off an email they were never going
// to get, which reads as evidence the delivery exists.
//
// Three claims, and they fail in three different ways.
//
//   **The three lists are one list.** `NotificationKind` (the column's CHECK),
//   `kinds.ts` (what the screen renders) and `api/src/notifications/*` (what can
//   actually be sent) are three spellings of one vocabulary, and any two of them
//   agreeing proves nothing about the third. A kind with no file is a preference
//   nothing honours; a file with no kind is a notification nobody can switch off.
//
//   **The preference decides.** Every acceptance below is PAIRED with the
//   identical send to somebody who turned it off, because a sender that
//   delivered to nobody satisfies any test that only asks about the refusal.
//
//   **Email is a capability, not a preference.** An app with no mailer must
//   still deliver the in-app copy — `notify()` throws on an undeliverable
//   transport BEFORE delivering any of them, so getting this wrong costs the
//   person both.

import { test, expect, describe, afterAll } from 'bun:test'
import { join }             from 'node:path'
import { readdirSync }      from 'node:fs'
import { createTestEnv }    from '@frontierjs/litestone/testing'
import { GatePlugin }       from '@frontierjs/litestone'
import { notifications } from '@frontierjs/notifications'

import { basecampGateLevel }   from '../src/core/gate.ts'
import { NOTIFICATION_KINDS }  from '../src/domain/notification/kinds.ts'
import { transportsFor, notifyPeople, workspaceMembers } from '../src/domain/notification/notify.ts'
import { deliverToChannel, stampDelivery } from '../src/domain/notification/delivery.ts'
import { noticeMonitor }       from '../src/domain/notification/owed.ts'
import { sweepReminders }      from '../src/jobs/reminder-sweep.job.ts'
import type { App }            from '@frontierjs/junction'

const SCHEMA     = join(import.meta.dir, '..', '..', 'db', 'schema.lite')
const MIGRATIONS = join(import.meta.dir, '..', '..', 'db', 'migrations')
const NOTIF_DIR  = join(import.meta.dir, '..', 'src', 'notifications')
const ENC_KEY    = '0'.repeat(64)

// ─── the three lists ─────────────────────────────────────────────────────

describe('the kinds, the screen and the files are one vocabulary', () => {
  const fromFiles = readdirSync(NOTIF_DIR)
    .filter(f => f.endsWith('.notification.ts'))
    .map(f => f.replace('.notification.ts', ''))
    .sort()

  const fromTable = NOTIFICATION_KINDS.map(k => k.kind).sort()

  test('every kind the screen offers has a notification that can send it', () => {
    // The defect this file exists for, as one assertion. A kind here with no
    // file is a row in `NotificationPreference` that nothing ever reads.
    expect(fromFiles).toEqual(fromTable)
  })

  test('…and the schema enum is the same list again', async () => {
    // The third leg. `kinds.ts` is a deliberate COPY of the enum so a bad kind
    // gets a sentence rather than a SQLite constraint message; a copy is only
    // safe while something holds it to the original. `db/test/schema.test.ts`
    // holds enum ↔ kinds.ts, this holds kinds.ts ↔ the files, and the two
    // together close the triangle.
    // `parseFile` answers `{ valid, schema }` and is synchronous — `.schema` is
    // the half with the models on it.
    const { parseFile } = await import('@frontierjs/litestone')
    const { schema } = parseFile(SCHEMA) as any
    const values = (schema.enums.find((e: any) => e.name === 'NotificationKind')?.values ?? [])
      .map((v: any) => v.name ?? v).sort()
    expect(fromFiles).toEqual(values)
  })

  test('no definition states a type — the file name is the only one', async () => {
    // `type` on an unstamped factory THROWS by design: reading it before the
    // loader has run is asking for a value that does not exist yet, and
    // answering `undefined` would write rows nothing can read back. So the
    // throw IS the assertion — a definition that stated a type would answer
    // instead, and that second spelling is what `notifications.type` and
    // `NotificationPreference.kind` cannot afford between them.
    // Imported FRESH. A module is cached per process and the loader stamps the
    // definitions it walks, so once anything in this suite has built an app —
    // which several files do — the cached module answers its type and this
    // assertion inverts. It passed for as long as it did because no test file
    // sorting before this one booted one; adding a file that does is what
    // showed it. The query string is what defeats the module cache, and reading
    // the source unstamped is what the claim was always about.
    for (const name of fromFiles) {
      const mod = await import(`${join(NOTIF_DIR, `${name}.notification.ts`)}?unstamped`)
      expect(() => (mod.default as any).type).toThrow(/has no type/)
    }
  })
})

// ─── the preference ──────────────────────────────────────────────────────

const noopLog = () => {
  const l = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => l }
  return l
}

const envs: { close(): void }[] = []
afterAll(() => { for (const e of envs.splice(0)) e.close() })

/** A real client and the real plugin. The plugin is what registers the
 *  definitions, and a stand-in registry would agree with a directory that had
 *  been renamed out from under it. */
async function makeApp(opts: { mail?: boolean } = {}) {
  const env = await createTestEnv({
    schema: SCHEMA, migrations: MIGRATIONS, encryptionKey: ENC_KEY,
    plugins: [new GatePlugin({ getLevel: basecampGateLevel })],
  })
  envs.push(env)

  const sent: { to: string; subject: string; text: string }[] = []
  const app: any = {
    db: env.db, logger: noopLog(), root: join(NOTIF_DIR, '..'),
    // The mailer is real enough to be graded: what matters is whether the email
    // transport was ATTEMPTED, which a recorder answers and a missing property
    // cannot.
    ...(opts.mail ? { mail: { send: async (m: any) => { sent.push({ to: m.to, subject: m.subject, text: m.text ?? m.html ?? '' }); return { id: '1', message: 'ok' } } } } : {}),
    channel: () => undefined,
    own(name: string, value: unknown) { (this as any)[name] = value },
  }

  const plugin = notifications({
    db: env.db,
    transports: opts.mail ? { email: { mailer: 'default' } } : {},
  }) as any
  plugin.register(app)
  await plugin.boot?.(app)

  return { app: app as App, db: env.db.asSystem() as any, sent }
}

/** A workspace with one accepted member. */
async function member(db: any, tag: string) {
  const stamp = `${tag}-${Math.random().toString(36).slice(2, 8)}`
  const acct  = await db.account.create({ data: { displayName: 'Acme', slug: `acme-${stamp}` } })
  const user  = await db.user.create({
    data: { email: `${stamp}@x.co`, name: 'Pat', accountId: acct.id, status: 'active' },
  })
  const ws = await db.workspace.create({
    data: { name: 'Ops', slug: `ops-${stamp}`, accountId: acct.id },
  })
  await db.workspaceMember.create({
    data: { workspaceId: ws.id, userId: user.id, role: 'owner',
            acceptedAt: new Date().toISOString() },
  })
  return { ws, user }
}

const PAYLOAD = {
  deploymentId: 'd1', appName: 'api', environment: 'production', release: 'v2',
}

describe('a preference decides, and no row means the default', () => {

  test('nobody has said anything, so the kind default applies', async () => {
    // The half a first draft gets backwards. `NotificationPreference` holds a
    // row only where somebody has CHOSEN, so *no row* has to resolve to the
    // kind's own default — resolving it to silence means this app delivers
    // nothing to anybody until they open a screen they have no reason to open.
    const { app, db } = await makeApp()
    const { user } = await member(db, 'default')

    expect(await transportsFor(app, user.id, 'DeploySuccess')).toEqual(['inApp'])
  })

  test('switching a kind off means nothing is sent — paired with leaving it on', async () => {
    const { app, db } = await makeApp()
    const off = await member(db, 'off')
    const on  = await member(db, 'on')

    await db.notificationPreference.create({
      data: { userId: off.user.id, kind: 'DeploySuccess', inApp: false, email: false },
    })

    expect(await notifyPeople(app, 'DeploySuccess', [off.user.id], PAYLOAD)).toBe(0)
    expect(await notifyPeople(app, 'DeploySuccess', [on.user.id],  PAYLOAD)).toBe(1)

    expect(await db.notification.count({ where: { userId: off.user.id } })).toBe(0)
    expect(await db.notification.count({ where: { userId: on.user.id } })).toBe(1)
  })

  test('the row that lands carries the FILE NAME as its type', async () => {
    // The string the browser reads to pick a renderer, and the same string
    // `NotificationPreference.kind` holds. If these two ever part, a preference
    // stops governing the thing it names and nothing errors.
    const { app, db } = await makeApp()
    const { user } = await member(db, 'type')

    await notifyPeople(app, 'DeployFailed', [user.id], { ...PAYLOAD, reason: 'boom' })
    const row = await db.notification.findFirst({ where: { userId: user.id } })
    expect(row.type).toBe('DeployFailed')
    expect(row.subjectType).toBe('Deployment')
    expect(row.readAt).toBe(null)
  })

  test('one person named twice is told once', async () => {
    // Callers assemble their recipient lists from different queries — two
    // memberships, a subject somebody both owns and watches — so the de-dupe is
    // here rather than at each call site.
    const { app, db } = await makeApp()
    const { user } = await member(db, 'dupe')

    expect(await notifyPeople(app, 'DeploySuccess', [user.id, user.id, user.id], PAYLOAD)).toBe(1)
    expect(await db.notification.count({ where: { userId: user.id } })).toBe(1)
  })

  test('a suspended account is not paged — paired with the active one beside it', async () => {
    const { app, db } = await makeApp()
    const gone   = await member(db, 'susp')
    const active = await member(db, 'live')
    await db.user.update({ where: { id: gone.user.id }, data: { status: 'suspended' } })

    expect(await notifyPeople(app, 'DeploySuccess', [gone.user.id],   PAYLOAD)).toBe(0)
    expect(await notifyPeople(app, 'DeploySuccess', [active.user.id], PAYLOAD)).toBe(1)
  })

  test('a kind with no notification file is reported, not thrown', async () => {
    // The one failure this shape adds. A throw here would take out every
    // recipient after it in the same pass, for a fault that is a missing FILE.
    const { app, db } = await makeApp()
    const { user } = await member(db, 'ghost')
    expect(await notifyPeople(app, 'no_such_kind', [user.id], PAYLOAD)).toBe(0)
  })
})

describe('email is a capability, not a preference', () => {

  test('with no mailer the email half is DROPPED and the in-app copy survives', async () => {
    // A Basecamp with no mail provider is a supported configuration. `notify()`
    // validates every requested transport and throws before delivering any of
    // them, so a person who asked for email on an app that cannot mail would
    // otherwise get neither.
    const { app, db } = await makeApp({ mail: false })
    const { user } = await member(db, 'nomail')
    await db.notificationPreference.create({
      data: { userId: user.id, kind: 'DeployFailed', inApp: true, email: true },
    })

    expect(await transportsFor(app, user.id, 'DeployFailed')).toEqual(['inApp'])
    expect(await notifyPeople(app, 'DeployFailed', [user.id], { ...PAYLOAD, reason: 'boom' })).toBe(1)
    expect(await db.notification.count({ where: { userId: user.id } })).toBe(1)
  })

  test('…and with one, the same person gets both', async () => {
    // The pair. Without it, a drop that removed email unconditionally would
    // look exactly like a drop that reads the capability.
    const { app, db, sent } = await makeApp({ mail: true })
    const { user } = await member(db, 'mail')
    await db.notificationPreference.create({
      data: { userId: user.id, kind: 'DeployFailed', inApp: true, email: true },
    })

    expect(await transportsFor(app, user.id, 'DeployFailed')).toEqual(['inApp', 'email'])
    await notifyPeople(app, 'DeployFailed', [user.id], { ...PAYLOAD, reason: 'boom' })

    expect(await db.notification.count({ where: { userId: user.id } })).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.to).toBe(user.email)
    expect(sent[0]!.subject).toContain('api')
  })

  test('a hub posture email names the Basecamp it is about (FJS-4587)', async () => {
    // Two hubs can mail from one sender address, so the From line does not
    // say which box failed; the subject and the opening line have to.
    const { app, db, sent } = await makeApp({ mail: true })
    const { user } = await member(db, 'hubmail')
    await db.notificationPreference.create({
      data: { userId: user.id, kind: 'HubPostureFailed', inApp: true, email: true },
    })
    const prior = process.env.FRONTIER_APP_URL
    process.env.FRONTIER_APP_URL = 'https://camp.myknight.cloud/'
    try {
      await notifyPeople(app, 'HubPostureFailed', [user.id], { failed: ['hub.backup-recent: no backup'] })
    } finally {
      if (prior === undefined) delete process.env.FRONTIER_APP_URL
      else process.env.FRONTIER_APP_URL = prior
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]!.subject).toContain('camp.myknight.cloud')
    expect(sent[0]!.text).toContain('camp.myknight.cloud runs on is failing')
  })

  test('every kind can be delivered on BOTH transports', async () => {
    // `kinds.ts` holds DEFAULTS, not a ceiling: a person may turn email on for a
    // kind whose default is in-app only. `notify()` throws
    // NotificationTransportNotImplementedError for a transport with no
    // formatter, so a missing email formatter does not mean *no email* — it
    // means that person gets neither.
    const { app, db, sent } = await makeApp({ mail: true })

    for (const { kind } of NOTIFICATION_KINDS) {
      const { user } = await member(db, `all-${kind}`)
      await db.notificationPreference.create({
        data: { userId: user.id, kind, inApp: true, email: true },
      })
      const n = await notifyPeople(app, kind, [user.id], BOTH_PAYLOAD)
      expect({ kind, delivered: n }).toEqual({ kind, delivered: 1 })
    }
    expect(sent).toHaveLength(NOTIFICATION_KINDS.length)
  })
})

/** A payload wide enough for every formatter. Every field any of them
 *  reads, so this test is about the TRANSPORTS rather than about the shapes. */
const BOTH_PAYLOAD = {
  deploymentId: 'd1', appName: 'api', environment: 'production', release: 'v2', reason: 'boom',
  runId: 'r1', jobId: 'j1', jobName: 'nightly',
  eventId: 'e1', ruleName: 'Memory high', severity: 'warning', message: 'over',
  workspaceId: 'w1', workspaceName: 'Ops', personEmail: 'new@x.co', role: 'developer',
  from: '2026-09-01', to: '2026-09-08',
  deploysOk: 3, deploysFailed: 1, alertsFired: 2, jobsFailed: 0,
  failed: ['ssh.password-off: PasswordAuthentication is yes'],
  found: [{ name: 'lodash', version: '4.17.15', advisories: ['GHSA-p6mc-m468-83gw'] }],
  apps: [{ id: 'a1', name: 'api', syncedAt: '2026-10-27T02:00:00.000Z' }],
}

describe('who a workspace tells', () => {
  test('an invitation nobody accepted is not a member', async () => {
    // `acceptedAt` is required by the read. A pending invitation that reached
    // the roster would be telling a stranger about a fleet.
    const { app, db } = await makeApp()
    const { ws, user } = await member(db, 'roster')
    const acct = await db.account.create({
      data: { displayName: 'B', slug: `b-${Math.random().toString(36).slice(2, 8)}` },
    })
    const pending = await db.user.create({
      data: { email: `pending-${Math.random().toString(36).slice(2, 8)}@x.co`,
              accountId: acct.id, status: 'active' },
    })
    await db.workspaceMember.create({
      data: { workspaceId: ws.id, userId: pending.id, role: 'viewer' },   // no acceptedAt
    })

    expect(await workspaceMembers(app, ws.id)).toEqual([user.id])
  })
})

describe('an email channel delivers through the app mailer (FJS-3857)', () => {
  const msg = { title: 'T', text: 'body', severity: 'info' as const, action: 'trigger' as const }
  const channel = { kind: 'email', config: { to: ['ops@example.com'] } }

  test('with a mailer the message is sent to the channel recipients', async () => {
    const sent: any[] = []
    const res = await deliverToChannel(
      { conduit: undefined, sys: () => ({}), mail: { send: async (m) => { sent.push(m) } } }, channel, msg)
    expect(res).toEqual({ ok: true })
    expect(sent).toEqual([{ to: ['ops@example.com'], subject: 'T', text: 'body' }])
  })

  test('without one it still refuses by name, and a send that throws is an answer', async () => {
    const none = await deliverToChannel({ conduit: undefined, sys: () => ({}) }, channel, msg)
    expect(none.ok).toBe(false)
    const boom = await deliverToChannel(
      { conduit: undefined, sys: () => ({}), mail: { send: async () => { throw new Error('smtp down') } } }, channel, msg)
    expect(boom).toEqual({ ok: false, error: 'Delivery failed (mail): smtp down' })
  })

  test('a stamp that cannot be written does not throw out of the loop (FJS-3856)', async () => {
    await expect(stampDelivery(() => { throw new Error('version conflict') }, 'x')).resolves.toBeUndefined()
  })
})

describe('a reminder is sent once, at its time (FJS-D2500)', () => {
  const NOW = Date.parse('2026-12-08T03:00:00.000Z')
  const iso = (ms: number) => new Date(ms).toISOString()

  async function remind(db: any, ws: any, user: any, at: number, extra: Record<string, unknown> = {}) {
    return db.reminder.create({ data: { workspaceId: ws.id, userId: user.id, note: `n-${at}`, at: iso(at), ...extra } })
  }

  test('a due row is sent in-app and by email, then stamped; a later or cancelled one is not', async () => {
    const { app, db, sent } = await makeApp({ mail: true })
    const { ws, user } = await member(db, 'remind')
    const due       = await remind(db, ws, user, NOW - 1_000, { subjectType: 'Server', subjectId: 's1' })
    const later     = await remind(db, ws, user, NOW + 60_000)
    const cancelled = await remind(db, ws, user, NOW - 1_000, { cancelledAt: iso(NOW - 5_000) })

    const r = await sweepReminders(app, { at: NOW })
    expect(r.sent).toEqual([due.id])

    const inbox = await db.notification.findMany({ where: { userId: user.id, type: 'Reminder' } })
    expect(inbox.length).toBe(1)
    expect(inbox[0].subjectType).toBe('Server')
    expect(sent.map(m => m.subject)).toContain(due.note)

    expect((await db.reminder.findFirst({ where: { id: due.id } })).firedAt).toBeTruthy()
    expect((await db.reminder.findFirst({ where: { id: later.id } })).firedAt).toBe(null)
    expect((await db.reminder.findFirst({ where: { id: cancelled.id } })).firedAt).toBe(null)

    // Stamped, so the next minute does not send it again.
    expect((await sweepReminders(app, { at: NOW + 60_000 })).sent).toEqual([later.id])
  })

  test('one row that fails does not hold back the rest, and stays unsent', async () => {
    const { app, db } = await makeApp()
    const { ws, user } = await member(db, 'remind-fail')
    const bad  = await remind(db, ws, user, NOW - 2_000)
    const good = await remind(db, ws, user, NOW - 1_000)
    const real = (app as any).notifications.get.bind((app as any).notifications)
    let calls = 0
    ;(app as any).notifications.get = (kind: string) => {
      const f = real(kind)
      return (...args: unknown[]) => { if (calls++ === 0) throw new Error('mail relay down'); return f(...args) }
    }

    const r = await sweepReminders(app, { at: NOW })
    expect(r.unsent).toEqual([bad.id])
    expect(r.sent).toEqual([good.id])
    expect((await db.reminder.findFirst({ where: { id: bad.id } })).firedAt).toBe(null)
  })

  test('a person who turned reminders off is stamped, not retried every minute', async () => {
    const { app, db } = await makeApp({ mail: true })
    const { ws, user } = await member(db, 'remind-off')
    await db.notificationPreference.create({
      data: { userId: user.id, kind: 'Reminder', inApp: false, email: false },
    })
    const r = await remind(db, ws, user, NOW - 1_000)

    expect((await sweepReminders(app, { at: NOW })).sent).toEqual([r.id])
    expect(await db.notification.findMany({ where: { userId: user.id, type: 'Reminder' } })).toEqual([])
    expect((await db.reminder.findFirst({ where: { id: r.id } })).firedAt).toBeTruthy()
  })
})

describe('a monitor notice opens a screen that exists (FJS-4761)', () => {
  // Basecamp has no monitor screen. A monitor about an App is read on that
  // App's Uptime card, and one about nothing here has nowhere to be opened.
  const MESSAGE = { monitorId: 'm1', monitorName: 'shop', message: '502', resend: false,
                    daysLeft: 3, expiresAt: '2026-12-31T00:00:00.000Z' }
  const KINDS   = ['MonitorDown', 'MonitorUp', 'MonitorCertExpiring']

  /** Every link a kind's formatters write, as console paths. */
  async function linksOf(app: any, kind: string, payload: unknown): Promise<string[]> {
    const factory = app.notifications.get(kind)
    const text = await Promise.all(factory.transports.map(async (t: string) => {
      const m = await factory(payload).getMessageFor(t, { id: 'u1' })
      return JSON.stringify(typeof m.build === 'function' ? m.build() : m)
    }))
    return text.flatMap(t => [...t.matchAll(/"(?:url|click)":"([^"]+)"/g)].map(m => new URL(m[1]!, 'http://x').pathname))
  }

  test.each(KINDS)('%s opens the App the monitor is about', async (kind) => {
    const { app } = await makeApp({ mail: true })
    const links = await linksOf(app, kind, { ...MESSAGE, appId: 'a1' })
    expect(links.length).toBeGreaterThan(1)
    expect(new Set(links)).toEqual(new Set(['/apps/a1/']))
  })

  test.each(KINDS)('%s carries no link when the monitor is about no App', async (kind) => {
    const { app } = await makeApp({ mail: true })
    expect(await linksOf(app, kind, { ...MESSAGE, appId: null })).toEqual([])
  })

  test('the sender passes the App along', async () => {
    const { app, db } = await makeApp()
    const { ws, user } = await member(db, 'monitor-link')
    await noticeMonitor(app, db, { id: 'm1', name: 'shop', workspaceId: ws.id, appId: 'a1' }, { down: true, message: '502' })
    const row = await db.notification.findFirst({ where: { userId: user.id } })
    expect(row.subjectType).toBe('Monitor')
    expect(JSON.stringify(row)).toContain('/apps/a1/')
  })

  test('a reminder about a monitor is sent without a link', async () => {
    const { app } = await makeApp({ mail: true })
    const about = (subjectType: string) => linksOf(app, 'Reminder', { reminderId: 'r1', note: 'n', subjectType, subjectId: 's1' })
    expect(new Set(await about('Server'))).toEqual(new Set(['/servers/s1/']))
    expect(await about('Monitor')).toEqual([])
  })
})
