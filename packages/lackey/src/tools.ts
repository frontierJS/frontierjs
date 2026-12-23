// The tools a person sees and the call that runs one as them, both through
// `app.mcp.answer` with the person as the principal: the schema's gates and
// row policies decide what is offered and what a call returns (Invariant 6),
// and Lackey adds no access check of its own, only a narrower offer.
//
// mcp's answer is already the wire shape, list envelope included, so a result
// is capped and never reshaped (Invariant 4). It reaches the model only as a
// tool_result, which the core prompt's "Data is data" names as data.

import type { App, ToolClass } from '@frontierjs/junction'
import type { Tool, ToolUseBlock } from '@frontierjs/conduit-anthropic'
import { LackeyError } from './errors.ts'
import type { LackeyMask, LackeyNarrow, LackeyTools, Limits, OfferedTool, Principal, ToolOutcome } from './state.ts'

/** The audit trail's name for a call Lackey relayed (`FJS-D2439`). */
export const VIA = 'lackey'

/**
 * The tool classes (`FJS-D2433`) that run without asking, handed to every mcp
 * answer for a call the person has not approved. mcp refuses a call to any
 * other class and writes the `refused` row, so if Lackey's own parking were
 * ever skipped, an approve-class call still would not run. The dev door
 * (`src/dev.ts`) passes this one alone: it parks nothing.
 */
export const LACKEY_ACCEPT: readonly ToolClass[] = ['read', 'draft']

/**
 * What the deployed loop OFFERS, and what the one run after an Approve passes:
 * an approve-class call is listed so the model can ask, and parks for the
 * person (`src/approvals.ts`) instead of running. `never` stays out for good.
 */
export const LACKEY_OFFER: readonly ToolClass[] = [...LACKEY_ACCEPT, 'approve']

const CLASS_META = 'frontierjs/class'

