// test/server/docker/ask.test.ts — an ask's box, over the real wrapper and a
// real container whose `claude` is a stand-in that fails when it can see what
// it was not given. The rest of an ask is ../drafts.test.ts.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAsk, type AskEvent } from '@frontierjs/claude'
import { dockerBox } from '../../../server/docker/index.ts'
import type { AskBox } from '../../../server/index.ts'
import { cleanUp, standIn, unavailable } from './image.ts'

const NAME = `test-${randomBytes(3).toString('hex')}`
const why = unavailable()
if (why) console.warn(`docker/ask.test.ts: skipped: ${why}`)

test('the box is told which credential it was passed, and hands on nothing else of the environment', () => {
  process.env.SITE_KIT_TEST_SECRET = 'x'
  const box = dockerBox({ name: 'spa' }).askBox({ name: 'ANTHROPIC_API_KEY', value: 'k' })
  const env = box.envFor('/tmp/run-1', 'site-ask-1')
  delete process.env.SITE_KIT_TEST_SECRET
  expect(env).toMatchObject({ ASK_BOX_IMAGE: expect.stringMatching(/^spa-ask-box:[0-9a-f]{12}$/), ASK_BOX_NETWORK: 'spa-build', ASK_BOX_CREDENTIAL: 'ANTHROPIC_API_KEY' })
  expect(Object.keys(env).filter((k) => !/^(ASK_BOX_|DOCKER_|PATH$|HOME$)/.test(k))).toEqual([])
})

describe.skipIf(why !== null)('an ask in the box', () => {
  let box: AskBox
  let parent: string
  let dir: string
  let name: string

  beforeAll(async () => {
    // Both are set in the app; only the one passed may reach the container.
    process.env.SITE_KIT_TEST_SECRET = 'app-secret'
    process.env.CLAUDE_CODE_OAUTH_TOKEN ??= 'not-a-real-login'
    parent = mkdtempSync(join(tmpdir(), 'site-ask-test-'))
    writeFileSync(join(parent, 'neighbor.md'), 'another run')
    box = dockerBox({ name: NAME, askImage: await standIn('fake-claude', 'ask-box', 'claude') }).askBox({ name: 'ANTHROPIC_API_KEY', value: 'not-a-real-key' })
  }, 600_000)
  afterAll(() => {
    delete process.env.SITE_KIT_TEST_SECRET
    if (process.env.CLAUDE_CODE_OAUTH_TOKEN === 'not-a-real-login') delete process.env.CLAUDE_CODE_OAUTH_TOKEN
    expect(cleanUp(NAME)).toEqual([])
    rmSync(parent, { recursive: true, force: true })
  }, 60_000)
  beforeEach(() => {
    dir = mkdtempSync(join(parent, 'run-'))
    name = `site-ask-${randomBytes(6).toString('hex')}`
    mkdirSync(join(dir, 'content/routes'), { recursive: true })
    writeFileSync(join(dir, 'content/routes/index.md'), 'We open at nine.\n')
    writeFileSync(join(dir, 'content/routes/old.md'), 'old\n')
  })

  /** What server/ask.ts does around a run. */
  async function ask(prompt: string, timeoutMs = 60_000) {
    const events: AskEvent[] = []
    const bringBack = await box.prepare!(dir, name)
    const run = runAsk({
      root: dir, edit: join(dir, 'content'), bin: box.bin, prompt,
      env: { ...box.envFor(dir, name), [box.credential.name]: box.credential.value }, onEvent: (e) => events.push(e),
    })
    if ('error' in run) throw new Error(run.error)
    const timer = setTimeout(() => { process.kill(-run.child.pid!, 'SIGTERM'); void box.stop!(name) }, timeoutMs)
    const code = await run.done
    clearTimeout(timer)
    return { code, events, bringBack }
  }

  test('it sees the draft and its credential and nothing of the app, and its edits come back', async () => {
    const { code, events, bringBack } = await ask(`Change the hours probe:${join(parent, 'neighbor.md')} probe:${import.meta.path}`)
    expect(events.filter((e) => e.type === 'error')).toEqual([])
    expect(code).toBe(0)
    expect(readFileSync(join(dir, 'content/routes/index.md'), 'utf8')).toBe('We open at nine.\n')
    await bringBack()
    expect(readFileSync(join(dir, 'content/routes/index.md'), 'utf8')).toBe('We open at eight.\n')
    expect(readdirSync(join(dir, 'content/routes')).sort()).toEqual(['index.md', 'new.md'])
    await box.stop!(name)
    expect(readdirSync(parent).filter((f) => f.endsWith('.out'))).toEqual([])
  }, 90_000)

  test('a link it left is refused, and the draft copy is as it was', async () => {
    const { bringBack } = await ask('leave a link')
    await expect(bringBack()).rejects.toThrow('the run left content/link.md, which is not a file')
    expect(existsSync(join(dir, 'content/routes/old.md'))).toBe(true)
    await box.stop!(name)
  }, 90_000)

  test('stopped at its time, it leaves nothing on the daemon', async () => {
    const t = performance.now()
    await ask('take forever', 3_000)
    expect(performance.now() - t).toBeLessThan(30_000)
    await box.stop!(name)
  }, 90_000)

  test('changes that cannot be fetched fail the ask, never pass as none', async () => {
    const bringBack = await box.prepare!(dir, name)
    await box.stop!(name)
    await expect(bringBack()).rejects.toThrow('the run is no longer on the docker daemon')
    expect(existsSync(join(dir, 'content/routes/old.md'))).toBe(true)
  }, 60_000)
})
