// sink.ts — the Messages API, standing in for Anthropic.
//
// A dev listener that speaks the real thing's shape: `x-api-key`, a REQUIRED
// `anthropic-version`, JSON in, a message out whose text echoes the last user
// turn, a `tool_use` turn when a `get_weather` tool is offered and no result
// has come back yet, a real `text/event-stream` under `stream: true`, and the
// vendor's `{ type: 'error', error: { type, message } }` envelope on every
// refusal. A SEPARATE LISTENER rather than an in-process fake: the version
// header and the SSE framing are the features, and neither exists off a wire.
//
// It owns the chaos (FJS-D890): `/_sink/arm` takes `{ lost }` for a request
// that is applied and never answered, `{ rateLimit: { retryAfter } }` for one
// 429, `{ overloaded }` for one 529, `{ failNext }` for one 500 and
// `{ dieMidStream }` to close the socket after the first delta, `{ errorMidStream }`
// for the vendor's `error` event after the answer began, `{ badInput }` for a
// streamed tool input that is not JSON, `{ chop }` to
// send the next stream as two reads cut mid-frame. `rateLimit`
// takes `times` (default 1) and may omit `retryAfter`; `{ reply }` is 'refusal',
// 'max_tokens', 'prose' or 'pause' for the next answer only; `{ toolUse: { name,
// input } }` answers the next request with that call, whatever tools it offers,
// so a host can be driven to call a tool it was never offered; `{ turns: [{ text?,
// toolUse?: [{ name, input }] }] }` answers that many requests in order, so a host's
// own tools can be driven through a whole run. A request carrying
// `output_config.format` is answered with JSON built from its schema, and is
// refused 400 where the real API refuses the schema (an open object, a bound).
//
// What a host must send back unchanged, it checks: a request carrying `thinking`
// gets a signed thinking block before a tool call, and a thinking block whose
// text no longer matches its signature is the API's 400. So is one whose `system`,
// `tools` or earlier messages changed since it was signed, unless the request asks
// for `drop_block` under its beta (`FJS-4961`). A 'pause' answer is a
// web search stopped at `pause_turn`; the resume (the paused turn as the last
// message) is refused unless that turn came back as it was sent. `fallbacks`
// without the `server-side-fallback-2026-07-01` beta header, or a `betas` field
// in the body, is refused as the API refuses an extra input; with both, an armed
// refusal is answered instead by `FALLBACK_MODEL`.
//
// `/_sink/seen`
// is what arrived, `/_sink/reset` clears it and what is armed; the prompt
// cache survives a reset because the drive's cache rows span two calls.
//
// A request carrying the compaction edit is summarized once its prompt reaches
// the trigger; `{ noSummary: 'tool' | 'refusal' }` arms the two ways the API
// answers with a `compaction` block that holds none.
//
// It does NOT pretend to be a model: a model id starting `retired-` is the
// 404, a body over 32 MiB is the 413, and a token is four characters.

import { createSink } from '@frontierjs/conduit/testing'
import { BINDING_BETA, COMPACTION_BETA, FALLBACK_BETA, systemNoteProblem } from './src/index.ts'
import type { AssistantBlock, ContentBlock, MessagesRequest, MessagesResponse, StreamEvent, Usage } from './src/types.ts'

export interface AnthropicSinkOptions {
  port?:         number
  /** What this stand-in accepts as the key. */
  key?:          string
  /** Other customers' keys, accepted as `key` is, for a `perCaller` target. */
  otherKeys?:    readonly string[]
  /** A key it recognizes and refuses with 403, so the drive can tell `forbidden` from `auth_failed`. */
  forbiddenKey?: string
}

// The real API's Messages limit. A smaller one refuses an app's whole tool list,
// which the real API takes, so a drive of a real app fails on the fake alone.
export const MAX_BODY_BYTES = 32 * 1024 * 1024
/** The model a declined request is re-run on when it asked for `fallbacks`. */
export const FALLBACK_MODEL = 'claude-opus-5-5'

