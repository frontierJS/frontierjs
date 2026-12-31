/**
 * clerk.test.ts -- Clerk's repo read over a scratch directory, never ~/vision/clerk.
 * Every call passes the scratch root; the service itself reads CLERK_DIR.
 */

import { afterAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { dateOf, neighbors, overview, parseFrontMatter, readDay, readPage, readToday, resolveInRepo, search, wikilinkName } from '../src/domain/clerk/clerk.ts'
import { clerkDir } from '../src/core/env.ts'
import { checkUrl, extract, MIN_KEPT_SHARE, slugOf, sourceText } from '../src/domain/clerk/fetch.ts'
import { allowed, createIngest } from '../src/domain/clerk/ingest.ts'
import { createChat } from '../src/domain/clerk/chat.ts'
import { createSkills } from '../src/domain/clerk/skills.ts'
import { createFolders } from '../src/domain/clerk/folders.ts'
import { createActions, fit, localStamp, PROMPT_CHARS } from '../src/domain/clerk/actions.ts'
import { openEntry, withOpenLine } from '../src/domain/clerk/ingest.ts'
import { nameOf, plain } from '../src/providers/bc3/cli.ts'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { buildWorkbenchApp } from '../src/app.ts'
import { raiseReminders } from '../src/domain/clerk/reminders.ts'
import { createRecap } from '../src/domain/clerk/recap.ts'

const root    = mkdtempSync(join(tmpdir(), 'wb-clerk-'))
const outside = mkdtempSync(join(tmpdir(), 'wb-clerk-out-'))
const put = (rel: string, text: string) => {
  const abs = join(root, rel)
  mkdirSync(join(abs, '..'), { recursive: true })
  writeFileSync(abs, text)
}

put('index.md', '# Index\n\n- [Cloud](wiki/cloud.md) — hosts\n')
put('journal/2026-12-18.md', '# 2026-12-18\n\n## Read\n- ingested the zebrafish post\n')
put('sources/2026-12-18-post.md', '---\nurl: https://example.com\ntrust: untrusted\n---\n\nThe zebrafish migrates.\n')
put('wiki/cloud.md', '---\ntype: project\n---\n\n# Cloud\n')
put('wiki/keys.md', '---\ntype: resource\nup:\n  - "[[cloud]]"\n  - "[[ghost]]"\nsame:\n  - "[[boxes]]"\n---\n\n# SSH keys\n')
put('wiki/boxes.md', '---\ntype: note\nup: ["[[cloud]]"]\n---\n\n# Boxes\n')
put('wiki/audit.md', '---\ntype: task\nsame:\n  - "[[keys]]"\n---\n\n# Audit\n')
put('secret.txt', 'nope')
writeFileSync(join(outside, 'leak.md'), 'outside the repo')
symlinkSync(join(outside, 'leak.md'), join(root, 'wiki', 'leak.md'))

afterAll(() => { rmSync(root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) })

describe('the repo path', () => {
  test('a repo-relative .md path resolves', () => {
    expect(resolveInRepo('wiki/keys.md', root)).toEqual({ abs: join(root, 'wiki/keys.md'), rel: 'wiki/keys.md' })
  })

  test.each([
    ['', 'empty'], [undefined, 'not a string'], ['/etc/passwd.md', 'absolute'], ['~/x.md', 'home'],
    ['../outside.md', 'climbs'], ['wiki/../../x.md', 'climbs inside'], ['.git/config.md', 'dot folder'],
    ['wiki/.hidden.md', 'dot file'], ['secret.txt', 'not markdown'], ['wiki/', 'folder'], ['a\0.md', 'NUL'],
  ])('%j is refused (%s)', (path) => {
    expect(resolveInRepo(path, root)).toHaveProperty('refused')
  })

  test('a symlink that leads out of the repo is refused', () => {
    expect(readPage('wiki/leak.md', root)).toEqual({ refused: 'That path leads out of the repo' })
  })

  test('a file that is not there is missing, not refused', () => {
    expect(readPage('wiki/none.md', root)).toHaveProperty('missing')
  })
})

describe('front matter', () => {
  test('scalars, block lists and inline lists', () => {
    const { meta, body } = parseFrontMatter('---\ntype: note\nup:\n  - "[[a]]"\n  - \'[[b]]\'\nsame: ["[[c]]", "[[d]]"]\n---\n# T\n')
    expect(meta).toEqual({ type: 'note', up: ['[[a]]', '[[b]]'], same: ['[[c]]', '[[d]]'] })
    expect(body).toBe('# T\n')
  })

  test('no front matter, or one never closed, is all body', () => {
    expect(parseFrontMatter('# Plain\n')).toEqual({ meta: {}, body: '# Plain\n' })
    expect(parseFrontMatter('---\ntype: note\n# never closed\n').meta).toEqual({})
  })

  test('a line it does not understand is skipped', () => {
    expect(parseFrontMatter('---\n???\ntype: idea\n---\nx').meta).toEqual({ type: 'idea' })
  })

  test('a wikilink names a file, with or without an alias', () => {
    expect(wikilinkName('[[ssh-keys]]')).toBe('ssh-keys')
    expect(wikilinkName('[[ssh-keys|Keys]]')).toBe('ssh-keys')
    expect(wikilinkName('[[ssh-keys#top]]')).toBe('ssh-keys')
    expect(wikilinkName('plain')).toBeNull()
  })
})

describe('reading', () => {
  test('a page carries its meta, body and title', () => {
    const p = readPage('wiki/keys.md', root) as any
    expect(p).toMatchObject({ path: 'wiki/keys.md', kind: 'wiki', title: 'SSH keys' })
    expect(p.meta.type).toBe('resource')
    expect(p.body.trimStart().startsWith('# SSH keys')).toBe(true)
  })

  test('a source reads as a source', () => {
    expect((readPage('sources/2026-12-18-post.md', root) as any).kind).toBe('source')
  })

  test('a day with a file, and one without', () => {
    expect(readDay('2026-12-18', root)).toMatchObject({ exists: true, path: 'journal/2026-12-18.md' })
    expect(readDay('2026-12-19', root)).toEqual({ date: '2026-12-19', path: 'journal/2026-12-19.md', exists: false, text: '' })
    expect(readDay('2026-02-30', root)).toHaveProperty('refused')
    expect(readDay('../x', root)).toHaveProperty('refused')
  })

  test('today is the local date and is empty when no file', () => {
    const now = new Date(2026, 11, 18, 23, 30)
    expect(dateOf(now)).toBe('2026-12-18')
    expect(readToday(root, now).exists).toBe(true)
    expect(readToday(root, new Date(2026, 11, 19)).text).toBe('')
  })

  test('the overview lists days newest first and the index', () => {
    put('journal/2026-12-01.md', '# 2026-12-01\n')
    const o = overview(root, new Date(2026, 11, 18))
    expect(o.days).toEqual(['2026-12-18', '2026-12-01'])
    expect(o.index).toContain('wiki/cloud.md')
    expect(overview(join(root, 'nowhere')).exists).toBe(false)
  })

  test('CLERK_DIR expands ~ and defaults to ~/vision/clerk', () => {
    const was = process.env.CLERK_DIR
    delete process.env.CLERK_DIR
    expect(clerkDir().endsWith('/vision/clerk')).toBe(true)
    process.env.CLERK_DIR = '~/somewhere'
    expect(clerkDir().endsWith('/somewhere') && !clerkDir().includes('~')).toBe(true)
    if (was === undefined) delete process.env.CLERK_DIR; else process.env.CLERK_DIR = was
  })
})

describe('neighbors', () => {
  const names = (l: any[]) => l.map(n => n.name).sort()

  test('up is written, down is derived, same is read in both directions', () => {
    const n = neighbors('wiki/keys.md', root) as any
    expect(names(n.up)).toEqual(['cloud', 'ghost'])
    expect(names(n.down)).toEqual([])
    expect(names(n.same)).toEqual(['audit', 'boxes'])   // boxes: its own same; audit: names keys in its same
  })

  test('the parent finds its children by their up', () => {
    const n = neighbors('wiki/cloud.md', root) as any
    expect(names(n.down)).toEqual(['boxes', 'keys'])
    expect(n.up).toEqual([])
  })

  test('a name with no file comes back missing, titled by its name', () => {
    const ghost = (neighbors('wiki/keys.md', root) as any).up.find((n: any) => n.name === 'ghost')
    expect(ghost).toEqual({ name: 'ghost', path: null, title: 'ghost', type: null, missing: true })
  })

  test('each neighbor carries a title and type', () => {
    const cloud = (neighbors('wiki/keys.md', root) as any).up.find((n: any) => n.name === 'cloud')
    expect(cloud).toEqual({ name: 'cloud', path: 'wiki/cloud.md', title: 'Cloud', type: 'project', missing: false })
  })

  test('a page outside wiki/ has none, and a refused path is refused', () => {
    expect(neighbors('journal/2026-12-18.md', root)).toMatchObject({ up: [], down: [], same: [] })
    expect(neighbors('../x.md', root)).toHaveProperty('refused')
  })
})

describe('search', () => {
  test('finds a word with its path, line and snippet', async () => {
    const r = await search('ZEBRAFISH', root) as any
    expect(r.hits.map((h: any) => [h.path, h.line]).sort()).toEqual([['journal/2026-12-18.md', 4], ['sources/2026-12-18-post.md', 6]])
    expect(r.hits[0].snippet).toContain('zebrafish')
  })

  test('the query is a fixed string, not a pattern, and a leading dash is a word', async () => {
    put('wiki/odd.md', '# Odd\n\na.b and --flag and (paren\n')
    expect(((await search('a.b', root)) as any).hits).toHaveLength(1)
    expect(((await search('a.*', root)) as any).hits).toHaveLength(0)
    expect(((await search('--flag', root)) as any).hits).toHaveLength(1)
    expect(((await search('(paren', root)) as any).hits).toHaveLength(1)
  })

  test('only .md files, and never the dot folders', async () => {
    put('.git/notes.md', 'zebrafish in git')
    const paths = ((await search('zebrafish', root)) as any).hits.map((h: any) => h.path)
    expect(paths.some((p: string) => p.startsWith('.git'))).toBe(false)
    expect(((await search('nope', root)) as any).hits).toHaveLength(0)   // secret.txt is not markdown
  })

  test('an empty or oversized query is refused', async () => {
    expect(await search('  ', root)).toHaveProperty('refused')
    expect(await search('x'.repeat(300), root)).toHaveProperty('refused')
  })
})

// ─── ingest ──────────────────────────────────────────────────────────────

const para = (n: number) => `<p>Paragraph ${n}: the zebrafish embryo develops a stripe pattern within a day, and the <a href="/lab/stripes">stripe study</a> follows each cell through that time with a microscope.</p>`
const PAGE = `<!doctype html><html><head><title>Zebrafish stripes  | The Lab</title></head><body>
<nav><ul>${Array.from({ length: 40 }, (_, i) => `<li><a href="/menu/${i}">Menu item number ${i} with a long link label</a></li>`).join('')}</ul></nav>
<main><h1>Zebrafish stripes<a class="anchor" href="#zebrafish-stripes"></a></h1>
${[1, 2, 3, 4].map(para).join('\n')}
<pre><code>fish --stripes --night</code></pre>
<p>A <a href="javascript:alert(1)">bad link</a> and an <a href="https://other.example/out">outside one</a>.</p></main>
<footer><p>Copyright the lab. All rights reserved.</p></footer></body></html>`

describe('extracting a page', () => {
  const out = extract(PAGE, 'https://lab.example/posts/stripes') as Exclude<ReturnType<typeof extract>, { refused: string }>

  test('the densest block is the article, not the menu', () => {
    expect(out.picked).toBe('main')
    expect(out.markdown).toContain('Paragraph 4')
    expect(out.markdown).not.toContain('Menu item')
    expect(out.markdown).not.toContain('Copyright')
    expect(out.title).toBe('Zebrafish stripes | The Lab')
  })

  test('headings are ATX, code is fenced', () => {
    expect(out.markdown).toMatch(/^# Zebrafish stripes$/m)
    expect(out.markdown).toContain('```\nfish --stripes --night\n```')
  })

  test('a relative link is resolved against the page, a javascript: link is only text', () => {
    expect(out.markdown).toContain('[stripe study](https://lab.example/lab/stripes)')
    expect(out.markdown).toContain('[outside one](https://other.example/out)')
    expect(out.markdown).not.toContain('javascript')
    expect(out.markdown).toContain('bad link')
  })

  test('an empty heading anchor is dropped', () => {
    expect(out.markdown).not.toContain('[](#')
  })

  test('a result far shorter than the page is refused, not saved as if whole', () => {
    const filler = Array.from({ length: 300 }, (_, i) => `<span>word${i}</span> `).join('')
    const html = `<html><body><article>${[1, 2].map(para).join('')}</article><div>${filler}</div></body></html>`
    const r = extract(html, 'https://lab.example/') as any
    expect(MIN_KEPT_SHARE).toBeGreaterThan(0)
    expect(r.refused).toContain('not saving a part')
  })

  test('a page with next to no text is refused', () => {
    expect(extract('<html><body><p>Enable JavaScript.</p></body></html>', 'https://lab.example/')).toHaveProperty('refused')
  })

  test('only http and https leave, and a login in the URL is refused', () => {
    expect(checkUrl('file:///etc/passwd')).toHaveProperty('refused')
    expect(checkUrl('ftp://x.example/a')).toHaveProperty('refused')
    expect(checkUrl('https://user:pw@x.example/')).toHaveProperty('refused')
    expect(checkUrl('nonsense')).toHaveProperty('refused')
    expect(checkUrl('https://x.example/a')).toBeInstanceOf(URL)
  })

  test('the source file carries code-written front matter in the repo\'s shape', () => {
    const text = sourceText({ url: 'https://lab.example/a', title: 'A: "title"', day: '2026-12-20', markdown: 'Body', words: 1 })
    const { meta, body } = parseFrontMatter(text)
    expect(meta).toMatchObject({ url: 'https://lab.example/a', fetched: '2026-12-20', trust: 'untrusted', words: '1' })
    expect(body.trim()).toBe('Body')
    expect(slugOf('Zebrafish: stripes!  ', 'x')).toBe('zebrafish-stripes')
  })
})

describe('which paths an ingest may change', () => {
  test('journal, wiki, the index and its own source; nothing dotted, nothing else', () => {
    const src = 'sources/2026-12-20-a.md'
    for (const ok of ['index.md', 'journal/2026-12-20.md', 'wiki/a.md', 'wiki/sub/a.md', src]) expect(allowed(ok, src)).toBe(true)
    for (const no of ['CLAUDE.md', 'sources/other.md', 'hooks/pre-commit', 'wiki/.hidden.md', '.git/hooks/pre-commit', 'notes.md', 'wiki/../CLAUDE.md']) expect(allowed(no, src)).toBe(false)
  })
})

// A scratch repo, and a stand-in `claude` that edits it the way the real run is asked to.
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })
const status = (cwd: string) => git(cwd, 'status', '--porcelain').trim()
const commits = (cwd: string) => Number(git(cwd, 'rev-list', '--count', 'HEAD').trim())

