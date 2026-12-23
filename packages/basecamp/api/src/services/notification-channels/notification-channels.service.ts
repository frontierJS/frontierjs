// src/services/notification-channels/notification-channels.service.ts
// Notification channels — where an alert is actually delivered.
//
// Mounted at /notificationChannels. Custom methods dispatch on X-Service-Method:
//   test · rules
//
// This is the model `AlertRule.channels` was already pointing at. That column
// was `Json @default("[]")`, an array of ids for rows no model declared: a
// foreign key with no constraint and no reader, so nothing could tell a live
// channel from a typo. It is now `AlertRuleChannel`, a real join, and attaching
// is `alerts.attachChannel`.
//
// **The credential is not on this row.** A Slack webhook URL and a PagerDuty
// integration key are bearer credentials — anyone holding one can post as the
// workspace — so `create` lifts the material into a `Secret` (`@encrypted`,
// written once, never read back) and keeps the reference. What stays in
// `config` is routing: the channel override, the recipient list, the HTTP
// method. Nothing in it is sensitive, which is why the whole column comes back
// on a read while the credential never does.
//
// **`test` really sends.** It goes through `app.conduit`, a declared
// target, not `fetch()` in a service — the channel registers itself as a
// conduit target and the credential is resolved from its Secret at send time
// (core/credentials.ts). A `test` that stamped a timestamp and reported success
// would be worse than no test at all, because the stamp is then read as
// evidence. Email is the one kind that cannot be tested: it needs a mailer this
// app has not configured, and it says so rather than pretending.
//
// **HOW a channel is reached lives in `domain/notification/delivery.ts`, not here.** The alert
// evaluator is its second caller, and a per-kind table in two places is a kind
// added to one of them — tests green, never delivers.

import { createService, BadRequest, Conflict, parseWhere, $ } from '@frontierjs/junction'
import { createSystemSecret } from '../../domain/secret/system-secret.ts'
import { LEVELS } from '@frontierjs/litestone'
import { sessionScope, workspaceChannel, getPagination, WORKSPACE_QUERY } from '../../core/hooks.ts'
import { db, findScoped, getScoped, removeScoped, restoreScoped, narrowPatch, changesNothing, actor }
  from '../../core/resource.ts'
import { KINDS, deliverToChannel, mailerOf, testMessage } from '../../domain/notification/delivery.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'

/** A channel plus how many rules deliver through it. The count is what makes
 *  a channel legible — an unused channel and one carrying every page-out look
 *  identical without it. `remove` refuses on more: monitors and apps too. */
async function withRuleCount(channel: Record<string, unknown>) {
  const rule_count = await db().alertRuleChannel.count({ where: { channelId: channel.id } })
  return { ...channel, rule_count }
}

/**
 * Lift a credential out of the payload and into a Secret.
 *
 * Returns the secret's id, or null when the kind carries no credential. The
 * plaintext is never written to NotificationChannel and never returned: the
 * only path back out is conduit's resolver, at send time.
 */
async function storeCredential(
  kind:  string,
  name:  string,
  value: string,
): Promise<string> {
  const field  = KINDS[kind].secretField as string
  // The caller's own client: `@encrypted` hides `Secret.data` from a reader
  // and leaves it writable, and the tenancy default stamps the workspace.
  const secret = await createSystemSecret(db(), 'channel', name, {
    kind:      'notification',
    data:      JSON.stringify({ [field]: value }),
    createdBy: actor(),
  })
  return secret.id as string
}

