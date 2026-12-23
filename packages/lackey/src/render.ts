// A thread's rows as the panel shows them: a tool row folds into the steps of
// the assistant turn before it and is never a message of its own. Read from
// rows alone, so a reload, a second tab and a restart render the same thread.

import { toolUsesOf, type Block } from './history.ts'
import { clean } from './prompt.ts'
import { PENDING_RESULT } from './approvals.ts'

export interface StoredRow {
  id:         number
  role:       'user' | 'assistant' | 'tool' | 'systemNote'
  content:    string
  blocks:     Block[] | null
  context?:   unknown
  tokensIn?:  number | null
  tokensOut?: number | null
  costMicros?: number | null
  createdAt:  string
}

/**
 * One step of an assistant turn. `interrupted` is a call whose turn ended
 * before it answered; `waiting` is a parked call the person has not decided,
 * whose result is a placeholder and never a success.
 */
export interface Step {
  toolUseId: string
  name:      string
  summary:   string
  status:    'ok' | 'error' | 'running' | 'interrupted' | 'waiting'
  result?:   string
}

export type RenderedRow =
  | { id: number; role: 'assistant'; text: string; steps: Step[]; tokensIn: number; tokensOut: number; costMicros: number | null; createdAt: string }
  | { id: number; role: 'user'; text: string; context: unknown; createdAt: string }
  | { id: number; role: 'systemNote'; text: string; createdAt: string }

export const contentText = (c: unknown): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map(x => String((x as Block)?.text ?? '')).join(' ') : ''

const VERBS: Record<string, string> = { find: 'Searching', get: 'Reading', create: 'Creating', patch: 'Changing', update: 'Changing', remove: 'Removing' }

/** "Searching notes", "Reading notes #12", "Using old records" for a step: a person reads it, so no service or method name as the code spells it. */
export function describeCall(name: string, input: unknown): string {
  const a = (input ?? {}) as Record<string, any>
  const cut = name.lastIndexOf('_')
  const [service, method] = cut > 0 ? [name.slice(0, cut), name.slice(cut + 1)] : [name, '']
  const verb = VERBS[method]
  const id = a.id ?? a.data?.id
  const noun = wordsOf(service)
  if (verb && id != null && method !== 'find' && method !== 'create') return `${verb} ${noun} #${clean(String(id), 40)}`
  return `${verb ?? 'Using'} ${noun}`
}

const IMPERATIVE: Record<string, string> = { find: 'Search', get: 'Read', create: 'Create', patch: 'Update', update: 'Update', remove: 'Remove' }

const wordsOf = (service: string) => service.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()

/** A service name is plural; a card names one row. Plain English rules only, so an irregular reads oddly rather than wrongly. */
function singular(noun: string): string {
  if (/ies$/.test(noun)) return `${noun.slice(0, -3)}y`
  if (/(ss|x|z|ch|sh)es$/.test(noun)) return noun.slice(0, -2)
  if (/[^s]s$/.test(noun)) return noun.slice(0, -1)
  return noun
}

/**
 * The Approve card's line, in both doors: what the call WILL do, as an order
 * the person signs ("Create a note", "Update note #12", "notes: publish #12").
 * `describeCall`'s progress line ("Creating notes") read on a card as if the
 * call were already running.
 */
export function cardSummary(name: string, input: unknown): string {
  const a = (input ?? {}) as Record<string, any>
  const cut = name.lastIndexOf('_')
  const [service, method] = cut > 0 ? [name.slice(0, cut), name.slice(cut + 1)] : [name, '']
  const raw = a.id ?? a.data?.id
  const id = raw != null && method !== 'create' ? ` #${clean(String(raw), 40)}` : ''
  const verb = IMPERATIVE[method]
  if (!verb) return method ? `${service}: ${method}${id}` : service
  const noun = wordsOf(service)
  if (method === 'find') return `Search ${noun}`
  const one = singular(noun)
  if (id) return `${verb} ${one}${id}`
  return `${verb} ${/^[aeiou]/.test(one) ? 'an' : 'a'} ${one}`
}

/**
 * `busy` is whether a turn is running in the thread now. A call with no result
 * after it is `running` only then: after a stop or a restart the turn is gone,
 * and a step left `running` would spin on the panel forever. `held` is the
 * tool_use ids a pending approval names.
 */
export function renderRows(rows: StoredRow[], busy: boolean, held: ReadonlySet<string> = new Set()): RenderedRow[] {
  const out: RenderedRow[] = []
  rows.forEach((row, i) => {
    if (row.role === 'tool') return
    if (row.role === 'assistant') {
      const next = rows.slice(i + 1).find(r => r.role !== 'systemNote')
      const results = new Map(((next?.role === 'tool' ? next.blocks : []) ?? []).map(b => [String(b.tool_use_id), b]))
      const steps: Step[] = toolUsesOf(row.blocks).map(u => {
        const r = results.get(u.id)
        // A dev card has no placeholder row: `claude` holds the call, so the pending approval is what says it waits.
        const waiting = (!!r && r.content === PENDING_RESULT) || (!r && held.has(u.id))
        const status: Step['status'] = waiting ? 'waiting' : r ? (r.is_error ? 'error' : 'ok') : (busy && !next ? 'running' : 'interrupted')
        return { toolUseId: u.id, name: u.name, summary: describeCall(u.name, u.input), status, ...(r && !waiting ? { result: clean(contentText(r.content), 200) } : {}) }
      })
      out.push({ id: row.id, role: 'assistant', text: row.content, steps, tokensIn: row.tokensIn ?? 0, tokensOut: row.tokensOut ?? 0, costMicros: row.costMicros ?? null, createdAt: row.createdAt })
      return
    }
    if (row.role === 'user') out.push({ id: row.id, role: 'user', text: row.content, context: row.context ?? null, createdAt: row.createdAt })
    else out.push({ id: row.id, role: 'systemNote', text: row.content, createdAt: row.createdAt })
  })
  return out
}