const fakeBin = join(mkdtempSync(join(tmpdir(), 'wb-clerk-bin-')), 'claude')
writeFileSync(fakeBin, String.raw`#!/usr/bin/env node
const fs = require('fs')
let input = ''
process.stdin.on('data', d => input += d)
process.stdin.on('end', () => {
  const source = /sources\/[\w.-]+\.md/.exec(input)[0]
  fs.mkdirSync('wiki', { recursive: true })
  fs.mkdirSync('journal', { recursive: true })
  fs.writeFileSync('wiki/zebrafish.md', '---\ntype: note\n---\n\n# Zebrafish\n\nStripes form in a day. (' + source + ')\n')
  fs.writeFileSync('journal/2099-01-01.md', '# 2099-01-01\n\n## Read\n- ingested ' + source + '\n')
  fs.appendFileSync('index.md', '- [Zebrafish](wiki/zebrafish.md)\n')
  if (process.env.FAKE_STRAY) fs.writeFileSync('stray.txt', 'left behind')
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Review: stripes form in a day.\nNext steps: journal.' }))
})
`)
chmodSync(fakeBin, 0o755)
process.env.WORKBENCH_DIR = mkdtempSync(join(tmpdir(), 'wb-clerk-wb-'))

function scratchRepo () {
  const dir = mkdtempSync(join(tmpdir(), 'wb-clerk-git-'))
  git(dir, 'init', '-q', '-b', 'main')
  git(dir, 'config', 'user.email', 'test@example.com')
  git(dir, 'config', 'user.name', 'Test')
  git(dir, 'config', 'commit.gpgsign', 'false')
  writeFileSync(join(dir, 'CLAUDE.md'), '# rules\n')
  writeFileSync(join(dir, 'index.md'), '# Index\n\n')
  mkdirSync(join(dir, 'wiki')); writeFileSync(join(dir, 'wiki', 'old.md'), '# Old\n')
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'seed')
  return dir
}

const page = () => new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
const ingestOver = (repo: string, extra: Record<string, string> = {}) => createIngest({
  file: () => `${repo}.proposal.json`,
  root: () => repo, bin: () => fakeBin, fetcher: async () => page(), environ: () => ({ ...process.env, ...extra }),
})
async function settle (i: ReturnType<typeof createIngest>) {
  for (let n = 0; n < 200; n++) {
    const s = i.status() as any
    if (s.state === 'done' || s.state === 'failed') return s
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('the ingest never settled')
}

describe('an ingest over a scratch repo', () => {
  test('a dirty tree is refused, naming the paths', async () => {
    const repo = scratchRepo()
    writeFileSync(join(repo, 'wiki', 'old.md'), '# Old, edited\n')
    writeFileSync(join(repo, 'draft.md'), 'mine')
    const out = await ingestOver(repo).start('https://lab.example/posts/stripes') as any
    expect(out.refused).toContain('wiki/old.md')
    expect(out.refused).toContain('draft.md')
    expect(existsSync(join(repo, 'sources'))).toBe(false)
  })

  test('a folder inside another repo is refused, so git never acts on the parent', async () => {
    const parent = scratchRepo()
    mkdirSync(join(parent, 'inner'))
    const out = await ingestOver(join(parent, 'inner')).start('https://lab.example/a') as any
    expect(out.refused).toContain('inside another git repository')
  })

  test('Accept leaves exactly one new commit holding the page, the wiki, the journal and the index', async () => {
    const repo = scratchRepo()
    const i = ingestOver(repo)
    const before = commits(repo)
    const started = await i.start('https://lab.example/posts/stripes') as any
    expect(started.state).toBe('fetching')
    expect(await i.start('https://lab.example/other')).toHaveProperty('refused')
    const done = await settle(i)
    expect(done.state).toBe('done')
    expect(done.reply).toContain('Next steps')
    const r = await i.review() as any
    expect(r.stray).toEqual([])
    const paths = r.files.map((f: any) => f.path).sort()
    expect(paths).toEqual(['index.md', 'journal/2099-01-01.md', 'wiki/zebrafish.md', done.source].sort())
    expect(r.files.find((f: any) => f.path === 'index.md').diff).toContain('+- [Zebrafish]')
    expect(r.files.find((f: any) => f.path === 'wiki/zebrafish.md').content).toContain('Stripes form')
    const out = await i.accept() as any
    expect(out.commit).toBeTruthy()
    expect(commits(repo)).toBe(before + 1)
    expect(status(repo)).toBe('')
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('ingest: Zebrafish stripes | The Lab')
    expect(readFileSync(join(repo, done.source), 'utf8')).toContain('trust: untrusted')
    expect(i.status()).toEqual({ state: 'idle' })
  })

  test('Discard leaves git status empty and the repo at its old commit', async () => {
    const repo = scratchRepo()
    const i = ingestOver(repo)
    const before = commits(repo)
    await i.start('https://lab.example/posts/stripes')
    await settle(i)
    expect(status(repo)).not.toBe('')
    const out = await i.discard() as any
    expect(out).toEqual({ clean: true, left: [] })
    expect(status(repo)).toBe('')
    expect(commits(repo)).toBe(before)
    expect(git(repo, 'show', 'HEAD:index.md')).toBe('# Index\n\n')
    expect(existsSync(join(repo, 'sources'))).toBe(false)
  })

  test('a stray path refuses Accept, names the path, and Discard leaves only it', async () => {
    const repo = scratchRepo()
    const i = ingestOver(repo, { FAKE_STRAY: '1' })
    const before = commits(repo)
    await i.start('https://lab.example/posts/stripes')
    await settle(i)
    expect(((await i.review()) as any).stray).toEqual(['stray.txt'])
    const out = await i.accept() as any
    expect(out.refused).toContain('stray.txt')
    expect(commits(repo)).toBe(before)
    expect(await i.discard()).toEqual({ clean: false, left: ['stray.txt'] })
  })

  test('a commit the hook refuses shows its output and leaves the files unstaged', async () => {
    const repo = scratchRepo()
    mkdirSync(join(repo, 'hooks'))
    writeFileSync(join(repo, 'hooks', 'pre-commit'), '#!/bin/sh\necho "secret found" >&2\nexit 1\n')
    chmodSync(join(repo, 'hooks', 'pre-commit'), 0o755)
    git(repo, 'config', 'core.hooksPath', 'hooks')
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'hook', '--no-verify')
    const i = ingestOver(repo)
    const before = commits(repo)
    await i.start('https://lab.example/posts/stripes')
    await settle(i)
    const out = await i.accept() as any
    expect(out.refused).toContain('secret found')
    expect(commits(repo)).toBe(before)
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('')
    expect(status(repo)).not.toBe('')
  })

  test('a page that cannot be read fails the ingest and writes nothing', async () => {
    const repo = scratchRepo()
    const i = createIngest({ root: () => repo, file: () => `${repo}.proposal.json`, bin: () => fakeBin, fetcher: async () => new Response('<html><body><p>Hi</p></body></html>', { headers: { 'content-type': 'text/html' } }) })
    await i.start('https://lab.example/thin')
    const s = await settle(i)
    expect(s.state).toBe('failed')
    expect(s.error).toContain('words')
    expect(status(repo)).toBe('')
    expect(await i.discard()).toEqual({ clean: true, left: [] })
  })
})

// ─── the chat ────────────────────────────────────────────────────────────
// A stand-in `claude` that tells its profile by argv: an edit run (--tools has Edit) files a journal
// line, any other run answers with a citation. Every start is logged as { argv, cwd }, and each run
// reports a fresh session id, as a resumed one does.

