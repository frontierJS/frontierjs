/*
 * test/new-scaffold.test.js
 *
 * Two ways `fli new` failed its own output, both found by the ELA stressor's
 * first command. `--widgets` handed `scaffoldWidgetSurface` a one-word name
 * under an empty prefix, which its tag guard refuses, so the scaffold stopped
 * half-written. And the first commit ran before the initial migration was
 * written, so a fresh repo opened with `db/migrations/` untracked.
 */

import { test, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'fs'
import { Database } from 'bun:sqlite'
import { join }   from 'path'
import { tmpdir } from 'os'

import { fenceBunGlobal } from '../core/bun-fence.js'
import { scaffoldWidgetSurface, widgetTag } from '../core/widget-surface.js'
import { isLegalTag } from '@frontierjs/sierra/widget'

const NEW_MD = readFileSync(join(import.meta.dir, '../commands/project/new.md'), 'utf8')
const roots = []
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })

// `--source local` runs `bun link`, which re-points the machine's global links at
// the tree under test. Run from a worktree that is later removed, that left no
// `fli` on the machine, so every `fli new` here links behind a fence (FJS-1364).
const { dir: fence, env: fenced } = fenceBunGlobal()
roots.push(fence)

test('the widget `fli new --widgets` names is a tag a browser will register', () => {
  const call = NEW_MD.match(/scaffoldWidgetSurface\(\{[^}]*name:\s*'([^']+)'/)
  expect(call).not.toBeNull()
  expect(isLegalTag(widgetTag(call[1], ''))).toBe(true)
})

test('scaffoldWidgetSurface with no name scaffolds rather than refusing', () => {
  const root = mkdtempSync(join(tmpdir(), 'fjs-new-widget-'))
  roots.push(root)
  const { written } = scaffoldWidgetSurface({ root })
  expect(written.length).toBeGreaterThan(0)
  expect(existsSync(join(root, 'widgets/src/embeds/HelloWidget.mesa'))).toBe(true)
})

// FJS-2534: the prefix is glued to the name, so 'mt' scaffolds <mtbasic-lead>,
// a legal tag no host page writes.
test('scaffoldWidgetSurface refuses a prefix that does not end in a dash', () => {
  const root = mkdtempSync(join(tmpdir(), 'fjs-new-widget-prefix-'))
  roots.push(root)
  expect(() => scaffoldWidgetSurface({ root, name: 'BasicLead', prefix: 'mt' })).toThrow(/mt-/)
  expect(existsSync(join(root, 'widgets'))).toBe(false)
  expect(() => scaffoldWidgetSurface({ root, name: 'BasicLead', prefix: 'mt-' })).not.toThrow()
})

// FJS-1874: a one-word name under no prefix is <lead>, which no browser will
// register, and writing the surface first would leave a dead widget behind.
test('scaffoldWidgetSurface refuses a tag with no dash and writes nothing', () => {
  const root = mkdtempSync(join(tmpdir(), 'fjs-new-widget-nodash-'))
  roots.push(root)
  expect(() => scaffoldWidgetSurface({ root, name: 'Lead' })).toThrow(/must contain a dash/)
  expect(existsSync(join(root, 'widgets'))).toBe(false)
  expect(() => scaffoldWidgetSurface({ root, name: 'Lead', prefix: 'mt-' })).not.toThrow()
  expect(() => scaffoldWidgetSurface({ root, name: 'BasicLead' })).not.toThrow()
})

// FJS-1990: importing a .mesa mounts nothing, so a dev.js that only imported
// the starter widget showed an empty tag and no error.
test('the dev harness entry loads the module that embeds every widget', () => {
  const root = mkdtempSync(join(tmpdir(), 'fjs-new-widget-dev-'))
  roots.push(root)
  scaffoldWidgetSurface({ root })
  const dev = readFileSync(join(root, 'widgets/src/dev.js'), 'utf8')
  expect(dev).toContain("import 'virtual:sierra-widgets'")
})

test('the first commit comes after the initial migration is written', () => {
  const migration = NEW_MD.indexOf("migrate create initial")
  const commit    = NEW_MD.indexOf("git commit -m")
  expect(migration).toBeGreaterThan(-1)
  expect(commit).toBeGreaterThan(migration)
})

// The ids are this repo's own registers. In somebody's new app they name nothing,
// and two newcomers in two reported them.
test('a new app cites no framework issue, ruling or invariant', () => {
  const root = scaffold('clean', '--full', '--widgets', '--site')
  // Not readdirSync recursive: bun follows the linked packages in node_modules
  // round and round, and the listing took the whole machine's memory.
  spawnSync('git', ['init', '-q'], { cwd: root })
  const files = spawnSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' })
  expect(files.status).toBe(0)
  const names = files.stdout.split('\n').filter(Boolean)
  const texts = names.filter(f => /\.(js|ts|mesa|lite|md|sql|json|css|html|ya?ml)$|Dockerfile$/.test(f) && existsSync(join(root, f)))
  expect(texts.length).toBeGreaterThan(40)
  const cites = texts.filter(f => /FJS-D?\d|\binvariant \d/i.test(readFileSync(join(root, f), 'utf8')))
  expect(cites).toEqual([])
}, 60_000)

