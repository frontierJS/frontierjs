// cli/src/lib/command.js — what every hand-written command shares: one answer
// as text or as a JSON document, whole lists, and the plan a write shows first.

import { defineCommand, targetText } from '@frontierjs/mcp/client'

// Every service's page maximum is at least this; a larger `$limit` is refused rather than clamped.
const PAGE = 100

/** A refusal of the command's own, printed the way one from the app is. */
export class Stop extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.extra = extra
  }
}

/**
 * A route whose `run` answers `{ data, text }`, printed in the envelope the
 * derived commands use, so `--json` reads the same on both. `failed` is a call
 * that was accepted and did not work out, such as a release that failed. A plan
 * names the Basecamp it is for, since the next command typed is the one that acts.
 */
export function command(def) {
  return defineCommand({
    ...def,
    async run(ctx) {
      try {
        const { data, text, failed = false, isPlan = false } = await def.run(ctx)
        const said = isPlan ? planText(text, ctx.target) : text
        ctx.out(ctx.json ? JSON.stringify({ ok: !failed, data, target: ctx.target }) : said)
        return failed ? 1 : 0
      } catch (err) {
        if (!(err instanceof Stop)) throw err
        if (ctx.json) ctx.out(JSON.stringify({ ok: false, error: { message: err.message, ...err.extra }, target: ctx.target }))
        else ctx.err(err.message)
        return 1
      }
    },
  })
}

export const YES = {
  type: 'boolean',
  description: 'Do it. Without this the command only says what it would do.',
}

/** What a write answers when `--yes` was not given: nothing has been changed. */
export function planned(plan, text) {
  return { data: { applied: false, plan }, text, isPlan: true }
}

function planText(text, target) {
  const again = target.profile ? `--profile ${target.profile} --yes` : '--yes'
  return lines(`On ${targetText(target)}`, text, '', `Nothing has been changed. Run it again with ${again} to do this.`)
}

/** Every row of a list. A short read is refused, since a summary of one page reads as the whole. */
export async function all(call, tool, query = {}) {
  const rows = []
  for (;;) {
    const page = await call(tool, { query, directives: { limit: PAGE, offset: rows.length } })
    const data = page?.data ?? []
    if (typeof page?.total !== 'number') throw new Stop(`${tool} did not say how many rows there are, so its list cannot be shown as complete`)
    rows.push(...data)
    if (rows.length >= page.total) return rows
    if (!data.length) throw new Stop(`${tool} answered ${rows.length} of ${page.total} rows — try again`)
  }
}

/** Text parts one per line. Nested lists are flattened, and null and false are left out. */
export const lines = (...parts) => parts.flat(9).filter(p => p != null && p !== false).join('\n')

/** Rows of cells as aligned columns. */
export function table(rows) {
  const widths = []
  for (const r of rows) r.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, String(cell).length) })
  return rows.map(r => r.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd())
}

export function ago(at, now = Date.now()) {
  if (!at) return 'never'
  const minutes = Math.round((now - Date.parse(at)) / 60_000)
  if (minutes < 1)       return 'just now'
  if (minutes < 60)      return `${minutes}m ago`
  if (minutes < 48 * 60) return `${Math.round(minutes / 60)}h ago`
  return `${Math.round(minutes / 1440)}d ago`
}