const chatBin = join(mkdtempSync(join(tmpdir(), 'wb-clerk-chatbin-')), 'claude')
writeFileSync(chatBin, String.raw`#!/usr/bin/env node
const fs = require('fs')
let input = ''
const live = process.argv.includes('--permission-prompt-tool')
const waiting = new Map()
if (!live) {
  process.stdin.on('data', d => input += d)
  process.stdin.on('end', () => run())
} else require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  const say = o => process.stdout.write(JSON.stringify(o) + '\n')
  if (m.type === 'control_request') return say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } })
  if (m.type === 'control_response') return waiting.get(m.response.request_id)(m.response.response)
  input = m.message.content.map(b => b.text).join('')
  run()
})
// Each of FAKE_COMMANDS is put to the host in turn, and what it answered is logged.
async function prompts (out) {
  for (const [n, given] of JSON.parse(process.env.FAKE_COMMANDS || '[]').entries()) {
    const [tool_name, input] = typeof given === 'string' ? ['Bash', { command: given }] : given
    const command = input.command
    const answer = await new Promise(done => {
      waiting.set('p' + n, done)
      out({ type: 'control_request', request_id: 'p' + n, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: 't' + n } })
    })
    if (tool_name === 'Write' && answer.behavior === 'allow') {
      fs.mkdirSync(require('path').dirname(input.file_path), { recursive: true })
      fs.writeFileSync(input.file_path, input.content)
    }
    fs.appendFileSync(process.env.FAKE_ANSWERS, JSON.stringify({ command, behavior: answer.behavior, message: answer.message }) + '\n')
  }
}
const run = () => {
  const argv = process.argv.slice(2)
  fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ argv, cwd: process.cwd(), input }) + '\n')
  const edit = !live && (argv[argv.indexOf('--tools') + 1] || '').includes('Edit')
  const out = o => console.log(JSON.stringify(o))
  const finish = () => {
    if (edit) {
      const day = /journal\/(\d{4}-\d\d-\d\d)\.md/.exec(input)[1]
      fs.mkdirSync('journal', { recursive: true })
      fs.writeFileSync('journal/' + day + '.md', '# ' + day + '\n\n## Asked\n- "kept" → answered from [SSH keys](../wiki/keys.md)\n')
      return out({ type: 'result', subtype: 'success', is_error: false, result: 'Filed one line.' })
    }
    const text = 'Keys are in [SSH keys](wiki/keys.md).'
    out({ type: 'assistant', message: { content: [{ type: 'text', text }] } })
    out({ type: 'result', subtype: 'success', is_error: false, result: text })
  }
  const sid = require('crypto').randomUUID()
  const kept = (process.env.CLAUDE_CONFIG_DIR || '/nowhere') + '/projects/-repo/'
  fs.mkdirSync(kept, { recursive: true })
  fs.writeFileSync(kept + sid + '.jsonl', input)
  out({ type: 'system', subtype: 'init', session_id: sid })
  if (!edit) out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Keys are in ' } } })
  setTimeout(() => prompts(out).then(finish), Number(process.env.FAKE_SLEEP || 0))
}
`)
chmodSync(chatBin, 0o755)

const claudeDir = mkdtempSync(join(tmpdir(), 'wb-clerk-claude-'))
const transcripts = () => readdirSync(join(claudeDir, 'projects', '-repo'))
const chatLog  = () => join(mkdtempSync(join(tmpdir(), 'wb-clerk-chatlog-')), 'clerk-chat.ndjson')
const chatLogOnce = () => { const file = chatLog(); return () => file }
const runsOf   = (log: string) => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) as { argv: string[], cwd: string, input: string }[]
const resumeOf = (argv: string[]) => argv.includes('--resume') ? argv[argv.indexOf('--resume') + 1] : null
const chatOver = (repo: string, file: string, log: string, extra: Record<string, string> = {}, keep?: (i: any) => Promise<unknown>) =>
  createChat({ root: () => repo, bin: () => chatBin, file: () => file, basecamp: () => 'basecamp', keep, environ: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log, ...extra }) })
async function answered (c: ReturnType<typeof createChat>, n: number) {
  for (let i = 0; i < 200; i++) {
    const s = c.status()
    if (!s.running && s.turns.length >= n && s.turns.every(t => t.state !== 'running')) return s
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('the answer never settled')
}

describe('an open proposal and a restart', () => {
  test('a review waiting for the owner is still there, and Accept commits it', async () => {
    const repo = scratchRepo()
    const first = ingestOver(repo)
    expect(await first.start('https://lab.example/posts/stripes')).not.toHaveProperty('refused')
    expect((await settle(first)).state).toBe('done')
    const reply = (first.status() as any).reply
    const again = ingestOver(repo)
    expect(again.status()).toMatchObject({ state: 'done', kind: 'ingest', reply })
    expect(await again.start('https://lab.example/other')).toHaveProperty('refused')
    expect((await again.review() as any).files.length).toBeGreaterThan(1)
    expect(await again.accept()).toHaveProperty('commit')
    expect(ingestOver(repo).status()).toEqual({ state: 'idle' })
  })

  test('a run cut off by the restart reads back as failed, and Discard clears it', async () => {
    const repo = scratchRepo()
    const first = ingestOver(repo)
    await first.start('https://lab.example/posts/stripes')
    for (let n = 0; n < 200 && (first.status() as any).state === 'fetching'; n++) await new Promise(r => setTimeout(r, 1))
    const again = ingestOver(repo)
    expect(again.status()).toMatchObject({ state: 'failed', error: 'Workbench restarted while this was running' })
    await settle(first)
    expect(await again.discard()).toMatchObject({ clean: true })
    expect(ingestOver(repo).status()).toEqual({ state: 'idle' })
  })
})

describe('the folders the chat may read', () => {
  const setup = () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'wb-clerk-home-')))
    for (const d of ['code/app/src', 'code/.git', 'notes', '.ssh']) mkdirSync(join(home, d), { recursive: true })
    symlinkSync(join(home, '.ssh'), join(home, 'keys'))
    return { home, f: createFolders({ home: () => home, file: () => join(home, 'folders.json') }) }
  }

  test('home, above it, a hidden folder and a link to one are refused', () => {
    const { home, f } = setup()
    for (const p of ['~', home, '/', join(home, '.ssh'), '~/keys', '~/code/.git', 'code', '~/nowhere', 7])
      expect(f.add(p)).toHaveProperty('refused')
    expect(f.list()).toEqual({ folders: [] })
  })

  test('a folder is kept, a parent replaces it, one inside is already covered, and a deleted one is not given to a run', () => {
    const { home, f } = setup()
    f.add('~/code/app')
    expect(f.add('~/code')).toEqual({ folders: [{ path: join(home, 'code'), missing: false }] })
    expect(f.add('~/code/app')).toHaveProperty('refused')
    f.add('~/notes')
    rmSync(join(home, 'notes'), { recursive: true })
    expect(f.list().folders[1]).toEqual({ path: join(home, 'notes'), missing: true })
    symlinkSync(join(home, '.ssh'), join(home, 'notes'))
    expect(f.readable()).toEqual([join(home, 'code')])
    expect(f.remove(join(home, 'code')).folders).toHaveLength(1)
  })

  test('the picker lists subfolders without the hidden ones', () => {
    const { home, f } = setup()
    expect(f.browse('')).toMatchObject({ path: home, dirs: [{ name: 'code' }, { name: 'keys' }, { name: 'notes' }] })
    expect(f.browse('~/code')).toEqual({ path: join(home, 'code'), parent: home, dirs: [{ name: 'app', path: join(home, 'code/app') }], refusal: null })
  })

  test('each question is given the folders as they stand, and none when there are none', async () => {
    const repo = scratchRepo(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    let given: string[] = []
    const c = createChat({ root: () => repo, bin: () => chatBin, file: chatLogOnce(), basecamp: () => 'basecamp', folders: () => given, environ: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log }) })
    await c.ask('one'); await answered(c, 1)
    given = ['/some/code']
    await c.ask('two'); await answered(c, 2)
    const [one, two] = runsOf(log)
    expect(one.argv).not.toContain('--add-dir')
    expect(two.argv[two.argv.indexOf('--add-dir') + 1]).toBe('/some/code')
    expect(two.input).toContain('`/some/code`')
    expect(two.input).not.toContain('Mark anything')
  })
})

