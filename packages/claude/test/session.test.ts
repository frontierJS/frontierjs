/*
 * test/session.test.ts — `Session`, one long-lived process, against a FAKE
 * `claude`: a script that answers `initialize`, echoes each consumed message
 * (`isReplay`), asks one `can_use_tool` when the message says ASK, and exits
 * mid-turn when it says DIE, and replays one MCP call with its partial deltas
 * and a subagent's frame when it says MCP. The real program costs money and needs a login;
 * what its frames look like is `protocol.test.ts`'s replay of the recordings.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Session, type SessionEvent, type SessionMessage } from '../index.ts'

const dir = mkdtempSync(join(tmpdir(), 'frontierjs-claude-session-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const bin = join(dir, 'claude')
writeFileSync(bin, `#!/usr/bin/env node
const fs = require('fs')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
fs.writeFileSync(${JSON.stringify(join(dir, 'argv.json'))}, JSON.stringify({ argv: process.argv.slice(2), entry: process.env.CLAUDE_CODE_ENTRYPOINT ?? null, claudecode: process.env.CLAUDECODE ?? null }))
const at = process.argv.indexOf('--mcp-config')
if (at > 0) {
  const cfg = process.argv[at + 1]
  fs.writeFileSync(${JSON.stringify(join(dir, 'config.json'))}, JSON.stringify({ path: cfg, mode: fs.statSync(cfg).mode & 0o777, body: JSON.parse(fs.readFileSync(cfg, 'utf8')) }))
}
const answers = new Map()
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line)
  if (m.type === 'control_request') {
    const r = m.request.subtype === 'initialize' ? { commands: [{ name: 'compact', description: 'Compact' }], models: [{ value: 'haiku', displayName: 'Haiku' }] }
      : m.request.subtype === 'get_context_usage' ? { totalTokens: 10, maxTokens: 100, percentage: 10 } : {}
    return out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: r } })
  }
  if (m.type === 'control_response') { out(m); return answers.get(m.response.request_id)?.(m.response.response) }
  const text = m.message.content.map((b) => b.text).join('')
  out({ type: 'user', message: m.message, isReplay: true })
  out({ type: 'system', subtype: 'init', session_id: 's1', model: 'haiku', permissionMode: 'default', slash_commands: ['compact', 'review'] })
  if (text.includes('DIE')) { process.stderr.write('fell over\\n'); process.exit(3) }
  if (text.includes('SIG')) process.kill(process.pid, 'SIGTERM')
  if (text.includes('THINK')) out({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'thinking', thinking: 'mull it' }, { type: 'tool_use', id: 't9', name: 'Bash', input: { command: 'pwd' } }] } })
  if (text.includes('MCP')) {
    const call = { type: 'tool_use', id: 'toolu-7', name: 'mcp__app__invoices_list', input: { status: 'open', limit: 50, fields: ['id', 'total'] } }
    out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: { id: 'msg-1', content: [] } } })
    out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"status":' } } })
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-1', model: 'claude-haiku', usage: { input_tokens: 12, output_tokens: 5 }, content: [call] } })
    out({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_stop' } })
    out({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu-7', content: [{ type: 'text', text: '[{"id":1,"total":120},{"id":2,"total":80}]' }] }] }, tool_use_result: [{ id: 1 }] })
    out({ type: 'assistant', parent_tool_use_id: 'toolu-agent', message: { id: 'msg-2', model: 'claude-haiku', content: [{ type: 'text', text: 'from a subagent' }] } })
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'msg-3', model: 'claude-haiku', usage: { input_tokens: 30, output_tokens: 4 }, content: [{ type: 'text', text: 'Two open invoices.' }] } })
    return out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 })
  }
  if (text.includes('BGEND')) {
    out({ type: 'system', subtype: 'task_notification', task_id: 'b1', tool_use_id: 'toolu-sh', status: 'completed', summary: 'done' })
    out({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'killed' } })
  } else if (text.includes('BG')) {
    out({ type: 'system', subtype: 'task_started', task_id: 'b1', tool_use_id: 'toolu-sh', description: 'a background command', task_type: 'local_bash' })
    out({ type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu-ag', description: 'a background agent', task_type: 'local_agent', is_backgrounded: true })
    out({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'running' } })
  }
  if (!text.includes('ASK')) return out({ type: 'result', subtype: 'success', is_error: false, num_turns: 1 })
  out({ type: 'control_request', request_id: 'p1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, tool_use_id: 't1', permission_suggestions: [{ type: 'addRules' }] } })
  answers.set('p1', (d) => {
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: d.behavior !== 'allow', content: d.message ?? 'ok' }] } })
    out({ type: 'result', subtype: 'success', is_error: false, num_turns: 2 })
  })
})
`)
chmodSync(bin, 0o755)

function open(extra: Partial<ConstructorParameters<typeof Session>[0]> = {}) {
  const events: SessionEvent[] = []
  const heard: Record<string, unknown[]> = { commands: [], models: [], usage: [], init: [] }
  let exited = 0
  const exits: [number | null, string | null][] = []
  const s = new Session({
    cwd: dir, command: bin, host: 'Testbed', env: { ...process.env, CLAUDECODE: '1' },
    onEvent: e => events.push(e),
    onCommands: c => heard.commands.push(c), onModels: m => heard.models.push(m),
    onUsage: u => heard.usage.push(u), onInit: i => heard.init.push(i),
    onExit: (code, signal) => { exited++; exits.push([code, signal]) },
    ...extra,
  })
  const until = async (type: string, n = 1) => {
    for (let i = 0; i < 200 && events.filter(e => e.type === type).length < n; i++) await Bun.sleep(10)
    return events.filter(e => e.type === type)
  }
  return { s, events, heard, until, exited: () => exited, exits }
}

describe('a session', () => {
  test('a turn: the argv a live chat takes, the child labelled as the host\'s, the init and the lists heard, the end', async () => {
    const { s, until, heard, events } = open()
    s.send('hello')
    await until('end')
    expect(s.running).toBe(false)
    const seen = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8'))
    expect(seen.argv).toContain('--replay-user-messages')
    expect(seen).toMatchObject({ entry: 'sdk-ts', claudecode: null })
    expect(events.map(e => e.type)).toEqual(['session', 'result', 'end'])
    expect(heard.init).toEqual([{ model: 'haiku', commands: ['compact', 'review'], skills: [] }])
    expect((heard.commands.at(-1) as { name: string }[]).map(c => c.name)).toEqual(['compact', 'review'])
    expect(heard.models).toEqual([[{ value: 'haiku', displayName: 'Haiku', efforts: [] }]])
    for (let i = 0; i < 50 && !heard.usage.length; i++) await Bun.sleep(10)
    expect(heard.usage).toEqual([{ total: 10, max: 100, percent: 10 }])
    s.end()
  })

  test('a prompt: carded with the host\'s addition, refused for a choice it cannot carry, answered once, the deny named', async () => {
    const { s, until, events } = open({ card: a => ({ seenBy: a.tool }) })
    s.send('ASK')
    const [perm] = await until('permission')
    expect(perm).toMatchObject({ request: 'p1', tool: 'Bash', text: 'ls', toolUse: 't1', card: { always: true, seenBy: 'Bash' } })
    expect(s.asking).toBe(true)
    expect(s.cards()).toEqual([{ request: 'p1', tool: 'Bash', always: true, seenBy: 'Bash' }])
    expect(() => s.answer('p1', 'maybe')).toThrow('allow or deny')
    expect(() => s.answer('p1', 'allow', undefined, { answers: { x: 'y' } })).toThrow('AskUserQuestion')
    expect(s.answer('p1', 'deny', 'not now')).toEqual({ behavior: 'deny', message: 'The person using Testbed denied this Bash call, so it did not run. Their note: not now' })
    expect(() => s.answer('p1', 'allow')).toThrow('not waiting')
    await until('end')
    expect(events.filter(e => e.type === 'answered')).toEqual([{ type: 'answered', request: 'p1', behavior: 'deny' }])
    expect(events.find(e => e.type === 'refused')).toMatchObject({ id: 't1' })
    s.end()
  })

  test('a prompt denied in the host\'s own words, the person\'s note after them', async () => {
    const { s, until } = open({ deny: 'Declined. Wait.' })
    s.send('ASK')
    await until('permission')
    expect(s.answer('p1', 'deny')).toEqual({ behavior: 'deny', message: 'Declined. Wait.' })
    await until('end')
    s.end()
  })

  test('thinking is an event with its text, and a call carries the id its result names', async () => {
    const { s, until, events } = open()
    s.send('THINK')
    await until('end')
    expect(events.filter(e => e.type === 'thinking' || e.type === 'tool')).toEqual([{ type: 'thinking', text: 'mull it' }, { type: 'tool', id: 't9', text: 'Bash pwd' }])
    s.end()
  })

  test('tasks: a command or an agent left running after the result counts until its notification or a final status', async () => {
    const { s, until } = open()
    expect(s.tasks).toBe(0)
    s.send('BG')
    await until('end')
    expect(s.running).toBe(false)
    expect(s.tasks).toBe(2)
    s.send('BGEND')
    await until('end', 2)
    expect(s.tasks).toBe(0)
    s.end()
  })

  test('a process ended by a signal: the host hears the signal and no code', async () => {
    const { s, until, exits } = open()
    s.send('SIG')
    await until('end')
    expect(exits).toEqual([[null, 'SIGTERM']])
    expect(s.running).toBe(false)
  })

  test('a process that dies mid-turn: the error with its stderr, the end, the host told first', async () => {
    const { s, until, events, exited } = open()
    s.send('DIE')
    await until('end')
    expect(exited()).toBe(1)
    expect(open().exits).toEqual([])
    expect(events.find(e => e.type === 'error')).toMatchObject({ text: expect.stringContaining('exited mid-turn (code 3): fell over') })
    expect(s.running).toBe(false)
  })

  test('a program that is not there says so, and ending a session on purpose reports no death', async () => {
    const gone = open({ command: join(dir, 'nothing') })
    gone.s.send('hello')
    expect((await gone.until('error'))[0]).toMatchObject({ text: `${join(dir, 'nothing')} is not installed or not on PATH` })
    const quiet = open()
    quiet.s.end()
    for (let i = 0; i < 100 && !quiet.exited(); i++) await Bun.sleep(10)
    expect(quiet.exited()).toBe(1)
    expect(quiet.events).toEqual([])
  })

  test('the Observer: each complete message once with its blocks whole, no partials, no echo of the host\'s own', async () => {
    const heard: SessionMessage[] = []
    const { s, until, events } = open({ onMessage: m => { heard.push(m) } })
    s.send('MCP please')
    await until('end')
    expect(heard).toEqual([
      { role: 'assistant', id: 'msg-1', model: 'claude-haiku', usage: { input_tokens: 12, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'toolu-7', name: 'mcp__app__invoices_list', input: { status: 'open', limit: 50, fields: ['id', 'total'] } }] },
      { role: 'user', id: null, content: [{ type: 'tool_result', tool_use_id: 'toolu-7', content: [{ type: 'text', text: '[{"id":1,"total":120},{"id":2,"total":80}]' }] }] },
      { role: 'assistant', id: 'msg-2', model: 'claude-haiku', agent: 'toolu-agent', content: [{ type: 'text', text: 'from a subagent' }] },
      { role: 'assistant', id: 'msg-3', model: 'claude-haiku', usage: { input_tokens: 30, output_tokens: 4 }, content: [{ type: 'text', text: 'Two open invoices.' }] },
    ])
    expect(events.find(e => e.type === 'tool')).toMatchObject({ id: 'toolu-7' })
    s.end()
  })

  test('an Observer that throws loses the host its record, never the stream', async () => {
    const { s, until, events } = open({ onMessage: () => { throw new Error('the record is down') } })
    s.send('MCP please')
    await until('end')
    expect(events.map(e => e.type)).toContain('result')
    expect(events.filter(e => e.type === 'text' && !('agent' in e))).toEqual([{ type: 'text', text: 'Two open invoices.' }])
    expect(s.running).toBe(false)
    s.end()
  })

  test('an agent: its config in a 0600 file while it runs and gone after, the header never on argv, default mode, no Always allow', async () => {
    const agent = { server: 'app', url: 'http://localhost:9/api/mcp', headers: { authorization: 'Bearer sekrit' }, allow: ['invoices_list'], system: 'You are the app.' }
    const { s, until, events, exited } = open({ agent, permissionMode: 'auto', allowBypass: true })
    s.send('ASK')
    const [perm] = await until('permission')
    const seen = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8')).argv as string[]
    const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))
    expect(seen.join(' ')).not.toContain('sekrit')
    for (const f of ['--strict-mcp-config', '--mcp-config', '--tools', '--allowedTools', '--setting-sources', '--system-prompt']) expect(seen).toContain(f)
    expect(seen[seen.indexOf('--permission-mode') + 1]).toBe('default')
    expect(seen.filter(a => a === '--permission-mode')).toHaveLength(1)
    expect(seen).not.toContain('--allow-dangerously-skip-permissions')
    expect(config).toEqual({ path: seen[seen.indexOf('--mcp-config') + 1], mode: 0o600, body: { mcpServers: { app: { type: 'http', url: agent.url, headers: agent.headers } } } })
    expect(existsSync(config.path)).toBe(true)
    expect(perm).toMatchObject({ card: { always: false } })
    expect(() => s.answer('p1', 'allow', undefined, { always: true })).toThrow('no Always allow')
    await expect(s.setMode('acceptEdits')).rejects.toThrow('default mode')
    s.answer('p1', 'allow')
    await until('end')
    s.end()
    for (let i = 0; i < 300 && !exited(); i++) await Bun.sleep(10)
    expect(exited()).toBe(1)
    expect(existsSync(config.path)).toBe(false)
    expect(events.filter(e => e.type === 'answered')).toEqual([{ type: 'answered', request: 'p1', behavior: 'allow' }])
  })
})

describe('a gated session', () => {
  test('its tools and folders, no settings, default mode, no Always allow, and a refusal in the host\'s words', async () => {
    const { s, until, events } = open({ gated: { tools: ['Read', 'Bash'], addDirs: ['/elsewhere'], budget: 1 }, permissionMode: 'bypassPermissions', allowBypass: true })
    s.send('ASK')
    await until('permission')
    const argv: string[] = JSON.parse(readFileSync(join(dir, 'argv.json'), 'utf8')).argv
    const after = (flag: string) => argv[argv.indexOf(flag) + 1]
    expect([after('--setting-sources'), after('--tools'), after('--permission-mode'), after('--add-dir'), after('--max-budget-usd'), after('--settings')])
      .toEqual(['', 'Read,Bash', 'default', '/elsewhere', '1', '{"disableAllHooks":true}'])
    expect(argv).toContain('--strict-mcp-config')
    expect(argv).not.toContain('--allow-dangerously-skip-permissions')
    expect(argv).not.toContain('--allowedTools')
    expect(s.cards()[0].always).toBe(false)
    expect(() => s.answer('p1', 'allow', undefined, { always: true })).toThrow('no Always allow')
    await expect(s.setMode('acceptEdits')).rejects.toThrow('default mode')
    s.refuse('p1', 'Read only.')
    await until('end')
    expect(events.filter(e => e.type === 'answered')).toEqual([{ type: 'answered', request: 'p1', behavior: 'deny' }])
    s.end()
  })
})
