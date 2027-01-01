// test/server/schedules.test.ts — publishing at a time, a publish whose process
// died, and a new post, over a real git remote and a real queue.
//
// The app's clock is a stand-in: `due` marks a schedule as the app's would and
// calls the plugin. A dead process is a run left hanging in one engine, and the
// next attempt is a second engine, which is what another process holds.

import { afterAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLitestoneAuth, authSchemaFragments } from '@frontierjs/auth'
import { caravan } from '@frontierjs/caravan'
import { createApp } from '@frontierjs/junction'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { auditDatabase } from '../../../auth/test/audit-trail-model.ts'
import { GatePlugin, LEVELS } from '../../../litestone/src/index.js'
import { postFrom } from '../../src/editable.js'
import { createEngine, type SiteDraftsOptions } from '../../server/engine.ts'
import { siteDrafts, type BuildResult, type Caller, type Published, type Release, type Releases, type Schedule, type ScheduleFailed, type ScheduleHeld, type Schedules, type Sites } from '../../server/index.ts'
import { runPublish } from '../../server/publish.ts'
import { runScheduled } from '../../server/schedules.ts'

// Each of these is dozens of git calls, and an edit that is refused is looked at three times first.
setDefaultTimeout(30_000)

const git = (dir: string, ...argv: string[]) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' }).trim()
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as Error & { status: number })
const until = async <T>(what: string, read: () => T | Promise<T>): Promise<NonNullable<T>> => {
  for (let i = 0; i < 320; i++) {
    const found = await read()
    if (found) return found
    await Bun.sleep(25)
  }
  throw new Error(`${what} never came`)
}

const tmp    = mkdtempSync(join(tmpdir(), 'site-schedules-'))
const work   = join(tmp, 'work')
const remote = join(tmp, 'remote.git')
const page   = 'content/routes/index.md'
const TEMPLATE = "---\nfolder: content/routes/(blog)\nlayout: Post\ntitle: ''\ndate: 2020-01-01 00:00:00\nauthor: Kim # the owner\n---\nWrite here.\n"
for (const [path, text] of Object.entries({
  [page]: '---\ntitle: Welcome\n---\nWe open at nine.\n',
  'content/routes/(blog)/old.md': '---\ntitle: Old\ndate: 2019-05-05 10:00:00\n---\nOld.\n',
  'content/settings/post.md': TEMPLATE,
})) {
  mkdirSync(join(work, path, '..'), { recursive: true })
  writeFileSync(join(work, path), text)
}
git(tmp, 'init', '--quiet', '--initial-branch=main', work)
git(work, 'add', '.')
git(work, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-m', 'Site')
git(tmp, 'clone', '--quiet', '--bare', work, remote)

// ─── The app's side ──────────────────────────────────────────────────────

const SITE = 'site-1'
const people: Record<string, { name: string, role: 'edit' | 'publish' | null }> = {}
const now  = () => new Date().toISOString()
const rows: Release[] = []
const queuedAs: (Caller | undefined)[] = []
/** Run inside the publish, as it reaches a step. */
let onStep: Record<string, () => Promise<unknown>> = {}

const releases: Releases = {
  list: async ({ limit, outcome }) => rows.filter((r) => !outcome || r.outcome === outcome).toReversed().slice(0, limit),
  get:  async (id) => rows.find((r) => r.id === id) ?? null,
  queue: async ({ draft, by, as }) => {
    queuedAs.push(as)
    const row: Release = { id: `r${rows.length + 1}`, outcome: 'queued', draft, by, commit: null, url: null, step: null, output: null, createdAt: now(), startedAt: null, finishedAt: null }
    rows.push(row)
    return row
  },
  start: async (id) => {
    const row = rows.find((r) => r.id === id)
    return row?.outcome === 'queued' ? Object.assign(row, { outcome: 'running' as const, startedAt: now() }) : null
  },
  step: async (id, step) => {
    Object.assign(rows.find((r) => r.id === id)!, { step })
    const then = onStep[step]
    delete onStep[step]
    await then?.()
  },
  finish: async (id, { outcome, step, output, commit = null, url = null }) => {
    Object.assign(rows.find((r) => r.id === id)!, { outcome, step, output, commit, url, finishedAt: now() })
  },
}

const book: Schedule[] = []
const entry = (id: string) => book.find((s) => s.id === id)!
const schedules: Schedules = {
  list: async (site) => book.filter((s) => s.site === site && ['waiting', 'due', 'missed', 'failed'].includes(s.state)).map((s) => ({ ...s })),
  get:  async (id) => book.some((s) => s.id === id) ? { ...entry(id) } : null,
  set:  async (made) => {
    for (const s of book) if (s.draft === made.draft && ['waiting', 'due', 'missed', 'failed'].includes(s.state)) s.state = 'cancelled'
    book.push({ ...made, id: `s${book.length + 1}`, state: 'waiting', release: null, reason: null })
    return { ...book.at(-1)! }
  },
  approve: async (id, head) => { entry(id).head = head },
  cancel:  async (id) => { entry(id).state = 'cancelled' },
  started: async (id, release) => { entry(id).release = release },
  end:     async (id, end) => { Object.assign(entry(id), end) },
}

const sites: Sites = {
  open: async (id, me) => {
    const role = people[me.id]?.role
    return id === SITE && role ? { site: { id, name: 'spa.example' }, role } : null
  },
  list:   async () => [],
  people: async (ids) => ids.map((id) => ({ id, name: people[id]?.name ?? null, email: null })),
  system: async (id) => id !== SITE ? null : {
    id, name: 'spa.example', domain: 'spa.example', source: { repo: remote, branch: 'main' }, credential: null,
    cloudflare: () => ({ accountId: 'acct', workerName: 'spa', token: 'x' }), isDomainAttached: false,
  },
  releases: () => releases,
}

let served = ''
const address = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response(served) })
const LIVE = `http://127.0.0.1:${address.port}`

