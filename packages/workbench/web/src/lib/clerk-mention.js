// web/src/lib/clerk-mention.js -- `@clerk` typed in the team chat. Clerk is no account on
// the chat server: a message that starts with its name goes to the Clerk service, and the room
// never holds it. The name anywhere else is held back, since the sender would take it as asked.

const NAME = 'clerk'
const CLERK = { id: '@clerk', handle: NAME, name: 'Clerk', clerk: true }
const END = '(?![\\w-]|\\.\\w)'
const STARTS = new RegExp(`^\\s*@${NAME}${END}[\\s:,]*([\\s\\S]*)$`, 'i')
const WITHIN = new RegExp(`(^|[^\\w@\`])@${NAME}${END}`, 'i')

/** Whether the name is free: a real person or group called `clerk` keeps it. */
export const clerkIsFree = (people, groups) =>
  !people.some(p => p.username?.toLowerCase() === NAME && !p.deletedAt) && !groups.some(g => g.handle.toLowerCase() === NAME)

/** What a message asks of Clerk: `{ question }` (empty when only the name was typed), `{ stray: true }` for the name further in, or null. */
export function readClerk(text) {
  const s = String(text ?? '')
  const m = STARTS.exec(s)
  if (m) return { question: m[1].trim() }
  return WITHIN.test(s) ? { stray: true } : null
}

/** The `@` picker with Clerk in it, after the people and before the calls on the room; only at the start of the box, where it works. */
export function offerClerk(picker, text, caret) {
  const m = /^\s*@(\w*)$/.exec(text.slice(0, caret))
  if (!m || !NAME.startsWith(m[1].toLowerCase())) return picker
  const items = picker?.items ?? []
  const calls = items.findIndex(i => i.call)
  const at = calls < 0 ? items.length : calls
  return { at: text.indexOf('@'), prefix: m[1], items: [...items.slice(0, at), CLERK, ...items.slice(at)], index: 0 }
}