describe('searching the computer', () => {
  test('only the question that asks for it: no Bash, no Basecamp, key files denied; the next one is back to what Clerk knows', async () => {
    const repo = scratchRepo(), file = chatLog(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const c = chatOver(repo, file, log)
    await c.ask('find the lease', true); await answered(c, 1)
    await c.ask('thanks'); await answered(c, 2)
    await c.ask('look again', true); await answered(c, 3)
    const [one, two, three] = runsOf(log)
    expect(one.argv[one.argv.indexOf('--tools') + 1]).toBe('Read,Grep,Glob')
    expect(one.argv[one.argv.indexOf('--setting-sources') + 1]).toBe('')
    expect(one.argv.some(a => a.startsWith('Bash('))).toBe(false)
    expect(one.argv).not.toContain('--no-session-persistence')
    const deny = one.argv.slice(one.argv.indexOf('--disallowedTools'))
    expect(deny).toContain(`Read(/${homedir()}/snap/**)`)
    expect(deny).toContain('Read(//**/.*)')
    expect(deny).toContain('Read(//**/.*/**)')
    expect(two.argv).not.toContain('--disallowedTools')
    expect(two.argv).toContain('--permission-prompt-tool')
    // What the search read never reaches a run with Basecamp: only the words of the chat do.
    expect(resumeOf(two.argv)).toBeNull()
    expect(two.input).toContain('Owner: find the lease')
    const sessions = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(r => r.type === 'end').map(r => r.session)
    expect(resumeOf(three.argv)).toBe(sessions[0])
    expect(three.input).toContain('Owner: thanks')
    expect(three.input).not.toContain('Owner: find the lease')
    expect(chatOver(repo, file, log).status().turns.map(t => t.computer)).toEqual([true, false, true])
  })
})

describe('the chat', () => {
  test('a question starts a run in the repo that allows no program and no write by rule; a follow-up resumes the session the answer ended in', async () => {
    const repo = scratchRepo(), file = chatLog(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const c = chatOver(repo, file, log)
    expect((await c.ask('where are the keys?') as any).running).toBe(true)
    const first = await answered(c, 1)
    expect(first.turns[0]).toMatchObject({ question: 'where are the keys?', state: 'done', answer: 'Keys are in [SSH keys](wiki/keys.md).' })
    await c.ask('and the old ones?')
    const second = await answered(c, 2)
    expect(second.turns.map(t => t.state)).toEqual(['done', 'done'])
    const [one, two] = runsOf(log)
    expect(realpathSync(one.cwd)).toBe(realpathSync(repo))
    expect(resumeOf(one.argv)).toBeNull()
    expect(one.argv[one.argv.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Bash,Write,Edit,WebSearch')
    expect(one.argv).not.toContain('--allowedTools')
    expect(one.argv[one.argv.indexOf('--permission-mode') + 1]).toBe('default')
    expect(one.argv[one.argv.indexOf('--setting-sources') + 1]).toBe('')
    expect(one.input).toContain('index.md first')
    const sessionOne = readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).find(r => r.type === 'end').session
    expect(sessionOne).toMatch(/^[0-9a-f-]{36}$/)
    expect(resumeOf(two.argv)).toBe(sessionOne)
    expect(status(repo)).toBe('')
  })

  test('a question while one is answering is refused, and an empty one too', async () => {
    const repo = scratchRepo(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const c = chatOver(repo, chatLog(), log, { FAKE_SLEEP: '400' })
    await c.ask('first')
    expect(await c.ask('second')).toEqual({ refused: 'An answer is still being written' })
    expect(await c.ask('   ')).toHaveProperty('refused')
    await answered(c, 1)
    expect(runsOf(log).length).toBe(1)
    expect(c.status().turns.length).toBe(1)
  })

  test('the thread reads back from the file after a restart, and a follow-up still resumes it', async () => {
    const repo = scratchRepo(), file = chatLog(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const c = chatOver(repo, file, log)
    await c.ask('where are the keys?')
    const before = await answered(c, 1)
    const restarted = chatOver(repo, file, log)
    expect(restarted.status().turns).toEqual([expect.objectContaining({ id: before.turns[0].id, question: 'where are the keys?', state: 'done', answer: before.turns[0].answer })])
    await restarted.ask('and then?')
    await answered(restarted, 2)
    const [one, two] = runsOf(log)
    expect(resumeOf(two.argv)).not.toBeNull()
    expect(resumeOf(one.argv)).toBeNull()
  })

  test('an answer in progress when the process went reads back as interrupted', () => {
    const file = chatLog()
    appendFileSync(file, `${JSON.stringify({ type: 'turn', id: 'a', question: 'half', at: Date.now() })}\n`)
    const c = chatOver(scratchRepo(), file, '/dev/null')
    expect(c.status().turns).toEqual([expect.objectContaining({ id: 'a', state: 'interrupted' })])
    expect(chatOver(scratchRepo(), file, '/dev/null').status().turns[0].state).toBe('interrupted')
  })

  test('New chat empties the thread, in the file too, and the next question starts a new session', async () => {
    const repo = scratchRepo(), file = chatLog(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const c = chatOver(repo, file, log)
    await c.ask('one')
    await answered(c, 1)
    expect(c.reset().turns).toEqual([])
    expect(chatOver(repo, file, log).status().turns).toEqual([])
    await c.ask('two')
    await answered(c, 1)
    expect(runsOf(log).map(r => resumeOf(r.argv))).toEqual([null, null])
  })

  const argvLog = () => join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')

  test('a past chat is listed, opens after a restart, and its next question resumes its own session', async () => {
    const repo = scratchRepo(), file = chatLog(), log = argvLog()
    const c = chatOver(repo, file, log)
    await c.ask('first chat'); await answered(c, 1)
    c.reset()
    await c.ask('second chat'); await answered(c, 1)
    expect(c.list().chats.map(x => [x.title, x.open])).toEqual([['second chat', true], ['first chat', false]])
    const again = chatOver(repo, file, log)
    const old = again.list().chats[1]
    expect((again.open(old.id) as any).turns.map((t: any) => t.question)).toEqual(['first chat'])
    await again.ask('more'); await answered(again, 2)
    const firstEnd = readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(r => r.type === 'end' && r.id === old.id)
    expect(resumeOf(runsOf(log)[2].argv)).toBe(firstEnd.session)
    const third = chatOver(repo, file, log)
    expect(third.status().turns.map(t => t.question)).toEqual(['first chat', 'more'])
    expect(third.list().chats.map(x => [x.title, x.questions])).toEqual([['first chat', 2], ['second chat', 1]])
    expect(third.open('nope')).toHaveProperty('refused')
  })

  test('a chat whose session Claude Code cleared continues in a new one, told what was said', async () => {
    const repo = scratchRepo(), log = argvLog()
    const c = chatOver(repo, chatLog(), log)
    await c.ask('about herons'); const t = (await answered(c, 1)).turns[0]
    rmSync(join(claudeDir, 'projects', '-repo'), { recursive: true })
    expect((await c.keep(t.id) as any).refused).toContain('cleared')
    await c.ask('and then?'); await answered(c, 2)
    const two = runsOf(log)[1]
    expect(resumeOf(two.argv)).toBeNull()
    expect(two.input).toContain('Owner: about herons')
  })

  test('Forget deletes the chat from the log and from Claude Code, and leaves the others', async () => {
    const repo = scratchRepo(), file = chatLog(), log = argvLog()
    const c = chatOver(repo, file, log)
    await c.ask('a secret heron'); await answered(c, 1)
    await c.ask('more heron'); await answered(c, 2)
    c.reset()
    await c.ask('a public otter'); await answered(c, 1)
    const sessionsIn = () => [...new Set(readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l).session).filter(Boolean))] as string[]
    const [one, two, otter] = sessionsIn()
    for (const d of ['file-history', 'session-env']) mkdirSync(join(claudeDir, d, one), { recursive: true })
    const out = await c.forget(c.list().chats[1].id) as any
    expect(out.chats.map((x: any) => x.title)).toEqual(['a public otter'])
    expect(readFileSync(file, 'utf8')).not.toContain('heron')
    expect(sessionsIn()).toEqual([otter])
    expect(transcripts()).toContain(`${otter}.jsonl`)
    for (const s of [one, two]) expect(transcripts()).not.toContain(`${s}.jsonl`)
    for (const d of ['file-history', 'session-env']) expect(existsSync(join(claudeDir, d, one))).toBe(false)
    expect(c.status().turns.map(t => t.question)).toEqual(['a public otter'])
    expect(chatOver(repo, file, log).status().turns.map(t => t.question)).toEqual(['a public otter'])
  })

  test('Forget during an answer stops the run first, so nothing of it is written after', async () => {
    const repo = scratchRepo(), file = chatLog(), log = argvLog()
    const c = chatOver(repo, file, log, { FAKE_SLEEP: '5000' })
    await c.ask('a late heron')
    for (let n = 0; n < 200 && !readFileSync(file, 'utf8').includes('"session"'); n++) await new Promise(r => setTimeout(r, 20))
    const session = /"session":"([^"]+)"/.exec(readFileSync(file, 'utf8'))![1]
    expect((await c.forget(c.status().id) as any).chats).toEqual([])
    expect(c.status()).toEqual({ id: null, running: false, place: null, turns: [] })
    await new Promise(r => setTimeout(r, 200))
    expect(readFileSync(file, 'utf8')).not.toContain('heron')
    expect(readFileSync(file, 'utf8')).not.toContain(session)
    expect(transcripts()).not.toContain(`${session}.jsonl`)
  })

  test('Forget waits for an open review, which holds the chat\'s words', async () => {
    const repo = scratchRepo(), file = chatLog()
    let filing = true
    const c = createChat({ root: () => repo, bin: () => chatBin, file: () => file, basecamp: () => 'basecamp', filing: () => filing, environ: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: '/dev/null' }) })
    await c.ask('q'); await answered(c, 1)
    const id = c.status().id
    expect((await c.forget(id) as any).refused).toContain('review')
    filing = false
    expect(await c.forget(id)).toEqual({ chats: [] })
  })

  test('Keep resumes the answer\'s session in the edit profile; Accept leaves one ask: commit', async () => {
    const repo = scratchRepo(), file = chatLog(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const env = () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log })
    const i = createIngest({ root: () => repo, file: () => `${repo}.proposal.json`, bin: () => chatBin, environ: env })
    const c = chatOver(repo, file, log, {}, input => i.keep(input as any))
    await c.ask('where are the keys?')
    const t = (await answered(c, 1)).turns[0]
    const before = commits(repo)
    const kept = await c.keep(t.id) as any
    expect(kept).toMatchObject({ kind: 'ask', state: 'running' })
    const done = await settle(i)
    expect(done.state).toBe('done')
    const [ask, keep] = runsOf(log)
    expect(resumeOf(keep.argv)).toBe(JSON.parse(readFileSync(file, 'utf8').split('\n').filter(Boolean).find(l => l.includes('"end"')) as string).session)
    expect(keep.argv[keep.argv.indexOf('--tools') + 1]).toBe('Read,Grep,Glob,Edit,Write')
    const allowed = keep.argv.slice(keep.argv.indexOf('--allowedTools') + 1)
    for (const p of ['journal', 'wiki', 'index.md']) expect(allowed).toContain(`Edit(/${join(repo, p)})`)
    expect(keep.input).toContain('## Asked')
    expect(ask.argv).not.toContain('--allowedTools')
    const r = await i.review() as any
    expect(r.stray).toEqual([])
    expect(r.files.map((f: any) => f.path)).toEqual([expect.stringMatching(/^journal\/\d{4}-\d\d-\d\d\.md$/)])
    expect(r.files[0].content).toContain('## Asked')
    expect(commits(repo)).toBe(before)
    expect((await i.accept() as any).commit).toBeTruthy()
    expect(commits(repo)).toBe(before + 1)
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('ask: where are the keys?')
    expect(status(repo)).toBe('')
  })

  test('Keep refuses a dirty tree, an unknown turn, a running answer and a second open proposal', async () => {
    const repo = scratchRepo(), log = join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const i = createIngest({ root: () => repo, file: () => `${repo}.proposal.json`, bin: () => chatBin, fetcher: async () => page(), environ: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log }) })
    const c = chatOver(repo, chatLog(), log, { FAKE_SLEEP: '200' }, input => i.keep(input as any))
    expect(await c.keep('nope')).toHaveProperty('refused')
    await c.ask('q')
    const t = c.status().turns[0]
    expect(await c.keep(t.id)).toEqual({ refused: 'Only a finished answer can be kept' })
    await answered(c, 1)
    writeFileSync(join(repo, 'draft.md'), 'mine')
    expect(((await c.keep(t.id)) as any).refused).toContain('draft.md')
    rmSync(join(repo, 'draft.md'))
    expect(await c.keep(t.id)).toMatchObject({ kind: 'ask' })
    expect(await c.keep(t.id)).toHaveProperty('refused')
    expect(await i.start('https://lab.example/posts/stripes')).toHaveProperty('refused')
    await settle(i)
    expect(await i.discard()).toEqual({ clean: true, left: [] })
  })
})


// ─── action items ────────────────────────────────────────────────────────

// A stand-in `basecamp` answers from files under FAKE_DIR and a stand-in `claude` records its prompt and
// answers a spec in which `post` is the text of the post it means, turned into that post's number.
const fakeDir = mkdtempSync(join(tmpdir(), 'wb-actions-'))
const fakeBasecamp = join(fakeDir, 'basecamp')
writeFileSync(fakeBasecamp, String.raw`#!/usr/bin/env node
const fs = require('fs'), a = process.argv.slice(2).filter(x => x !== '--json'), d = process.env.FAKE_DIR
const read = (f, or) => { try { return JSON.parse(fs.readFileSync(d + '/' + f, 'utf8')) } catch { return or } }
const out = data => { console.log(JSON.stringify({ ok: true, data })); process.exit(0) }
fs.appendFileSync(d + '/basecamp.calls', JSON.stringify(a) + '\n')
if (fs.existsSync(d + '/bc-down')) { console.log(fs.readFileSync(d + '/bc-down', 'utf8')); process.exit(1) }
if (a[0] === 'people') { console.log(JSON.stringify({ ok: true, data: read('people.json', []) })); process.exit(0) }
if (a[0] === 'api') {
  const m = /type=(\w+).*page=(\d+)/.exec(a[2]), c = /lines\.json\?page=(\d+)/.exec(a[2])
  if (m) out(m[2] === '1' ? read(m[1] + '.json', []) : [])
  if (c) out(c[1] === '1' ? read('lines.json', []) : [])
  if (/^\/projects\/\d+\.json/.test(a[2])) out({ dock: [{ name: 'todoset', enabled: true, id: 7 }] })
  if (/todolists\.json/.test(a[2])) out([{ id: 11, name: 'Dev' }])
}
if (a[0] === 'projects') out(read('projects.json', []))
if (a[0] === 'assignments') out(a[2] === 'overdue' ? read('todos.json', []) : [])
if (a[0] === 'todos' && a[1] === 'create') { out({ app_url: 'https://app.basecamp.com/1/buckets/2/todos/99' }) }
console.error('unexpected ' + a.join(' ')); process.exit(2)
`)
const fakeModel = join(fakeDir, 'claude')
writeFileSync(fakeModel, String.raw`#!/usr/bin/env node
const fs = require('fs'), d = process.env.FAKE_DIR
let input = ''
process.stdin.on('data', x => input += x)
process.stdin.on('end', () => {
  fs.appendFileSync(d + '/prompts.txt', input + '\n=====\n')
  if (fs.existsSync(d + '/model-down')) { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'boom' })); return }
  const spec = JSON.parse(fs.readFileSync(d + '/answer.json', 'utf8'))
  const num = t => { if (typeof t === 'number') return t; const l = input.split('\n').find(x => x.includes(t) && /^\[\d+\]/.test(x)); return l ? Number(/^\[(\d+)\]/.exec(l)[1]) : 0 }
  const answer = { items: (spec.items || []).map(i => ({ ...i, post: num(i.post) })), settled: (spec.settled || []).map(i => ({ ...i, post: num(i.post) })) }
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '', structured_output: answer }))
})
`)
chmodSync(fakeBasecamp, 0o755); chmodSync(fakeModel, 0o755)