// A new machine has no git identity, and `fli new` printed git's whole error
// with nothing to do about it.
test('fli new with no git identity says how to make the first commit, and with one makes it', () => {
  const run = (who) => {
    const dir  = mkdtempSync(join(tmpdir(), 'fjs-new-git-'))
    const conf = join(dir, 'gitconfig')
    roots.push(dir)
    writeFileSync(conf, `[user]\n\tuseConfigOnly = true\n${who}`)
    const env = { ...fenced, GIT_CONFIG_GLOBAL: conf, GIT_CONFIG_NOSYSTEM: '1' }
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete env[key]
    const r = spawnSync(process.execPath, [join(import.meta.dir, '../bin/fli.js'), 'new', 'probe',
      '--template', 'web-only', '--yes', '--no-install', '--source', 'local'], { cwd: dir, encoding: 'utf8', env })
    expect(r.status).toBe(0)
    const log = spawnSync('git', ['log', '--format=%s'], { cwd: join(dir, 'probe'), encoding: 'utf8', env })
    return { out: r.stdout + r.stderr, commits: log.status === 0 ? log.stdout.trim() : '' }
  }
  const without = run('')
  expect(without.commits).toBe('')
  expect(without.out).toContain('git config --global user.email')
  expect(without.out).not.toContain('Please tell me who you are')
  const named = run('\tname = Probe\n\temail = probe@example.com\n')
  expect(named.commits).toBe('init')
  expect(named.out).not.toContain('git config --global')
})

// FJS-1480 — the scaffold declares `retention 90d` on the audit database, and
// litestone sweeps once inside createClient. A server that stays up needs the
// queue to run it again, so a caravan app is given the job that does.
import { spawnSync } from 'child_process'

const scaffold = (name, ...flags) => {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-new-retention-'))
  roots.push(dir)
  const r = spawnSync(process.execPath, [join(import.meta.dir, '../bin/fli.js'), 'new', name, ...flags,
    '--yes', '--no-install', '--no-git', '--source', 'local'], { cwd: dir, encoding: 'utf8', env: fenced })
  expect(r.status).toBe(0)
  return join(dir, name)
}

test('a caravan app is scaffolded with the job that runs its declared retention', () => {
  const app = scaffold('with-queue', '--full')
  const job = join(app, 'api/src/jobs/retention.job.ts')
  expect(existsSync(job)).toBe(true)
  expect(readFileSync(job, 'utf8')).toContain('retentionJob({')
  expect(readFileSync(join(app, 'api/src/core/db.ts'), 'utf8')).toMatch(/export const sys\s*=\s*db\.asSystem\(\)/)
  expect(readFileSync(join(app, 'api/src/app.ts'), 'utf8')).toContain('caravan(')
  // jobs/ loads from beside createApp({ root }) (FJS-D1080), so the config names no folder.
  expect(readFileSync(join(app, 'api/src/app.ts'), 'utf8')).toContain('root: import.meta.url')
  expect(readFileSync(join(app, 'api/config/junction.config.js'), 'utf8')).not.toContain('jobsDir')
}, 60_000)

test('an app with no queue gets no job it could not run', () => {
  const app = scaffold('no-queue', '--minimal')
  expect(existsSync(join(app, 'api/src/jobs'))).toBe(false)
  expect(readFileSync(join(app, 'api/src/core/db.ts'), 'utf8')).not.toContain('asSystem')
}, 60_000)

// FJS-2644 — a deploy mounts only the directory DATABASE_URL points at, so a
// queue written as a literal beside the code stays inside the container and
// every release starts with an empty one. FJS-4522 — one shared jobs.db let a
// dev server on app.db claim a job a drive on verify.db had queued, so the
// queue is named for its database and a throwaway database gets its own.
test('the scaffolded queue sits beside DATABASE_URL, named for it', () => {
  const app = scaffold('queue-volume', '--full')
  const config = join(app, 'api/config/junction.config.js')
  const probe = (url) => {
    const r = spawnSync(process.execPath, ['-e', `const c = (await import(${JSON.stringify(config)})).default; console.log(c.caravan.db)`],
      { cwd: tmpdir(), encoding: 'utf8', env: { ...process.env, DATABASE_URL: url } })
    expect(r.stderr).toBe('')
    return r.stdout.trim()
  }
  expect(probe('/data/app.db')).toBe('/data/app-jobs.db')
  expect(probe('./db/app.db')).toBe(join(app, 'db/app-jobs.db'))
  expect(probe('./db/verify.db')).toBe(join(app, 'db/verify-jobs.db'))
  expect(probe('')).toBe(join(app, 'db/app-jobs.db'))
  expect(probe(':memory:')).toBe(':memory:')
}, 60_000)

