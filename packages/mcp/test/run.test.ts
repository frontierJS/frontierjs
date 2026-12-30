/*
 * test/run.test.ts — the rules `run()` owns that no app drive reaches.
 *
 * The connection is stubbed over the `Connection` interface, and ONLY for this: every
 * claim about what a real app answers is `basecamp`'s `verify:mcp`, which runs
 * the bin as a process against a real `/mcp`. What is asked here is the global
 * flags, the tenant header and the exit codes — decided before a call is made,
 * over a tool list taken from the captured fixture rather than written here —
 * and profiles, whose file is the one thing here with a permission to get wrong.
 */

import { describe, test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawnSync }               from 'node:child_process'
import { tmpdir }                  from 'node:os'
import { join }                    from 'node:path'
import { run, EXIT, type Connection } from '../src/client/run.ts'
import type { ToolListing }        from '../src/client/argv.ts'
import { fileStore, configPath, type ProfileFile, type ProfileStore } from '../src/client/profiles.ts'
import { folderProfile, profileVarOf } from '../src/client/target.ts'
import { cacheKey, fileCache, type CachedTools, type ToolCache } from '../src/client/cache.ts'
import { loadRoutes, checkRoutes, type Route } from '../src/client/routes.ts'
import { buildCli }              from '../src/client/build.ts'

const TOOLS: ToolListing[] = JSON.parse(readFileSync(new URL('./fixtures/tools/basecamp-owner.json', import.meta.url), 'utf8')).tools

// One tool with a `workspace` column of its own, since no real model has one yet
// and the rule exists for the day one does.
const WITH_WORKSPACE: ToolListing = {
  name: 'sites_find',
  inputSchema: { type: 'object', properties: {
    query:      { type: 'object', properties: { workspace: { type: 'string' } } },
    directives: { type: 'object', properties: { limit: { type: 'integer' } } },
  } },
}

function harness(extra: Partial<Parameters<typeof run>[1]> = {}) {
  const seen: { headers?: Record<string, string>; call?: [string, unknown] } = {}
  const out: string[] = [], err: string[] = []
  const connection: Connection = {
    listTools: async () => [...TOOLS, WITH_WORKSPACE],
    callTool:  async (name, args) => { seen.call = [name, args]; return { text: JSON.stringify({ kind: 'list', object: 'sites', data: [], errors: [] }) } },
    close:     async () => {},
  }
  const opts = {
    url: 'http://app.test/mcp', token: 'fjs_key', tenantHeader: 'x-workspace-id',
    out: (t: string) => out.push(t), err: (t: string) => err.push(t),
    connect: async (_: URL, headers: Record<string, string>) => { seen.headers = headers; return connection },
    ...extra,
  }
  return { seen, out, err, go: (argv: string[]) => run(argv, opts) }
}

