/**
 * research.test.ts -- the Research screen's domain over a temp REPORTS_DIR, an
 * injected fetcher and resolver, and a stand-in `claude`. No network, and the
 * owner's reports are never read.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join }   from 'node:path'

import { extract } from '../src/domain/clerk/fetch.ts'
import { createResearch } from '../src/domain/research/research.ts'
import { guarded, privateAddress } from '../src/domain/research/net.ts'
import { coverage, diffPage, HOUR } from '../src/domain/research/rules.ts'

const home = mkdtempSync(join(tmpdir(), 'wb-research-'))
process.env.WORKBENCH_DIR = join(home, 'workbench')
afterAll(() => rmSync(home, { recursive: true, force: true }))

const topic = (id: string, extra: object = {}) => ({ id, part: 'p', name: id, question: `${id}?`, search: [], ...extra })
const feedOf = (...items: Array<[string, string]>) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>${items.map(([title, url]) => `<item><title>${title}</title><link>${url}</link><pubDate>Mon, 28 Dec 2026 10:00:00 GMT</pubDate></item>`).join('')}</channel></rss>`
const pageOf = (...paras: string[]) => `<html><head><title>Docs</title></head><body><main>${paras.map(p => `<p>${p}</p>`).join('')}</main></body></html>`
const long = (word: string) => Array.from({ length: 30 }, (_, i) => `${word}${i}`).join(' ')

let n = 0
function setup (conf: object = {}) {
  const dir = join(home, `r${++n}`)
  mkdirSync(join(dir, 'demo'), { recursive: true })
  writeFileSync(join(dir, 'demo', 'report.json'), JSON.stringify({
    title: 'Demo', icon: 'shield', parts: [{ id: 'p', name: 'Part' }],
    topics: [topic('one', { controls: ['keep.me'] }), topic('two')],
    watch: [{ id: 'f', name: 'Feed', url: 'https://news.test/feed', kind: 'feed', topic: 'one' }], extra: { a: 1 }, ...conf,
  }, null, 2) + '\n')
  writeFileSync(join(dir, 'demo', 'guide.md'), 'for owners')
  const web: Record<string, () => Response> = {}
  let clock = new Date('2026-12-30T12:00:00Z')
  const bin = join(dir, 'claude')
  const research = createResearch({
    dir: () => dir, bin: () => bin, now: () => clock, environ: () => ({ PATH: process.env.PATH }),
    resolve: async host => host === 'inside.test' ? ['10.0.0.5'] : ['93.184.216.34'],
    fetcher: async url => web[url]?.() ?? new Response('gone', { status: 404 }),
  })
  return {
    dir, research, web,
    serve: (url: string, body: string, type = 'application/rss+xml') => { web[url] = () => new Response(body, { headers: { 'content-type': type } }) },
    later: (hours: number) => { clock = new Date(clock.getTime() + hours * HOUR) },
    finds: () => JSON.parse(readFileSync(join(dir, 'demo', 'finds.json'), 'utf8')),
    conf: () => JSON.parse(readFileSync(join(dir, 'demo', 'report.json'), 'utf8')),
    view: async () => await research.read({ report: 'demo' }) as any,
    claude: (result: string, searched = true) => {
      const frames = [
        { type: 'assistant', message: { content: searched ? [{ type: 'tool_use', id: 't1', name: 'WebSearch', input: {} }] : [] } },
        { type: 'user', message: { content: searched ? [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] : [] } },
        { type: 'result', subtype: 'success', is_error: false, result },
      ]
      writeFileSync(bin, `#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' ${frames.map(f => `'${JSON.stringify(f).replaceAll("'", "'\\''")}'`).join(' ')}\n`)
      chmodSync(bin, 0o755)
    },
  }
}

describe('watches', () => {
  test('a failed check is failed, never quiet, and keeps what was seen', async () => {
    const t = setup()
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a']))
    await t.research.check({ report: 'demo' })
    const seen = t.finds().seen.f
    const okAt = t.finds().checks['watch:f'].okAt
    t.later(25)
    t.web['https://news.test/feed'] = () => new Response('no', { status: 500 })
    await t.research.check({ report: 'demo' })
    expect(t.finds().checks['watch:f']).toMatchObject({ outcome: 'failed', error: 'news.test answered 500', okAt })
    expect(t.finds().seen.f).toEqual(seen)
    expect((await t.view()).coverage.sources[0].state).toBe('failed')
  })

  test('a feed with no items is failed', async () => {
    const t = setup()
    t.serve('https://news.test/feed', feedOf())
    await t.research.check({ report: 'demo' })
    expect(t.finds().checks['watch:f'].outcome).toBe('failed')
    expect(t.finds().seen.f).toBeUndefined()
  })

  test('never and stale do not read as nothing new', async () => {
    const t = setup()
    let v = await t.view()
    expect(v.coverage.sources[0].state).toBe('never')
    expect(v.coverage.line).toContain('not checked')
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a']))
    await t.research.check({ report: 'demo' })
    t.later(49)
    v = await t.view()
    expect(v.coverage.sources[0].state).toBe('stale')
    expect(v.coverage.topics.find((x: any) => x.id === 'one').state).toBe('gap')
    expect(v.coverage.gaps).toBe(2)
  })

  test('new items are offered once, and ignored ones never', async () => {
    const t = setup({ ignore: ['casino'] })
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a']))
    await t.research.check({ report: 'demo' })
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a'], ['Fresh story', 'https://news.test/b'], ['Casino story', 'https://news.test/c']))
    await t.research.check({ report: 'demo' })
    await t.research.check({ report: 'demo' })
    expect(t.finds().finds.map((f: any) => f.title)).toEqual(['Old story', 'Fresh story'])
  })

  test('a page offers one find for its new passages', () => {
    const page = { name: 'Docs', url: 'https://docs.test/' }
    const first = diffPage(long('alpha'), undefined, page)
    expect(first.offers).toEqual([])
    const next = diffPage(`${long('alpha')}\n\n${long('beta')}\n\nshort`, first.seen, page)
    expect(next.offers).toHaveLength(1)
    expect(next.offers[0].title).toBe('Docs: 1 new passage')
  })

  test('a page watch is checked through the page reader', async () => {
    const t = setup({ watch: [{ id: 'd', name: 'Docs', url: 'https://docs.test/', kind: 'page' }] })
    t.serve('https://docs.test/', pageOf(long('alpha'), long('gamma')), 'text/html')
    await t.research.check({ report: 'demo' })
    t.serve('https://docs.test/', pageOf(long('alpha'), long('gamma'), long('beta')), 'text/html')
    await t.research.check({ report: 'demo' })
    expect(t.finds().checks['watch:d']).toMatchObject({ outcome: 'new', found: 1 })
  })

  test('a long article is read however much embedded data surrounds it, and a short one is not', () => {
    const page = (paras: number) => pageOf(...Array.from({ length: paras }, (_, i) => long(`w${i}x`))).replace('</body>', `<div>${long('data ').repeat(400)}</div></body>`)
    expect('refused' in extract(page(12), 'https://help.test/a')).toBe(true)
    expect('refused' in extract(page(12), 'https://help.test/a', { enough: 300 })).toBe(false)
    expect('refused' in extract(page(3), 'https://help.test/a', { enough: 300 })).toBe(true)
  })

  test('the job checks what is due, and retries a failure sooner', async () => {
    const t = setup()
    expect((await t.research.checkDue()).checked).toBe(1)
    expect((await t.research.checkDue()).checked).toBe(0)
    t.later(7)
    expect((await t.research.checkDue()).checked).toBe(1)
  })

  test('test says what a URL is and offers an advertised feed', async () => {
    const t = setup()
    t.serve('https://docs.test/', `<html><head><title>Docs</title><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body><p>${long('a')}</p><p>${long('b')}</p></body></html>`, 'text/html')
    expect(await t.research.test({ url: 'https://docs.test/' })).toMatchObject({ kind: 'page', feed: 'https://docs.test/feed.xml' })
    t.serve('https://news.test/atom', '<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><entry><title>One</title><link href="/one"/><id>1</id></entry></feed>', 'application/atom+xml')
    expect(await t.research.test({ url: 'https://news.test/atom' })).toMatchObject({ kind: 'feed', count: 1 })
  })
})

describe('private hosts', () => {
  test('are refused by name, address, lookup and redirect', async () => {
    const t = setup()
    for (const url of ['http://localhost/', 'http://127.0.0.1/', 'http://0x7f.1/', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'https://inside.test/'])
      expect(await t.research.test({ url })).toMatchObject({ refused: expect.stringContaining('not fetched') })
    t.web['https://news.test/feed'] = () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:5501/' } })
    await t.research.check({ report: 'demo' })
    expect(t.finds().checks['watch:f'].error).toContain('not fetched')
    expect(privateAddress('93.184.216.34')).toBe(false)
    expect(privateAddress('2606:4700::1111')).toBe(false)
    expect(guarded()).toBeFunction()
  })
})

describe('focus', () => {
  test('unknown keys and ids survive a save, the previous copy is kept, a stale base is refused', async () => {
    const t = setup()
    const before = readFileSync(join(t.dir, 'demo', 'report.json'), 'utf8')
    const v = await t.view()
    const out = await t.research.saveFocus({ report: 'demo', topics: [...v.topics, { name: 'Service area pages', question: 'What changed?', part: 'p', search: ['x', ''] }], base: v.updatedAt }) as any
    expect(out.topics.map((x: any) => x.id)).toEqual(['one', 'two', 'service-area-pages'])
    expect(t.conf()).toMatchObject({ icon: 'shield', extra: { a: 1 }, topics: [{ controls: ['keep.me'] }, {}, { search: ['x'] }] })
    expect(Object.keys(t.conf()).slice(0, 3)).toEqual(['title', 'icon', 'parts'])
    expect(readFileSync(join(t.dir, 'demo', 'report.json.prev'), 'utf8')).toBe(before)
    expect(await t.research.saveFocus({ report: 'demo', ignore: ['a'], base: { focus: 1 } })).toHaveProperty('stale')
    expect(await t.research.saveFocus({ report: 'demo', guide: 'x', base: { guide: 1 } })).toHaveProperty('stale')
  })

  test('a repointed source has not been checked', async () => {
    const t = setup()
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a']))
    await t.research.check({ report: 'demo' })
    const v = await t.view()
    const out = await t.research.saveFocus({ report: 'demo', watch: [{ ...v.watch[0], url: 'https://other.test/feed' }], base: v.updatedAt }) as any
    expect(out.coverage.sources[0].state).toBe('never')
  })

  test('only a listed folder is a report, and a corrupt file is an error', async () => {
    const t = setup()
    for (const report of ['../demo', '..', '/etc', 'nope']) expect(await t.research.read({ report })).toHaveProperty('refused')
    writeFileSync(join(t.dir, 'demo', 'finds.json'), '{ broken')
    expect(await t.research.read({ report: 'demo' })).toHaveProperty('refused')
    expect(t.research.reports().reports[0].error).toContain('finds.json')
  })

  test('several finds are skipped together, or none when one is unknown', async () => {
    const t = setup()
    for (const title of ['One', 'Two']) await t.research.add({ report: 'demo', title })
    const ids = t.finds().finds.map((f: any) => f.id)
    expect(await t.research.triage({ report: 'demo', ids: [...ids, 'nope'], status: 'skipped' })).toHaveProperty('refused')
    expect(t.finds().finds.every((f: any) => f.status === 'kept')).toBe(true)
    await t.research.triage({ report: 'demo', ids, status: 'skipped' })
    expect(t.finds().finds.every((f: any) => f.status === 'skipped')).toBe(true)
  })

  test('mute, hand add and triage', async () => {
    const t = setup()
    t.serve('https://news.test/feed', feedOf(['Old story', 'https://news.test/a']))
    await t.research.check({ report: 'demo' })
    await t.research.mute({ report: 'demo', phrase: 'news.test' })
    expect(t.finds().finds[0].status).toBe('skipped')
    expect(t.conf().ignore).toEqual(['news.test'])
    await t.research.add({ report: 'demo', title: 'An owner said so' })
    const id = t.finds().finds[1].id
    expect(t.finds().finds[1].status).toBe('kept')
    await t.research.triage({ report: 'demo', id, status: 'skipped', topic: 'two' })
    expect(t.finds().finds[1]).toMatchObject({ status: 'skipped', topic: 'two' })
  })
})

describe('search', () => {
  const go = async (t: ReturnType<typeof setup>) => {
    await t.research.search({ report: 'demo', topic: 'two' })
    await t.research.idle()
    return t.finds().checks['search:two']
  }

  test('a reply that is not JSON is failed', async () => {
    const t = setup()
    t.claude('I found nothing much.')
    expect(await go(t)).toMatchObject({ outcome: 'failed', okAt: null })
    expect((await t.view()).coverage.topics.find((x: any) => x.id === 'two').state).toBe('gap')
  })

  test('an empty list without a search that worked is failed', async () => {
    const t = setup()
    t.claude('[]', false)
    expect((await go(t)).outcome).toBe('failed')
  })

  test('dead links are dropped and counted', async () => {
    const t = setup()
    t.serve('https://news.test/live', 'hi', 'text/html')
    t.claude(JSON.stringify([{ title: 'Live', url: 'https://news.test/live', why: 'w', publishedAt: null }, { title: 'Dead', url: 'https://news.test/dead' }, { title: 'Inside', url: 'http://127.0.0.1/' }]))
    expect(await go(t)).toMatchObject({ outcome: 'new', found: 1, error: '2 dead links dropped' })
    expect(t.finds().finds.map((f: any) => f.title)).toEqual(['Live'])
  })

  test('a run in progress is not ok on disk, and only one runs', async () => {
    const t = setup()
    t.claude('[]')
    await t.research.search({ report: 'demo', topic: 'two' })
    expect(t.finds().checks['search:two'].outcome).toBe('failed')
    expect(await t.research.search({ report: 'demo', topic: 'one' })).toHaveProperty('stale')
    await t.research.idle()
    expect(t.finds().checks['search:two'].outcome).toBe('quiet')
  })
})

test('a topic never searched, with no healthy source, is a gap', () => {
  const c = coverage({ topics: [topic('one') as never], watch: [] }, { checks: {}, seen: {}, finds: [] }, Date.now())
  expect(c.line).toBe('1 of 1 question has gaps')
  expect(existsSync(home)).toBe(true)
})
