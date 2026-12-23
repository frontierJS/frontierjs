/*
 * test/models.test.ts — claudeModels: the list asked for with no chat, against a
 * stand-in `claude` that records what it was started with.
 */

import { afterAll, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeModels } from '../index.ts'

const dir = mkdtempSync(join(tmpdir(), 'fjs-models-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const standIn = (name: string, answer: string) => {
  const bin = join(dir, name)
  writeFileSync(bin, `#!/usr/bin/env bun
const stdin = await Bun.stdin.text()
await Bun.write(${JSON.stringify(join(dir, `${name}.json`))}, JSON.stringify({ argv: process.argv.slice(2), stdin, entry: process.env.CLAUDE_CODE_ENTRYPOINT, nested: process.env.CLAUDECODE ?? null }))
${answer}
`)
  chmodSync(bin, 0o755)
  return bin
}

test('asks with one initialize and no message, the hooks, MCP servers and session file off', async () => {
  const bin = standIn('good', `
console.log(JSON.stringify({ type: 'system', subtype: 'other' }))
console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: JSON.parse(stdin).request_id, response: { models: [{ value: 'default' }, { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-6', supportedEffortLevels: ['low'] }] } } }))`)
  const r = await claudeModels({ bin, cwd: dir, env: { ...process.env, CLAUDECODE: '1' } })
  expect(r).toMatchObject({ ok: true, value: [{ value: 'opus', displayName: 'Opus 5.6', efforts: ['low'] }] })
  const seen = JSON.parse(readFileSync(join(dir, 'good.json'), 'utf8'))
  expect(seen.stdin.trim().split('\n').map((l: string) => JSON.parse(l).request.subtype)).toEqual(['initialize'])
  expect(JSON.parse(seen.argv[seen.argv.indexOf('--settings') + 1])).toEqual({ disableAllHooks: true })
  expect(seen.argv).toContain('--strict-mcp-config')
  expect(seen.argv).toContain('--no-session-persistence')
  expect([seen.entry, seen.nested]).toEqual(['sdk-ts', null])
})

test('no list, and no program, are each unreadable with the reason', async () => {
  expect(await claudeModels({ bin: standIn('mute', ''), cwd: dir })).toMatchObject({ ok: false, reason: expect.stringContaining('listed no models') })
  expect(await claudeModels({ bin: join(dir, 'absent') })).toMatchObject({ ok: false, reason: expect.stringContaining('could not start') })
})