let shipped = 0
const published: Published[] = []
const held: ScheduleHeld[] = []
const failed: ScheduleFailed[] = []
const options: SiteDraftsOptions = {
  sites, dir: join(tmp, 'sites'), env: {}, publicUrl: 'https://app.example', schedules, addressWaitSeconds: 0,
  builder: async ({ preview }): Promise<BuildResult> => {
    if (!preview) shipped++
    return { outcome: 'succeeded', url: LIVE, seconds: 1, log: 'built' }
  },
  observers: {
    published:      (e) => { published.push(e) },
    scheduleHeld:   (e) => { held.push(e) },
    scheduleFailed: (e) => { failed.push(e) },
  },
}

const KEY = randomBytes(32).toString('hex')
const getLevel = (u: unknown) => {
  const user = u as { id?: string, isAdmin?: boolean } | null
  return !user?.id ? LEVELS.STRANGER : user.isAdmin ? LEVELS.ADMINISTRATOR : LEVELS.VISITOR
}
const plugin = siteDrafts(options)
const booted = (plug: ReturnType<typeof siteDrafts>, name: string) => createTestEnv({
  schema: `database main { path "./main.db" }\n${auditDatabase(tmp)}\n${authSchemaFragments('main')}`,
  plugins: [new GatePlugin({ getLevel })],
  encryptionKey: KEY,
  api: ({ db }: { db: any }) => {
    const app = createApp({ db, auth: createLitestoneAuth(db, { encryptionKey: KEY }) } as never)
    app.configure(caravan({ db: join(tmp, `${name}.db`) }))
    app.configure(plug)
    return app
  },
} as never) as any
const env = await booted(plugin, 'jobs')
await env.app.jobs.start()
afterAll(async () => {
  await env.close()
  address.stop(true)
  rmSync(tmp, { recursive: true, force: true })
})

const person = (id: string, name: string, role: 'edit' | 'publish', isAdmin = false) => {
  people[id] = { name, role }
  return sessionContext({ id, isAdmin } as never)
}
const kim   = person('kim', 'Kim', 'publish', true)
const jo    = person('jo', 'Jo', 'publish')
const owner = person('owner', 'Owner', 'edit')
const call  = (who: unknown, method: string, data: Record<string, unknown> = {}) => env.as(who).service('drafts').call(method, undefined, { appId: SITE, ...data }) as Promise<any>

