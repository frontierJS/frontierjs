// src/services/app-editors/app-editors.service.ts
// App editors — who may change a static site's words, and who may also publish
// them (`FJS-D1230`).
//
// Mounted at /app-editors, an admin's surface; `?appId=<id>` lists one site's.
// Who may read or write a row is the model's policy. This service adds which
// App may have an editor at all.

import { createService, BadRequest, Forbidden, NotFound, parseWhere, $ } from '@frontierjs/junction'
import { sessionScope, workspaceChannel, getPagination, WORKSPACE_QUERY } from '../../core/hooks.ts'
import { db, findScoped, getScoped, narrowPatch, changesNothing } from '../../core/resource.ts'
import { isGit } from '../../domain/release/app-source.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'

/**
 * before/create: an editor changes the markdown of a site its build reads from
 * git, so only a static App with a git source may have one. The App is found
 * through the caller's own client, so one in another workspace is not found.
 */
async function siteFromGit() {
  const { appId } = ($.data ?? {}) as { appId?: unknown }
  if (typeof appId !== 'string' || !appId) throw new BadRequest('An editor is added to an app — name one with appId')
  const app = await db().app.findFirst({ where: { id: appId } })
  if (!app) throw new NotFound(`App '${appId}' not found`)
  if (app.kind !== 'static' || !isGit(app.source))
    throw new BadRequest(`App '${app.slug}' is not a static site built from git, so it has no words to edit`)
}

export default createService({
  name:    'appEditors',
  scope:   keyScope('appEditors'),
  model:   'AppEditor',
  channel: workspaceChannel,
  reservedQuery: WORKSPACE_QUERY,
  // `create` takes `email` as well as `userId`, which the row has no column for.
  methods: ['find', 'get', { method: 'create', input: 'AppEditorAdd' }, 'patch', 'remove'],

  // The read policy also admits the caller's own rows in other workspaces, so
  // the list is narrowed to this workspace's apps by name.
  // A grant is shown with its person, by name, address and face and nothing
  // more (FJS-D619). The caller's client reads only its own User row, so the
  // people are read as system, limited to the grants this page already holds.
  async find() {
    const { limit, offset } = getPagination()
    const appId = $.query.appId as string | undefined
    const apps  = appId ? [appId] : (await db().app.findMany({ select: { id: true } })).map((a: { id: string }) => a.id)
    const page  = await findScoped('appEditor', { where: { ...parseWhere($.query), appId: apps }, limit, offset })
    if (!appId) return page
    const rows: any[] = Array.isArray(page) ? page : page.data
    const ids = [...new Set(rows.map(r => r.userId))]
    const people = ids.length
      ? await db().asSystem().user.findMany({ where: { id: ids }, select: { id: true, name: true, nickname: true, email: true, avatarUrl: true } })
      : []
    const byId = new Map(people.map((u: { id: string }) => [u.id, u]))
    const data = rows.map(r => ({ ...r, user: byId.get(r.userId) ?? null }))
    return Array.isArray(page) ? data : { ...page, data }
  },

  get: () => getScoped('appEditor', 'App editor'),

  // The editor is usually somebody else, and a caller reads only their own User
  // row, so the caller's client refuses the foreign key as naming no User
  // (FJS-4441). The gate and the create rule are graded for the caller first;
  // the system client lifts only that read.
  async create() {
    const { appId, email, role } = ($.data ?? {}) as Record<string, unknown>
    let { userId } = ($.data ?? {}) as Record<string, unknown>
    const sys = db().asSystem()
    const grade = async (who: unknown) => {
      const data = role === undefined ? { appId, userId: who } : { appId, userId: who, role }
      const verdict = await db().$checkWrite('appEditor', 'create', data)
      if (!verdict.ok) throw new Forbidden(verdict.message ?? 'You may not add an editor to this app')
      return data
    }
    // No account at an address is no invitation: the owner creates the account
    // first, and the grant follows it. The gate is graded with the caller's own
    // id first, so a caller who may not add an editor cannot use the answer to
    // learn which addresses have accounts.
    if (typeof email === 'string' && email && !userId) {
      await grade(($.user as { id?: string } | undefined)?.id)
      const found = await sys.user.findFirst({ where: { email: email.trim().toLowerCase() }, select: { id: true } })
      if (!found) throw new NotFound(`No account has the address '${email}' — they need an account before they can edit a site`)
      userId = found.id
    }
    if (typeof userId !== 'string' || !userId) throw new BadRequest('An editor is a person — name one with userId or email')
    const data = await grade(userId)
    if (!await sys.user.findFirst({ where: { id: userId }, select: { id: true } })) throw new NotFound(`User '${userId}' not found`)
    return sys.appEditor.create({ data })
  },

  async patch() {
    await getScoped('appEditor', 'App editor')
    const patch = narrowPatch($.data as Record<string, unknown>)
    if (changesNothing(patch)) return getScoped('appEditor', 'App editor')
    return db().appEditor.update({ where: { id: $.id as string }, data: patch })
  },

  async remove() {
    const row = await getScoped('appEditor', 'App editor')
    await db().appEditor.delete({ where: { id: row.id } })
    return row
  },

  hooks: {
    before: {
      all:    [sessionScope()],
      create: [siteFromGit],
    },
  },
})
