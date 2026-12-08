// src/services/reminders/reminders.service.ts
// Reminders — a note a person leaves themselves, sent once at a time they chose.
//
// Mounted at /reminders. The time lives on the row and nothing else holds it
// (`FJS-D2500`): `jobs/reminder-sweep.job.ts` sends what is due every minute.
//
// **Only its owner reads or changes one**, and that is `Reminder`'s
// `@@allow(all, userId == auth().id)`, not a filter here: a hook that scoped the
// reads would leave every path it does not run on reading everybody's.
//
//   find    mine in this workspace, soonest first
//   get     one of mine
//   create  stamps who and where; refuses a time that is not in the future
//   cancel  stamps cancelledAt; refuses one already sent or cancelled
//
// No update, patch or remove: a cancelled or sent reminder is a record of
// what happened, and moving one is Phase 2's question.

import { createService, BadRequest, Conflict, $ } from '@frontierjs/junction'
import { sessionScope, workspaceChannel, getPagination, WORKSPACE_QUERY } from '../../core/hooks.ts'
import { db, findScoped, getScoped, ws } from '../../core/resource.ts'
import { keyScope } from '../../domain/api-key/scopes.ts'

/** A reminder whose time has passed would be sent by the next sweep, which
 *  reads as *set* and arrives as *now* — so the caller is told instead. */
export function refusePastAt(at: unknown, now = Date.now()): string {
  // autoValidate has already turned a well-formed string into a Date.
  const when = at instanceof Date ? at.getTime() : typeof at === 'string' ? Date.parse(at) : NaN
  if (Number.isNaN(when))
    throw new BadRequest('at must be a date and time, e.g. 2026-12-08T03:00:00Z')
  if (when <= now)
    throw new BadRequest(`at (${new Date(when).toISOString()}) is not in the future — a reminder is sent at a time still to come`)
  return new Date(when).toISOString()
}

export default createService({
  name:    'reminders',
  scope:   keyScope('reminders'),
  model:   'Reminder',
  channel: workspaceChannel,
  reservedQuery: WORKSPACE_QUERY,
  methods: ['find', 'get', 'create', 'cancel'],

  async find() {
    const { limit, offset } = getPagination()
    return findScoped('reminder', { where: {}, orderBy: { at: 'asc' }, limit, offset })
  },

  get: () => getScoped('reminder', 'Reminder'),

  async create() {
    const data = $.data as Record<string, unknown>
    return db().reminder.create({
      data: {
        note:        data.note,
        at:          refusePastAt(data.at),
        subjectType: data.subjectType ?? null,
        subjectId:   data.subjectId ?? null,
        userId:      data.userId,
        workspaceId: data.workspaceId,
      },
    })
  },

  async cancel() {
    const r = await getScoped('reminder', 'Reminder')
    if (r.cancelledAt) throw new Conflict(`Reminder '${r.id}' was already cancelled`)
    if (r.firedAt)     throw new Conflict(`Reminder '${r.id}' was already sent, at ${r.firedAt}`)
    return db().reminder.update({
      where: { id: r.id },
      data:  { cancelledAt: new Date().toISOString() },
    })
  },

  hooks: {
    before: {
      all:    [sessionScope()],
      // Before validation, which refuses a required column the caller did not
      // send. Overwritten rather than defaulted: a reminder set for somebody
      // else is one the policy would refuse with a less useful sentence.
      create: [function stampOwner() {
        const data = $.data as Record<string, unknown>
        data.userId      = ($.me as { id?: string } | null | undefined)?.id
        data.workspaceId = ws()
      }],
    },
  },
})
