// The app the panel drive talks to: the stack `test/service.test.ts` and
// `test/approvals.test.ts` stand up (Junction with `channels()`, mcp, a stub
// auth, a real Litestone client holding the Lackey tables beside a Note model,
// and the Anthropic sink), plus the page itself, bundled here and served from
// the app's own origin so the client needs no CORS and the socket is `/ws`.
//
//   bun test/browser/fixture-server.ts <workDir>
//
// Every port is the OS's (port 0). The drive owns `<workDir>` and removes it;
// this process only writes into it. On stdout it prints one line,
// `READY {"url":…,"sink":…}`, once both listeners answer.
//
// The page is built by Bun with two rules. A `.mesa` file is compiled by
// mesa's own compiler, read by relative path. A `@frontierjs/*` specifier is
// resolved to the workspace package's source through its `exports`, because
// `bun install` resolves a workspace dependency to a copy taken at install time
// and the drive would pass against a panel or a runtime that no longer exists.
// One resolution also means one Mesa runtime: sierra's `watchProxy` and the
// components' must be the same module.
//
// Test-only routes, none behind auth: `/__notes` (alice's notes, as the
// system) and `/__poke?thread=<id>` (an assistant row written with no event,
// so only a re-read draws it).

import { createClient } from '@frontierjs/litestone'
import { channels, createApp, createService } from '@frontierjs/junction'
import { createStubAuth } from '@frontierjs/junction/testing'
import { mcp } from '@frontierjs/mcp'
import { anthropicTarget } from '@frontierjs/conduit-anthropic'
import { startAnthropicSink } from '@frontierjs/conduit-anthropic/sink'
import { createConduit, createStaticResolver } from '../../../conduit/src/index.ts'
import { compileSource } from '../../../mesa/src/compiler.js'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { lackey } from '../../src/index.ts'

const work = process.argv[2]
if (!work || !existsSync(work)) { console.error('fixture-server: pass the work directory the drive made'); process.exit(2) }

const HERE      = import.meta.dir
const PACKAGES  = resolve(HERE, '../../..')
const PAGE_PATH = '/desk/notes'

// ─── the page bundle ─────────────────────────────────────────────────────────

/** `@frontierjs/<pkg>[/<sub>]` to the workspace file its `exports` name. */
function workspaceFile(spec: string): string | null {
  const [, name, sub = ''] = spec.match(/^@frontierjs\/([^/]+)(?:\/(.*))?$/) ?? []
  if (!name) return null
  const dir = [join(PACKAGES, name), join(PACKAGES, 'conduits', name)].find(d => existsSync(join(d, 'package.json')))
  if (!dir) return null
  const exp = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).exports ?? {}
  const key = sub ? `./${sub}` : '.'
  const pick = (t: any): string | null => typeof t === 'string' ? t : t ? (t.browser ?? t.import ?? t.default ?? null) : null
  if (exp[key]) return join(dir, pick(exp[key])!)
  for (const [pattern, target] of Object.entries(exp)) {
    const star = pattern.indexOf('*')
    if (star < 0) continue
    const head = pattern.slice(0, star), tail = pattern.slice(star + 1)
    if (key.startsWith(head) && key.endsWith(tail)) return join(dir, pick(target)!.replace('*', key.slice(head.length, key.length - tail.length)))
  }
  return null
}

const workspace = {
  name: 'workspace-source',
  setup(build: any) {
    build.onResolve({ filter: /^@frontierjs\// }, (args: any) => {
      const path = workspaceFile(args.path)
      return path ? { path } : undefined
    })
    build.onLoad({ filter: /\.mesa$/ }, async (args: any) => {
      const ctx: any = await compileSource(readFileSync(args.path, 'utf8'), { filename: args.path })
      if (ctx.analysis?.errors?.length) throw new Error(`${args.path}: ${ctx.analysis.errors.join('; ')}`)
      return { contents: ctx.result, loader: 'js', resolveDir: dirname(args.path) }
    })
  },
}

