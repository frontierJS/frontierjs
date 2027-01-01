// cli/src/lib/command.js -- what every command here shares: the answer envelope,
// a refusal of its own, and laying text out.

import { defineCommand } from '@frontierjs/mcp/client'

/** A refusal of the command's own, printed the way one from the app is. */
export class Stop extends Error {
  constructor(message, extra = {}) {
    super(message)
    this.extra = extra
  }
}

export function command(def) {
  return defineCommand({
    ...def,
    async run(ctx) {
      try {
        const { data, text } = await def.run(ctx)
        ctx.out(ctx.json ? JSON.stringify({ ok: true, data, target: ctx.target }) : text)
        return 0
      } catch (err) {
        if (!(err instanceof Stop)) throw err
        if (ctx.json) ctx.out(JSON.stringify({ ok: false, error: { message: err.message, ...err.extra }, target: ctx.target }))
        else ctx.err(err.message)
        return 1
      }
    },
  })
}

export const lines = (...parts) => parts.flat(9).filter(p => p != null && p !== false).join('\n')

export function table(rows) {
  const widths = []
  for (const r of rows) r.forEach((cell, i) => { widths[i] = Math.max(widths[i] ?? 0, String(cell).length) })
  return rows.map(r => r.map((cell, i) => String(cell).padEnd(widths[i])).join('  ').trimEnd())
}