export default createService({
  name:  'notificationChannels',
  scope: keyScope('notificationChannels'),
  model: 'NotificationChannel',
  paginate: { default: 20, max: 200 },
  // The whole surface. `test` sends real traffic to a third party under the
  // workspace's name, so it is not a read, and no model's gate grades it.
  methods: [
    'find', 'get', 'aggregate', 'create', 'update', 'patch', 'remove', 'restore',
    'rules',
    { method: 'test', gate: LEVELS.ADMINISTRATOR },
  ],
  // Announced by the service DEFINITION, not by an after hook: `callService`
  // is junction's one announcement point and it excludes `find`/`get` by name,
  // where an `after: { all: [...] }` hook broadcast every read to every browser
  // in the workspace (FJS-031). Declaring both is refused at construction.
  channel: workspaceChannel,
  reservedQuery: WORKSPACE_QUERY,   // ?workspace_id= is not a filter — see core/hooks.ts

  async find() {
    const { limit, offset } = getPagination()
    // The wire carries strings and the column is a boolean; comparing them
    // raw matches nothing and reports an empty list rather than an error.
    const isActive = $.query.isActive as string | boolean | undefined

    const page = await findScoped('notificationChannel', {
      where: {
        ...parseWhere($.query),
        ...(isActive !== undefined ? { isActive: isActive === true || isActive === 'true' } : {}),
      },
      orderBy: { name: 'asc' },
      limit, offset,
    })

    // The list screen leads on "is anything delivering through this", so the
    // count is paid for here rather than making the browser fan out one
    // request per row to find out.
    const data = await Promise.all(
      (page.data as Record<string, unknown>[]).map(row => withRuleCount(row))
    )
    return { ...page, data }
  },

  async get() {
    return withRuleCount(await getScoped('notificationChannel', 'Channel'))
  },

  async create() {
    const data = $.data as Record<string, unknown>
    const kind = data.kind as string
    const spec = KINDS[kind]
    // The schema's CHECK already refuses an unknown kind and autoValidate
    // refuses it before this runs. This guard is about THIS table being
    // complete: a kind declared in the enum with no spec here would accept a
    // credential it could never send.
    if (!spec) throw new BadRequest(`kind must be one of ${Object.keys(KINDS).join(', ')}`)

    // `secret` is @transient — validated by the model's own rules and lifted
    // off the payload by autoValidate, so `data` is columns only.
    const credential = $.transients.secret as string | undefined

    if (spec.secretField && kind !== 'webhook' && !credential)
      throw new BadRequest(`${spec.label} needs a credential — send it as \`secret\``)
    if (credential && !spec.secretField)
      throw new BadRequest(`${spec.label} channels carry no credential`)

    if (credential)
      data.secretId = await storeCredential(kind, data.name as string, credential)

    return withRuleCount(await db().notificationChannel.create({
      data, system: 'secretId' in data ? ['secretId'] : [],
    }))
  },

  async patch() {
    const channel = await getScoped('notificationChannel', 'Channel')
    const data    = $.data as Record<string, unknown>

    // Rotating the credential is allowed and is most of why patch exists.
    const credential = $.transients.secret as string | undefined

    // `kind` is immutable: a channel that changes what it IS keeps every
    // rule pointing at it while the credential, the payload shape and the
    // destination all change underneath. Delete and recreate says so.
    // `secretId` likewise — it moves only through the rotation below, never
    // by a client naming a Secret it happens to know the id of.
    const patch = narrowPatch(data)

    if (credential) {
      const spec = KINDS[channel.kind as string]
      if (!spec?.secretField) throw new BadRequest(`${spec?.label ?? channel.kind} channels carry no credential`)

      if (channel.secretId) {
        // Rotate in place — the rules pointing at this channel keep working,
        // and `verifiedAt` clears the way the secrets service does it.
        // `Secret` is @version, so the write carries the revision it just read.
        const held = await db().secret.findFirst({ where: { id: channel.secretId as string } })
        if (!held) throw new BadRequest('The credential this channel points at is gone — remove and recreate the channel')
        await db().secret.update({
          where: { id: held.id as string },
          data:  { data: JSON.stringify({ [spec.secretField]: credential }), verifiedAt: null, verifyError: null, version: held.version },
          system: ['verifiedAt', 'verifyError'],
        })
      } else {
        patch.secretId = await storeCredential(
          channel.kind as string, channel.name as string, credential
        )
      }
    }

    if (changesNothing(patch)) return withRuleCount(channel)
    return withRuleCount(await db().notificationChannel.update({
      where: { id: channel.id }, data: patch,
      system: 'secretId' in patch ? ['secretId'] : [],
    }))
  },

  async remove() {
    const channel = await getScoped('notificationChannel', 'Channel')

    // Refused rather than cascaded — the same call the networks service
    // makes about a populated network. The FK WOULD cascade the join rows,
    // which is right for integrity and wrong as a default: silently
    // unhooking a rule, a monitor or an app from the only place it pages
    // anyone is how an alert
    // stops reaching a human without anybody deciding it should.
    //
    // A trashed App keeps its links, so only live ones count: nobody can
    // open the page of one in the trash to detach it.
    const [rules, monitors, apps] = await Promise.all([
      db().alertRuleChannel.count({ where: { channelId: channel.id } }),
      db().monitorChannel.count({ where: { channelId: channel.id } }),
      db().appChannel.count({ where: { channelId: channel.id, app: { is: { deletedAt: null } } } }),
    ])
    const attached = [
      rules    && `${rules} alert rule(s)`,
      monitors && `${monitors} monitor(s)`,
      apps     && `${apps} app(s)`,
    ].filter(Boolean)
    if (attached.length)
      throw new Conflict(`${attached.join(', ')} still deliver here — detach them first`)

    const removed = await removeScoped('notificationChannel', 'Channel')

    // The Secret goes with it. A credential whose only reader has been
    // deleted is a live bearer token nothing is watching. Soft-delete, like
    // the channel — the audit trail keeps both.
    if (channel.secretId)
      await db().secret.remove({ where: { id: channel.secretId as string } })

    return removed
  },

  // The credential comes back with it — remove took both, and a channel
  // restored without its Secret is a row that fails every delivery.
  async restore() {
    const channel = await restoreScoped('notificationChannel', 'Channel')
    if (channel.secretId)
      await db().secret.restore({ where: { id: channel.secretId as string } })
    return channel
  },

  // ── rules ─────────────────────────────────────────────────────────
  // Which rules deliver here. Read-shaped, so it opts out of the
  // announcement the after-hook makes for every other method.
  async rules() {
    const channel = await getScoped('notificationChannel', 'Channel')
    $.dispatch = false

    const rows = await db().alertRuleChannel.findMany({
      where:   { channelId: channel.id },
      include: { rule: true },
      orderBy: { createdAt: 'asc' },
    })
    return { total: rows.length, data: rows }
  },

  // ── test ──────────────────────────────────────────────────────────
  // Deliver a test notification, for real, through app.conduit — the same
  // path an alert takes, because a test down a second path is a test of the
  // second path.
  async test() {
    const channel = await getScoped('notificationChannel', 'Channel')

    const res = await deliverToChannel(
      { conduit: $.app.conduit as never, sys: (): any => $.db.asSystem(), mail: mailerOf($.app) },
      channel,
      testMessage(channel.name as string),
    )
    // The channel is not marked tested on a failure. That is the whole point
    // of the stamp: it means something arrived.
    if (!res.ok) throw new BadRequest(res.error)

    return db().notificationChannel.update({
      where: { id: channel.id },
      data:  { lastTestAt: new Date().toISOString(), version: channel.version },
      system: ['lastTestAt'],
    })
  },

  hooks: {
    before: {
      all:    [sessionScope()],
      // Every write is admin/owner, the same bar as the secrets service: a
      // channel holds a credential that posts as the workspace, and being
      // able to add one is being able to redirect where alerts land.
      create: [stampChannel],
    },
  },
})


/** NotificationChannel has no `slug` column, so the shared deriveSlug —
 *  which derives one from `name` — would add a key autoValidate then strips.
 *  Stamping what this model actually has says so out loud. */
function stampChannel(): void {
  const data = $.data as Record<string, unknown>
  if (!data) return
  data.createdBy   = actor()
}