const zone  = 'America/Denver'
const ahead = (ms = 3_600_000) => new Date(Date.now() + ms).toISOString()
const headOf = (draft: string) => git(remote, 'rev-parse', `draft/${draft}`)
const live   = (path = page) => git(remote, 'show', `main:${path}`)
const save   = async (who: unknown, draft: string, body: string) => {
  const { blob } = await call(who, 'read', { draft, path: page })
  return call(who, 'save', { draft, path: page, blob, body: `${body}\n` })
}
/** A draft with one edit on it. */
const drafted = async (name: string, body = `We open at ${name}.`) => {
  await call(kim, 'open', { name })
  return (await save(kim, name, body)).commit as string
}
const schedule = async (draft: string, more = {}) => (await call(kim, 'schedule', { draft, head: headOf(draft), publishAt: ahead(), timeZone: zone, ...more })).schedule as Schedule
const due  = async (id: string) => { if (entry(id).state === 'waiting') entry(id).state = 'due'; await plugin.publishScheduled(env.app, id) }
const over = (id: string) => until(`schedule ${id}`, () => ['published', 'failed'].includes(entry(id).state) ? entry(id) : null)
const settled = (id: string) => until(`release ${id}`, () => { const r = rows.find((x) => x.id === id); return r?.finishedAt && r.outcome !== 'running' ? r : null })
const idle = () => until('the queue to empty', () => env.app.jobs.list({ status: 'running' }).length === 0 && !env.app.jobs.list({ status: 'pending' }).some((j: any) => j.name === 'site:publish'))

beforeEach(async () => {
  await idle()
  onStep = {}
  published.length = held.length = failed.length = 0
})

// ─── What is claimed ─────────────────────────────────────────────────────

