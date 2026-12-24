// test/server/released-editor/drive.ts — the last released editor, in a
// real browser, against today's server.
//
// A site carries the site-kit it was built with and the server is the app's, so
// the editor is the older of the two. `editor.js.gz` is the released one
// (`freeze.mjs`), bundled with the Junction client it shipped with. Everything
// it can ask for is asked here once and proven in the repository, over
// `siteModels()`; a call it makes that no test reaches fails the last one.
//
// The preview is drawn by hand from the tree the build was given: a page whose
// elements carry the stamps a real build writes.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { createLitestoneAuth, authSchemaFragments } from '@frontierjs/auth'
import { caravan } from '@frontierjs/caravan'
import { createApp } from '@frontierjs/junction'
import { createTestEnv, sessionContext } from '@frontierjs/testing'
import { auditDatabase } from '../../../../auth/test/audit-trail-model.ts'
import { GatePlugin, LEVELS } from '../../../../litestone/src/index.js'
import { findChrome, openChrome, type Chrome } from '../../../../mesa/src/drive.js'
import { siteDrafts, siteModels, type AskBox, type BuildRequest, type BuildResult, type SiteDb } from '../../../server/index.ts'
import { BUNDLE, editorSource, KIT, RECORD } from './freeze.mjs'

const frozen = JSON.parse(readFileSync(RECORD, 'utf8')) as { version: string, source: string }
const EDITOR = gunzipSync(readFileSync(BUNDLE)).toString()

test('the frozen editor is the last released one', () => {
  const { version } = JSON.parse(readFileSync(join(KIT, 'package.json'), 'utf8'))
  const isCurrent = frozen.version === version || frozen.source === editorSource(KIT)
  expect(isCurrent ? 'current' : `site-kit ${version} was released and its editor or Junction's client has changed since ${frozen.version}: run bun test/server/released-editor/freeze.mjs`).toBe('current')
})

const chrome = findChrome()
if (!chrome && process.env.FRONTIER_CI_REQUIRE_CHROME) throw new Error('FRONTIER_CI_REQUIRE_CHROME is set and there is no Chrome')
if (!chrome) console.log('· no Chrome on this machine — the released editor was not run')