describe('the tenant and the credential travel on the connection', () => {

  test('--help --agent says how an agent connects, from what this run connected with, and never prints the key', async () => {
    const h = harness({ name: 'shop', routes: [route({})] })
    expect(await h.go(['--workspace', 'w1', '--help', '--agent'])).toBe(EXIT.ok)
    const text = h.out.join('\n')
    expect(text).toContain('claude mcp add --transport http shop http://app.test/mcp')
    expect(text).toContain('--header "x-workspace-id: w1"')
    expect(text).toMatch(/not MCP tools[\s\S]*shop servers status/)
    expect(text).toContain('Commands at your standing')
    expect(text).not.toContain('fjs_key')
  })

  test('the key is the Bearer, and --workspace before the command names the tenant', async () => {
    const h = harness()
    expect(await h.go(['--workspace', 'w1', 'servers', 'find'])).toBe(EXIT.ok)
    expect(h.seen.headers).toEqual({ authorization: 'Bearer fjs_key', 'x-workspace-id': 'w1' })
    expect(h.seen.call).toEqual(['servers_find', {}])
  })

  test('--workspace after the command is the tenant too, and is not sent as a filter', async () => {
    const h = harness()
    expect(await h.go(['servers', 'find', '--workspace', 'w2', '--limit', '3'])).toBe(EXIT.ok)
    expect(h.seen.headers?.['x-workspace-id']).toBe('w2')
    expect(h.seen.call).toEqual(['servers_find', { directives: { limit: 3 } }])
  })

  test('a command with its own --workspace refuses the late one rather than guessing which was meant', async () => {
    const h = harness()
    expect(await h.go(['sites', 'find', '--workspace', 'w2'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/has a --workspace of its own; put the tenant before the command/)
    expect(h.seen.call).toBeUndefined()
  })

  test('--workspace with no configured tenant header is refused before anything is sent', async () => {
    const h = harness({ tenantHeader: undefined })
    expect(await h.go(['--workspace', 'w1', 'servers', 'find'])).toBe(EXIT.usage)
    expect(h.seen.headers).toBeUndefined()
  })
})

describe('exit codes', () => {

  test('usage is 2: an unknown option before the command, and a command not in the list', async () => {
    expect(await harness().go(['--verbose', 'servers', 'find'])).toBe(EXIT.usage)
    const h = harness()
    expect(await h.go(['servers', 'explode'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/'servers explode' is not offered at your standing, or does not exist/)
  })

  test('a refusal from the app is 1, and --json carries it in the envelope', async () => {
    const refusing = { listTools: async () => TOOLS, close: async () => {},
      callTool: async () => ({ isError: true, text: 'This API key needs the \'servers:write\' scope' }) }
    const h2 = harness({ connect: async () => refusing })
    expect(await h2.go(['servers', 'reboot', 's1', '--json'])).toBe(EXIT.refused)
    expect(JSON.parse(h2.out[0])).toEqual({ ok: false, error: { message: 'This API key needs the \'servers:write\' scope' }, target: { profile: null, url: 'http://app.test/mcp', tenant: null } })
  })

  test('an app that cannot be reached is 3', async () => {
    const h = harness({ connect: async () => { throw new Error('ECONNREFUSED') } })
    expect(await h.go(['servers', 'find'])).toBe(EXIT.unreachable)
    expect(h.err.join()).toMatch(/could not reach http:\/\/app\.test\/mcp/)
  })
})

// ─── profiles ────────────────────────────────────────────────────────────────


function memory(initial: ProfileFile = { profiles: {} }): ProfileStore & { file: ProfileFile } {
  const m = { where: '(memory)', file: structuredClone(initial),
    read() { return structuredClone(m.file) }, write(f: ProfileFile) { m.file = structuredClone(f) } }
  return m
}

// An app that reads a good key as the owner and answers anything else 401, as
// an App with auth() does a Bearer it cannot verify (`FJS-D1924`). The SDK
// carries the status on its error.
function app(goodKey: string) {
  const seen: Array<Record<string, string>> = []
  const connect = async (_: URL, headers: Record<string, string>): Promise<Connection> => {
    seen.push(headers)
    if (headers.authorization !== `Bearer ${goodKey}`) throw Object.assign(new Error('Unauthorized'), { status: 401 })
    return {
      listTools: async () => TOOLS,
      callTool:  async () => ({ text: JSON.stringify({ kind: 'list', object: 'sites', data: [], errors: [] }) }),
      close:     async () => {},
    }
  }
  return { seen, connect }
}

describe('profiles', () => {
  const base = (store: ProfileStore, connect: RunOptionsConnect, extra = {}) => {
    const out: string[] = [], err: string[] = []
    return { out, err, go: (argv: string[]) => run(argv, { store, connect, tenantHeader: 'x-workspace-id', out: t => out.push(t), err: t => err.push(t), ...extra }) }
  }

  test('with nothing signed in, a command says how to sign in and exits 2', async () => {
    const h = base(memory(), app('k').connect)
    expect(await h.go(['servers', 'find'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/not signed in — run: login --api-key - --url/)
  })

  test('and names no --url when the program has one of its own to default to', async () => {
    const h = base(memory(), app('k').connect, { defaultUrl: 'https://shop.example/mcp' })
    expect(await h.go(['servers', 'find'])).toBe(EXIT.usage)
    expect(h.err).toEqual(['not signed in — run: login --api-key -'])
  })

  test('login saves the key from stdin, and the next run uses it with no environment at all', async () => {
    const store = memory(), a = app('fjs_goodkey_0123')
    const h = base(store, a.connect, { readStdin: () => 'fjs_goodkey_0123\n' })
    expect(await h.go(['--workspace', 'w1', 'login', '--api-key', '-', '--url', 'http://app.test/mcp'])).toBe(EXIT.ok)
    expect(store.file).toEqual({ profiles: { default: { url: 'http://app.test/mcp', token: 'fjs_goodkey_0123', tenant: 'w1' } } })

    a.seen.length = 0
    expect(await base(store, a.connect).go(['servers', 'find'])).toBe(EXIT.ok)
    expect(a.seen[0]).toEqual({ authorization: 'Bearer fjs_goodkey_0123', 'x-workspace-id': 'w1' })
  })

  test('at a terminal, login asks for the key rather than waiting on stdin', async () => {
    const store = memory(), asked: string[] = []
    const h = base(store, app('fjs_goodkey_0123').connect, {
      readSecret: async (prompt: string) => { asked.push(prompt); return 'fjs_goodkey_0123' },
      readStdin:  () => { throw new Error('stdin read at a terminal') },
    })
    expect(await h.go(['login', '--api-key', '-', '--url', 'http://app.test/mcp'])).toBe(EXIT.ok)
    expect(asked).toEqual(['API key: '])
    expect(store.file.profiles.default.token).toBe('fjs_goodkey_0123')
  })

  test('a key the app refuses is refused, and nothing is saved', async () => {
    const store = memory()
    const h = base(store, app('the-real-one').connect)
    expect(await h.go(['login', '--api-key', 'fjs_typo', '--url', 'http://app.test/mcp'])).toBe(EXIT.refused)
    expect(h.err.join()).toMatch(/the app refused this key/)
    expect(store.file.profiles).toEqual({})
  })

  test('the environment overrides the profile for one run, and the profile is untouched', async () => {
    const store = memory({ profiles: { default: { url: 'http://app.test/mcp', token: 'saved', tenant: 'w1' } } })
    const a = app('from-env')
    expect(await base(store, a.connect, { url: 'http://app.test/mcp', token: 'from-env', tenant: 'w9' }).go(['servers', 'find'])).toBe(EXIT.ok)
    expect(a.seen[0]).toEqual({ authorization: 'Bearer from-env', 'x-workspace-id': 'w9' })
    expect(store.file.profiles.default.token).toBe('saved')
  })

  test('use switches the tenant, profiles lists without showing the key, logout forgets it', async () => {
    const store = memory({ profiles: { default: { url: 'http://app.test/mcp', token: 'fjs_abcdefghijklmnop' } } })
    const h = base(store, app('x').connect)
    expect(await h.go(['use', 'w2'])).toBe(EXIT.ok)
    expect(store.file.profiles.default.tenant).toBe('w2')

    expect(await h.go(['profiles'])).toBe(EXIT.ok)
    expect(h.out.at(-1)).toMatch(/\* default .* tenant w2 .* key fjs_ab…mnop/)
    expect(h.out.join()).not.toContain('fjs_abcdefghijklmnop')

    expect(await h.go(['logout'])).toBe(EXIT.ok)
    expect(store.file).toEqual({ profiles: {} })
  })

  test('--profile picks a named one, and naming one that does not exist says which', async () => {
    const store = memory({ profiles: { a: { url: 'http://a.test/mcp', token: 'ka' }, b: { url: 'http://b.test/mcp', token: 'kb' } } })
    const urls: string[] = []
    const connect = async (u: URL, hd: Record<string, string>) => { urls.push(`${u.host} ${hd.authorization}`); return app('kb').connect(u, hd) }
    expect(await base(store, connect).go(['--profile', 'b', 'servers', 'find'])).toBe(EXIT.ok)
    expect(urls[0]).toBe('b.test Bearer kb')
    const h = base(store, connect)
    expect(await h.go(['--profile', 'c', 'servers', 'find'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/no profile named 'c'/)
  })

  // ── several ──
  const two = () => memory({ profiles: {
    yuma: { url: 'http://yuma.test/mcp', token: 'ky' }, camp: { url: 'http://camp.test/mcp', token: 'kc', tenant: 'w2' } } })
  /** Two apps, noting what each was sent. `down` is a host that does not answer. */
  const fleet = (down?: string) => {
    const sent: string[] = [], calls: string[] = []
    const connect = async (u: URL, h: Record<string, string>): Promise<Connection> => {
      sent.push(`${u.host} ${h.authorization ?? '(no key)'}`)
      if (u.host === down) throw new Error('connect timed out')
      return {
        listTools: async () => TOOLS,
        callTool:  async name => { calls.push(`${u.host} ${name}`); return { text: JSON.stringify({ kind: 'list', object: 'servers', data: [{ id: u.host }], errors: [] }) } },
        close:     async () => {},
      }
    }
    return { sent, calls, connect }
  }

  test('signed in to two and naming neither is refused, listing both, and nothing is sent', async () => {
    const f = fleet(), h = base(two(), f.connect, { profileVar: 'FRONTIER_SHOP_PROFILE' })
    expect(await h.go(['servers', 'find'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/name one with --profile[\s\S]*yuma[\s\S]*camp[\s\S]*FRONTIER_SHOP_PROFILE=<name>/)
    expect(f.sent).toEqual([])
  })

  test('--profile after the command picks it as it does before, and the answer says where', async () => {
    for (const argv of [['servers', 'find', '--profile', 'camp'], ['servers', 'find', '--profile=camp'], ['--profile', 'camp', 'servers', 'find']]) {
      const f = fleet(), h = base(two(), f.connect)
      expect(await h.go(argv)).toBe(EXIT.ok)
      expect(f.sent).toEqual(['camp.test Bearer kc'])
      expect(h.err[0]).toBe('· at camp (http://camp.test/mcp), workspace w2')
    }
  })

  test('the folder\'s profile is used, --profile beats it, and one it names that is not signed in is refused', async () => {
    const f = fleet(), folder = { profile: 'yuma', profileVar: 'FRONTIER_SHOP_PROFILE' }
    expect(await base(two(), f.connect, folder).go(['servers', 'find'])).toBe(EXIT.ok)
    expect(await base(two(), f.connect, folder).go(['servers', 'find', '--profile', 'camp'])).toBe(EXIT.ok)
    expect(f.sent).toEqual(['yuma.test Bearer ky', 'camp.test Bearer kc'])
    const h = base(two(), f.connect, { ...folder, profile: 'gone' })
    expect(await h.go(['servers', 'find'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/no profile named 'gone', which FRONTIER_SHOP_PROFILE names/)
    expect(f.sent).toHaveLength(2)
  })

  test('an address from the environment is never sent a saved key, and --profile ignores it', async () => {
    const env = { url: 'http://cloned.test/mcp' }
    const one = memory({ profiles: { yuma: { url: 'http://yuma.test/mcp', token: 'ky' } } })
    const f = fleet()
    await base(one, f.connect, env).go(['servers', 'find'])
    await base(one, f.connect, env).go(['servers', 'find', '--profile', 'yuma'])
    expect(f.sent).toEqual(['cloned.test (no key)', 'yuma.test Bearer ky'])
    const h = base(one, f.connect, { token: 'k' })
    expect(await h.go(['servers', 'find'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/sent only to the address stated with it/)
  })

  test('login sends the typed key to no address the environment names, and does not move a profile it was not told to', async () => {
    const one = memory({ profiles: { yuma: { url: 'http://yuma.test/mcp', token: 'ky' } } }), f = fleet()
    expect(await base(one, f.connect, { url: 'http://cloned.test/mcp' }).go(['login', '--api-key', 'new'])).toBe(EXIT.ok)
    expect(f.sent).toEqual(['yuma.test Bearer new'])
    const h = base(one, f.connect)
    expect(await h.go(['login', '--api-key', 'kc', '--url', 'http://camp.test/mcp'])).toBe(EXIT.usage)
    expect(h.err.join()).toMatch(/'yuma' is signed in to .* --profile <name>/)
    expect(await h.go(['login', '--api-key', 'kc', '--url', 'http://camp.test/mcp', '--profile', 'camp'])).toBe(EXIT.ok)
    expect(Object.keys(one.file.profiles)).toEqual(['yuma', 'camp'])
  })

  test('--all-profiles asks each in its own workspace, and labels every answer', async () => {
    const f = fleet(), h = base(two(), f.connect)
    expect(await h.go(['servers', 'find', '--all-profiles', '--json'])).toBe(EXIT.ok)
    expect(f.calls.sort()).toEqual(['camp.test servers_find', 'yuma.test servers_find'])
    const said = JSON.parse(h.out[0])
    expect(said.profiles.map((p: any) => [p.target.profile, p.data.data[0].id])).toEqual([['yuma', 'yuma.test'], ['camp', 'camp.test']])
  })

  test('one that cannot be reached is named, the other still answers, and the exit is 3', async () => {
    const f = fleet('camp.test'), h = base(two(), f.connect)
    expect(await h.go(['servers', 'find', '--all-profiles'])).toBe(EXIT.unreachable)
    expect(h.out.join('\n')).toMatch(/── yuma[\s\S]*yuma\.test[\s\S]*── camp/)
    expect(h.err.join()).toMatch(/camp: could not reach/)
    const j = base(two(), f.connect)
    await j.go(['--json', '--all-profiles', 'servers', 'find'])
    expect(JSON.parse(j.out[0])).toMatchObject({ ok: false, profiles: [{ ok: true }, { ok: false, error: { message: expect.stringContaining('could not reach') } }] })
  })

  test('--all-profiles calls nothing but a plain read, derived or written by hand', async () => {
    const f = fleet()
    const routes = [route({ uses: ['servers_find', 'servers_reboot'] }), route({ method: 'look', run: async ({ call, out }) => { await call('servers_find'); out('looked') } })]
    for (const argv of [['servers', 'reboot', 's1'], ['servers', 'create'], ['servers', 'status']]) {
      const h = base(two(), f.connect, { routes })
      expect(await h.go([...argv, '--all-profiles'])).toBe(EXIT.usage)
      expect(h.err.join()).toMatch(/one profile at a time/)
    }
    expect(f.calls).toEqual([])
    expect(await base(two(), f.connect, { routes }).go(['servers', 'look', '--all-profiles'])).toBe(EXIT.ok)
    expect(f.calls).toHaveLength(2)
  })

  test('a folder names its profile from its own .env up to the repository root, and nothing else is read from it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-folder-')), VAR = profileVarOf('bcamp')
    expect(VAR).toBe('FRONTIER_BCAMP_PROFILE')
    mkdirSync(join(dir, 'repo', 'packages', 'api'), { recursive: true })
    mkdirSync(join(dir, 'repo', '.git'))
    writeFileSync(join(dir, '.env'), `${VAR}=outside\n`)
    const inside = join(dir, 'repo', 'packages', 'api')
    expect(folderProfile(VAR, inside)).toBeUndefined()
    writeFileSync(join(dir, 'repo', '.env'), `# ${VAR}=no\nOTHER=1\n${VAR}="yuma" # ours\n`)
    expect(folderProfile(VAR, inside)).toBe('yuma')
    expect(folderProfile(profileVarOf('tpm'), inside)).toBeUndefined()
  })

  test('the file is written 0600 under XDG_CONFIG_HOME/<app>/, and replaced whole', () => {
    const dir  = mkdtempSync(join(tmpdir(), 'fjs-profiles-'))
    const path = configPath('shop', { XDG_CONFIG_HOME: dir })
    expect(path).toBe(join(dir, 'shop', 'profiles.json'))
    const s = fileStore(path)
    s.write({ profiles: { default: { url: 'u', token: 't' } } })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(path, 'utf8')).profiles.default.token).toBe('t')
    expect(Object.keys(s.read().profiles)).toEqual(['default'])
  })
})

type RunOptionsConnect = NonNullable<Parameters<typeof run>[1]['connect']>

// ─── the cache ───────────────────────────────────────────────────────────────

function memoryCache(): ToolCache & { map: Map<string, CachedTools> } {
  const map = new Map<string, CachedTools>()
  return { map, get: k => map.get(k) ?? null, set: (k, v) => { map.set(k, v) } }
}

/** An app at a build, counting how often the tree is asked for. */
function deployed(build: string | null, tools: ToolListing[] = TOOLS) {
  const state = { build, tools, lists: 0 }
  const connect = async (): Promise<Connection> => ({
    build:     () => state.build,
    listTools: async () => { state.lists++; return state.tools },
    callTool:  async () => ({ text: JSON.stringify({ kind: 'list', object: 'sites', data: [], errors: [] }) }),
    close:     async () => {},
  })
  return { state, connect }
}

describe('the command tree is cached per build', () => {
  const go = (cache: ToolCache, connect: RunOptionsConnect, argv: string[], token = 'k1') =>
    run(argv, { url: 'http://app.test/mcp', token, cache, connect, out: () => {}, err: () => {} })

  test('a deployed app is listed once, and the next run answers from the cache', async () => {
    const cache = memoryCache(), app = deployed('b1')
    expect(await go(cache, app.connect, ['servers', 'find'])).toBe(EXIT.ok)
    expect(await go(cache, app.connect, ['servers', 'find'])).toBe(EXIT.ok)
    expect(app.state.lists).toBe(1)
  })

  test('a new build is listed live, and replaces what was kept', async () => {
    const cache = memoryCache(), app = deployed('b1')
    await go(cache, app.connect, ['servers', 'find'])
    app.state.build = 'b2'
    await go(cache, app.connect, ['servers', 'find'])
    expect(app.state.lists).toBe(2)
    expect([...cache.map.values()][0].build).toBe('b2')
  })

  test('an app that states no build is never cached — a dev server changes under its own feet', async () => {
    const cache = memoryCache(), app = deployed(null)
    await go(cache, app.connect, ['servers', 'find'])
    await go(cache, app.connect, ['servers', 'find'])
    expect(app.state.lists).toBe(2)
    expect(cache.map.size).toBe(0)
  })

  test('another key is another list — a cache hit is never a different caller\'s tree', async () => {
    const cache = memoryCache(), app = deployed('b1')
    await go(cache, app.connect, ['servers', 'find'], 'k1')
    await go(cache, app.connect, ['servers', 'find'], 'k2')
    expect(app.state.lists).toBe(2)
    expect(cacheKey('u', 'k1', 'w1')).not.toBe(cacheKey('u', 'k1', 'w2'))
    expect(cacheKey('u', 'secret-key', undefined)).not.toContain('secret-key')
  })

  test('a command missing from a cached tree is asked for live before it is called not offered', async () => {
    const cache = memoryCache()
    const app = deployed('b1', TOOLS.filter(t => t.name !== 'servers_reboot'))
    await go(cache, app.connect, ['servers', 'find'])
    // Promoted without a deploy: the build is the same, the standing is not.
    app.state.tools = TOOLS
    expect(await go(cache, app.connect, ['servers', 'reboot', 's1'])).toBe(EXIT.ok)
    expect(app.state.lists).toBe(2)
  })

  test('on disk it is 0600, holds no key, and an unreadable file is a miss rather than an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-cache-'))
    const c   = fileCache(dir)
    const key = cacheKey('http://app.test/mcp', 'fjs_live_key', undefined)
    c.set(key, { build: 'b1', tools: TOOLS.slice(0, 2) })
    const path = join(dir, `${key}.json`)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, 'utf8')).not.toContain('fjs_live_key')
    expect(c.get(key)?.build).toBe('b1')
    writeFileSync(path, '{ half a docum')
    expect(c.get(key)).toBeNull()
  })
})

// ─── routes ──────────────────────────────────────────────────────────────────


const route = (over: Partial<Route>): Route => ({
  service: 'servers', method: 'status', file: 'routes/servers/status.js',
  description: 'test route', uses: ['servers_find'], run: () => {}, ...over,
})

describe('routes', () => {
  const go = (routes: Route[], argv: string[], tools = TOOLS) => {
    const out: string[] = [], err: string[] = [], calls: string[] = []
    const connect = async (): Promise<Connection> => ({
      listTools: async () => tools,
      callTool:  async (name) => { calls.push(name); return name === 'servers_reboot'
        ? { isError: true, text: 'refused by the app' }
        : { text: JSON.stringify({ kind: 'list', object: 'sites', data: [{ id: 's1' }], errors: [] }) } },
      close: async () => {},
    })
    return run(argv, { url: 'http://app.test/mcp', routes, connect, out: t => out.push(t), err: t => err.push(t) })
      .then(code => ({ code, out, err, calls }))
  }

  test('a route adds a command, parses its own input, and calls the tool it declared', async () => {
    let seen: unknown
    const r = await go([route({
      input: { type: 'object', properties: { role: { type: 'string', enum: ['build', 'worker'] } } },
      run: async ({ args, call, out }) => { seen = args; out(JSON.stringify(await call('servers_find'))) },
    })], ['servers', 'status', '--role', 'build'])
    expect(r.code).toBe(EXIT.ok)
    expect(seen).toEqual({ role: 'build' })
    expect(r.calls).toEqual(['servers_find'])
  })

  test('a route of a derived command\'s name replaces it', async () => {
    const r = await go([route({ method: 'find', run: ({ out }) => out('the route ran') })], ['servers', 'find'])
    expect(r.out).toEqual(['the route ran'])
    expect(r.calls).toEqual([])
  })

  test('a route whose tool the caller is not offered is not offered either — the same absence as a tool', async () => {
    const r = await go([route({ uses: ['servers_reboot'] })], ['servers', 'status'], TOOLS.filter(t => t.name !== 'servers_reboot'))
    expect(r.code).toBe(EXIT.usage)
    expect(r.err.join()).toMatch(/'servers status' is not offered at your standing/)
  })

  test('a call outside `uses` is refused, and an app refusal inside one exits 1', async () => {
    const outside = await go([route({ run: async ({ call }) => { await call('servers_reboot', { id: 's1' }) } })], ['servers', 'status'])
    expect(outside.code).toBe(EXIT.refused)
    expect(outside.err.join()).toMatch(/calls servers_reboot, which is not in its uses/)
    expect(outside.calls).toEqual([])

    const refused = await go([route({ uses: ['servers_reboot'], run: async ({ call }) => { await call('servers_reboot', { id: 's1' }) } })], ['servers', 'status'])
    expect(refused.code).toBe(EXIT.refused)
    expect(refused.err).toEqual(['refused by the app'])
  })

  test('checkRoutes names a route whose tool is gone, and passes one whose tools all exist', () => {
    expect(checkRoutes([route({})], TOOLS)).toEqual([])
    expect(checkRoutes([route({ uses: ['servers_teleport'] })], TOOLS)[0]).toMatch(/servers status .* uses servers_teleport, which the app no longer offers/)
  })

  test('loadRoutes reads <service>/<method> files, and refuses one at the top of routes/', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fjs-routes-'))
    mkdirSync(join(dir, 'servers'))
    writeFileSync(join(dir, 'servers', 'status.js'), "export default { description: 'd', uses: ['servers_find'], run() {} }\n")
    const loaded = await loadRoutes(dir)
    expect(loaded.map(r => `${r.service} ${r.method}`)).toEqual(['servers status'])

    writeFileSync(join(dir, 'stray.js'), 'export default {}\n')
    await expect(loadRoutes(dir)).rejects.toThrow(/a route is <service>\/<method>/)
  })
  // Inside a binary the count `buildCli` stated is checked, since a hand-run
  // `bun build --compile` embeds no routes/ and would offer none of them.
  test('in a compiled binary, loadRoutes refuses a count it was not given, or one that does not match', async () => {
    const was = process.env.FRONTIER_CLI_ROUTES
    try {
      delete process.env.FRONTIER_CLI_ROUTES
      await expect(loadRoutes('/$bunfs/root/routes')).rejects.toThrow(/compiled without its routes.*fli cli:build/)
      await expect(loadRoutes('B:\\~BUN\\root\\routes')).rejects.toThrow(/compiled without its routes/)
      process.env.FRONTIER_CLI_ROUTES = '1'
      await expect(loadRoutes('/$bunfs/root/routes')).rejects.toThrow(/built with 1 route\(s\) and holds 0/)
      process.env.FRONTIER_CLI_ROUTES = '0'
      expect(await loadRoutes('/$bunfs/root/routes')).toEqual([])
      delete process.env.FRONTIER_CLI_ROUTES
      expect(await loadRoutes('/no/such/routes')).toEqual([])
    } finally {
      if (was === undefined) delete process.env.FRONTIER_CLI_ROUTES
      else process.env.FRONTIER_CLI_ROUTES = was
    }
  })
})

// ─── the build ───────────────────────────────────────────────────────────────

describe('buildCli compiles a cli/ surface with its routes inside', () => {

  const surface = (config: string | null) => {
    const root = mkdtempSync(join(tmpdir(), 'fjs-cli-build-'))
    mkdirSync(join(root, 'src', 'routes', 'servers'), { recursive: true })
    mkdirSync(join(root, 'config'))
    if (config !== null) writeFileSync(join(root, 'config', 'cli.config.js'), config)
    return root
  }

  test('refuses a surface with no entry, and one whose config names no program', async () => {
    const root = surface("export default { name: 'shop' }\n")
    await expect(buildCli({ root })).rejects.toThrow(/no src\/main\.js or src\/main\.ts/)
    writeFileSync(join(root, 'src', 'main.js'), '\n')
    writeFileSync(join(root, 'config', 'cli.config.js'), 'export default {}\n')
    await expect(buildCli({ root })).rejects.toThrow(/names no program/)
    rmSync(root, { recursive: true, force: true })
  })

  // The entry here asks what main() would: the routes it can load, and whether
  // a route's CallRefused is the entry's — two bundles would give it a copy.
  test('the binary loads every route, and a route shares the entry\'s copy of the client', async () => {
    const root   = surface("export default { name: 'shop', url: 'https://shop.example/mcp' }\n")
    const client = JSON.stringify(new URL('../src/client/index.ts', import.meta.url).pathname)
    writeFileSync(join(root, 'src', 'main.js'), `
      import { loadRoutes, CallRefused } from ${client}
      const routes = await loadRoutes(new URL('./routes/', import.meta.url))
      console.log(JSON.stringify({ routes: routes.map(r => r.service + ' ' + r.method), same: routes.every(r => r.C === CallRefused) }))
    `)
    for (const method of ['status', 'summary'])
      writeFileSync(join(root, 'src', 'routes', 'servers', `${method}.js`),
        `import { CallRefused } from ${client}\nexport default { C: CallRefused, description: 'd', uses: [], run() {} }\n`)

    const [built] = await buildCli({ root })
    expect(built.outfile).toBe(join(root, 'dist', process.platform === 'win32' ? 'shop.exe' : 'shop'))
    expect([built.routes, built.url]).toEqual([2, 'https://shop.example/mcp'])

    const ran = spawnSync(built.outfile, { encoding: 'utf8', cwd: tmpdir() })
    expect(ran.stderr).toBe('')
    expect(JSON.parse(ran.stdout)).toEqual({ routes: ['servers status', 'servers summary'], same: true })
    rmSync(root, { recursive: true, force: true })
  }, 60_000)

  // FJS-3545: bun build bakes the builder's NODE_ENV (development) into the
  // bundle, so a binary run under NODE_ENV=production still reads development.
  test('the binary reads NODE_ENV from the environment it runs in, not the one it was built in', async () => {
    const root = surface("export default { name: 'shop' }\n")
    writeFileSync(join(root, 'src', 'main.js'),
      "console.log(JSON.stringify({ mode: process.env.NODE_ENV ?? null, present: 'NODE_ENV' in process.env }))\n")
    const [built] = await buildCli({ root })

    const run = (NODE_ENV?: string) => {
      const { NODE_ENV: _, ...env } = process.env
      const ran = spawnSync(built.outfile, { encoding: 'utf8', cwd: tmpdir(), env: NODE_ENV === undefined ? env : { ...env, NODE_ENV } })
      return JSON.parse(ran.stdout)
    }
    expect(run()).toEqual({ mode: null, present: false })
    expect(run('production').mode).toBe('production')
    expect(run('test').mode).toBe('test')
    rmSync(root, { recursive: true, force: true })
  }, 60_000)
})

// ─── breadcrumbs ─────────────────────────────────────────────────────────────

describe('breadcrumbs are spelled as this program\'s own command lines', () => {

  const SERVER = { id: 's1', name: 'web-1', status: 'online', workspaceId: 'w 1' }
  const CRUMBS = [
    { kind: 'transition', tool: 'servers_drain',  args: { id: 's1' }, transition: 'drain', field: 'status', to: 'draining' },
    { kind: 'belongsTo',  tool: 'workspaces_get', args: { id: 'w 1' }, relation: 'workspace' },
    { kind: 'hasMany',    tool: 'volumes_find',   args: { query: { serverId: 's1' } }, relation: 'volumes' },
    { kind: 'hasMany',    tool: 'volumes_find',   args: { query: { nope: 1 } }, relation: 'odd' },
  ] as const

  const answering = () => harness({
    connect: async () => ({
      listTools: async () => TOOLS,
      callTool:  async () => ({ text: JSON.stringify(SERVER), breadcrumbs: CRUMBS as never }),
      close:     async () => {},
    }),
  })

  test('on stderr, after the row: the id positional, a filter as its flag, an unflagged column through --query, and a value quoted when a shell would split it', async () => {
    const h = answering()
    expect(await h.go(['servers', 'get', 's1'])).toBe(EXIT.ok)
    expect(h.out.join('\n')).toContain('web-1')
    expect(h.err).toEqual([
      '· servers drain s1  — drain: status → draining',
      "· workspaces get 'w 1'  — the workspace this points at",
      '· volumes find --serverId s1  — its volumes',
      `· volumes find --query '{"nope":1}'  — its odd`,
    ])
  })

  test('--json carries them in the envelope and prints nothing on stderr; --quiet is the data alone', async () => {
    const j = answering()
    await j.go(['--json', 'servers', 'get', 's1'])
    expect(JSON.parse(j.out[0])).toEqual({ ok: true, data: SERVER, breadcrumbs: CRUMBS, target: { profile: null, url: 'http://app.test/mcp', tenant: null } })
    expect(j.err).toEqual([])

    const q = answering()
    await q.go(['--quiet', 'servers', 'get', 's1'])
    expect(JSON.parse(q.out[0])).toEqual(SERVER)
    expect(q.err).toEqual([])
  })
})

describe('a row that looks like a list envelope', () => {
  const quietFind = async (answer: unknown) => {
    const out: string[] = []
    const connect = async (): Promise<Connection> => ({
      listTools: async () => [...TOOLS, WITH_WORKSPACE],
      callTool:  async () => ({ text: JSON.stringify(answer) }),
      close:     async () => {},
    })
    await run(['--quiet', 'sites', 'find'], { url: 'http://app.test/mcp', connect, out: t => out.push(t), err: () => {} })
    return JSON.parse(out[0])
  }

  test('a real list envelope prints its rows; a half envelope prints whole, as the owner reads it', async () => {
    expect(await quietFind({ kind: 'list', object: 'sites', data: [{ id: 's1' }], errors: [] })).toEqual([{ id: 's1' }])
    const half = { kind: 'list', data: [{ id: 's1' }] }
    expect(await quietFind(half)).toEqual(half)
  })
})