// FJS-1792 — --full installed caravan and notifications and wired neither past
// caravan(), so a schema declaring @@commitment was refused at start and
// the first app.notify() was hand-written plumbing.
test('--full wires the commitments plugin, the system principal and the notifications plugin', () => {
  const app = scaffold('wired', '--full')
  const appTs = readFileSync(join(app, 'api/src/app.ts'), 'utf8')
  expect(appTs).toContain("import { commitments } from '@frontierjs/junction/commitments'")
  expect(appTs).toMatch(/^\s*system: SYSTEM,$/m)
  expect(appTs).toMatch(/^\s*app\.configure\(notifications\(\{ db \}\)\)$/m)
  // After caravan, which commitments() requires.
  expect(appTs.indexOf('app.configure(caravan())')).toBeLessThan(appTs.indexOf('app.configure(commitments())'))
  expect(readFileSync(join(app, 'api/src/core/gate.ts'), 'utf8')).toMatch(/export const SYSTEM\s*=/)
  expect(existsSync(join(app, 'api/src/notifications'))).toBe(true)
}, 60_000)

// FJS-1843 — the same wiring has to follow the packages named, whatever flag named them.
test('--with caravan,notifications wires both plugins into app.ts', () => {
  const app = scaffold('with-both', '--with', 'caravan,notifications')
  const appTs = readFileSync(join(app, 'api/src/app.ts'), 'utf8')
  expect(appTs).toMatch(/^\s*app\.configure\(caravan\(\)\)$/m)
  expect(appTs).toMatch(/^\s*app\.configure\(notifications\(\{ db \}\)\)$/m)
  expect(existsSync(join(app, 'api/src/notifications'))).toBe(true)
}, 60_000)

test('an app with neither package wires neither plugin', () => {
  const app = scaffold('unwired', '--minimal')
  const appTs = readFileSync(join(app, 'api/src/app.ts'), 'utf8')
  expect(appTs).not.toContain('commitments')
  expect(appTs).not.toContain('notifications(')
  expect(appTs).not.toContain('SYSTEM')
  expect(readFileSync(join(app, 'api/src/core/gate.ts'), 'utf8')).not.toContain('SYSTEM')
  expect(existsSync(join(app, 'api/src/notifications'))).toBe(false)
}, 60_000)