describe('a schedule', () => {
  test('is refused while no release is recorded', async () => {
    const head = await drafted('early')
    expect(await refusal(call(kim, 'schedule', { draft: 'early', head, publishAt: ahead(), timeZone: zone }))).toMatchObject({ status: 400, message: expect.stringMatching(/no release of this site is recorded/) })
    await settled((await call(kim, 'firstRelease')).published.id)
  })

  test('takes the publish role, the version that was seen, a real zone and a time ahead', async () => {
    const head = await drafted('noon')
    const ask  = (who: unknown, more = {}) => refusal(call(who, 'schedule', { draft: 'noon', head, publishAt: ahead(), timeZone: zone, ...more }))
    expect((await ask(owner))?.status).toBe(403)
    expect((await refusal(call(owner, 'unschedule', { draft: 'noon' })))?.status).toBe(403)
    expect((await ask(kim, { head: git(remote, 'rev-parse', 'main') }))?.status).toBe(409)
    for (const publishAt of [ahead(-1000), ahead(30_000), '2099-01-05T07:00:00', 'soon'])
      expect([publishAt, (await ask(kim, { publishAt }))?.status]).toEqual([publishAt, 400])
    for (const timeZone of ['Mars/Base', 'EST', undefined]) expect((await ask(kim, { timeZone }))?.status).toBe(400)
    expect(book).toEqual([])
  })

  test('is listed, replaced by asking again, and called off', async () => {
    const first  = await schedule('noon')
    const second = await schedule('noon', { publishAt: ahead(7_200_000) })
    expect(entry(first.id).state).toBe('cancelled')
    expect(await call(owner, 'list')).toMatchObject({
      canSchedule: true, schedules: [{ id: second.id, draft: 'noon', byName: 'Kim', changed: false, state: 'waiting', timeZone: zone }],
      newPost: { folder: 'content/routes/(blog)', under: '/' },
    })
    await call(kim, 'unschedule', { draft: 'noon' })
    expect((await call(kim, 'list')).schedules).toEqual([])
    expect((await refusal(call(kim, 'unschedule', { draft: 'noon' })))?.status).toBe(404)
  })

  test('publishes at its time as whoever scheduled it, and a second call makes no second release', async () => {
    const { id } = await schedule('noon')
    const before = rows.length
    await due(id)
    expect(await over(id)).toMatchObject({ state: 'published', reason: null, release: rows.at(-1)!.id })
    expect(live()).toContain('We open at noon.')
    expect(queuedAs.at(-1)).toEqual({ id: 'kim' })
    await until('the notice', () => published.length)
    expect(published).toMatchObject([{ outcome: 'succeeded', schedule: { id, state: 'published' } }])
    await due(id)
    await idle()
    expect([rows.length, published.length]).toEqual([before + 1, 1])
  })

  test('of somebody who may no longer publish fails, in words, with no release', async () => {
    await drafted('revoked')
    const { id } = await schedule('revoked')
    const before = rows.length
    people.kim.role = 'edit'
    try {
      await due(id)
      expect((await over(id)).reason).toMatch(/may no longer publish/)
    } finally {
      people.kim.role = 'publish'
    }
    expect([rows.length, failed.map((f) => f.schedule.id)]).toEqual([before, [id]])
  })

  test('is cancelled by publishing the draft by hand', async () => {
    const { id } = await schedule('revoked')
    await settled((await call(kim, 'publish', { draft: 'revoked' })).published.id)
    expect(entry(id).state).toBe('cancelled')
    await due(id)
    await idle()
    expect(entry(id)).toMatchObject({ state: 'cancelled', release: null })
  })

  test('waits for a release already in flight, and two due the same minute both ship', async () => {
    // Different files, so neither conflicts with the other.
    const a = await call(kim, 'post', { title: 'Twin a' })
    const b = await call(kim, 'post', { title: 'Twin b' })
    const one = await schedule('twin-a'), two = await schedule('twin-b')
    let free = () => {}
    onStep['Build and deploy'] = () => new Promise<void>((go) => { free = go })
    await due(one.id)
    await until('the first to be building', () => rows.at(-1)!.step === 'Build and deploy')
    await due(two.id)
    await until('the second to wait', () => env.app.jobs.list({ status: 'pending' }).some((j: any) => j.name === 'site:scheduled'))
    expect(entry(two.id)).toMatchObject({ state: 'due', release: null })
    expect((await refusal(call(kim, 'unschedule', { draft: 'twin-a' })))?.status).toBe(409)
    free()
    await over(one.id)
    await due(two.id)
    expect((await over(two.id)).state).toBe('published')
    expect([live(a.path), live(b.path)]).toEqual([expect.stringContaining('Twin a'), expect.stringContaining('Twin b')])
  })

  test('takes up the release its own dead run queued', async () => {
    await drafted('orphan')
    const { id } = await schedule('orphan')
    const left = await releases.queue({ draft: 'orphan', by: 'kim' })
    const before = rows.length
    await due(id)
    expect(await over(id)).toMatchObject({ state: 'published', release: left.id })
    expect(rows.length).toBe(before)
  })

  test('is refused, and the list says so, where the app keeps none', async () => {
    const none = await booted(siteDrafts({ ...options, dir: join(tmp, 'none'), schedules: undefined }), 'none')
    const ask  = (method: string, data = {}) => none.as(kim).service('drafts').call(method, undefined, { appId: SITE, ...data })
    expect(await ask('list')).toMatchObject({ canSchedule: false, schedules: [] })
    expect(await refusal(ask('schedule'))).toMatchObject({ status: 400, message: expect.stringMatching(/^Scheduling is not set up/) })
    await none.close()
  })
})

