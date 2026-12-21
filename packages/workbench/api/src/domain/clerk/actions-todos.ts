// api/src/domain/clerk/actions-todos.ts
// The owner's own Basecamp to-dos as `todo` rows beside the found items. They come
// from the program's assignment lists and never reach the model. A row the list no
// longer holds is done in Basecamp, which is the only place that says so; a row the
// owner dismissed stays dismissed.

import type { OwnTodo } from '../../providers/bc3/cli.ts'

/** Insert the new, refresh title and date, close the unlisted, reopen one Basecamp lists again. Runs inside the check's transaction. */
export async function syncOwnTodos (tx: any, listed: OwnTodo[]): Promise<void> {
  const rows: any[] = await tx.actionItem.findMany({ where: { kind: 'todo' } })
  const have = new Map<string, any>(rows.map(r => [r.key, r]))
  const keys = new Set<string>()
  for (const t of listed) {
    const key = `todo:${t.id}`
    keys.add(key)
    const row = have.get(key)
    if (!row) {
      await tx.actionItem.create({ data: { source: 'basecamp', kind: 'todo', key, person: 'You', title: t.title.slice(0, 200), quote: '', place: t.place, url: t.url || null, projectId: t.projectId, saidAt: t.at.toISOString(), dueOn: t.dueOn } })
      continue
    }
    const data: Record<string, unknown> = {}
    if (row.title !== t.title.slice(0, 200)) data.title = t.title.slice(0, 200)
    if (row.dueOn !== t.dueOn) data.dueOn = t.dueOn
    if (row.status === 'done') data.status = 'open'
    if (Object.keys(data).length) await tx.actionItem.update({ where: { id: row.id }, data })
  }
  for (const row of rows) if (row.status === 'open' && !keys.has(row.key)) await tx.actionItem.update({ where: { id: row.id }, data: { status: 'done' } })
}