// --with storage is wiring, not a package: FileStorage ships inside litestone.
// The path is anchored to the file, because a site/ build runs from its own surface.
test('--with storage wires FileStorage into db.ts, STORAGE_PATH into env.ts and storage/ into .gitignore', () => {
  const app = scaffold('with-storage', '--with', 'storage')
  const db  = readFileSync(join(app, 'api/src/core/db.ts'), 'utf8')
  expect(db).toContain("import { FileStorage }  from '@frontierjs/litestone/storage'")
  expect(db).toMatch(/^export const storage = \{$/m)
  expect(db).toContain("new URL('../../../storage', import.meta.url)")
  expect(db).toMatch(/plugins:\s+\[gate, FileStorage\(storage\)\],/)
  expect(readFileSync(join(app, 'api/src/core/env.ts'), 'utf8')).toMatch(/STORAGE_PATH: \{ type: 'string', default: '' \}/)
  expect(readFileSync(join(app, '.env.example'), 'utf8')).toContain('# STORAGE_PATH=')
  expect(readFileSync(join(app, '.gitignore'), 'utf8').split('\n')).toContain('storage/')
  // Not a package: the manifest and the README's package list gain nothing.
  expect(readFileSync(join(app, 'package.json'), 'utf8')).not.toContain('frontierjs/storage')
}, 60_000)

test('an app without --with storage has no FileStorage, no STORAGE_PATH and no storage/ ignore', () => {
  const app = scaffold('no-storage', '--minimal')
  const db  = readFileSync(join(app, 'api/src/core/db.ts'), 'utf8')
  expect(db).not.toContain('FileStorage')
  expect(db).toMatch(/plugins:\s+\[gate\],/)
  expect(readFileSync(join(app, 'api/src/core/env.ts'), 'utf8')).not.toContain('STORAGE_PATH')
  expect(readFileSync(join(app, '.gitignore'), 'utf8').split('\n')).not.toContain('storage/')
}, 60_000)

// FJS-1618 — an app whose only surface is web/ was a full-stack scaffold taken
// apart by hand: nine files rewritten and four deleted. The template writes it
// the way it is.
test('--template web-only writes web/ and nothing that needs an API or a database', () => {
  const app = scaffold('web-only', '--template', 'web-only')
  for (const gone of ['api', 'db', 'cli', 'deploy', '.env', '.env.example', 'frontier.config.js'])
    expect(existsSync(join(app, gone))).toBe(false)
  expect(existsSync(join(app, 'web/src/routes/index.mesa'))).toBe(true)

  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
  const deps = { ...manifest.dependencies, ...manifest.devDependencies }
  expect(deps['@frontierjs/litestone']).toBeUndefined()
  expect(deps['@frontierjs/junction']).toBeUndefined()
  expect(manifest.imports['#db/*']).toBeUndefined()
  for (const s of ['api', 'start', 'db:migrate', 'db:backup', 'db:types'])
    expect(manifest.scripts[s]).toBeUndefined()
  expect(manifest.scripts.dev).toBe(manifest.scripts.web)

  expect(readFileSync(join(app, 'tsconfig.json'), 'utf8')).not.toContain('api/')
  expect(readFileSync(join(app, 'web/config/sierra.config.js'), 'utf8')).not.toContain('junction')
  const vite = readFileSync(join(app, 'web/config/vite.config.js'), 'utf8')
  expect(vite).not.toContain('/api')
  expect(vite).toContain('strictPort: true')
  expect(readFileSync(join(app, 'web/src/routes/_module.mesa'), 'utf8')).not.toContain('sierra/resource')
  expect(readFileSync(join(app, 'web/src/routes/index.mesa'), 'utf8')).not.toContain('/api/health')
  expect(readFileSync(join(app, 'web/src/main.js'), 'utf8')).not.toContain('db/schema.lite')
  expect(readFileSync(join(app, 'AGENTS.md'), 'utf8')).not.toContain('schema.lite`: **Data')
  expect(readFileSync(join(app, 'README.md'), 'utf8')).not.toMatch(/api\/|schema\.lite/)
}, 60_000)

// FJS-4161 — a template with no API of its own has no db/ either: the schema is
// what an API and its clients derive from, and these talk to somebody else's.
for (const template of ['site-only', 'widgets-only', 'extension-only']) {
  test(`--template ${template} writes nothing that needs a database`, () => {
    const app = scaffold(template, '--template', template)
    for (const gone of ['api', 'db', '.env'])
      expect(existsSync(join(app, gone))).toBe(false)
    const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
    const deps = { ...manifest.dependencies, ...manifest.devDependencies }
    expect(deps['@frontierjs/litestone']).toBeUndefined()
    expect(manifest.imports['#db/*']).toBeUndefined()
    for (const s of ['db:migrate', 'db:backup', 'db:types'])
      expect(manifest.scripts[s]).toBeUndefined()
    for (const f of ['README.md', 'AGENTS.md']) {
      const text = readFileSync(join(app, f), 'utf8')
      expect(text).not.toContain('schema.lite')
      expect(text).not.toMatch(/db:(migrate|types|push)/)
    }
  }, 60_000)
}

// FJS-1490 — a sub-command `fli new` composes opens a client before the initial
// migration is written, so auto-DDL builds app.db and records no history; the
// first `fli db:migrate` then refuses a database its own migration file builds.
test('the database the scaffold leaves already has its initial migration recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-new-history-'))
  roots.push(dir)
  const r = spawnSync(process.execPath, [join(import.meta.dir, '../bin/fli.js'), 'new', 'history', '--full',
    '--yes', '--no-git', '--no-ci', '--no-deploy', '--source', 'local'], { cwd: dir, encoding: 'utf8', env: fenced })
  expect(r.status).toBe(0)
  const app = join(dir, 'history')
  const files = readdirSync(join(app, 'db/migrations/main'))
  expect(files.length).toBe(1)
  const dbFile = join(app, 'db/app.db')
  if (!existsSync(dbFile)) return // no database built, so no history owed
  const db = new Database(dbFile, { readonly: true })
  const recorded = db.query('select * from _litestone_migrations').all()
  db.close()
  expect(JSON.stringify(recorded)).toContain(files[0])
}, 120_000)

// FJS-1845 — db/schema.d.ts does not exist until `db:types` has run, and until
// then every table a job or a test reads off the client is `unknown`. The
// script was in package.json and in no README.
test('a database app\'s README names the script that writes db/schema.d.ts', () => {
  const app = scaffold('readme-types', '--full')
  expect(readFileSync(join(app, 'README.md'), 'utf8')).toContain('bun run db:types')
}, 60_000)

// FJS-2945 — only auth:install generated the key, so a --no-auth app came out
// with ENCRYPTION_KEY= blank beside an env.ts that requires it, and the
// `bun run dev` its README and next steps name crashed the API at load.
test('a --no-auth scaffold writes .env with a key the API can open, and the example without one', () => {
  const app = scaffold('no-auth-key', '--no-auth')
  expect(readFileSync(join(app, '.env'), 'utf8')).toMatch(/^ENCRYPTION_KEY=[0-9a-f]{64}$/m)
  expect(readFileSync(join(app, '.env.example'), 'utf8')).toMatch(/^ENCRYPTION_KEY=$/m)
  expect(readFileSync(join(app, 'README.md'), 'utf8')).not.toContain('if it is\nblank')
}, 60_000)

// FJS-2972 — a scaffold shipped `server: 'your-server.com'` and a commented
// attachments block, so a config was mostly text to delete and a deploy
// placeholder was one typo from being somebody's box. A config carries live keys.
test('a scaffold writes no deploy config until it is told where, and no config carries a placeholder', () => {
  const app = scaffold('no-placeholder', '--full')
  expect(existsSync(join(app, 'frontier.config.js'))).toBe(false)
  expect(existsSync(join(app, 'deploy/Dockerfile'))).toBe(true)
  expect(readFileSync(join(app, 'api/config/junction.config.js'), 'utf8')).not.toContain('attachments')
}, 60_000)

