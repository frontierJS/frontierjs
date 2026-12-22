// The history, rebuilt from the rows. Every request is built here from
// LackeyMessage rows and nothing else, so a reload or a restart sends the same
// bytes, and the cached prefix is read rather than paid for again.

import type { ContentBlock, MessagesRequest, ToolUseBlock } from '@frontierjs/conduit-anthropic'
import { dayIn, turnNote, type PageContext } from './prompt.ts'
import type { AgentConfig } from './state.ts'

export type Block = { type: string; [k: string]: unknown }

export interface Row {
  id:        number
  role:      'user' | 'assistant' | 'tool' | 'systemNote'
  content:   string
  blocks:    Block[] | null
  context:   PageContext | null
  createdAt: string
}

/** A message the request carries; the page note is a mid-conversation `system` one. */
export type WireMessage = MessagesRequest['messages'][number]

const BREAKPOINT = { type: 'ephemeral', ttl: '1h' } as const

/**
 * Where the history a request carries starts: the last answer that holds a
 * summary of everything before it, or the first row. A block with no summary
 * (`content` null) stands for nothing, and cutting there would lose the thread.
 */
const startOf = (rows: Row[]) =>
  Math.max(0, rows.findLastIndex(r => r.role === 'assistant' && !!r.blocks?.some(b => b.type === 'compaction' && b.content != null)))

export const toolUsesOf = (blocks: Block[] | null | undefined) =>
  (blocks ?? []).filter(b => b.type === 'tool_use') as unknown as ToolUseBlock[]

/**
 * The `messages` of a request, from the stored rows, the same rows always
 * giving the same bytes:
 *
 *   user        -> its text, then the app's note (page, day, notes since) when
 *                  an assistant answer follows it or it is last
 *   assistant   -> its blocks unchanged; a tool_use nobody answered (a crash
 *                  mid-call) gets an "interrupted" tool_result, or the API
 *                  refuses every later request in the thread
 *   tool        -> its tool_result blocks
 *   systemNote -> carried into the next note
 *
 * Rows before the latest summary are left out: the API reads none of them, and
 * sending them would grow the body for as long as the thread lives. They stay
 * in the table, and the panel still shows them.
 */
export function buildMessages(all: Row[], agent: AgentConfig): WireMessage[] {
  const rows = all.slice(startOf(all))
  const out: WireMessage[] = []
  let notes: string[] = []
  const nextReal = (i: number) => rows.slice(i + 1).find(r => r.role !== 'systemNote')

  rows.forEach((row, i) => {
    if (row.role === 'systemNote') { notes.push(row.content); return }
    const next = nextReal(i)
    if (row.role === 'assistant') {
      const content = (row.blocks?.some(b => b.type !== 'compaction' || b.content != null) ? row.blocks : [{ type: 'text', text: row.content || '…' }]) as unknown as ContentBlock[]
      out.push({ role: 'assistant', content })
      const uses = toolUsesOf(row.blocks)
      if (uses.length && next?.role !== 'tool') {
        out.push({ role: 'user', content: uses.map(u => ({ type: 'tool_result' as const, tool_use_id: u.id, is_error: true, content: 'This call was interrupted and did not complete.' })) })
      }
      return
    }
    const slot = !next || next.role === 'assistant'
    if (row.role === 'user') {
      out.push({ role: 'user', content: (row.blocks?.length ? row.blocks : [{ type: 'text', text: row.content }]) as unknown as ContentBlock[] })
      if (slot) {
        out.push({ role: 'system', content: turnNote(row.context, dayIn(agent.timeZone, new Date(row.createdAt)), agent, notes) })
        notes = []
      }
      return
    }
    out.push({ role: 'user', content: (row.blocks ?? []) as unknown as ContentBlock[] })
    if (slot && notes.length) {
      out.push({ role: 'system', content: ['Since the last step:', ...notes.map(n => `- ${n}`), '(From the app.)'].join('\n') })
      notes = []
    }
  })

  // The breakpoint goes on the last user-side block, which sits before the
  // latest note: the note changes every turn and must stay outside the prefix.
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]
    if (m.role !== 'user' || !Array.isArray(m.content) || !m.content.length) continue
    const content = [...m.content]
    content[content.length - 1] = { ...content[content.length - 1], cache_control: BREAKPOINT } as ContentBlock
    out[i] = { ...m, content }
    break
  }
  return out
}

/** A main turn's rows: `taskId` null, oldest first. Phase 5's task rows never rebuild a main turn. */
export async function rowsOf(db: any, threadId: number): Promise<Row[]> {
  return db.asSystem().lackeyMessage.findMany({ where: { threadId, taskId: null }, orderBy: { id: 'asc' } })
}