const built = await Bun.build({
  entrypoints: [join(HERE, 'page.js'), join(PACKAGES, 'css/src/index.css')],
  target: 'browser', format: 'esm', naming: '[name].[ext]',
  define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [workspace],
})
if (!built.success) { console.error(built.logs.join('\n')); process.exit(1) }
const assets: Record<string, string> = {}
for (const out of built.outputs) assets[out.path.endsWith('.css') ? '/page.css' : '/page.js'] = await out.text()
for (const [path, text] of Object.entries(assets)) writeFileSync(join(work, path.slice(1)), text)
const INDEX = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Notes desk</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/page.css"></head>
<body><main><h1>Notes desk</h1><p>The page the panel sits beside.</p></main><div id="app"></div>
<script type="module" src="/page.js"></script></body></html>`

// ─── the app ─────────────────────────────────────────────────────────────────

const FRAGMENT = readFileSync(join(HERE, '../../db/lackey.lite'), 'utf8')
const APP_MODELS = `
model User {
  id    String  @id @default(uuid())
  email String  @unique
  role  String?
  @@auth
  @@gate(4)
}
model Note {
  id      Int    @id @default(autoincrement())
  ownerId String
  body    String @length(1, 200)
  @@gate(4.4.4.8)
  @@allow(read, ownerId == auth().id)
  @@allow(create, auth() != null)
}
`
const sink = startAnthropicSink()
const db: any = await createClient({ schema: `database main { path "${join(work, 'main.db')}" }\n${APP_MODELS}${FRAGMENT}` })
// A stopped turn is a held sink response; the timeout outlives the drive's wait for it.
const conduit: any = createConduit({ credentials: createStaticResolver({ ANTHROPIC_API_KEY: sink.key }), timeout_ms: 30_000, retry_limit: 0, deadline_ms: 60_000 })
await conduit.register({ ...anthropicTarget({ address: sink.url }), resilience: { timeout_ms: 30_000 } })

const app: any = createApp({ db, auth: createStubAuth({ users: [{ id: 'alice', role: 'member' }, { id: 'bot-penny', kind: 'bot', role: 'member' }, { id: 'bot-rook', kind: 'bot', verifiedAt: null as never }] }), config: { port: 0 }, logLevel: 'silent' })
app.services.register(createService({ name: 'notes', model: 'Note', methods: ['find', 'get', 'create'] }))
app.configure(channels())
app.configure(mcp({ name: 'notes' }))
// Penny stands where alice does; Rook is unverified, so Note's gate of 4 refuses it.
app.configure(lackey({ db, name: 'Scout', bots: () => [
  { id: 'bot-penny', name: 'Penny', about: 'You keep the notes.' },
  { id: 'bot-rook',  name: 'Rook',  about: 'You answer the door.' },
] }))
app.own('conduit', conduit)

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const asset = (path: string, type: string) => () => new Response(assets[path], { headers: { 'content-type': type } })
app.get(PAGE_PATH, () => new Response(INDEX, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
app.get('/page.js', asset('/page.js', 'text/javascript; charset=utf-8'))
app.get('/page.css', asset('/page.css', 'text/css; charset=utf-8'))
// Sierra's session asks the auth plugin's `account.me` at boot; the stub auth has none.
app.get('/account/me', () => json({ id: 'alice', role: 'member', userType: 'user' }))
app.get('/__notes', async () => json(await db.asSystem().note.findMany({ where: { ownerId: 'alice' }, orderBy: { id: 'asc' } })))
app.get('/__poke', async (ctx: any) => {
  const threadId = Number(new URL((ctx.$raw as { $req: Request }).$req.url).searchParams.get('thread'))
  return json(await db.asSystem().lackeyMessage.create({ data: { threadId, userId: 'alice', role: 'assistant', content: 'Written while the socket was down.' } }))
})

await app.start()
await db.asSystem().note.create({ data: { ownerId: 'alice', body: 'Alice buys milk' } })

const stop = async () => {
  await app.stop?.().catch(() => {})
  sink.stop()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

console.log(`READY ${JSON.stringify({ url: `http://127.0.0.1:${app.http.port}`, page: PAGE_PATH, sink: sink.url })}`)