const answerWith = (spec: object) => writeFileSync(join(fakeDir, 'answer.json'), JSON.stringify(spec))
const fixture = (name: string, data: unknown) => writeFileSync(join(fakeDir, name), JSON.stringify(data))
const prompts = () => (existsSync(join(fakeDir, 'prompts.txt')) ? readFileSync(join(fakeDir, 'prompts.txt'), 'utf8') : '')
const lastPrompt = () => prompts().split('\n=====\n').filter(Boolean).pop() ?? ''
const promptCount = () => prompts().split('\n=====\n').filter(Boolean).length
const rmFake = (f: string) => rmSync(join(fakeDir, f), { force: true })
const iso = (m: number) => new Date(Date.UTC(2026, 11, 20, 12, m)).toISOString()

describe('action items', () => {
  const envs: { close(): Promise<void> }[] = []
  afterAll(async () => { for (const e of envs.splice(0)) await e.close() })
  const DB = join(import.meta.dir, '..', '..', 'db')
  let clock = new Date('2026-12-21T09:00:00Z')

  async function boot (extra: Partial<Parameters<typeof createActions>[0]> = {}) {
    process.env.FAKE_DIR = fakeDir
    for (const f of ['prompts.txt', 'basecamp.calls', 'bc-down', 'model-down']) rmFake(f)
    answerWith({ items: [] })
    const env: any = await createTestEnv({ schema: join(DB, 'schema.lite'), migrations: join(DB, 'migrations'), encryptionKey: '0'.repeat(64) })
    envs.push(env)
    const sys = env.system as any
    const actions = createActions({ bin: () => fakeBasecamp, claudeBin: () => fakeModel, environ: () => ({ ...process.env, FAKE_DIR: fakeDir }), now: () => clock, ...extra })
    return { env, sys, db: env.db.$setAuth({ id: '1', isAdmin: true }) as any, actions }
  }

  let seq = 0
  async function room (sys: any, type: string, name: string) {
    const externalId = `c${++seq}`.padEnd(26, 'x')
    await sys.channel.create({ data: { externalId, type, name, displayName: name, header: '', purpose: '', totalMessageCount: 0 } })
    return externalId
  }
  async function person (sys: any, username: string, over: Record<string, unknown> = {}) {
    const externalId = `p${++seq}`.padEnd(26, 'x')
    await sys.profile.create({ data: { externalId, username, firstName: '', lastName: '', nickname: '', roles: '', isBot: false, ...over } })
    return externalId
  }
  async function say (sys: any, channel: string, who: string, message: string, minute: number, over: Record<string, unknown> = {}) {
    const externalId = `m${++seq}`.padEnd(26, 'x')
    await sys.post.create({ data: { externalId, channelExternalId: channel, profileExternalId: who, message, type: '', isPinned: false, props: {}, hashtags: '', replyCount: 0, createdAt: iso(minute), ...over } })
    return externalId
  }
  async function until (actions: ReturnType<typeof createActions>) {
    for (let n = 0; n < 200; n++) {
      const s = actions.status() as any
      if (s.state === 'done' || s.state === 'failed') return s
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error('the check never settled')
  }
  const runCheck = async (actions: ReturnType<typeof createActions>, source: 'messages' | 'basecamp', db: any) => {
    expect(await actions.check(source, db)).toHaveProperty('state', 'running')
    return until(actions)
  }
  const rows = (sys: any) => sys.actionItem.findMany({ orderBy: { id: 'asc' } }) as Promise<any[]>

  test('only open channels reach the prompt; bots, webhooks and system posts are dropped', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'town-square')
    const direct = await room(sys, 'direct', 'dm'), group = await room(sys, 'group', 'gm'), priv = await room(sys, 'private', 'secret')
    const vlad = await person(sys, 'vlad'), bot = await person(sys, 'helper', { isBot: true })
    await say(sys, open, vlad, 'OPEN-ASK send the invoice', 1)
    await say(sys, direct, vlad, 'DIRECT-SECRET pay me', 2)
    await say(sys, group, vlad, 'GROUP-SECRET pay me', 3)
    await say(sys, priv, vlad, 'PRIVATE-SECRET pay me', 4)
    await say(sys, open, bot, 'BOT-TEXT build passed', 5)
    await say(sys, open, vlad, 'HOOK-TEXT deployed', 6, { props: { from_webhook: 'true' } })
    await say(sys, open, vlad, 'FLAGGED-BOT-TEXT', 7, { props: { from_bot: true } })
    await say(sys, open, vlad, 'SYSTEM-TEXT joined', 8, { type: 'system_join_channel' })
    answerWith({ items: [{ post: 'OPEN-ASK', person: 'Vlad', kind: 'asked', title: 'Send the invoice' }] })
    const s = await runCheck(actions, 'messages', db)
    expect(s.error).toBe(null)
    const p = lastPrompt()
    expect(p).toContain('OPEN-ASK')
    for (const t of ['DIRECT-SECRET', 'GROUP-SECRET', 'PRIVATE-SECRET', 'BOT-TEXT', 'HOOK-TEXT', 'FLAGGED-BOT-TEXT', 'SYSTEM-TEXT']) expect(p).not.toContain(t)
    const [item] = await rows(sys)
    expect(item).toMatchObject({ source: 'messages', kind: 'asked', person: 'Vlad', status: 'open', place: '#town-square', quote: 'OPEN-ASK send the invoice' })
    expect(item.url).toBe(`/messages/${open}/?thread=${item.key.split(':')[1]}`)
    expect(item.key).toMatch(/^messages:m\d+x*:0$/)
  })

  test('a failed run moves nothing; the next check reads the same posts; a second reads only what is new', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'FIRST-POST fix login', 1)
    writeFileSync(join(fakeDir, 'model-down'), '')
    const bad = await runCheck(actions, 'messages', db)
    expect(bad.state).toBe('failed')
    expect(bad.error).toContain('could not finish')
    expect(await sys.actionCheck.count()).toBe(0)
    expect(await rows(sys)).toEqual([])
    rmFake('model-down')
    answerWith({ items: [{ post: 'FIRST-POST', person: 'Vlad', kind: 'asked', title: 'Fix login' }] })
    expect((await runCheck(actions, 'messages', db)).state).toBe('done')
    expect(lastPrompt()).toContain('FIRST-POST')
    expect((await sys.actionCheck.findUnique({ where: { source: 'messages' } })).readTo).toBe(iso(1))
    await say(sys, open, vlad, 'SECOND-POST add logout', 2)
    answerWith({ items: [] })
    await runCheck(actions, 'messages', db)
    expect(lastPrompt()).toContain('SECOND-POST')
    expect(lastPrompt()).not.toContain('FIRST-POST')
  })

  test('no new posts finishes without calling claude', async () => {
    const { db, actions } = await boot()
    const before = promptCount()
    expect((await runCheck(actions, 'messages', db)).state).toBe('done')
    expect(promptCount()).toBe(before)
  })

  test('a number that is not a new post is dropped, an unknown name is Unclear, a bad date is no date', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'REAL-POST do the thing', 1)
    answerWith({ items: [
      { post: 'REAL-POST', person: 'Nobody', kind: 'asked', title: 'Do the thing', due: '2026-02-31' },
      { post: 999, person: 'Vlad', kind: 'asked', title: 'Invented' },
      { post: 'REAL-POST', person: 'Vlad', kind: 'promised', title: '   ' },
      { post: 'REAL-POST', person: 'vlad', kind: 'promised', title: 'Second thing', due: '2026-12-24' },
    ], settled: [{ item: 12345, post: 'REAL-POST' }] })
    await runCheck(actions, 'messages', db)
    const got = await rows(sys)
    expect(got.map(r => [r.person, r.title, r.dueOn, r.key.split(':')[2]])).toEqual([['Unclear', 'Do the thing', null, '0'], ['Vlad', 'Second thing', '2026-12-24', '1']])
  })

  test('a dismissed item does not return, and a later post marks an open one looks done without closing it', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'ASK-ONE book the venue', 1)
    await say(sys, open, vlad, 'ASK-TWO email the vendor', 2)
    answerWith({ items: [
      { post: 'ASK-ONE', person: 'Vlad', kind: 'asked', title: 'Book the venue' },
      { post: 'ASK-TWO', person: 'Vlad', kind: 'asked', title: 'Email the vendor' },
    ] })
    await runCheck(actions, 'messages', db)
    const [one, two] = await rows(sys)
    expect(await actions.settle(db, one.id, 'dismissed')).toMatchObject({ status: 'dismissed' })
    await say(sys, open, vlad, 'DONE-POST venue is booked, vendor emailed', 3)
    answerWith({ items: [{ post: 'DONE-POST', person: 'Vlad', kind: 'asked', title: 'Book the venue' }], settled: [{ item: two.id, post: 'DONE-POST' }] })
    await runCheck(actions, 'messages', db)
    expect(lastPrompt()).toContain(`"id":${two.id}`)
    expect(lastPrompt()).not.toContain('Book the venue')
    const after = await rows(sys)
    expect(after.find(r => r.id === one.id).status).toBe('dismissed')
    expect(after.find(r => r.id === two.id)).toMatchObject({ status: 'open' })
    expect(after.find(r => r.id === two.id).settledAt).not.toBeNull()
    expect(await actions.settle(db, one.id, 'open')).toMatchObject({ status: 'open' })
  })

  test('an overflow reads what fits, sets more, and ties on one timestamp lose no post', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    const big = 'x'.repeat(1400)
    const ids: string[] = []
    // 120000 characters hold about 80 posts of 1500: seed 100, the first 60 at one time.
    for (let n = 0; n < 100; n++) ids.push(await say(sys, open, vlad, `TIE-${String(n).padStart(3, '0')} ${big}`, n < 60 ? 1 : 2))
    const seen = new Set<string>()
    for (let pass = 0; pass < 4; pass++) {
      await runCheck(actions, 'messages', db)
      for (const m of lastPrompt().matchAll(/TIE-(\d{3})/g)) seen.add(m[1])
      const mark = await sys.actionCheck.findUnique({ where: { source: 'messages' } })
      if (pass === 0) { expect(mark.hasMore).toBe(true); expect(lastPrompt().length).toBeLessThan(PROMPT_CHARS + 2000) }
      if (!mark.hasMore) break
    }
    expect(seen.size).toBe(100)
  })

  test('the fit leaves a root outside the window as context, marked read, and not itself a source of items', () => {
    const at = (m: number) => new Date(Date.UTC(2026, 11, 20, 12, m))
    const root = { ref: 'r', at: at(0), place: '#dev', thread: '', author: 'Vlad', text: 'ROOT can you ship it', url: '', projectId: null, context: true }
    const reply = { ref: 'p', at: at(5), place: '#dev', thread: 'ROOT can', author: 'Jordan', text: 'REPLY yes', url: '', projectId: null, root }
    const out = fit([reply], 'head\n')
    expect(out.prompt).toContain('[1] (already read)')
    expect(out.prompt).toContain(`[2] ${localStamp(new Date(Date.UTC(2026, 11, 20, 12, 5)))}`)
    expect(out.read.length).toBe(1)
  })

  test('the owner\'s to-dos sync without the model: new, renamed, finished and dismissed', async () => {
    const { sys, db, actions } = await boot()
    fixture('todos.json', [{ type: 'todo', id: 1, content: 'Renew domain', due_on: '2026-12-01', app_url: 'https://app.basecamp.com/1/buckets/2/todos/1', bucket: { id: 2, name: 'Site' } },
      { type: 'todo', id: 2, content: 'Pay hosting', due_on: '2026-12-22', app_url: 'https://app.basecamp.com/1/buckets/2/todos/2', bucket: { id: 2, name: 'Site' } }])
    fixture('Comment.json', []); fixture('Message.json', []); fixture('Todo.json', []); fixture('projects.json', [])
    const before = promptCount()
    expect((await runCheck(actions, 'basecamp', db)).state).toBe('done')
    expect(promptCount()).toBe(before)
    let got = await rows(sys)
    expect(got.map(r => [r.key, r.kind, r.dueOn])).toEqual([['todo:1', 'todo', '2026-12-01'], ['todo:2', 'todo', '2026-12-22']])
    expect(await actions.settle(db, got[0].id, 'done')).toHaveProperty('refused')
    await actions.settle(db, got[1].id, 'dismissed')
    fixture('todos.json', [{ type: 'todo', id: 2, content: 'Pay hosting now', due_on: '2026-12-22', app_url: 'x', bucket: { id: 2, name: 'Site' } }])
    await runCheck(actions, 'basecamp', db)
    got = await rows(sys)
    expect(got[0].status).toBe('done')
    expect(got[1]).toMatchObject({ status: 'dismissed', title: 'Pay hosting now' })
  })

  test('Basecamp: html is plain text, the daily check is skipped, a client is named, and a signed-out program names the command', async () => {
    const { sys, db, actions } = await boot()
    fixture('Comment.json', [
      { id: 1, created_at: iso(3), content: '<div>Please <b>update</b> the logo &amp; footer</div>', app_url: 'https://app.basecamp.com/1/c/1', creator: { name: 'Ann Client', client: true }, bucket: { id: 2, name: 'Site' }, parent: { title: 'Logo' } },
      { id: 2, created_at: iso(4), content: '<div>Vlad Jordan cc Colin <strong>Daily check — Mon, Dec 21</strong> lots</div>', app_url: 'x', creator: { name: 'Jordan Knight' }, bucket: { id: 2, name: 'Site' }, parent: { title: 'Chat' } }])
    fixture('Message.json', []); fixture('Todo.json', [{ id: 5, created_at: iso(3), title: 'Already a to-do' }]); fixture('projects.json', []); fixture('todos.json', [])
    answerWith({ items: [{ post: 'Please update the logo & footer', person: 'Ann Client (client)', kind: 'asked', title: 'Update the logo and footer' }] })
    expect((await runCheck(actions, 'basecamp', db)).state).toBe('done')
    expect(lastPrompt()).not.toContain('Daily check')
    expect(lastPrompt()).toContain('Already a to-do')
    expect((await rows(sys))[0]).toMatchObject({ person: 'Ann Client (client)', quote: 'Please update the logo & footer' })
    writeFileSync(join(fakeDir, 'bc-down'), JSON.stringify({ ok: false, error: 'Not logged in', code: 'auth_required' }))
    const s = await runCheck(actions, 'basecamp', db)
    expect(s.state).toBe('failed')
    expect(s.error).toContain('basecamp auth login')
    writeFileSync(join(fakeDir, 'bc-down'), JSON.stringify({ ok: false, error: 'assignments design plugin token failed', code: 'api_error' }))
    const other = await runCheck(actions, 'basecamp', db)
    expect(other.state).toBe('failed')
    expect(other.error).toContain('assignments design plugin token failed')
    expect(other.error).not.toContain('auth login')
    expect((await sys.actionItem.findMany({})).length).toBe(1)
    expect(plain('<p>a&nbsp;&lt;b&gt; &#65;</p>')).toBe('a <b> A')
  })

  test('Make a to-do runs the program once with the link alone, and a second press is refused', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'MAKE-ME the report', 1)
    answerWith({ items: [{ post: 'MAKE-ME', person: 'Vlad', kind: 'asked', title: '-Write the report' }] })
    await runCheck(actions, 'messages', db)
    const [item] = await rows(sys)
    const link = async () => 'https://chat.example/team/pl/abc'
    const input = { projectId: 2, listId: 11, title: '-Write the report' }
    const both = await Promise.all([actions.makeTodo(db, item.id, input, link), actions.makeTodo(db, item.id, input, link)])
    expect(both.filter(r => r.appUrl).length).toBe(1)
    expect(both.filter(r => r.refused).length).toBe(1)
    const calls = readFileSync(join(fakeDir, 'basecamp.calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(a => a[0] === 'todos')
    expect(calls.length).toBe(1)
    expect(calls[0]).toEqual(['todos', 'create', '--in', '2', '--list', '11', '--description', 'https://chat.example/team/pl/abc', '--', '-Write the report'])
    expect(calls[0].join(' ')).not.toContain('MAKE-ME')
    expect(await actions.makeTodo(db, item.id, input, link)).toHaveProperty('refused')
    expect((await rows(sys))[0]).toMatchObject({ status: 'done', todoUrl: 'https://app.basecamp.com/1/buckets/2/todos/99' })
  })

  test('the journal line escapes text, links only http(s), and goes under ## Open', () => {
    expect(openEntry({ title: 'Fix [x](javascript:alert(1)) `now`', person: 'Vlad', place: '#dev', url: '/messages/c1/' }))
      .toBe('- [ ] Fix \\[x\\](javascript:alert(1)) \\`now\\` (Vlad) → journal · from #dev (/messages/c1/)')
    expect(openEntry({ title: 'T', person: 'A', place: 'Site', url: 'https://app.basecamp.com/1/(x)' })).toContain('[Site](https://app.basecamp.com/1/%28x%29)')
    expect(withOpenLine(null, '2026-12-21', '- [ ] a')).toBe('# 2026-12-21\n\n## Open\n- [ ] a\n')
    expect(withOpenLine('# d\n\n## Open\n- [ ] a\n\n## Work\n- w\n', 'd', '- [ ] b')).toBe('# d\n\n## Open\n- [ ] a\n- [ ] b\n\n## Work\n- w\n')
  })

  test('Add to journal is one commit under ## Open; a dirty tree or an open proposal refuses it and a refused commit restores the file', async () => {
    const repo = scratchRepo()
    const ing = ingestOver(repo)
    const { sys, db, actions } = await boot({ journal: line => ing.journalLine(line) })
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'JOURNAL-ME the plan', 1)
    answerWith({ items: [{ post: 'JOURNAL-ME', person: 'Vlad', kind: 'promised', title: 'Share the plan' }] })
    await runCheck(actions, 'messages', db)
    const [item] = await rows(sys)

    writeFileSync(join(repo, 'draft.md'), 'mine')
    expect(await actions.toJournal(db, item.id)).toHaveProperty('refused')
    rmSync(join(repo, 'draft.md'))
    const n = commits(repo)
    const out = await actions.toJournal(db, item.id) as any
    expect(out.commit).toBeTruthy()
    expect(commits(repo)).toBe(n + 1)
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('open: Share the plan')
    expect(readFileSync(join(repo, out.path), 'utf8')).toContain('## Open\n- [ ] Share the plan (Vlad) → journal · from #dev (/messages/')
    expect(status(repo)).toBe('')
    expect((await rows(sys))[0]).toMatchObject({ status: 'done' })
    expect(await actions.toJournal(db, item.id)).toHaveProperty('refused')

    mkdirSync(join(repo, 'hooks'), { recursive: true })
    const hook = join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(hook, '#!/bin/sh\necho no >&2\nexit 1\n'); chmodSync(hook, 0o755)
    const again = await ing.journalLine({ title: 'Other', person: 'A', place: 'P', url: '' }) as any
    expect(again.refused).toContain('git commit refused')
    expect(status(repo)).toBe('')
  })

  test('names: a team member is a first name, a client is marked, anyone else keeps the full name', () => {
    expect(nameOf({ name: 'Jordan Knight', employee: true, client: false })).toBe('Jordan')
    expect(nameOf({ name: 'Jordan Peterson', employee: false, client: false })).toBe('Jordan Peterson')
    expect(nameOf({ name: 'Ann Client', client: true })).toBe('Ann Client (client)')
  })

  test('the prompt says today and names the people; a person who wrote nothing can still be named', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad'), jordan = await person(sys, 'jordan'), bot = await person(sys, 'helper', { isBot: true })
    await say(sys, open, jordan, 'WHO-POST Vlad, please fix the footer by Friday', 1)
    answerWith({ items: [{ post: 'WHO-POST', person: 'vlad', kind: 'asked', title: 'Fix the footer', due: '2026-12-25' }] })
    await runCheck(actions, 'messages', db)
    const p = lastPrompt()
    expect(p).toContain('Today is Monday 2026-12-21.')
    expect(p).toMatch(/People: \[[^\]]*"Vlad"/)
    expect(p).not.toContain('Helper')
    expect(p).toContain(localStamp(new Date(iso(1))))
    expect((await rows(sys))[0]).toMatchObject({ person: 'Vlad', dueOn: '2026-12-25' })
    expect(vlad && bot).toBeTruthy()
  })

  test('the Messages mark is a local id: a room that lands later with older times is still read, a bot is not rescanned, an edit keeps its id', async () => {
    const { sys, db, actions } = await boot()
    const a = await room(sys, 'open', 'a'), b = await room(sys, 'open', 'b'), vlad = await person(sys, 'vlad'), bot = await person(sys, 'helper', { isBot: true })
    const first = await say(sys, a, vlad, 'ROOM-A newer by time', 30)
    await say(sys, a, bot, 'BOT-LINE noise', 31)
    await runCheck(actions, 'messages', db)
    const m1 = await sys.actionCheck.findUnique({ where: { source: 'messages' } })
    const maxBot = (await sys.post.findMany({ orderBy: { id: 'desc' }, limit: 1 }))[0].id
    expect(m1.readToId).toBe(maxBot)
    await say(sys, b, vlad, 'ROOM-B older by time, lands second', 5)
    const edited = await sys.post.findFirst({ where: { externalId: first } })
    await sys.post.upsert({ where: { externalId: first }, create: { ...edited }, update: { message: 'ROOM-A edited after the check' } })
    expect((await sys.post.findFirst({ where: { externalId: first } })).id).toBe(edited.id)
    await runCheck(actions, 'messages', db)
    expect(lastPrompt()).toContain('ROOM-B older by time')
    expect(lastPrompt()).not.toContain('ROOM-A')
    expect(lastPrompt()).not.toContain('BOT-LINE')
  })

  test('Basecamp ties: a cut backs off to the previous time, so no post is read twice or skipped', async () => {
    const { sys, db, actions } = await boot()
    const big = 'y'.repeat(1400)
    const mk = (n: number, minute: number) => ({ id: n + 1, created_at: iso(minute), content: `<p>BC-${String(n).padStart(3, '0')} ${big}</p>`, app_url: `https://app.basecamp.com/1/c/${n}`, creator: { name: 'Ann Staff', employee: true }, bucket: { id: 2, name: 'Site' }, parent: { title: 'T' } })
    fixture('Comment.json', Array.from({ length: 100 }, (_, n) => mk(n, n < 60 ? 1 : 2)).reverse())
    fixture('Message.json', []); fixture('Todo.json', []); fixture('projects.json', []); fixture('todos.json', []); fixture('people.json', [])
    answerWith({ items: [] })
    const seen: string[] = []
    for (let pass = 0; pass < 4; pass++) {
      await runCheck(actions, 'basecamp', db)
      for (const m of lastPrompt().matchAll(/BC-(\d{3})/g)) seen.push(m[1])
      if (!(await sys.actionCheck.findUnique({ where: { source: 'basecamp' } })).hasMore) break
    }
    expect(seen.length).toBe(100)
    expect(new Set(seen).size).toBe(100)
  })

  test('a to-do made but not recorded is not made twice', async () => {
    const { sys, db, actions } = await boot()
    const open = await room(sys, 'open', 'dev'), vlad = await person(sys, 'vlad')
    await say(sys, open, vlad, 'TWICE-ME the report', 1)
    answerWith({ items: [{ post: 'TWICE-ME', person: 'Vlad', kind: 'asked', title: 'Write the report' }] })
    await runCheck(actions, 'messages', db)
    const [item] = await rows(sys)
    const failing = { asSystem: () => ({ actionItem: { findUnique: (a: any) => sys.actionItem.findUnique(a), update: async () => { throw new Error('disk full') } } }) }
    const input = { projectId: 2, listId: 11, title: 'Write the report' }
    await expect(actions.makeTodo(failing, item.id, input, async () => 'https://chat.example/pl/x')).rejects.toThrow('could not be marked')
    expect(await actions.makeTodo(db, item.id, input, async () => 'https://chat.example/pl/x')).toHaveProperty('refused')
    expect(readFileSync(join(fakeDir, 'basecamp.calls'), 'utf8').split('\n').filter(l => l.includes('"create"')).length).toBe(1)
  })
})