test('--server and --domain write a deploy block of live keys only', () => {
  const app = scaffold('with-server', '--full', '--server', 'myvps', '--domain', 'shop.example.org')
  const config = readFileSync(join(app, 'frontier.config.js'), 'utf8')
  expect(config).toContain("server: 'myvps'")
  expect(config).toContain("domain: 'shop.example.org'")
  expect(config).not.toContain('your-')
  expect(config).not.toMatch(/^\s*\/\/\s*\w+:/m)
}, 60_000)

// FJS-2971 — apiPrefix was written in junction.config.js, app.ts, sierra.config.js
// and the vite proxy key, and the comment beside one pointed at a file that does
// not exist. junction.config.js owns it; the web half reads it from there.
test('a full-stack scaffold states apiPrefix once and the web half reads it', () => {
  const app = scaffold('prefix-once', '--full')
  const read = (rel) => readFileSync(join(app, rel), 'utf8')
  expect(read('api/config/junction.config.js')).toMatch(/apiPrefix:\s*'\/api'/)
  expect(read('api/src/app.ts')).not.toMatch(/apiPrefix:/)
  const sierra = read('web/config/sierra.config.js')
  expect(sierra).not.toMatch(/apiPrefix:\s*'\//)
  expect(sierra).not.toContain('default.ts')
  expect(read('web/config/vite.config.js')).not.toMatch(/'\/api'\s*:/)
  const r = spawnSync(process.execPath, ['-e', `console.log((await import(${JSON.stringify(join(app, 'web/config/sierra.config.js'))})).default.junction.apiPrefix)`],
    { cwd: tmpdir(), encoding: 'utf8' })
  expect(r.stderr).toBe('')
  expect(r.stdout.trim()).toBe('/api')
}, 60_000)

// FJS-4716 — the site's client named '/api' whatever the API's config said, and
// only a scaffold with web/ states a prefix, so `--no-web --site` called routes
// that were not there. Both files are loaded, so the pair is compared as run.
test.each([
  ['site-no-web', ['--no-web', '--site', '--no-auth'], ''],
  ['site-full',   ['--full', '--site'],                '/api'],
])('%s: the site client and the API agree on apiPrefix', async (name, flags, prefix) => {
  const app = scaffold(name, ...flags)
  const config = (await import(join(app, 'api/config/junction.config.js'))).default
  const { clientOptions } = await import(join(app, 'site/src/api.js'))
  expect(config.app.apiPrefix ?? '').toBe(prefix)
  expect(clientOptions.apiPrefix).toBe(prefix)
}, 60_000)

// FJS-2999 — a --no-auth schema holds one model, AuditTrail, on the audit
// database. `migrate create` wrote its file but built no table, `baseline`
// refused (the database lacks it), and with a migration file present the client
// does not build tables at start, so the first boot warned about a schema the
// scaffold had just made.
test('a --no-auth scaffold leaves a database that holds its schema', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fjs-new-audit-db-'))
  roots.push(dir)
  const r = spawnSync(process.execPath, [join(import.meta.dir, '../bin/fli.js'), 'new', 'audited',
    '--yes', '--no-git', '--no-auth', '--source', 'local'], { cwd: dir, encoding: 'utf8', env: fenced })
  expect(r.status).toBe(0)
  const audit = new Database(join(dir, 'audited/db/audit.db'), { readonly: true })
  const tables = audit.query("select name from sqlite_master where type = 'table'").all().map(t => t.name)
  audit.close()
  expect(tables).toContain('audit_trail')
}, 180_000)

// FJS-D454 — the API holds a system client and sees `@guarded` columns; the
// browser never does. One shared types file would tell browser code a column
// exists that every response strips. Each augments junction: the system file
// types app.db and $.db (FJS-D877, FJS-4507), the browser file client.service().
test('db:types writes one types file per audience, each augmenting junction', () => {
  const app = scaffold('typed')
  const { scripts } = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
  const [api, web, ...rest] = scripts['db:types'].split(' && ')

  expect(rest).toEqual([])
  expect(api).toContain('--audience system')
  expect(api).toContain('--out db/schema.d.ts')
  expect(api).toContain('--augment junction')
  expect(web).toContain('--audience client')
  expect(web).toContain('--augment junction')
  expect(web).toContain('--out web/src/lib/db.d.ts')
}, 60_000)

// FJS-D1320 — code the schema points at is imported as #db/<file>; without the
// alias each surface climbs ../../db/ and depends on where it sits.
test('a scaffolded surface reaches db/ through #db/*', () => {
  const app = scaffold('aliased')
  writeFileSync(join(app, 'db/probe.js'), "export const probe = 'from db'\n")
  writeFileSync(join(app, 'api/src/probe.js'), "import { probe } from '#db/probe.js'\nconsole.log(probe)\n")
  const r = spawnSync(process.execPath, [join(app, 'api/src/probe.js')], { cwd: app, encoding: 'utf8' })
  expect(r.stderr).toBe('')
  expect(r.stdout.trim()).toBe('from db')
}, 60_000)

