// What the action-item list and the recap both say about an item. Every word of
// an item is another person's: a link leaves only as http(s) or as this app's
// own path.

export const safe = (url) => /^https?:\/\/\S+$/i.test(url ?? '') || /^\/(?!\/)\S*$/.test(url ?? '') ? url : null

export const dayOf = (at) => {
  const d = new Date(at)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
export const today = () => dayOf(new Date())
export const late = (i) => i.dueOn && i.dueOn < today()

export function age(at) {
  const mins = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 60000))
  if (mins < 60) return `${mins}m ago`
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`
  return `${Math.round(mins / 1440)}d ago`
}

const isMine = (i, me) => i.person.toLowerCase() === (me ?? '').toLowerCase()

/** Found items by person, the owner's own group first and "Unclear" last. */
export function groups(d) {
  const by = new Map()
  for (const i of (d?.items ?? []).filter(i => i.kind !== 'todo')) {
    const k = i.person.toLowerCase()
    if (!by.has(k)) by.set(k, { name: i.person, mine: isMine(i, d.me), unclear: k === 'unclear', items: [] })
    by.get(k).items.push(i)
  }
  const rank = (g) => g.mine ? 0 : g.unclear ? 2 : 1
  return [...by.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}

export const todos = (d) => (d?.items ?? []).filter(i => i.kind === 'todo').sort((a, b) => (a.dueOn ?? '9').localeCompare(b.dueOn ?? '9'))

/** What the person owes: their own found items and their Basecamp to-dos, overdue first, then by date. */
export const needsYou = (d) => (d?.items ?? [])
  .filter(i => i.kind === 'todo' || isMine(i, d.me))
  .sort((a, b) => (late(b) ? 1 : 0) - (late(a) ? 1 : 0) || (a.dueOn ?? '9').localeCompare(b.dueOn ?? '9'))

export const waiting = (d) => groups(d).filter(g => !g.mine)

export const checkOf = (d, source) => (d?.checks ?? []).find(c => c.source === source)
