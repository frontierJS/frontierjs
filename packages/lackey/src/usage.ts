// What an answer cost, kept on the message and summed per person per day.
//
// Prices are the connector's (`costOfResponse`); this file converts its
// dollars to the integer millionths the columns hold and adds, and states no
// price of its own. A model the connector does not price is `null` here, never
// 0: a zero would read as a free answer and a smaller total.

import { billedPasses, costOfResponse, type Usage } from '@frontierjs/conduit-anthropic'
import { dayIn } from './prompt.ts'

/** The columns one response adds to a day, as the message row holds them. */
export interface Counts { tokensIn: number; tokensOut: number; cacheRead: number; cacheWrite: number }

/** Millionths of a dollar for one response, or null when its model is unpriced. */
export function costMicrosOf(model: string, usage: Partial<Usage>): number | null {
  const dollars = costOfResponse(model, usage)
  return dollars === null ? null : Math.round(dollars * 1e6)
}

/** Every pass the response was billed for, so the pass that summarized a long thread is in the day's sum. */
export function countsOf(usage: Partial<Usage>): Counts {
  const sum = (k: 'input_tokens' | 'output_tokens' | 'cache_read_input_tokens' | 'cache_creation_input_tokens') =>
    billedPasses(usage).reduce((n, pass) => n + (pass[k] ?? 0), 0)
  return { tokensIn: sum('input_tokens'), tokensOut: sum('output_tokens'), cacheRead: sum('cache_read_input_tokens'), cacheWrite: sum('cache_creation_input_tokens') }
}

/**
 * Add one response to the person's row for the app's day. Call it inside the
 * transaction that writes the message: Litestone has no atomic increment, and a
 * read-then-write outside a transaction loses one of two turns that finish
 * together. A transaction takes the connection's lock, so the second waits for
 * the first's commit and reads the sum it left.
 *
 * An unpriced response (`costMicros` null) adds its tokens and nothing to cost.
 */
export async function addUsage(tx: any, userId: string, timeZone: string, counts: Counts, costMicros: number | null): Promise<void> {
  const day = dayIn(timeZone, new Date())
  const row = await tx.lackeyUsage.findFirst({ where: { userId, day } })
  const add = { ...counts, costMicros: costMicros ?? 0 }
  if (!row) {
    await tx.lackeyUsage.create({ data: { userId, day, ...add } })
    return
  }
  await tx.lackeyUsage.update({
    where: { id: row.id },
    data:  Object.fromEntries(Object.entries(add).map(([k, v]) => [k, Number(row[k] ?? 0) + v])),
  })
}

// ─── the summary ─────────────────────────────────────────────────────────────

export interface Totals extends Counts {
  /** Millionths of a dollar over the priced messages only. */
  costMicros: number
  /** Answers in the sum whose model has no price. Where this is above 0, `costMicros` is a floor. */
  unpriced:   number
  /** Model responses in the sum. */
  responses:  number
}

export interface UsageSummary {
  /** The app's today, YYYY-MM-DD. */
  day:    string
  today:  Totals
  /** The calendar month `day` is in, from the day rows. */
  month:  Totals
  /** Every response in the thread, when one was asked for. */
  thread: Totals | null
  /** The latest turn in that thread, or the one an `afterMessageId` names. */
  answer: Totals | null
}

const empty = (): Totals => ({ tokensIn: 0, tokensOut: 0, cacheRead: 0, cacheWrite: 0, costMicros: 0, unpriced: 0, responses: 0 })

function sumMessages(rows: Record<string, any>[]): Totals {
  const t = empty()
  for (const r of rows) {
    t.tokensIn += Number(r.tokensIn ?? 0); t.tokensOut += Number(r.tokensOut ?? 0)
    t.cacheRead += Number(r.cacheRead ?? 0); t.cacheWrite += Number(r.cacheWrite ?? 0)
    t.costMicros += Number(r.costMicros ?? 0)
    if (r.costMicros === null || r.costMicros === undefined) t.unpriced++
    t.responses++
  }
  return t
}

/**
 * What a person's usage cost: today and this month from the day rows, and a
 * thread and one answer from the message rows. A person's own rows only: the
 * reads are keyed on `userId`, because `asSystem()` reads everyone's.
 *
 * The day rows hold no unpriced count (an open question), so the month's
 * `unpriced` is counted from the message rows whose day falls in the month.
 */
export async function usageSummary(
  db: unknown,
  { userId, timeZone, threadId, afterMessageId, at = new Date() }:
    { userId: string; timeZone: string; threadId?: number | null; afterMessageId?: number; at?: Date },
): Promise<UsageSummary> {
  const sys   = (db as { asSystem(): any }).asSystem()
  const day   = dayIn(timeZone, at)
  const month = day.slice(0, 7)

  const dayRows = await sys.lackeyUsage.findMany({ where: { userId, day: { startsWith: month } } }) as Record<string, any>[]
  const sumDays = (rows: Record<string, any>[]): Totals => {
    const t = empty()
    for (const r of rows) {
      t.tokensIn += Number(r.tokensIn ?? 0); t.tokensOut += Number(r.tokensOut ?? 0)
      t.cacheRead += Number(r.cacheRead ?? 0); t.cacheWrite += Number(r.cacheWrite ?? 0)
      t.costMicros += Number(r.costMicros ?? 0)
    }
    return t
  }
  const today      = sumDays(dayRows.filter(r => r.day === day))
  const monthTotal = sumDays(dayRows)

  // A day in the app's zone can start a day before or after the UTC date, so
  // the stored UTC instants are read a day wide and cut by the app's day.
  const from     = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1) - 864e5).toISOString()
  const unpriced = await sys.lackeyMessage.findMany({
    where:  { userId, role: 'assistant', costMicros: null, createdAt: { gte: from } },
    select: { id: true, createdAt: true },
  }) as Record<string, any>[]
  const inMonth = unpriced.filter(r => dayIn(timeZone, new Date(r.createdAt)).startsWith(month))
  const dayUnpriced = inMonth.filter(r => dayIn(timeZone, new Date(r.createdAt)) === day)
  today.unpriced      = dayUnpriced.length
  monthTotal.unpriced = inMonth.length

  let thread: Totals | null = null
  let answer: Totals | null = null
  if (threadId != null) {
    const rows = await sys.lackeyMessage.findMany({ where: { threadId, userId }, orderBy: { id: 'asc' } }) as Record<string, any>[]
    thread = sumMessages(rows.filter(r => r.role === 'assistant'))
    const start = afterMessageId ?? [...rows].reverse().find(r => r.role === 'user' && r.taskId == null)?.id ?? 0
    const next  = rows.find(r => r.role === 'user' && r.taskId == null && r.id > start)
    answer = sumMessages(rows.filter(r => r.role === 'assistant' && r.taskId == null && r.id > start && (!next || r.id < next.id)))
  }

  return { day, today, month: monthTotal, thread, answer }
}
