// Reminders -- what the member asked to be told at a time: an action item or a
// free note. The clerk-reminder job raises them (`domain/clerk/reminders.ts`).
//
//   create { note, remindAt, actionItemId? } -> the row, status pending; remindAt is
//          in the future, and an item must be open and readable by the caller
//   patch  { status: 'cancelled' } -> cancels a pending one; the row stays
//   remove deletes the row in any state
import { createService, BadRequest, Conflict, NotFound, $ } from '@frontierjs/junction'
import { oneRow } from '../../domain/chat/local.ts'

async function reminder (ctx: any): Promise<void> {
  const d = oneRow(ctx, 'create')
  if ('status' in d && d.status !== 'pending') throw new BadRequest('a reminder starts pending')
  const t = Date.parse(String(d.remindAt ?? ''))
  if (!Number.isFinite(t)) throw new BadRequest('remindAt is a date and time')
  if (t <= Date.now()) throw new BadRequest('remindAt is in the past')
  const itemId = d.actionItemId == null ? null : Number(d.actionItemId)
  if (itemId !== null) {
    // The caller's client: an item above their level is refused by its gate.
    const item = Number.isSafeInteger(itemId) ? await ($.db as any).actionItem.findUnique({ where: { id: itemId }, select: { status: true } }) : null
    if (!item) throw new NotFound('no such action item')
    if (item.status !== 'open') throw new Conflict(`that item is ${item.status}, not open`)
  }
  ctx.data = { note: d.note, remindAt: new Date(t).toISOString(), actionItemId: itemId, status: 'pending', memberId: Number($.user?.id) }
  ctx.system.add('memberId')
}

async function onlyCancel (ctx: any): Promise<void> {
  const d = oneRow(ctx, 'patch')
  const cur = await ($.db as any).reminder.findUnique({ where: { id: Number(ctx.id) } })
  if (!cur) throw new NotFound('no such reminder')
  if (cur.status !== 'pending') throw new Conflict(`it is ${cur.status}, not pending`)
  if (Object.keys(d).some(k => k !== 'status') || d.status !== 'cancelled') throw new BadRequest('a reminder is only cancelled by hand')
}

export default createService({
  model:    'Reminder',
  channel:  'reminders',
  paginate: { default: 100, max: 500 },
  hooks: {
    before: {
      create: [reminder],
      patch:  [onlyCancel],
      update: [onlyCancel],
    },
  },
} as any)