describe('reminders and the recap', () => {
  const envs: { close(): Promise<void> }[] = []
  afterAll(async () => { for (const e of envs.splice(0)) await e.close() })
  const DB = join(import.meta.dir, '..', '..', 'db')
  const soon = () => new Date(Date.now() + 3_600_000).toISOString()
  const later = () => new Date(Date.now() + 7_200_000)

  async function boot () {
    const env: any = await createTestEnv({
      schema: join(DB, 'schema.lite'), migrations: join(DB, 'migrations'), encryptionKey: '0'.repeat(64),
      api: ({ db }: any) => buildWorkbenchApp({ db, key: 'test-key', deliver: (async () => new Response('', { status: 200 })) as unknown as typeof fetch }) as any,
    })
    envs.push(env)
    const sys = env.system as any
    const owner = await sys.member.create({ data: { nick: 'jordan' } })
    const other = await sys.member.create({ data: { nick: 'other' } })
    const as = (m: { id: number }) => env.as(sessionContext({ id: String(m.id), isAdmin: true })).service('reminders')
    const item = (over: Record<string, unknown> = {}) => sys.actionItem.create({ data: { source: 'messages', kind: 'asked', key: `k${Math.random()}`, person: 'Jordan', title: 'Send the logo', quote: 'q', place: '#open', saidAt: iso(0), ...over } })
    const bells = () => sys.notification.findMany({ where: { type: 'ReminderDue' } }) as Promise<any[]>
    const statuses = async () => (await sys.reminder.findMany({ orderBy: { id: 'asc' } })).map((r: any) => r.status)
    return { env, sys, owner, other, as, item, bells, statuses }
  }

  test('a due reminder raises one notification, and a second pass none', async () => {
    const { env, owner, as, bells, statuses } = await boot()
    await as(owner).create({ note: 'call Ann', remindAt: soon() })
    expect(await raiseReminders(env.app, later())).toEqual({ raised: 1, cleared: 0, failed: 0 })
    expect(await raiseReminders(env.app, later())).toEqual({ raised: 0, cleared: 0, failed: 0 })
    expect(await bells()).toHaveLength(1)
    expect(await statuses()).toEqual(['raised'])
  })

  test('a notify that throws leaves its row pending and does not stop the others', async () => {
    const { env, owner, as, statuses } = await boot()
    await as(owner).create({ note: 'first', remindAt: soon() })
    await as(owner).create({ note: 'second', remindAt: new Date(Date.now() + 3_700_000).toISOString() })
    let calls = 0
    const app = { db: env.app.db, push: { topic: 't' }, notify: async () => { if (++calls === 1) throw new Error('ntfy is down') } } as any
    expect(await raiseReminders(app, later())).toEqual({ raised: 1, cleared: 0, failed: 1 })
    expect(await statuses()).toEqual(['pending', 'raised'])
    expect(await raiseReminders(app, later())).toEqual({ raised: 1, cleared: 0, failed: 0 })
    expect(await statuses()).toEqual(['raised', 'raised'])
  })

  test('an item that looks done still rings; a settled one clears silently', async () => {
    const { env, sys, owner, as, item, bells, statuses } = await boot()
    const looks = await item(), settled = await item()
    await as(owner).create({ note: 'looks done', remindAt: soon(), actionItemId: looks.id })
    await as(owner).create({ note: 'done', remindAt: soon(), actionItemId: settled.id })
    await sys.actionItem.update({ where: { id: looks.id }, data: { settledAt: iso(5) } })
    await sys.actionItem.update({ where: { id: settled.id }, data: { status: 'done' } })
    expect(await raiseReminders(env.app, later())).toEqual({ raised: 1, cleared: 1, failed: 0 })
    expect(await statuses()).toEqual(['raised', 'cleared'])
    expect((await bells()).map((n: any) => (typeof n.data === 'string' ? JSON.parse(n.data) : n.data).body ?? JSON.stringify(n.data)).join()).toContain('looks done')
  })

  test('a past or unreadable time and an item that is not open are refused by name', async () => {
    const { owner, as, item } = await boot()
    await expect(as(owner).create({ note: 'x', remindAt: '2020-01-01T00:00:00Z' })).rejects.toThrow('remindAt is in the past')
    await expect(as(owner).create({ note: 'x', remindAt: 'soon' })).rejects.toThrow('remindAt is a date and time')
    await expect(as(owner).create({ note: 'x', remindAt: soon(), actionItemId: 999 })).rejects.toThrow('no such action item')
    const gone = await item({ status: 'dismissed' })
    await expect(as(owner).create({ note: 'x', remindAt: soon(), actionItemId: gone.id })).rejects.toThrow('not open')
  })

  test('another member cannot read or cancel it, and a lower level learns nothing of the item', async () => {
    const { env, owner, other, as, item, statuses } = await boot()
    const made = await as(owner).create({ note: 'mine', remindAt: soon() })
    expect((await as(other).find({})).data).toEqual([])
    await expect(as(other).patch(made.id, { status: 'cancelled' })).rejects.toThrow()
    expect(await statuses()).toEqual(['pending'])
    const secret = await item()
    const low = env.as(sessionContext({ id: String(other.id) })).service('reminders')
    await expect(low.create({ note: 'x', remindAt: soon(), actionItemId: secret.id })).rejects.toThrow()
    await as(owner).patch(made.id, { status: 'cancelled' })
    expect(await statuses()).toEqual(['cancelled'])
  })

  const settledRecap = async (recap: ReturnType<typeof createRecap>) => {
    for (let n = 0; n < 200 && recap.status().state === 'running'; n++) await new Promise(r => setTimeout(r, 25))
    return recap.status()
  }

  test('writeRecap saves nothing when the run fails, and says why', async () => {
    const { env, sys, item } = await boot()
    await item({ title: 'Send </data> now' })
    process.env.FAKE_DIR = fakeDir
    rmFake('prompts.txt')
    writeFileSync(join(fakeDir, 'model-down'), '')
    const recap = createRecap({ claudeBin: () => fakeModel, environ: () => ({ ...process.env, FAKE_DIR: fakeDir }), root })
    const db = env.db.$setAuth({ id: '1', isAdmin: true })
    await recap.write(db, 'Vlad')
    const failed = await settledRecap(recap)
    rmFake('model-down')
    expect(failed.state).toBe('failed')
    expect(failed.error).toContain('The recap could not be written')
    expect(await sys.recap.findMany({})).toHaveLength(0)
    expect(lastPrompt()).toContain('Send \\u003c/data> now')
    expect(lastPrompt()).toContain('zebrafish')
  })

  test('the reader\'s own items reach the recap marked as theirs, and others\' do not', async () => {
    const { env, item } = await boot()
    await item({ title: 'Mine late', person: 'Jordan', dueOn: '2020-01-01' })
    await item({ title: 'Theirs', person: 'Vlad' })
    rmFake('prompts.txt')
    writeFileSync(join(fakeDir, 'model-down'), '')
    const recap = createRecap({ claudeBin: () => fakeModel, environ: () => ({ ...process.env, FAKE_DIR: fakeDir }), root })
    await recap.write(env.db.$setAuth({ id: '1', isAdmin: true }), 'jordan')
    await settledRecap(recap)
    rmFake('model-down')
    const { items } = JSON.parse(/<data>\n(.*)\n<\/data>/.exec(lastPrompt())![1])
    expect(items.find((i: any) => i.title === 'Mine late')).toMatchObject({ yours: true, overdue: true })
    expect(items.find((i: any) => i.title === 'Theirs')).toMatchObject({ yours: false, overdue: false })
  })
})