// FJS-4162 — shared/ is pure code two surfaces run, imported as #shared/<file>.
// A surface is often added after `fli new` (five-to-nine began site-only and
// grew cli/), so the entry is written for every app, db/ or not.
for (const [name, ...flags] of [['sharing'], ['sharing-site', '--template', 'site-only']]) {
  test(`a scaffolded surface reaches shared/ through #shared/* (${flags[1] ?? 'default'})`, () => {
    const app = scaffold(name, ...flags)
    mkdirSync(join(app, 'shared'), { recursive: true })
    writeFileSync(join(app, 'shared/probe.js'), "export const probe = 'from shared'\n")
    mkdirSync(join(app, 'cli/src'), { recursive: true })
    writeFileSync(join(app, 'cli/src/probe.js'), "import { probe } from '#shared/probe.js'\nconsole.log(probe)\n")
    const r = spawnSync(process.execPath, [join(app, 'cli/src/probe.js')], { cwd: app, encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.stdout.trim()).toBe('from shared')
  }, 60_000)
}

// FJS-2439 — auth.ts imports db.ts, which opens db/app.db at import, so what
// 'admin' means has to live in gate.ts for a test to reach it without the
// database.
test('what admin means is exported from gate.ts, which opens no database', () => {
  const app    = scaffold('standing', '--full')
  const gate   = readFileSync(join(app, 'api/src/core/gate.ts'), 'utf8')
  const auth   = readFileSync(join(app, 'api/src/core/auth.ts'), 'utf8')
  const access = readFileSync(join(app, 'api/test/access.test.ts'), 'utf8')
  expect(gate).toMatch(/export function standing\(/)
  expect(gate).not.toMatch(/from '\.\/db\.ts'/)
  expect(auth).toMatch(/sessionFields:\s*standing,/)
  expect(auth).not.toContain("role === 'admin'")
  expect(access).toContain('standing(')
}, 60_000)

// FJS-1892 — each app worked out createApp({ principal }) and a controlFor
// override by hand. Both now start as a stub the entry already imports.
test('a full-stack scaffold wires a claim resolver stub and a controls stub', () => {
  const app  = scaffold('stubs', '--full')
  const read = (rel) => readFileSync(join(app, rel), 'utf8')
  expect(read('api/src/core/principal.ts')).toMatch(/export const principal: PrincipalResolver\[\] = \[\]/)
  expect(read('api/src/app.ts')).toContain("from './core/principal.ts'")
  expect(read('api/src/app.ts')).toMatch(/^\s*principal,$/m)
  expect(read('web/src/lib/controls.js')).toContain('registerControl')
  expect(read('web/src/main.js')).toContain("import './lib/controls.js'")
}, 60_000)

test('a web-only scaffold writes neither stub, which need a schema and an API', () => {
  const app = scaffold('no-stubs', '--template', 'web-only')
  expect(existsSync(join(app, 'web/src/lib/controls.js'))).toBe(false)
  expect(readFileSync(join(app, 'web/src/main.js'), 'utf8')).not.toContain('controls.js')
}, 60_000)

// The drive is written only where both servers it starts exist, and it asks
// portFor() and declares holds or the app's own fli check fails on it.
// Whether it passes in Chrome is proved by scaffolding and running it.
test('a full-stack scaffold writes a browser drive, a verify script and @frontierjs/testing', () => {
  const app      = scaffold('drive', '--full')
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
  expect(manifest.scripts.verify).toBe('bun web/test/verify.js')
  expect(manifest.scripts.check).not.toContain('verify')
  expect(manifest.devDependencies['@frontierjs/testing']).toBeTruthy()

  const drive = readFileSync(join(app, 'web/test/verify.js'), 'utf8')
  expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(drive)).not.toThrow()
  expect(drive).toContain("from '@frontierjs/testing/drive'")
  expect(drive).toContain("export const holds = ['ports']")
  expect(drive).toMatch(/portFor\(import\.meta\.url, 'be'\)/)
  expect(drive).not.toMatch(/localhost:[78]\d{3}/)
  expect(drive).toContain("'/login/'")

  const agents = readFileSync(join(app, 'AGENTS.md'), 'utf8')
  expect(agents).toContain('## Testing')
  expect(agents).toContain('`bun run verify`')
  expect(readFileSync(join(app, 'README.md'), 'utf8')).toContain('bun run verify')
}, 60_000)

test('an app missing the API or the web surface gets no browser drive', () => {
  for (const [name, ...args] of [['drive-web-only', '--template', 'web-only'], ['drive-api-only', '--template', 'api-only']]) {
    const app      = scaffold(name, ...args)
    const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8'))
    expect(manifest.scripts.verify).toBeUndefined()
    expect(existsSync(join(app, 'web/test/verify.js'))).toBe(false)
    expect(readFileSync(join(app, 'AGENTS.md'), 'utf8')).not.toContain('`bun run verify`')
  }
}, 120_000)

// FJS-1287 — `fli dev` claims a slot per app root, so a README that says the
// api is on 8100 and the web app on 8000 sends a second app's owner to a port
// the first app holds, and `bun run dev` (which does not claim) dies on it.
test('a scaffold README starts the app with fli dev and names no fixed port', () => {
  const app = scaffold('readme-ports', '--full')
  const readme = readFileSync(join(app, 'README.md'), 'utf8')
  expect(readme).toContain('fli dev')
  expect(readme).toContain('fli ps')
  expect(readme).not.toMatch(/bun run dev/)
  expect(readme).not.toMatch(/\b8[0-9]00\b/)
  expect(readme).not.toContain('env*1000')
}, 60_000)

// FJS-1773 — `new` makes the project, so the app enclosing the working
// directory is not its project. It wrote <name>/ beside that app's root and
// `--here` counted the enclosing app's files.
test('fli new inside an existing app scaffolds in the working directory', () => {
  const host = mkdtempSync(join(tmpdir(), 'fjs-new-nested-'))
  roots.push(host)
  mkdirSync(join(host, 'db'))
  writeFileSync(join(host, 'db/schema.lite'), 'model Host {\n  id Int @id\n}\n')
  writeFileSync(join(host, 'package.json'), '{"name":"host"}\n')
  mkdirSync(join(host, 'apps'))
  const fli = join(import.meta.dir, '../bin/fli.js')
  const flags = ['--template', 'web-only', '--yes', '--no-install', '--no-git', '--source', 'local']

  const named = spawnSync(process.execPath, [fli, 'new', 'probe', ...flags], { cwd: join(host, 'apps'), encoding: 'utf8', env: fenced })
  expect(named.status).toBe(0)
  expect(existsSync(join(host, 'apps/probe/package.json'))).toBe(true)
  expect(existsSync(join(host, 'probe'))).toBe(false)

  mkdirSync(join(host, 'apps/here'))
  const here = spawnSync(process.execPath, [fli, 'new', '--here', ...flags], { cwd: join(host, 'apps/here'), encoding: 'utf8', env: fenced })
  expect(here.status).toBe(0)
  expect(existsSync(join(host, 'apps/here/package.json'))).toBe(true)
}, 60_000)

// FJS-1636 — `fli new transit --here` in a folder called transit-next named the
// app after the folder and said nothing about the argument it dropped.
test('fli new <name> --here names the app <name>, not the folder', () => {
  const host = mkdtempSync(join(tmpdir(), 'fjs-new-here-'))
  roots.push(host)
  const dir = join(host, 'transit-next')
  mkdirSync(dir)
  const fli = join(import.meta.dir, '../bin/fli.js')
  const flags = ['--template', 'web-only', '--yes', '--no-install', '--no-git', '--source', 'local']

  const run = spawnSync(process.execPath, [fli, 'new', 'transit', '--here', ...flags], { cwd: dir, encoding: 'utf8', env: fenced })
  expect(run.status).toBe(0)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  expect(pkg.name).toMatch(/\/transit$/)
  expect(readFileSync(join(dir, '.fli.json'), 'utf8')).not.toContain('transit-next')
}, 60_000)

// widgets-deploy 3.4: the widget origin is static files released by
// `deploy.widgets`, so the scaffold no longer writes a container for it.
test('scaffoldWidgetSurface writes no widgets/deploy/ (Dockerfile and serve.js)', () => {
  const root = mkdtempSync(join(tmpdir(), 'fjs-new-widget-nodeploy-'))
  roots.push(root)
  const { written } = scaffoldWidgetSurface({ root })
  expect(written.some(f => String(f).includes('deploy/'))).toBe(false)
  expect(existsSync(join(root, 'widgets/deploy'))).toBe(false)
  expect(existsSync(join(root, 'widgets/config/sierra.config.js'))).toBe(true)
})

test('make:deploy writes deploy.widgets only when it is given the hostname', () => {
  const text = readFileSync(new URL('../commands/make/deploy.md', import.meta.url), 'utf8')
  const fn = text.slice(text.indexOf('const makeDeployBlock ='), text.indexOf('// ─── Inject deploy block'))
  const makeDeployBlock = new Function(`${fn}; return makeDeployBlock`)()
  const without = makeDeployBlock('shop', 'box', 'shop.example.com', '/api/health', true)
  const withIt  = makeDeployBlock('shop', 'box', 'shop.example.com', '/api/health', true, 'widgets.shop.example.com')
  expect(without).not.toContain('widgets')
  expect(withIt).toContain("widgets: {\n      domain: 'widgets.shop.example.com',\n      keep_releases: 3,")
})

// FJS-4288 — app.ts imported core/db.ts, which opens DATABASE_URL at module
// load, so a test could not mount the app over createTestEnv's client:
// importing it opened the dev database first. Run for real -- --source local
// links the workspace's packages -- since an import that opens a file is only
// seen by evaluating it. fli new has already written db/app.db, so the app is
// pointed at a file nothing else makes.
test('a test mounts the scaffolded app over createTestEnv without opening its database', () => {
  const app = scaffold('mounted', '--full')
  const drive = `
    import { existsSync } from 'node:fs'
    import { randomBytes } from 'node:crypto'
    const { buildApp } = await import('./api/src/app.ts')
    console.log('opened-at-import', existsSync('db/opened.db'))
    const { createTestEnv } = await import('@frontierjs/testing')
    const { gate } = await import('./api/src/core/gate.ts')
    const env = await createTestEnv({
      schema: 'db/schema.lite', plugins: [gate], encryptionKey: randomBytes(32).toString('hex'),
      api: ({ db }) => buildApp({ db }),
    })
    const user = await env.system.user.create({ data: { email: 'a@example.test', name: 'A' } })
    const row  = await env.as({ id: user.id, isAdmin: true }).service('users').get(user.id)
    console.log('served', row.email)
    await env.close()
    console.log('opened-at-all', existsSync('db/opened.db'))
  `
  writeFileSync(join(app, 'drive.ts'), drive)
  const r = spawnSync(process.execPath, ['drive.ts'], { cwd: app, encoding: 'utf8', env: { ...process.env, DATABASE_URL: './db/opened.db' } })
  expect(r.stderr.split('\n').filter(l => /error|Error/.test(l))).toEqual([])
  expect(r.stdout).toContain('opened-at-import false')
  expect(r.stdout).toContain('served a@example.test')
  expect(r.stdout).toContain('opened-at-all false')
}, 60_000)

// FJS-4401: the account page called auth().changePassword(current, next)
// against the one-argument client method, so the new password was the current
// one and nothing checked the current password. It must reauthenticate with
// the current password first and hand changePassword only the new one.
test('the scaffolded account page proves the current password and sets the new one', async () => {
  const { makeRouteAccount } = await import('../core/scaffold/web.js')
  const client = readFileSync(join(import.meta.dir, '../../junction/src/client/index.ts'), 'utf8')
  expect(client).toMatch(/async changePassword\(newPassword: string\)/)
  for (const withName of [true, false]) {
    const page = makeRouteAccount(withName)
    const calls = [...page.matchAll(/auth\(\)\.changePassword\(([^)]*)\)/g)].map(m => m[1])
    expect(calls).toEqual(['next'])
    const reauth = page.indexOf('auth().reauthenticate(current)')
    expect(reauth).toBeGreaterThan(-1)
    expect(reauth).toBeLessThan(page.indexOf('auth().changePassword(next)'))
  }
})