describe('an edit after scheduling', () => {
  test('by somebody who may publish goes live at its time, with nobody told', async () => {
    await drafted('theirs')
    const { id } = await schedule('theirs')
    const { commit } = await save(jo, 'theirs', 'Jo says eleven.')
    expect(entry(id)).toMatchObject({ head: commit, by: 'kim' })
    expect((await call(kim, 'list')).schedules).toMatchObject([{ changed: false }])
    await due(id)
    expect((await over(id)).state).toBe('published')
    expect([live(), held]).toEqual([expect.stringContaining('Jo says eleven.'), []])
  })

  test('by an editor holds it, and so does a publisher on top of theirs, until it is scheduled again', async () => {
    const approved = await drafted('mixed')
    const { id } = await schedule('mixed')
    const { commit: edited } = await save(owner, 'mixed', 'Owner says noon.')
    expect(held).toMatchObject([{ schedule: { id, head: approved }, head: edited }])
    // Building the editor's version again is not approving it.
    await call(kim, 'preview', { draft: 'mixed' })
    expect(entry(id).head).toBe(approved)
    await save(kim, 'mixed', 'Kim says one.')
    expect([entry(id).head, held.length]).toEqual([approved, 2])
    expect((await call(owner, 'list')).schedules).toMatchObject([{ changed: true }])

    const before = rows.length
    await due(id)
    expect((await over(id)).reason).toMatch(/edited after it was scheduled/)
    expect([rows.length, failed.length]).toEqual([before, 1])
    const again = await schedule('mixed')
    await due(again.id)
    expect((await over(again.id)).state).toBe('published')
    expect(live()).toContain('Kim says one.')
  })

  test('that lands between the check and the merge ships from a publisher, and never from an editor', async () => {
    await drafted('late')
    const first = await schedule('late')
    onStep.Merge = () => save(owner, 'late', 'Unapproved.')
    await due(first.id)
    expect(await over(first.id)).toMatchObject({ state: 'failed', reason: expect.stringMatching(/edited after it was scheduled/) })
    expect([rows.at(-1)!.step, live()]).toEqual(['Merge', expect.not.stringContaining('Unapproved.')])

    const second = await schedule('late')
    onStep.Merge = () => save(jo, 'late', 'At the last second.')
    await due(second.id)
    expect((await over(second.id)).state).toBe('published')
    expect(live()).toContain('At the last second.')
  })
})