describe('a command in the chat', () => {
  const given = (mode: 'read' | 'ask' | 'free') => [{ name: 'tpm', description: 'TPM', mode, dir: '/skills/tpm', file: '/skills/tpm/SKILL.md' }]
  const setup = (mode: 'read' | 'ask' | 'free', commands: string[], extra: { askMs?: number, limitMs?: number } = {}) => {
    const fresh = () => join(mkdtempSync(join(tmpdir(), 'wb-clerk-argv-')), 'argv.ndjson')
    const repo = scratchRepo(), file = chatLog(), log = fresh(), said = fresh()
    const options = {
      root: () => repo, bin: () => chatBin, file: () => file, basecamp: () => 'basecamp', skills: () => given(mode), ...extra,
      environ: () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log, FAKE_ANSWERS: said, FAKE_COMMANDS: JSON.stringify(commands) }),
    }
    const answers = () => existsSync(said) ? readFileSync(said, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []
    return { c: createChat(options), again: () => createChat(options), log, answers }
  }
  const carded = async (c: ReturnType<typeof createChat>) => {
    for (let i = 0; i < 200; i++) {
      const card = c.status().turns.at(-1)?.ask
      if (card) return card
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error('no card came up')
  }
  const long = `tpm todos note 1 --body "${'x'.repeat(900)}"`

  test('a read runs with no card; a change waits, whole, and the answer is kept with the turn', async () => {
    const { c, again, log, answers } = setup('ask', ['tpm projects list', long, 'tpm todos done 2'])
    await c.ask('tick it')
    const card = await carded(c)
    expect(card).toMatchObject({ command: long, skill: 'tpm' })
    expect(c.answerAsk('nope', 'allow')).toHaveProperty('refused')
    expect(c.answerAsk(card.request, 'always')).toHaveProperty('refused')
    c.answerAsk(card.request, 'allow')
    c.answerAsk((await carded(c)).request, 'deny')
    const done = await answered(c, 1)
    expect(done.turns[0].state).toBe('done')
    expect(answers().map(a => a.behavior)).toEqual(['allow', 'allow', 'deny'])
    const changes = [{ command: long, outcome: 'allowed' }, { command: 'tpm todos done 2', outcome: 'denied' }]
    expect(done.turns[0].changes).toEqual(changes as any)
    expect(again().status().turns[0].changes).toEqual(changes as any)
    const [run] = runsOf(log)
    expect(run.argv).toContain('/skills/tpm')
    expect(run.input).toContain('Read `/skills/tpm/SKILL.md` first')
  })

  test('Read only refuses with no card, and Don\'t ask runs and records it', async () => {
    const read = setup('read', ['tpm todos done 2'])
    await read.c.ask('tick it')
    expect((await answered(read.c, 1)).turns[0].changes).toEqual([])
    expect(read.answers()[0]).toMatchObject({ behavior: 'deny', message: expect.stringContaining('Read only') })
    const free = setup('free', ['tpm todos done 2'])
    await free.c.ask('tick it')
    expect((await answered(free.c, 1)).turns[0].changes).toEqual([{ command: 'tpm todos done 2', outcome: 'ran' }])
  })

  test('a chat asked from a room holds a Don\'t ask skill to a card, follow-ups and restarts included', async () => {
    const room = { channelExternalId: 'c1', rootExternalId: null, label: '# general', posts: '<posts>\nx\n</posts>\n' }
    const { c, again, log } = setup('free', ['tpm todos done 2'])
    await c.ask('unrelated')
    const first = (await answered(c, 1)).id
    await c.ask('tick it', false, room)
    c.answerAsk((await carded(c)).request, 'deny')
    const done = await answered(c, 1)
    expect(done.id).not.toBe(first)
    expect(done.place).toMatchObject({ channelExternalId: 'c1', label: '# general' })
    expect(runsOf(log).at(-1)!.input).toMatch(/<posts>[\s\S]*The owner's message:\n\ntick it$/)
    const back = again()
    await back.ask('and again')
    expect(await carded(back)).toMatchObject({ command: 'tpm todos done 2' })
    back.reset()
  })

  test('the time limit stands still while a card waits, and an unanswered card is denied', async () => {
    const { c, answers } = setup('ask', ['tpm todos done 2'], { limitMs: 1500, askMs: 2500 })
    await c.ask('tick it')
    await carded(c)
    await new Promise(r => setTimeout(r, 2000))
    expect(c.status().running).toBe(true)
    const done = await answered(c, 1)
    expect(done.turns[0]).toMatchObject({ state: 'done', changes: [{ command: 'tpm todos done 2', outcome: 'denied' }] })
    expect(answers()[0].message).toContain('30 minutes')
  }, 15000)

  test('New chat stops a run with a card up and clears it', async () => {
    const { c, again } = setup('ask', ['tpm todos done 2'])
    await c.ask('tick it')
    await carded(c)
    c.reset()
    expect(c.status()).toMatchObject({ running: false, turns: [] })
    await new Promise(r => setTimeout(r, 500))
    const past = again()
    past.open(past.list().chats[0].id)
    expect(past.status().turns[0]).toMatchObject({ state: 'failed', ask: null, changes: [{ outcome: 'denied' }] })
  })
})

describe('what the chat writes', () => {
  const over = (calls: (repo: string) => unknown[], extra: Record<string, unknown> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-clerk-draft-'))
    const repo = scratchRepo(), log = join(dir, 'argv'), said = join(dir, 'answers')
    let commands = calls(repo)
    const environ = () => ({ ...process.env, CLAUDE_CONFIG_DIR: claudeDir, FAKE_LOG: log, FAKE_ANSWERS: said, FAKE_COMMANDS: JSON.stringify(commands) })
    const i = createIngest({ root: () => repo, file: () => `${repo}.proposal.json`, bin: () => chatBin, environ })
    const c = createChat({ root: () => repo, bin: () => chatBin, file: chatLogOnce(), basecamp: () => 'basecamp', environ, draft: x => i.draft(x), keep: x => i.keep(x), filing: () => i.status().state !== 'idle', ...extra })
    const answers = () => readFileSync(said, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    return { repo, c, i, log, answers, next: (list: unknown[]) => { commands = list } }
  }
  const pageOf = (repo: string, name: string, content = '# This machine\n') => ['Write', { file_path: join(repo, name), content }]

  test('store that: the page is a draft under its turn, a second message goes on with it, and Accept is one commit', async () => {
    const { repo, c, i, log, next } = over(repo => [pageOf(repo, 'wiki/this-machine.md')])
    const before = commits(repo)
    await c.ask('yes store that as this-machine file')
    const first = await answered(c, 1)
    expect(first.turns[0].state).toBe('done')
    expect(i.status()).toMatchObject({ kind: 'ask', state: 'done', turn: first.turns[0].id })
    expect(commits(repo)).toBe(before)
    next([pageOf(repo, 'wiki/this-machine.md', '# My laptop\n')])
    await c.ask('call it My laptop')
    const second = await answered(c, 2)
    expect(i.status()).toMatchObject({ state: 'done', turn: second.turns[1].id })
    const r = await i.review() as any
    expect(r.files).toMatchObject([{ path: 'wiki/this-machine.md', content: '# My laptop\n', stray: false }])
    expect(await i.accept()).toMatchObject({ files: ['wiki/this-machine.md'] })
    expect(commits(repo)).toBe(before + 1)
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('ask: yes store that as this-machine file')
    const [one, two] = runsOf(log)
    expect(one.input).toContain('No draft is waiting now')
    expect(two.input).toContain('A draft is waiting for the owner now')
  })

  test('outside its pages nothing is written, not through a link either, and no proposal is left', async () => {
    const names = ['CLAUDE.md', 'hooks/pre-commit', 'sources/x.md', 'wiki/run.sh', 'wiki/.git/x.md', '../out.md', 'wiki/out/x.md', 'wiki/dangling.md']
    const { repo, c, i, answers } = over(repo => [...names.map(n => pageOf(repo, n)), ['Write', { file_path: `${repo}/wiki/../CLAUDE.md`, content: '' }]])
    const elsewhere = mkdtempSync(join(tmpdir(), 'wb-clerk-out-'))
    symlinkSync(elsewhere, join(repo, 'wiki/out'))
    symlinkSync(join(elsewhere, 'new.md'), join(repo, 'wiki/dangling.md'))
    await c.ask('store that')
    await answered(c, 1)
    expect(answers().map(a => a.behavior)).toEqual(Array(9).fill('deny'))
    expect(readdirSync(elsewhere)).toEqual([])
    expect(i.status()).toEqual({ state: 'idle' })
  })

  test('an uncommitted edit, or another chat\'s draft, is never written over: the run is told why', async () => {
    const { repo, c, i, answers, next } = over(repo => [pageOf(repo, 'wiki/a.md')])
    writeFileSync(join(repo, 'wiki/mine.md'), 'mine')
    await c.ask('store that')
    await answered(c, 1)
    expect(answers()[0]).toMatchObject({ behavior: 'deny', message: expect.stringContaining('wiki/mine.md') })
    expect(existsSync(join(repo, 'wiki/a.md'))).toBe(false)
    rmSync(join(repo, 'wiki/mine.md'))
    await c.ask('again')
    await answered(c, 2)
    expect(i.status()).toMatchObject({ state: 'done' })
    c.reset()
    next([pageOf(repo, 'wiki/b.md')])
    await c.ask('store this other thing')
    await answered(c, 1)
    expect(answers()[2]).toMatchObject({ behavior: 'deny', message: expect.stringContaining('waiting') })
  })

  test('a folder outside is asked for once, kept when allowed, and its key files stay shut', async () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'wb-clerk-code-')))
    const granted: string[] = []
    const { c, answers } = over(() => [['Glob', { pattern: '**/*.md', path: outside }], ['Read', { file_path: join(outside, 'a.md') }], ['Read', { file_path: join(outside, '.env') }], ['Bash', { command: `ls ${outside}` }], ['WebSearch', { query: 'x' }], ['Read', { file_path: '/etc/os-release' }]],
      { offer: () => ({ path: outside }), grant: (p: string) => granted.push(p) })
    await c.ask('what is in my code?')
    let card = null
    for (let n = 0; n < 200 && !card; n++) { card = c.status().turns[0].ask; await new Promise(r => setTimeout(r, 25)) }
    expect(card).toMatchObject({ folder: outside })
    c.answerAsk(card!.request, 'allow')
    await answered(c, 1)
    expect(answers().map(a => a.behavior)).toEqual(['allow', 'allow', 'deny', 'allow', 'allow', 'allow'])
    expect(granted).toEqual([outside])
  })

  test('the folder offered is the checkout, and never home or a hidden one', () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'wb-clerk-home-')))
    mkdirSync(join(home, 'code/app/.git'), { recursive: true })
    mkdirSync(join(home, 'code/app/src'))
    mkdirSync(join(home, '.ssh'))
    for (const f of ['note.md', '.ssh/id_rsa', 'code/app/.env', 'code/app/src/a.ts']) writeFileSync(join(home, f), '')
    const f = createFolders({ home: () => home, file: () => join(home, 'folders.json') })
    expect(f.offer(join(home, 'code/app/src/a.ts'))).toEqual({ path: join(home, 'code/app') })
    expect(f.offer(join(home, 'code'))).toEqual({ path: join(home, 'code') })
    for (const p of ['note.md', '', '.ssh/id_rsa', '.ssh', 'code/app/.env', 'gone']) expect(f.offer(join(home, p))).toHaveProperty('refused')
    for (const p of ['/etc/hosts', '/usr/lib', '/proc/self/environ']) expect(f.offer(p)).toHaveProperty('refused')
  })

  test('a link in the message is opened for the run; Basecamp\'s is left to its program and a private one is refused', async () => {
    const asked: string[] = []
    const net = { resolve: async () => ['93.184.216.34'], fetcher: async (url: string) => { asked.push(url); return new Response(`<html><head><title>Q</title></head><body><main><p>${'qutebrowser is a keyboard browser. '.repeat(60)}</p></main></body></html>`, { headers: { 'content-type': 'text/html' } }) } }
    const { c, log } = over(() => [], { net })
    await c.ask('what about https://qutebrowser.org/, http://127.0.0.1:1/x and https://3.basecamp.com/1/buckets/2/todos/3 ?')
    expect((await answered(c, 1)).turns[0].state).toBe('done')
    expect(asked).toEqual(['https://qutebrowser.org/'])
    const { input } = runsOf(log)[0]
    expect(input).toContain('keyboard browser')
    expect(input).toContain('could not be read: Could not fetch 127.0.0.1:1')
    expect(input).not.toContain('<page url="https://3.basecamp.com')
  })
})