// FJS-4836 — Sierra installs its navigation guard only when auth.publicRoutes is
// set, so an --auth scaffold without it let a signed-out visitor reach /account/
// and every generated screen. Each public route is matched to a page on disk: a
// misspelt one guards the page it was meant to open.
test('an --auth scaffold guards every route but the front page and the sign-in pages', async () => {
  const app = scaffold('guarded', '--full')
  const { auth } = (await import(join(app, 'web/config/sierra.config.js'))).default.junction
  expect(auth).toEqual({
    publicRoutes: ['/', '/login/', '/register/', '/reset/', '/verify-email/'],
    redirectTo: '/login/',
    returnPath: true,
  })
  for (const route of auth.publicRoutes)
    expect(existsSync(join(app, 'web/src/routes', route, 'index.mesa'))).toBe(true)

  // With no sign-in page to send anybody to, a guard would close the app.
  const open = scaffold('unguarded', '--full', '--no-auth')
  expect((await import(join(open, 'web/config/sierra.config.js'))).default.junction.auth).toBeUndefined()
}, 60_000)

// FJS-4835 — every app is written with a `#shared/*` import and make:deploy only
// runs once, so an image that waited for the first import left shared/ out for
// good. The directory is committed because docker refuses a COPY of a missing one.
test('a scaffolded image carries shared/ before anything imports it', async () => {
  const { carriesShared } = await import('../core/deploy-image.js')
  const app  = scaffold('ships-shared', '--full')
  const read = (file) => readFileSync(join(app, file), 'utf8')
  expect(carriesShared(read('deploy/Dockerfile'), read('.dockerignore'))).toBe(true)
  expect(existsSync(join(app, 'shared/.gitkeep'))).toBe(true)

  // An app that declares no such import is not handed a directory for it.
  const plain = mkdtempSync(join(tmpdir(), 'fjs-deploy-plain-'))
  roots.push(plain)
  writeFileSync(join(plain, 'package.json'), '{"name":"t","scripts":{}}')
  const r = spawnSync(process.execPath, [join(import.meta.dir, '../bin/fli.js'), 'make:deploy'], { cwd: plain, encoding: 'utf8' })
  expect(r.status).toBe(0)
  expect(readFileSync(join(plain, 'deploy/Dockerfile'), 'utf8')).not.toContain('COPY shared')
  expect(existsSync(join(plain, 'shared'))).toBe(false)
}, 60_000)