describe('a publish whose process died', () => {
  const who = { name: 'Kim', email: '' }
  let n = 0
  /** Another process: its own clones, and no memory of the first. */
  const engine = (builder = options.builder) => createEngine({ ...options, builder, dir: join(tmp, `engine-${n++}`) })
  const wait = (step: string) => until(step, () => rows.at(-1)!.step === step)
  /** A release left at `Build and deploy`, its merge pushed. */
  const dieBuilding = async (draft: string, scheduleId?: string) => {
    const { id } = await releases.queue({ draft, by: 'kim' })
    if (scheduleId) Object.assign(entry(scheduleId), { state: 'due', release: id })
    let sent = ''
    void runPublish(engine(({ commit }) => { sent = commit; return new Promise(() => {}) }), SITE, id, who, scheduleId)
    await until('the build', () => sent)
    return { id, merge: sent }
  }

  test('before anything was uploaded leaves the live site as it was, and the next publish is not refused', async () => {
    await drafted('cut')
    const main = git(remote, 'rev-parse', 'main')
    const { id } = await releases.queue({ draft: 'cut', by: 'kim' })
    onStep.Merge = () => new Promise(() => {})
    void runPublish(engine(), SITE, id, who)
    await wait('Merge')
    const before = shipped
    expect(await runPublish(engine(), SITE, id, who)).toEqual({ outcome: 'failed' })
    expect(rows.at(-1)).toMatchObject({ outcome: 'failed', step: 'Merge', output: expect.stringMatching(/^interrupted .*live site is unchanged; publish again$/) })
    expect([git(remote, 'rev-parse', 'main'), shipped, published.length]).toEqual([main, before, 1])
    await settled((await call(kim, 'publish', { draft: 'cut' })).published.id)
    expect(live()).toContain('We open at cut.')
  })

  test('with the live address serving the merge is finished, and never built again', async () => {
    await drafted('landed')
    const { id: scheduleId } = await schedule('landed')
    const { id, merge } = await dieBuilding('landed', scheduleId)
    served = merge
    const before = shipped
    expect(await runPublish(engine(), SITE, id, who, scheduleId)).toEqual({ outcome: 'succeeded' })
    expect(rows.at(-1)).toMatchObject({ outcome: 'succeeded', commit: merge, url: LIVE })
    expect([git(remote, 'rev-parse', 'main'), shipped, entry(scheduleId).state]).toEqual([merge, before, 'published'])
    expect(git(remote, 'branch', '--list', 'draft/landed')).toBe('')
    // A third attempt finds it ended and tells nobody twice.
    expect(await runPublish(engine(), SITE, id, who, scheduleId)).toEqual({ outcome: 'already ended' })
    expect(published).toMatchObject([{ outcome: 'succeeded', schedule: { id: scheduleId } }])
  })

  test('after the site\'s branch had moved and the draft was gone is still a success', async () => {
    await drafted('advanced')
    const { id, merge } = await dieBuilding('advanced')
    git(remote, 'update-ref', 'refs/heads/main', merge)
    git(remote, 'update-ref', '-d', 'refs/heads/draft/advanced')
    rows.at(-1)!.step = 'Advance branch'
    served = merge
    expect(await runPublish(engine(), SITE, id, who)).toEqual({ outcome: 'succeeded' })
    expect(rows.at(-1)).toMatchObject({ commit: merge, outcome: 'succeeded' })
  })

  test('with the live address serving something else has failed where it stopped', async () => {
    await drafted('lost')
    const main = git(remote, 'rev-parse', 'main')
    const { id } = await dieBuilding('lost')
    served = main
    expect(await runPublish(engine(), SITE, id, who)).toEqual({ outcome: 'failed' })
    expect(rows.at(-1)).toMatchObject({ outcome: 'failed', step: 'Build and deploy', output: expect.stringMatching(/^interrupted .*does not show it/) })
    expect([git(remote, 'rev-parse', 'main'), published.length]).toEqual([main, 1])
  })

  test('that ended before it could say so tells its schedule, and then whoever is told', async () => {
    const { id } = await schedule('lost')
    const { id: release } = await releases.queue({ draft: 'lost', by: 'kim' })
    await releases.finish(release, { outcome: 'failed', step: 'Build and deploy', output: 'the build failed, so main stays where it was:\nsecret log' })
    Object.assign(entry(id), { state: 'missed', release })
    expect(await runPublish(engine(), SITE, release, who, id)).toEqual({ outcome: 'failed' })
    expect([entry(id).state, entry(id).reason, published.length]).toEqual(['failed', 'the build failed, so main stays where it was', 1])
  })

  test('is joined, not settled, while this process is still running it', async () => {
    const { id } = await releases.queue({ draft: 'lost', by: 'kim' })
    let finish = () => {}
    const same = engine(() => new Promise((done) => { finish = () => done({ outcome: 'succeeded', url: LIVE, seconds: 1, log: '' }) }))
    const first = runPublish(same, SITE, id, who)
    await wait('Build and deploy')
    const second = runPublish(same, SITE, id, who)
    await until('the build', () => { finish(); return rows.at(-1)!.outcome === 'succeeded' })
    expect([await first, await second, published.length]).toEqual([{ outcome: 'succeeded' }, { outcome: 'succeeded' }, 1])
  })

  test('and a schedule run whose process died after its release began dispatches that one again', async () => {
    await drafted('twice')
    const { id } = await schedule('twice')
    Object.assign(entry(id), { state: 'due', release: 'r-old' })
    const sent: string[] = []
    const run = { dispatchPublish: async (d: { release: string }) => { sent.push(d.release) }, isDispatched: () => true, later: async () => {} }
    const before = rows.length
    for (let i = 0; i < 2; i++) expect(await runScheduled(engine(), id, run)).toEqual({ outcome: 'publishing' })
    expect([sent, rows.length]).toEqual([['r-old', 'r-old'], before])
    entry(id).state = 'cancelled'
  })
})