describe.skipIf(!chrome)(`the editor of ${frozen.version}`, () => {
  const tmp    = mkdtempSync(join(tmpdir(), 'released-editor-'))
  const remote = join(tmp, 'remote.git')
  const git    = (dir: string, ...argv: string[]) => execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8' }).trim()
  const HOME   = 'content/routes/index.md'
  const HERO   = 'content/blocks/Hero.mesa'
  const STEP   = 'content/collections/steps/1-call.md'
  const files: Record<string, string> = {
    [HOME]: '---\ntitle: Welcome\nlogo: /media/images/logo.svg\nhours:\n  - Monday\n  - Tuesday\n---\nWe open at nine.\n',
    [HERO]: '<h2>Book today</h2>\n',
    [STEP]: '---\ntitle: Call\n---\nRing us.\n',
    'content/collections/steps/2-book.md': '---\ntitle: Book\n---\nPick a time.\n',
    'content/media/images/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  }

  let env: any
  let page: Chrome
  let app: ReturnType<typeof Bun.serve>
  let preview: ReturnType<typeof Bun.serve>
  let site = ''
  let tree = ''
  let role: 'edit' | null = 'edit'
  const heard = new Set<string>()

  beforeAll(async () => {
    const work = join(tmp, 'work')
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(work, path, '..'), { recursive: true })
      writeFileSync(join(work, path), text)
    }
    git(tmp, 'init', '--quiet', '--initial-branch=main', work)
    git(work, 'add', '.')
    git(work, '-c', 'user.name=Dev', '-c', 'user.email=dev@x.co', 'commit', '--quiet', '-m', 'Site')
    git(tmp, 'clone', '--quiet', '--bare', work, remote)

    preview = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => {
      const { pathname } = new URL(req.url)
      if (pathname === '/assets/fjs-editor.js') return new Response(EDITOR, { headers: { 'content-type': 'text/javascript' } })
      if (pathname !== '/') return new Response('', { status: 404 })
      return new Response(draw(), { headers: { 'content-type': 'text/html' } })
    } })

    const claude = join(tmp, 'claude')
    writeFileSync(claude, `#!/bin/sh
cat > /dev/null
sed -i s/ten/eight/ ${HOME}
echo '{"type":"result","subtype":"success","is_error":false,"total_cost_usd":0,"num_turns":1}'
`, { mode: 0o755 })
    const box: AskBox = { bin: claude, credential: { name: 'ANTHROPIC_API_KEY', value: 'not-a-real-credential' }, envFor: () => ({ PATH: process.env.PATH! }), stop: () => {} }

    let builds = 0
    const builder = async (request: BuildRequest): Promise<BuildResult> => {
      const into = join(tmp, `tree-${builds++}`)
      await request.exportTree(into)
      tree = into
      return { outcome: 'succeeded', url: origin(preview), seconds: 1, log: 'built' }
    }

    let owner: { id: string }
    const sites = siteModels({
      db: () => env.db as SiteDb,
      caller: () => ({ db: env.db.asSystem(), roleOf: () => role }),
      heldAt: () => remote,
    })
    const KEY = randomBytes(32).toString('hex')
    env = await createTestEnv({
      schema: `database main { path "./main.db" }
${auditDatabase(tmp)}
${authSchemaFragments('main')}
${readFileSync(join(KIT, 'db/site.lite'), 'utf8')}`,
      plugins: [new GatePlugin({ getLevel: (u: unknown) => (u as { id?: string } | null)?.id ? LEVELS.USER : LEVELS.STRANGER })],
      encryptionKey: KEY,
      api: ({ db }: { db: any }) => {
        // Started first, so its address is known to the app it answers for.
        app = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => answer(req) })
        const drafts  = siteDrafts({ sites, dir: join(tmp, 'sites'), env: {}, publicUrl: origin(app), builder, components: true, addressWaitSeconds: 5, ask: () => box })
        const created = createApp({ db, auth: createLitestoneAuth(db, { encryptionKey: KEY }), config: { apiPrefix: '/api', http: { cors: { origins: (o: string) => drafts.isPreviewOrigin(o) } } } } as never)
        created.configure(caravan({ db: join(tmp, 'jobs.db') }))
        created.configure(drafts)
        return created
      },
    } as never)
    await env.app.jobs.start()

    // The app's sign-in page, already signed in: what `EditorSignIn` does with its query.
    const answer = async (req: Request) => {
      const url = new URL(req.url)
      if (url.pathname === `/sites/${site}/edit/`) {
        const { redirect } = await asOwner('handoff', { returnTo: url.searchParams.get('return'), challenge: url.searchParams.get('challenge') })
        return new Response(null, { status: 302, headers: { location: redirect } })
      }
      const method = req.headers.get('x-service-method')
      if (method) heard.add(method)
      return env.app.http.fetch(req)
    }

    owner = await env.app.auth.createUser({ email: 'owner@example.test', password: 'a long enough password', name: 'Owner' })
    site  = (await env.db.asSystem().site.create({ data: { domain: 'spa.example', cloudflareAccountId: 'acct', cloudflareToken: 'cf-secret', workerName: 'spa' } })).id
    asOwner = (method, data = {}) => env.as(sessionContext(owner as never)).service('drafts').call(method, undefined, { appId: site, ...data })
    await asOwner('open', { name: 'Hours' })
    await until('the first preview', async () => tree)
    page = await openChrome({})
  }, 600_000)

  afterAll(async () => {
    await page?.close()
    await env?.close()
    app?.stop(true)
    preview?.stop(true)
    rmSync(tmp, { recursive: true, force: true })
  })

  let asOwner: (method: string, data?: Record<string, unknown>) => Promise<any>
  const origin = (s: ReturnType<typeof Bun.serve>) => `http://127.0.0.1:${s.port}`
  const until = async <T>(what: string, read: () => Promise<T>): Promise<NonNullable<T>> => {
    for (let i = 0; i < 400; i++) {
      const found = await read()
      if (found) return found
      await Bun.sleep(25)
    }
    throw new Error(`${what} never came`)
  }
  const onDraft = (path: string) => git(remote, 'show', `draft/hours:${path}`)

  /** The page a build of the current tree would serve, stamped as one is. */
  function draw() {
    const element = (tag: string, path: string, find: RegExp) => {
      if (!existsSync(join(tree, path))) return ''
      const lines = readFileSync(join(tree, path), 'utf8').split('\n')
      const at    = lines.findIndex((l) => find.test(l))
      return at < 0 ? '' : `<${tag} data-fjs-loc="${path}:${at + 1}:1">${lines[at].match(find)![1]}</${tag}>`
    }
    return `<!doctype html><title>Preview</title><body>
${element('h1', HOME, /^title: (.*)$/)}
${element('p', HOME, /^(We open.*)$/)}
${element('h2', HERO, /<h2>(.*)<\/h2>/)}
${element('h3', STEP, /^title: (.*)$/)}
<script type="module" src="/assets/fjs-editor.js" data-fjs-editor="${origin(app)}/sites/${site}/?draft=hours"></script>`
  }

  // ─── The editor, through its shadow root ───────────────────────────────

  const ROOT = `document.querySelector('fjs-editor')?.shadowRoot`
  const see  = (selector: string, label = selector) => page.waitFor(`${ROOT}?.querySelector(${JSON.stringify(selector)})`, { ms: 15_000, label })
  /** Waits for words in the editor; on a miss it says what the editor shows. */
  const read = async (words: string) => {
    try {
      await page.waitFor(`${ROOT}?.textContent.replace(/\\s+/g, ' ').includes(${JSON.stringify(words)})`, { ms: 15_000 })
    } catch {
      const shown = await page.evaluate(`return [...(${ROOT}?.querySelectorAll('[role=status], [role=alert], .fjs-editor') ?? [])].map(e => e.textContent.trim().replace(/\\s+/g, ' ')).join(' | ')`)
      throw new Error(`the editor never said ${JSON.stringify(words)}; it says: ${shown}\n${page.failed.join('\n')}\n${page.errors.join('\n')}`)
    }
  }
  const press = async (selector: string) => {
    await page.waitFor(`(() => { const b = ${ROOT}?.querySelector(${JSON.stringify(selector)}); return b && !b.disabled })()`, { ms: 15_000, label: selector })
    await page.evaluate(`${ROOT}.querySelector(${JSON.stringify(selector)}).click()`)
  }
  const fill = async (selector: string, text: string) => {
    await see(selector)
    await page.evaluate(`const el = ${ROOT}.querySelector(${JSON.stringify(selector)}); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event('input', { bubbles: true }))`)
  }
  /** A fresh look at the preview once it has the draft's head, so an earlier step's reload never lands in this one. */
  const visit = async () => {
    await until('the preview of the head', async () => {
      const { drafts } = await asOwner('list')
      const d = drafts.find((x: any) => x.name === 'hours')
      return d?.preview?.state === 'ready' && d.preview.built === git(remote, 'rev-parse', 'draft/hours')
    })
    await page.navigate(origin(preview))
    await read('1 component')
  }
  const click = (tag: string) => page.evaluate(`document.querySelector('${tag}').click()`)
  const openFile = async (tag: string) => {
    await click(tag)
    await press('#fjs-inline-file')
    await see('#fjs-body')
  }

  // ─── What it does ──────────────────────────────────────────────────────

  test('signs in, and says whose draft it is', async () => {
    await page.navigate(origin(preview), `!!(${ROOT}?.querySelector('#fjs-editor-launch'))`)
    await press('#fjs-editor-launch')
    await read('Editing hours as Owner')
  }, 60_000)

  test('lists the draft\'s pages, and its components apart', () => read('3 pages, 1 component'), 60_000)

  test('changes words where they stand, and hears when the preview has them', async () => {
    await click('p')
    await fill('#fjs-inline', 'We open at ten.')
    await page.evaluate(`${ROOT}.querySelector('#fjs-inline').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))`)
    await read('Saved to hours.')
    expect(onDraft(HOME)).toContain('We open at ten.')
    await read('The preview has the change now.')
  }, 60_000)

  test('saves a form: a value and the text', async () => {
    await visit()
    await openFile('h1')
    await fill('#fjs-key-title', 'Hello')
    await fill('#fjs-body', 'We open at ten, every day.\n')
    await press('#fjs-save')
    await until('the save', async () => onDraft(HOME).includes('title: Hello') && onDraft(HOME).includes('ten, every day'))
  }, 60_000)

  test('moves an entry of a list, and copies an item of a collection', async () => {
    await visit()
    await openFile('h1')
    await press('#fjs-entries li [data-act="later"]')
    await until('the move', async () => onDraft(HOME).indexOf('Tuesday') < onDraft(HOME).indexOf('Monday'))
    await visit()
    await openFile('h3')
    await read('Item 1 of 2 in steps')
    await press('#fjs-item [data-act="copy"]')
    await until('the copy', async () => git(remote, 'ls-tree', '--name-only', 'draft/hours:content/collections/steps').split('\n').length === 3)
  }, 60_000)

  test('swaps a photo with its words', async () => {
    await visit()
    await openFile('h1')
    await see('#fjs-photo-logo')
    await page.evaluate(`
      const input = ${ROOT}.querySelector('#fjs-photo-logo')
      const held = new DataTransfer()
      held.items.add(new File(['<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h2v2z"/></svg>'], 'New Mark.svg', { type: 'image/svg+xml' }))
      input.files = held.files
      input.dispatchEvent(new Event('change', { bubbles: true }))`)
    await fill('#fjs-alt-logo', 'The new mark')
    await press('[data-key="logo"] [data-act="photo"]')
    await read('Saved content/media')
    await until('the photo', async () => onDraft(HOME).includes('/media/images/new-mark.svg?text=The+new+mark'))
    expect(onDraft('content/media/images/new-mark.svg')).toContain('M0 0h2v2z')
  }, 60_000)

  test('opens a component as code, and saves it whole', async () => {
    await visit()
    await openFile('h2')
    await see('#fjs-code-info')
    await fill('#fjs-body', '<h2>Book now</h2>\n')
    await press('#fjs-save')
    await until('the save', async () => onDraft(HERO) === '<h2>Book now</h2>')
  }, 60_000)

  test("shows the server's own sentence when it refuses", async () => {
    await visit()
    await openFile('h1')
    const { blob } = await asOwner('read', { draft: 'hours', path: HOME })
    await asOwner('save', { draft: 'hours', path: HOME, blob, values: { title: 'Somebody else' } })
    await fill('#fjs-key-title', 'Mine')
    await press('#fjs-save')
    await read(`${HOME} changed on this draft since you opened it`)
    expect(onDraft(HOME)).toContain('Somebody else')
  }, 60_000)

  test('asks for a change, shows its lines, and undoes it', async () => {
    await visit()
    await press('#fjs-ask-open')
    await fill('#fjs-ask', 'Open at eight')
    await press('#fjs-ask-send')
    await see('#fjs-ask-kept')
    await see(`.fjs-ask-file[data-path="${HOME}"] .add`)
    expect(onDraft(HOME)).toContain('We open at eight')
    await press('#fjs-ask-undo')
    await until('the undo', async () => onDraft(HOME).includes('We open at ten'))
  }, 60_000)

  test('forgets its key when the person may no longer edit the site', async () => {
    await visit()
    role = null
    await page.navigate(origin(preview), `!!(${ROOT}?.querySelector('#fjs-editor-launch'))`)
    await read(`No site '${site}' you may edit`)
    role = 'edit'
  }, 60_000)

  // Read off the bundle, so an editor frozen later that calls something new is not passed over.
  test('and every call it can make was made above', () => {
    // The client in the bundle has calls of its own, to an app's sign-in service.
    const ours  = (env.app.services.get('drafts').describe().customMethods as string[])
    const named = [...EDITOR.matchAll(/\.invoke\([`'"](\w+)[`'"]/g)].map((m) => m[1]).filter((m) => ours.includes(m))
    expect(named.length).toBeGreaterThan(4)
    expect([...new Set(named)].filter((m) => !heard.has(m))).toEqual([])
    expect([...heard].sort()).toEqual(['arrange', 'ask', 'asked', 'files', 'list', 'photo', 'read', 'redeem', 'save', 'undo'])
  })
})