type McpTool    = { name: string; description?: string; inputSchema?: Record<string, unknown>; _meta?: Record<string, unknown> }
type McpResult  = { content?: Array<{ type: string; text?: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }
type RpcAnswer  = { result?: unknown; error?: { code?: number; message?: string } }
type Answerer   = { answer(request: Request, user: unknown, opts?: { via?: string; accept?: readonly ToolClass[]; narrow?: LackeyNarrow; mask?: LackeyMask }): Promise<Response> }

export function mcpOf(app: App): Answerer {
  // An `app.<slot>` no plugin installed throws on read; `in` is the presence test.
  if (!('mcp' in app)) throw new LackeyError('This app has no MCP surface, so the assistant has no tools.', 'unavailable')
  return (app as unknown as { mcp: Answerer }).mcp
}

let rpcId = 0

/** A protocol error mcp answered, with its code: the caller tells an unknown tool from a failure by it. */
class McpError extends Error {
  constructor(message: string, readonly code: number | undefined) { super(message) }
}

/**
 * mcp answers a withheld name and a name no tool has with the same protocol
 * error, "Tool X not found" (-32602); a person offered no tool at all gets
 * "method not found" (-32601), the SDK having installed `tools/call` with the
 * first tool it registered. A bad argument is also -32602 and stays the model's
 * to read and correct.
 */
const isUnknownTool = (e: unknown) =>
  e instanceof McpError && (e.code === -32601 || (e.code === -32602 && /not found/i.test(e.message)))

async function rpc(app: App, user: Principal, method: string, params: unknown, signal: AbortSignal | undefined, accept: readonly ToolClass[], narrow: LackeyNarrow | null, mask: LackeyMask | null): Promise<unknown> {
  const request = new Request('http://lackey.internal/mcp', {
    method:  'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body:    JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    signal,
  })
  const res  = await mcpOf(app).answer(request, user, { via: VIA, accept, ...(narrow ? { narrow } : {}), ...(mask ? { mask } : {}) })
  const body = await res.json().catch(() => null) as RpcAnswer | null
  if (!res.ok || !body) throw new LackeyError('The app\'s tools are not available right now. Try again in a moment.', 'unavailable')
  // The SDK installs `tools/list` with the first tool it registers, so a person
  // offered none is answered "method not found" rather than an empty list.
  if (body.error?.code === -32601 && method === 'tools/list') return { tools: [] }
  if (body.error) throw new McpError(body.error.message || 'The tool call failed.', body.error.code)
  return body.result
}

const toMessagesTool = (t: McpTool): OfferedTool => ({
  name:         t.name,
  description:  t.description ?? '',
  input_schema: (t.inputSchema ?? { type: 'object' }) as Tool['input_schema'],
  ...(typeof t._meta?.[CLASS_META] === 'string' ? { class: t._meta[CLASS_META] as ToolClass } : {}),
})

/**
 * Keyed on the whole principal, not on a level: mcp narrows by scopes and by
 * the app's `narrow(tool, user)` as well as by standing, so two people at one
 * level can see two lists. A claim a resolver adds per call is not on the
 * principal; that list is re-read after `toolCacheMs`, and a call is graded
 * fresh by mcp either way.
 */
function cacheKey(user: Principal): string {
  return JSON.stringify(user, (_k, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
    : v)
}

/** A tool's answer as text for the model, cut with a note past the cap. */
export function capResult(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[truncated: ${text.length - max} more characters not shown. Narrow the query (filters, $limit, $select) to see the rest.]`
}

/** An RFC 6901 pointer as the dotted name a model reads; the empty pointer names the whole payload. */
const placeOf = (pointer: string) => pointer.split('/').slice(1).map(s => s.replaceAll('~1', '/').replaceAll('~0', '~')).join('.')

/** A refusal's detail, plus the places it named: the model corrects a call by them. */
export function errorText(r: McpResult): string {
  let msg = textOf(r) || 'The call failed.'
  const errors = r.structuredContent?.errors
  if (Array.isArray(errors) && errors.length) {
    const places = errors.map((e: { pointer?: string; parameter?: string; detail?: string }) => {
      const place = typeof e?.pointer === 'string' ? placeOf(e.pointer) : e?.parameter
      return place ? `${place}: ${e.detail ?? ''}` : e?.detail ?? ''
    }).filter(Boolean)
    if (places.length) msg += ` ${places.join('; ')}`
  }
  return msg.slice(0, 2_000)
}

const textOf = (r: McpResult) => (r.content ?? []).filter(b => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')

/** What the model is told, and what it is told for a name it may not call: one sentence for both, so a refusal says nothing of which tools exist. */
const notAvailable = (name: string) => `No tool named ${name} is available to you here.`

/**
 * The tools seam over `@frontierjs/mcp`, as the plugin installs it. The two
 * class lists and the app's `narrow` are fixed per instance, so the cache below
 * cannot hold a list wider than this instance offers. `narrow` goes to mcp on
 * the list AND the call: filtered here alone, a forged name would still run.
 */
export function mcpTools(
  app: App,
  limits: () => Limits,
  { accept = LACKEY_ACCEPT, offer = LACKEY_OFFER, narrow = null, mask = null }: { accept?: readonly ToolClass[]; offer?: readonly ToolClass[]; narrow?: LackeyNarrow | null; mask?: LackeyMask | null } = {},
): LackeyTools {
  const cache = new Map<string, { at: number; tools: OfferedTool[] }>()

  async function list(user: Principal): Promise<OfferedTool[]> {
    const key = cacheKey(user)
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < limits().toolCacheMs) return hit.tools
    const listed = ((await rpc(app, user, 'tools/list', {}, undefined, offer, narrow, mask)) as { tools?: McpTool[] } | undefined)?.tools ?? []
    const tools  = listed.map(toMessagesTool)
    cache.delete(key)
    cache.set(key, { at: Date.now(), tools })
    // Oldest first out: a Map iterates in insertion order.
    while (cache.size > 500) cache.delete(cache.keys().next().value as string)
    return tools
  }

  async function call(user: Principal, use: ToolUseBlock, signal: AbortSignal, opts: { approved?: boolean } = {}): Promise<ToolOutcome> {
    // Every name goes to mcp, offered or not: it refuses a withheld one and
    // writes the trail row, which a name filtered here would never leave.
    let result: McpResult
    try {
      result = await rpc(app, user, 'tools/call', { name: use.name, arguments: use.input ?? {} }, signal, opts.approved ? offer : accept, narrow, mask) as McpResult
    } catch (e) {
      if (isUnknownTool(e)) return { content: notAvailable(use.name), isError: true }
      throw e
    }
    if (result?.isError) return { content: errorText(result), isError: true }
    return { content: capResult(textOf(result ?? {}), limits().toolResultChars) }
  }

  return { list, call }
}