let counter = 0
const id     = (prefix: string) => `${prefix}_${(++counter).toString().padStart(4, '0')}${Math.random().toString(36).slice(2, 8)}`
const tokens = (text: string) => Math.max(1, Math.ceil(text.length / 4))
const json   = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const refuse = (type: string, message: string, status: number, headers: Record<string, string> = {}) =>
  json({ type: 'error', error: { type, message } }, status, headers)

const BOUNDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'minLength', 'maxLength', 'maxItems', 'uniqueItems']

/** What the API refuses in a structured-output schema, in its words; null when it would accept it. */
function badSchema(s: any): string | null {
  if (!s || typeof s !== 'object') return null
  for (const k of BOUNDS) if (k in s) return `For 'object' type, property '${k}' is not supported`
  if (typeof s.minItems === 'number' && s.minItems > 1) return "minItems values other than 0 or 1 are not supported"
  if ((s.type === 'object' || s.properties) && s.additionalProperties !== false) return 'additionalProperties must be set to false for objects'
  const kids = [...Object.values(s.properties ?? {}), ...Object.values(s.$defs ?? {}), ...Object.values(s.definitions ?? {}), ...[].concat(s.items ?? [], s.anyOf ?? [], s.allOf ?? [])]
  for (const k of kids) { const bad = badSchema(k); if (bad) return bad }
  return null
}

/** A value that satisfies `s`, for the shapes a drive writes. */
const sample = (s: any): unknown =>
  s?.type === 'object' || s?.properties ? Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, sample(v)]))
  : s?.type === 'integer' || s?.type === 'number' ? 1
  : s?.type === 'boolean' ? true
  : s?.type === 'array' ? []
  : 'x'

const textOf = (content: string | ContentBlock[]): string =>
  typeof content === 'string' ? content : content.map(b =>
    b.type === 'text' ? b.text
    : b.type === 'thinking' ? b.thinking
    : b.type === 'compaction' ? b.content ?? ''
    : b.type === 'tool_result' ? (typeof b.content === 'string' ? b.content : (b.content ?? []).map(t => t.text).join(''))
    : JSON.stringify('input' in b ? b.input : b)).join('')

/** The largest prompt, in tokens; one over it is the 400 `prompt is too long`. */
export const CONTEXT_WINDOW = 1_000_000
/** Where the API summarizes when the edit names no trigger. */
export const COMPACTION_TRIGGER = 150_000

/** The messages the model reads: from the last `compaction` block that holds a summary, as the API drops what is before it. */
function applied(req: MessagesRequest): MessagesRequest {
  const at = req.messages.findLastIndex(m => Array.isArray(m.content) && m.content.some(b => b.type === 'compaction' && b.content !== null))
  return at < 1 ? req : { ...req, messages: req.messages.slice(at) }
}

/** Every text the prompt carries, for the token count. */
function promptText(req: MessagesRequest): string {
  const system = typeof req.system === 'string' ? req.system : (req.system ?? []).map(b => b.text).join('')
  return system + req.messages.map(m => textOf(m.content)).join('') + JSON.stringify(req.tools ?? '')
}

/** The blocks marked `cache_control`, as the strings the cache is keyed on. */
function cacheable(req: MessagesRequest): string[] {
  const out: string[] = []
  const walk = (blocks: unknown) => { for (const b of Array.isArray(blocks) ? blocks : []) if (b && typeof b === 'object' && 'cache_control' in b && b.cache_control) out.push(JSON.stringify(b)) }
  walk(req.system); walk(req.tools)
  for (const m of req.messages) walk(m.content)
  return out
}