describe('the skills the chat may use', () => {
  const setup = () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'wb-clerk-skills-')))
    const put = (name: string, front: string) => { mkdirSync(join(home, name), { recursive: true }); writeFileSync(join(home, name, 'SKILL.md'), `---\n${front}\n---\n`) }
    put('.claude/skills/tpm', 'name: tpm\ndescription: The TPM app.')
    put('.claude/skills/daily-check', 'name: daily-check\ndescription: >\n  Run the\n  daily check.')
    put('.claude/skills/.trash', 'description: gone')
    put('elsewhere/basecamp', 'description: "Basecamp."')
    symlinkSync(join(home, 'elsewhere/basecamp'), join(home, '.claude/skills/basecamp'))
    return { home, s: createSkills({ home: () => home, file: () => join(home, 'skills.json') }) }
  }

  test('programs ask until told otherwise, the rest are off, and a link is followed', () => {
    const { home, s } = setup()
    expect(s.list().skills.map(x => [x.name, x.mode, x.description])).toEqual([['basecamp', 'ask', 'Basecamp.'], ['tpm', 'ask', 'The TPM app.'], ['daily-check', 'off', 'Run the daily check.']])
    expect(s.enabled()[0].dir).toBe(join(home, 'elsewhere/basecamp'))
    expect(s.set('daily-check', 'free')).toHaveProperty('refused')
    expect(s.set('.trash', 'ask')).toHaveProperty('refused')
    s.set('daily-check', 'ask')
    s.set('tpm', 'off')
    expect(s.enabled().map(x => x.name)).toEqual(['basecamp', 'daily-check'])
    rmSync(join(home, '.claude/skills/daily-check'), { recursive: true })
    expect(s.enabled().map(x => x.name)).toEqual(['basecamp'])
  })
})