describe('a new post', () => {
  const file = (draft: string, path: string) => git(remote, 'show', `draft/${draft}:${path}`)

  test('is one file from the template, on a draft of its own, in one commit', async () => {
    const title = '5 ways: "Yes" # & more'
    const made = await call(owner, 'post', { title })
    expect(made).toMatchObject({ name: 'post-5-ways-yes-more', path: 'content/routes/(blog)/5-ways-yes-more.md', address: '/5-ways-yes-more/' })
    const text = file(made.name, made.path)
    expect(text).toMatch(/^---\nlayout: Post\ntitle: .*\ndate: \d{4}-\d\d-\d\d \d\d:\d\d:\d\d\nauthor: Kim # the owner\n---\nWrite here\.$/)
    expect(text).not.toContain('2020-01-01')
    expect((await call(owner, 'read', { draft: made.name, path: made.path })).keys.find((k: any) => k.key === 'title').value).toBe(title)
    expect(git(remote, 'log', '--format=%an|%s', `main..draft/${made.name}`)).toBe(`Owner|New post: ${title}`)
  })

  test('refuses a title that is empty, runs code, or is already a page', async () => {
    const heads = git(remote, 'for-each-ref')
    for (const [title, words] of [['  ', /title/], ['Old', /already on the site/], ['<script>x</script>', /code or markup/], ['!!!', /letter or number/]] as const)
      expect(await refusal(call(owner, 'post', { title }))).toMatchObject({ status: 400, message: expect.stringMatching(words) })
    expect(git(remote, 'for-each-ref')).toBe(heads)
  })

  test('is dated with the time it is scheduled for, in that zone, and the dated version is the approved one', async () => {
    const { path } = await call(kim, 'post', { title: 'Snow day' })
    const before = headOf('snow-day')
    const { schedule: made, head } = await call(kim, 'schedule', { draft: 'snow-day', head: before, publishAt: '2099-01-05T14:00:00Z', timeZone: zone })
    expect(file('snow-day', path)).toContain('date: 2099-01-05 07:00:00')
    expect([made.head, head, held]).toEqual([headOf('snow-day'), headOf('snow-day'), []])
    expect(git(remote, 'rev-parse', 'draft/snow-day^')).toBe(before)
    // The same time again changes nothing, so it commits nothing.
    await call(kim, 'schedule', { draft: 'snow-day', head, publishAt: '2099-01-05T14:00:00Z', timeZone: zone })
    expect(headOf('snow-day')).toBe(head)
  })

  test('is dated with now when published by hand, and a post already live keeps its date', async () => {
    const old = 'content/routes/(blog)/old.md'
    const { blob } = await call(kim, 'read', { draft: 'snow-day', path: old })
    await call(kim, 'save', { draft: 'snow-day', path: old, blob, body: 'Older.\n' })
    const { published: queued } = await call(kim, 'publish', { draft: 'snow-day' })
    await settled(queued.id)
    const [, date] = /date: (.*)/.exec(live('content/routes/(blog)/snow-day.md'))!
    expect(Math.abs(Date.parse(`${date.replace(' ', 'T')}Z`) - Date.now())).toBeLessThan(120_000)
    expect(live(old)).toContain('date: 2019-05-05 10:00:00')
  })

  test('is offered by no site whose template names a folder outside content/, or that has none', async () => {
    const seed = join(tmp, 'seed')
    git(tmp, 'clone', '--quiet', remote, seed)
    const commit = (text: string | null) => {
      const at = join(seed, 'content/settings/post.md')
      if (text === null) rmSync(at); else writeFileSync(at, text)
      git(seed, 'add', '-A')
      git(seed, '-c', 'user.name=Dev', '-c', 'user.email=d@x.co', 'commit', '--quiet', '-m', 'Template')
      git(seed, 'push', '--quiet', 'origin', 'main')
    }
    // `list` reuses a fetch this young, and `post` never does.
    for (const [text, words] of [[TEMPLATE.replace('content/routes/(blog)', 'content/../src'), /cannot go in/], [TEMPLATE.replace('content/routes/(blog)', 'src/posts'), /cannot go in/], [null, /no template/]] as const) {
      commit(text)
      expect((await refusal(call(kim, 'post', { title: 'Nope' })))?.message).toMatch(words)
      expect((await call(kim, 'list')).newPost).toBeNull()
    }
  })

  test('is given a title and no date by a template holding neither', () => {
    expect(postFrom('---\nfolder: content/x\ntags:\n  - a\n---\nHi\n', { title: 'A: b', date: 'x' })).toEqual({ text: '---\ntitle: "A: b"\ntags:\n  - a\n---\nHi\n' })
    expect(postFrom('No front matter\n', { title: 'x', date: 'x' })).toHaveProperty('refused')
  })
})