/** What a thinking block is tied to: the system prompt, the tools and every message before it. A cache mark and the tools' order are not part of it. */
function boundTo(req: MessagesRequest, before: number): string {
  const blocks = (v: unknown) => typeof v === 'string' ? [{ type: 'text', text: v }] : v
  return JSON.stringify([
    blocks(req.system ?? []),
    [...(req.tools ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    req.messages.slice(0, before).map(m => [m.role, blocks(m.content)]),
  ], (k, v) => k === 'cache_control' ? undefined : v)
}

export function startAnthropicSink(opts: AnthropicSinkOptions = {}) {
  const KEY       = opts.key ?? 'sk-ant-dev'
  const FORBIDDEN = opts.forbiddenKey ?? 'sk-ant-forbidden'
  const seen: { method: string; path: string; headers: Record<string, string>; body: string; at: number }[] = []
  const sink = createSink({ lost: false, rateLimit: null as null | { retryAfter?: number; times?: number }, overloaded: false, failNext: false, dieMidStream: false, chop: false, reply: null as null | 'refusal' | 'max_tokens' | 'prose' | 'pause', toolUse: null as null | { name: string; input?: unknown }, errorMidStream: false, badInput: false, turns: null as null | { text?: string; toolUse?: { name: string; input?: unknown }[] }[], noSummary: null as null | 'tool' | 'refusal' }, {
    seen:  () => ({ requests: seen }),
    reset: () => { seen.length = 0 },
  })
  const { armed } = sink
  const cache = new Set<string>()
  /** signature → the thinking it signed and what came before it. */
  const signed = new Map<string, { thinking: string; bound: string }>()
  /** Every paused turn's content, as JSON, for the resume check. */
  const paused = new Set<string>()
  const sign = (thinking: string, req: MessagesRequest) => { const sig = `sig_${Buffer.from(thinking).toString('base64url').slice(0, 24)}${id('')}`; signed.set(sig, { thinking, bound: boundTo(req, req.messages.length) }); return sig }

  /** What the API refuses in the history a host sent back; null when it would accept it. */
  function badHistory(req: MessagesRequest): string | null {
    for (const [i, m] of req.messages.entries()) {
      if (m.role !== 'assistant' || typeof m.content === 'string') continue
      for (const [j, b] of m.content.entries()) {
        if (b.type === 'thinking' && signed.get(b.signature)?.thinking !== b.thinking) return `messages.${i}.content.${j}: thinking blocks cannot be modified. These blocks must remain as they were in the original response.`
      }
    }
    // Read from the latest summary on, as the API does. A turn that wrote one was signed before it, so it is not compared.
    const live = applied(req), skipped = req.messages.length - live.messages.length
    const drops = req.thinking?.type === 'adaptive' && req.thinking.block_binding?.prefix_mismatch_behavior === 'drop_block'
    if (!drops) for (const [i, m] of live.messages.entries()) {
      if (m.role !== 'assistant' || typeof m.content === 'string' || m.content.some(b => b.type === 'compaction')) continue
      const j = m.content.findIndex(b => b.type === 'thinking' && signed.get(b.signature)?.bound !== boundTo(live, i))
      if (j >= 0) return `messages.${i + skipped}.content.${j}: Invalid \`signature\` in \`thinking\` block. The block is bound to a different conversation. Remove the block, or set \`thinking.block_binding.prefix_mismatch_behavior\` to "drop_block".`
    }
    const last = req.messages[req.messages.length - 1]
    if (last.role === 'assistant' && !paused.has(JSON.stringify(last.content))) return `messages.${req.messages.length - 1}: a paused turn is resumed by sending it back unchanged`
    return null
  }

  /** The canned answer. Decides between a `tool_use` turn and the echo. */
  function answer(req: MessagesRequest): { content: AssistantBlock[]; stop_reason: MessagesResponse['stop_reason']; stop_details?: MessagesResponse['stop_details']; model?: string } {
    const mode = armed.reply; armed.reply = null
    const scripted = armed.toolUse; armed.toolUse = null
    if (armed.turns?.length) {
      const [turn, ...rest] = armed.turns; armed.turns = rest
      const calls = turn.toolUse ?? []
      return { stop_reason: calls.length ? 'tool_use' : 'end_turn', content: [
        ...(turn.text ? [{ type: 'text' as const, text: turn.text }] : []),
        ...calls.map(c => ({ type: 'tool_use' as const, id: id('toolu'), name: c.name, input: (c.input ?? {}) as Record<string, unknown> })),
      ] }
    }
    if (scripted) return { stop_reason: 'tool_use', content: [
      { type: 'tool_use', id: id('toolu'), name: scripted.name, input: (scripted.input ?? {}) as Record<string, unknown> },
    ] }
    const asked = textOf(req.messages.find(m => m.role === 'user')?.content ?? '')
    if (mode === 'refusal' && req.fallbacks === 'default') return { model: FALLBACK_MODEL, stop_reason: 'end_turn', content: [{ type: 'text', text: `You said: ${asked}` }] }
    if (mode === 'refusal')   return { stop_reason: 'refusal', content: [], stop_details: { type: 'refusal', category: 'cyber', explanation: 'declined by safeguards' } }
    if (mode === 'pause') {
      const call = id('srvtoolu')
      const content: AssistantBlock[] = [
        { type: 'server_tool_use', id: call, name: 'web_search', input: { query: asked } },
        { type: 'web_search_tool_result', tool_use_id: call, content: [{ type: 'web_search_result', url: 'https://example.com/', title: 'Example', encrypted_content: id('enc') }] },
      ]
      paused.add(JSON.stringify(content))
      return { stop_reason: 'pause_turn', content }
    }
    if (req.messages[req.messages.length - 1].role === 'assistant') return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Searched.' }] }
    if (mode === 'max_tokens') return { stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"name":' }] }
    if (mode === 'prose')     return { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sorry, I would rather answer in prose.' }] }
    const wanted = req.output_config?.format?.schema
    if (wanted) return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(sample(wanted)) }] }
    // A note from the host rides after the person's message and is not what they said.
    const last     = req.messages.findLast(m => m.role !== 'system')!
    const results  = req.messages.flatMap(m => typeof m.content === 'string' ? [] : m.content.filter(b => b.type === 'tool_result'))
    const weather  = req.tools?.find(t => t.name === 'get_weather')
    if (weather && results.length === 0) {
      const thinks  = req.thinking && req.thinking.type !== 'disabled'
      const thought = `The person asked about ${asked}; get_weather answers that.`
      return { stop_reason: 'tool_use', content: [
        ...(thinks ? [{ type: 'thinking' as const, thinking: thought, signature: sign(thought, req) }] : []),
        { type: 'text', text: 'Let me check.' },
        { type: 'tool_use', id: id('toolu'), name: 'get_weather', input: { location: asked } },
      ] }
    }
    if (results.length) return { stop_reason: 'end_turn', content: [{ type: 'text', text: `The weather is ${textOf(results[results.length - 1].content ?? '')}.` }] }
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: `You said: ${textOf(last.content)}` }] }
  }

  function usageFor(req: MessagesRequest, out: string): Usage {
    const marked = cacheable(req)
    let created = 0, read = 0
    if (req.cache_control) {
      // The mark on the request: everything up to the last message is written, and the longest prefix an earlier request wrote is read.
      const prefix = (n: number) => ({ ...req, messages: req.messages.slice(0, n) })
      const key    = (n: number) => boundTo(prefix(n), n)
      const hit    = req.messages.findLastIndex((_, i) => cache.has(key(i + 1))) + 1
      const whole  = tokens(promptText(req))
      read    = hit ? tokens(promptText(prefix(hit))) : 0
      created = whole - read
      cache.add(key(req.messages.length))
      return { input_tokens: 0, output_tokens: tokens(out), cache_creation_input_tokens: created, cache_read_input_tokens: read }
    }
    for (const m of marked) { if (cache.has(m)) read += tokens(m); else { cache.add(m); created += tokens(m) } }
    return { input_tokens: tokens(promptText(req)) - created - read, output_tokens: tokens(out), cache_creation_input_tokens: created, cache_read_input_tokens: read }
  }

  function streamOf(message: MessagesResponse, die: boolean, chop: boolean): Response {
    const { errorMidStream, badInput } = armed; armed.errorMidStream = armed.badInput = false
    const events: StreamEvent[] = [{ type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 1 } } }, { type: 'ping' }]
    message.content.forEach((block, index) => {
      if (block.type === 'text') {
        events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
        for (const word of block.text.match(/\S+\s*/g) ?? []) events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: word } })
      } else if (block.type === 'thinking') {
        events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } })
        for (const word of block.thinking.match(/\S+\s*/g) ?? []) events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: word } })
        events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } })
      } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
        events.push({ type: 'content_block_start', index, content_block: { ...block, input: {} } })
        const whole = JSON.stringify(block.input).slice(0, badInput ? -1 : undefined)
        for (let i = 0; i < whole.length; i += 7) events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: whole.slice(i, i + 7) } })
      } else if (block.type === 'compaction') {
        events.push({ type: 'content_block_start', index, content_block: { type: 'compaction', content: null } })
        events.push({ type: 'content_block_delta', index, delta: { type: 'compaction_delta', content: block.content } })
      } else events.push({ type: 'content_block_start', index, content_block: block })
      events.push({ type: 'content_block_stop', index })
    })
    events.push({ type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null, ...(message.stop_details ? { stop_details: message.stop_details } : {}) }, usage: { output_tokens: message.usage.output_tokens, ...(message.usage.iterations ? { iterations: message.usage.iterations } : {}) } })
    events.push({ type: 'message_stop' })

    // The vendor's own error inside a 2xx, after the answer began.
    if (errorMidStream) events.splice(3, Infinity, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })

    const enc = new TextEncoder()
    const frame = (ev: StreamEvent) => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        // Two reads cut inside a frame: a reader that parses per read loses an event.
        if (chop) {
          const whole = enc.encode(events.map(frame).join('')), cut = Math.floor(whole.length / 3) + 5
          controller.enqueue(whole.slice(0, cut)); await new Promise(r => setTimeout(r, 5))
          controller.enqueue(whole.slice(cut)); controller.close(); return
        }
        let deltas = 0
        for (const ev of events) {
          controller.enqueue(enc.encode(frame(ev)))
          await new Promise(r => setTimeout(r, 2))
          // The death: the first delta is on the wire and the socket goes away
          // with no terminating chunk, which is what a crashed upstream looks like.
          if (die && ev.type === 'content_block_delta' && ++deltas === 1) { controller.error(new Error('upstream died')); return }
        }
        controller.close()
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
  }

  const server = Bun.serve({
    port: opts.port ?? 0,
    idleTimeout: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname

      const own = await sink.control(req)
      if (own) return own

      const text = req.method === 'POST' ? await req.text() : ''
      seen.push({ method: req.method, path, headers: Object.fromEntries(req.headers), body: text, at: Date.now() })

      const key = req.headers.get('x-api-key')
      if (key === FORBIDDEN) return refuse('permission_error', 'Your API key does not have permission to use the specified resource.', 403)
      if (key !== KEY && !opts.otherKeys?.includes(key ?? '')) return refuse('authentication_error', 'invalid x-api-key', 401)
      // Refused by name before anything is parsed: this is the drive's negative control.
      if (!req.headers.get('anthropic-version')) return refuse('invalid_request_error', 'anthropic-version header is required', 400)
      if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return refuse('request_too_large', `Request body is ${text.length} bytes, over the ${MAX_BODY_BYTES} byte limit`, 413)

      if (armed.rateLimit)  {
        const { retryAfter, times = 1 } = armed.rateLimit
        armed.rateLimit = times > 1 ? { retryAfter, times: times - 1 } : null
        return refuse('rate_limit_error', 'This request would exceed your rate limit', 429, retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) })
      }
      if (armed.overloaded) { armed.overloaded = false; return refuse('overloaded_error', 'Overloaded', 529) }
      if (armed.failNext)   { armed.failNext = false;   return refuse('api_error', 'An unexpected error has occurred internal to Anthropic’s systems.', 500) }

      let body: MessagesRequest & { stream?: boolean }
      try { body = JSON.parse(text) } catch { return refuse('invalid_request_error', 'body is not valid JSON', 400) }
      if (!body.model) return refuse('invalid_request_error', 'model: Field required', 400)
      if (body.model.startsWith('retired-')) return refuse('not_found_error', `model: ${body.model}`, 404)
      if (!Array.isArray(body.messages) || !body.messages.length) return refuse('invalid_request_error', 'messages: at least one message is required', 400)
      const note = systemNoteProblem(body.messages)
      if (note) return refuse('invalid_request_error', note, 400)
      if ('betas' in body) return refuse('invalid_request_error', 'betas: Extra inputs are not permitted', 400)
      const betas = (req.headers.get('anthropic-beta') ?? '').split(',').map(b => b.trim())
      if ('fallbacks' in body && !betas.includes(FALLBACK_BETA)) return refuse('invalid_request_error', 'fallbacks: Extra inputs are not permitted', 400)
      if ('context_management' in body && !betas.includes(COMPACTION_BETA)) return refuse('invalid_request_error', 'context_management: Extra inputs are not permitted', 400)
      if (body.thinking && 'block_binding' in body.thinking && !betas.includes(BINDING_BETA)) return refuse('invalid_request_error', 'thinking.adaptive.block_binding: Extra inputs are not permitted', 400)
      const edit = body.context_management?.edits.find(e => e.type === 'compact_20260112')
      if (!edit && body.messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === 'compaction'))) return refuse('invalid_request_error', 'compaction blocks require the compact_20260112 edit in context_management', 400)
      if (edit?.trigger && edit.trigger.value < 50_000) return refuse('invalid_request_error', 'context_management.edits.0.trigger.value: must be at least 50000', 400)
      const history = badHistory(body)
      if (history) return refuse('invalid_request_error', history, 400)

      body = applied(body)
      const prompt = tokens(promptText(body))
      if (prompt > CONTEXT_WINDOW) return refuse('invalid_request_error', `prompt is too long: ${prompt} tokens > ${CONTEXT_WINDOW} maximum`, 400)

      let response: Response
      if (path === '/v1/messages/count_tokens' && req.method === 'POST') {
        response = json({ input_tokens: tokens(promptText(body)) })
      } else if (path === '/v1/messages' && req.method === 'POST') {
        if (!Number.isInteger(body.max_tokens) || body.max_tokens < 1) return refuse('invalid_request_error', 'max_tokens: Field required', 400)
        const schemaProblem = badSchema(body.output_config?.format?.schema)
        if (schemaProblem) return refuse('invalid_request_error', `output_config.format.schema: ${schemaProblem}`, 400)
        const compacts = !!edit && prompt >= (edit.trigger?.value ?? COMPACTION_TRIGGER)
        const missing  = armed.noSummary
        if (compacts) armed.noSummary = null
        const summary: AssistantBlock = { type: 'compaction', content: missing ? null : `Summary of ${body.messages.length} messages.` }
        // The summary replaces what came before it, so the pass that answers is billed for the summary alone.
        const pass = compacts && !missing ? { ...body, messages: [{ role: 'assistant' as const, content: [summary] }] } : body
        const said = compacts && missing === 'refusal'
          ? { content: [], stop_reason: 'refusal' as const, stop_details: { type: 'refusal', category: null, explanation: null }, model: undefined }
          : answer(body)
        const { stop_reason, stop_details, model } = said
        const content = compacts ? [summary, ...said.content] : said.content
        const usage = usageFor(pass, textOf(said.content))
        if (edit) usage.iterations = [
          ...(compacts ? [{ type: 'compaction', input_tokens: prompt, output_tokens: tokens(textOf([summary])) }] : []),
          { ...usage, type: 'message' },
        ]
        const message: MessagesResponse = {
          id: id('msg'), type: 'message', role: 'assistant', model: model ?? body.model, content, stop_reason, stop_sequence: null, ...(stop_details ? { stop_details } : {}),
          usage,
        }
        if (body.stream) { const { dieMidStream, chop } = armed; armed.dieMidStream = armed.chop = false; response = streamOf(message, dieMidStream, chop) }
        else response = json(message)
      } else return refuse('not_found_error', `Not found: ${req.method} ${path}`, 404)

      // A lost response: the completion is BILLED and the answer never leaves.
      await sink.lose()
      return response
    },
  })

  return {
    port: server.port,
    url:  `http://127.0.0.1:${server.port}`,
    key:  KEY,
    forbiddenKey: FORBIDDEN,
    stop() { sink.release(); server.stop(true) },
  }
}

if (import.meta.main) {
  const s = startAnthropicSink({ port: Number(process.env.ANTHROPIC_SINK_PORT ?? 0) })
  console.log(`[anthropic-sink] ${s.url}`)
}
