// checks.test.js — the architecture rules.
//
// Every rule gets two tests: one tree that violates it and one that does not.
// A rule with only the first is a rule that might fire on everything, and a rule
// with only the second is a rule that might fire on nothing — and the second is
// the failure this whole file exists to prevent, because it passes.

import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'fs'
import { join, relative } from 'path'
import { tmpdir, homedir } from 'os'

import { keyLiteral, weakLiteral, buildIndex, identifierOf, readKeyList, seamOwnership } from '../core/seams.js'
import { spawnSync } from 'child_process'
import { RULES, runChecks, findApps, applyFixes, verdictOf, blindSkips, formatFindings,
         BASELINE_FILE, readBaseline, gradeBaseline, writeBaseline, AUTH_SERVICES, workspaceChecks } from '../core/checks.js'
import { API_SRC_KINDS, WEB_SRC_KINDS } from '../core/checks/app.js'
import { proseAssembly, isShipped, CHECKS, KIT_SPELLING } from '../core/checks/ui.js'
import { scaffoldWidgetSurface } from '../core/widget-surface.js'
import { scaffoldExtensionSurface } from '../core/extension-surface.js'

let ROOT

/** Write a tree from a `{ 'a/b.txt': 'contents' }` map, and answer its root. */
function tree(name, files) {
  const dir = join(ROOT, name)
  // Membership is the root `workspaces` list. A fixture that holds packages and
  // writes no root manifest gets the standard one; a fixture that writes its own
  // states its own list.
  if (!('package.json' in files) && Object.keys(files).some(f => f.startsWith('packages/')))
    files = { 'package.json': JSON.stringify({ workspaces: ['packages/*'] }), ...files }
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  return dir
}

// `Lead` carries a state machine so `transition-methods` RUNS over the clean
// tree — a rule that only ever skips is what this file exists to catch. Both
// moves are UNGATED deliberately: a transition `@gate(N)` is a level
// `declaredGates()` counts, and one here would move what `gate-unreachable`
// reports as the worst level in every other test in this file.
const SCHEMA = `
// Declared row tenancy, so \`service-as-system\` RUNS on the clean tree rather
// than skipping — a rule that only ever skips is the failure this file exists to
// prevent, and it is the strategy under which asSystem() can cross a tenant at
// all. Both models carry the column, which is what the declaration requires.
tenancy { strategy row  column workspaceId  claim workspaceId }

enum LeadStatus { new qualified closed }

// Declares the grid with a FLAT gate, so \`capability-ladder\` RUNS on the clean
// tree rather than skipping, and finds nothing — which is the shape a model
// graded by capability is meant to be in: the ladder at the read floor, the
// authority in the grant.
model Account {
  id          Int    @id
  name        String
  // A \`@money\` column, so \`money-rendered-raw\` RUNS on the clean tree rather
  // than skipping, and finds nothing — which is the shape an app is meant to be
  // in: the column declared, and no screen printing the integer it stores.
  balance     Int    @money(USD)
  workspaceId Int
  @@gate(2)
  @@capabilities
}
model Lead {
  id          Int    @id
  name        String
  accountId   Int
  workspaceId Int
  status      LeadStatus @default(new)
  // A lead nobody followed up is closed on its date, so \`commitment-swept\`
  // RUNS over the clean tree against the digest job below, which reads leads
  // and moves none.
  followUpOn  DateTime
  // A File column, so \`file-column-storage\` RUNS over the clean tree against
  // the FileStorage api/src/app.ts installs, and finds nothing.
  brief       File?
  // Required and @system with no default, so \`required-system-unfilled\` RUNS
  // on the clean tree rather than skipping — and finds nothing, because the
  // service's create hook names it, which is the one filler such a column has.
  code        String @system
  @@gate(2.4.4.5)
  @@transitions(status,
    qualify: new              -> qualified,
    close:   [new, qualified] -> closed)
  @@commitment(close, on: followUpOn + 30d)
}

// A polymorphic pair, declared the way the rule asks for, so
// \`polymorphic-subject\` RUNS on the clean tree rather than skipping — and finds
// nothing, which is the shape an open target set is meant to be in: no foreign
// key, and the one column that CAN carry a rule carrying one.
enum NoteSubject { Account Lead }

model Note {
  id          Int         @id
  workspaceId Int
  subjectType NoteSubject
  subjectId   Int
  @@gate(2)
  @@index([subjectType, subjectId])
}
`

const resource = (service, opts = '') => `<script module>
  import { createResource } from '@frontierjs/sierra/resource'
  export const ${service} = createResource('${service}'${opts ? `, { ${opts} }` : ''})
</script>
`

// `src/lib/nav.js` with these entries in one group, and sierra's committed route
// table in its own shape — the sections around § Routes hold paths too, which
// the rule must not read as routes.
const NAV = (...entries) =>
  `export const groups = [\n  { label: null, entries: [\n    ${entries.join(',\n    ')},\n  ] },\n]\n`
const ROUTES = (...paths) =>
  '# Route table snapshot\n\n## Publishes\n\n| `/drafts/` | x |\n\n## Routes\n\n' +
  '| Route | File | Layout | Params |\n| --- | --- | --- | --- |\n' +
  paths.map(p => `| \`${p}\` | \`src/routes${p}index.mesa\` | — | — |\n`).join('') +
  '\n## Layouts\n\n| `/orphan/` | x |\n'

/** The shape a passing app has — every rule runs, nothing fires. */
const CLEAN = {
  // The schema PLUS a trail database, so `log-db-unbound` RUNS on the clean
  // tree rather than skipping — a rule that only ever skips is the failure this
  // file exists to prevent — and finds nothing, because the path is written as
  // an `env()` and the key file declares the variable. That pair is the shape
  // an app with a trail is meant to be in: the deploy binds it under the volume
  // it mounts, and the trail survives the swap that replaces the container.
  'db/schema.lite':
    SCHEMA + '\ndatabase audit { path env("AUDIT_PATH", "./db/audit/") driver trail retention 90d }\n',
  'frontier.config.js': "export default { deploy: { server: 'x.test', path: '/apps/x' } }\n",
  '.env.example':       'AUDIT_PATH=/db/audit/\n',
  // A bundled shell with a tray that names the library, so
  // `desktop-tray-depends` RUNS on the clean tree and finds nothing.
  'desktop/shell/Cargo.toml':
    '[dependencies]\ntauri = { version = "2", features = ["tray-icon"] }\n',
  'desktop/shell/tauri.conf.json':
    JSON.stringify({ bundle: { active: true, linux: { deb: { depends: ['libayatana-appindicator3-1'] } } } }),
  // The trail directory is the one path `db-path-committed` grades here.
  '.gitignore':         'node_modules/\ndb/audit/\n',
  // A dependency that ships a schema fragment, and no copy of its model here.
  // Present so `package-model-drift` RUNS on the clean tree rather than skipping
  // — a rule that only ever skips is the failure this file exists to prevent —
  // and its absence of findings is the shape an app is meant to be in: import
  // the file, declare nothing twice.
  // `verify:leads` is there so `drive-holds` RUNS over the clean tree, and the
  // drive declares the port block it asks for. `api/test/leads.test.ts` is the
  // same for `test-not-hermetic`: a stub upstream on port 0. The `test`
  // script's `--timeout` is the package timeout `test-timeout-inline` grades
  // against, and that test sets none of its own.
  'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*', '@acme/skin': '*', 'happy-dom': '*' },
                                   scripts: { test: 'bun test --timeout 20000',
                                              'verify:leads': 'bun web/test/verify-leads.mjs' } }),
  // A dependency that ships CSS, so `css-token-undefined` RUNS on the clean tree
  // rather than skipping. The token below is the one the clean page reads.
  'node_modules/@acme/skin/package.json':
    JSON.stringify({ name: '@acme/skin', exports: { './index.css': './src/index.css' } }),
  'node_modules/@acme/skin/src/index.css':
    ':root { --gap: 1rem; --rule: #ddd; }\n.toolbar { gap: 0 }\n',
  // The vocabulary `css-raw-utility` counts semantic classes against, and the
  // width scale `css-width-off-scale` grades a condition against.
  'node_modules/@frontierjs/css/vocabulary.json':
    JSON.stringify({ terms: [{ term: 'Button', class: 'btn' }, { term: 'Toolbar', class: 'toolbar' }], notATerm: { tone: ['danger'] },
                     breakpoints: { sm: 640, md: 768, lg: 1024, xl: 1280, '2xl': 1536 }, containerSteps: { narrow: 480, cramped: 320 } }),
  'node_modules/@acme/kit/package.json':
    JSON.stringify({ name: '@acme/kit', exports: { './schema.lite': './db/kit.lite' } }),
  'node_modules/@acme/kit/db/kit.lite':
    'model Token {\n  id String @id @default(uuid())\n}\n',
  // Invariant 3, both halves. Configuration in config/, because junction
  // resolves that directory whether or not the app meant it to, so absent means
  // a path that goes nowhere. And source in src/, with only the ENTRY beside
  // it — the file a runner is pointed at, which starts the app that app.ts
  // assembles without starting.
  'api/index.ts':                       "import app from './src/app.ts'\nawait app.start()\n",
  // A local FileStorage beside the static mount that publishes it, so
  // `untrusted-upload-root` RUNS on the clean tree rather than skipping — a rule
  // that only ever skips is the failure this file exists to prevent — and finds
  // nothing, because the mount says where its bytes came from. That pair IS the
  // shape an app with a `File` column is meant to be in (`FJS-D314`): one
  // directory, marked once, and an SVG uploaded to it can no longer run in the
  // app's own origin.
  'api/src/app.ts':
    "const STORAGE_ROOT = './db/public'\n" +
    "const plugins = [FileStorage({ provider: 'local', localPath: STORAGE_ROOT })]\n" +
    "const app = createApp({ root: import.meta.url, system: { id: 'system' } })\n" +
    "export default { http: { static: { root: STORAGE_ROOT, untrusted: true } } }\n",
  'api/config/junction.config.js':      'export default {}\n',
  // The auth plugin with its services on, so `auth-service-collision` RUNS on the
  // clean tree rather than skipping — a rule that only ever skips is the failure
  // this file exists to prevent — and finds nothing, because no model here
  // derives a service name auth registers.
  'api/src/core/auth.ts':               "import { auth as authRoutes } from '@frontierjs/auth'\nexport const plugin = authRoutes({ auth })\n",
  'web/index.html':                     '<!doctype html>\n<body><div id="app"></div></body>\n',
  'web/config/vite.config.js':          'export default { server: { port: 8010, strictPort: true } }\n',
  // A `const` local read, so `detail-read-dead` RUNS over the clean tree rather
  // than skipping — a rule that only ever skips is what this file exists to
  // catch — and finds nothing, because a one-shot read is not the defect.
  // The style block reads a token the dependency above declares and one the file
  // declares itself, which is the shape `css-token-undefined` must stay quiet on.
  // The markup writes a Toolbar with the role the aria kit names for it, so
  // `aria-owed` RUNS over the clean tree and finds nothing.
  'web/src/components/lead.mesa':       "<script>\n  async function label(id) {\n" +
                                        "    const row = await leads.service.get(id)\n" +
                                        "    return row.name\n  }\n</script>\n" +
                                        '<div class="toolbar" role="toolbar"><button>Save</button></div>\n' +
                                        "<style>\n  .card { --pad: 4px; gap: var(--gap); padding: var(--pad) }\n</style>\n",
  // A co-located part whose prefix matches its folder, so `route-part-prefix`
  // RUNS over the clean tree rather than skipping — a rule that only ever skips
  // is what this file exists to catch — and finds nothing, because a name that
  // claims its own folder is the shape the rule is quiet on.
  // It also renders a `<Table>`, so `table-column-key` RUNS over the clean tree
  // rather than skipping — a rule that only ever skips is what this file exists
  // to catch — and finds nothing, because a column names its field `name`, the
  // spelling the schema and `resource.columns()` already use. The `sshKey:`
  // beside it is the shape the rule must stay quiet on: an ordinary object key
  // that ENDS in `key`, which is why the match is on a word boundary.
  'web/src/routes/leads/index.mesa':    '<script>\n' +
                                        "  import Table from '@frontierjs/ui/components/display/Table.mesa'\n" +
                                        "  const columns = [{ name: 'ref', label: 'Reference', sortable: true }]\n" +
                                        "  const LABELS = { sshKey: 'SSH key' }\n" +
                                        '</script>\n<Table {columns} rows={[]} />\n',
  'web/src/routes/leads/_leads.Row.mesa': '<tr></tr>\n',
  // A nav table and the route table it is graded against, so `nav-href-routes`
  // RUNS over the clean tree rather than skipping, and finds nothing.
  'web/src/lib/nav.js':                 NAV("{ href: '/leads/', label: 'Leads' }"),
  'web/routes.snapshot.md':             ROUTES('/', '/leads/', '/leads/:id/'),
  // A browser drive, so `drive-opens-chrome` RUNS over the clean tree rather
  // than skipping — a rule that only ever skips is what this file exists to
  // catch — and finds nothing, because the driver opens the browser.
  'web/test/verify-leads.mjs':          "export const holds = ['ports']\nimport { openChrome } from '@frontierjs/mesa/drive'\n" +
                                        "const UI = await portFor(import.meta.url, 'fe')\nconst browser = await openChrome()\n",
  'api/test/leads.test.ts':             "const upstream = Bun.serve({ port: 0, fetch: () => new Response('ok') })\n",
  'web/src/resources/Lead.mesa':        resource('leads'),
  'web/src/resources/Account.mesa':     resource('accounts'),
  // The third surface. It is in the clean app because every rule must RUN
  // here — a rule that only ever skips is the failure this file exists to
  // catch, and `widget-entry-name` skips wherever widgets/ is absent.
  'widgets/config/vite.config.js':      'export default { server: { port: 8200, strictPort: true } }\n',
  'widgets/src/embeds/Booking.mesa':    '<button>book</button>\n',
  'widgets/src/embeds/LeadForm/index.mesa': '<form></form>\n',
  'widgets/src/embeds/LeadForm/Field.mesa': '<input>\n',
  // The deploy pair, here for the same reason the third surface is: every rule
  // must RUN over this tree. `migration-history` only applies to an app whose
  // container replays migrations on boot, so without a Dockerfile naming
  // `db:migrate` it would skip — and a rule that only ever skips is what this
  // file exists to catch. The API renders a template out of web/src and the
  // image copies it, so `deploy-image-needs` RUNS here too and finds nothing.
  'deploy/Dockerfile':                  'FROM oven/bun\nCOPY web/src ./web/src\n' +
                                        'CMD ["sh","-c","bun run db:migrate && bun run start"]\n',
  // Renders through mesa's server half with happy-dom declared, so
  // `mesa-peer-declared` runs and is answered.
  'api/src/report.ts':                  "import { resolve } from 'path'\n" +
                                        "import { renderFile } from '@frontierjs/mesa/render-component'\n" +
                                        "export const template = resolve('web/src/components/lead.mesa')\n",
  'db/migrations/20260101000000_init.sql': 'CREATE TABLE "lead" ("id" INTEGER);\n',
  // And the service, for the same reason: `service-model` skips an app with no
  // `*.service.*` file in it, so without one here the rule would only ever skip.
  // It also drives both of `Lead`'s declared moves, one by NAME and one by the
  // state it moves to — the two spellings `transition-methods` accepts, so the
  // clean tree exercises both branches of its reachability test.
  // A job that READS a model declaring \`@@commitment\` and makes none of its
  // moves, so \`commitment-swept\` runs here and is answered.
  'api/src/jobs/leads-digest.job.ts':
    "export default defineJob({\n" +
    "  cron: '0 8 * * 1',\n" +
    "  handler: async (ctx) => {\n" +
    "    const open = await ctx.app.db.lead.count({ where: { status: 'qualified' } })\n" +
    "    console.log(open)\n" +
    "  },\n" +
    "})\n",
  'api/src/services/leads.service.ts':
    "import { createService } from '@frontierjs/junction'\n" +
    "export default createService({})\n" +
    "export const qualify = () => $.db.lead.transition($.id, 'qualify')\n" +
    "export const close   = () => $.db.lead.update({ where: {}, data: { status: 'closed' } })\n" +
    "export const stamp   = (ctx) => { ctx.data.code = 'L-1'; ctx.system.add('code') }\n",
  // The resolver, for the third time: SCHEMA declares a delete gate at
  // ADMINISTRATOR(5), which nothing can reach without one — so `gate-unreachable`
  // runs here and is answered. It is its own file rather than a line in app.ts
  // because the `api()` helper below replaces app.ts wholesale, and a comment
  // would not do: readCode blanks those before a rule sees them.
  'api/src/core/gate.ts':
    "import { sessionGateLevel } from '@frontierjs/junction'\nexport const getLevel = (u) => sessionGateLevel(u)\n",
  // The fourth surface, for the same reason as the third: both static rules skip
  // an app with no `target: 'static'` config, and a rule that only ever skips is
  // what this file exists to catch. It wires `db`, which is the thing the
  // publish check taps, and declares no `publishes:`.
  'site/config/sierra.config.js':
    "export default {\n  target: 'static',\n  routesDir: 'src/routes',\n  db: '../api/src/core/db.ts',\n}\n",
  'site/src/routes/index.mesa':   '---\nrender: static\n---\n<h1>catalog</h1>\n',
  'site/src/routes/index.meta.js': 'export async function load() { return { products: [] } }\n',
  // A command beside a namespace module, so `command-parses` RUNS over the
  // clean tree rather than skipping, and parses the pair as the runtime loads it.
  'cli/src/routes/leads/_module.md':
    '---\n---\n\n<script>\nconst leadsApi = () => 1\n</script>\n',
  'cli/src/routes/leads/count.md':
    '---\ntitle: leads:count\ndescription: d\n---\n\n```js\necho(leadsApi())\n```\n',
}

const only = (root, id, extra = {}) => runChecks({ root, only: [id], ...extra })

/**
 * CLEAN without a whole directory — `without('api/')`.
 *
 * Named rather than destructured, because a test that lists the files it is
 * removing breaks the day CLEAN grows one, and it breaks by ASSERTING THE WRONG
 * THING rather than by failing to compile.
 */
const without = (prefix, extra = {}) => ({
  ...Object.fromEntries(Object.entries(CLEAN).filter(([path]) => !path.startsWith(prefix))),
  ...extra,
})

// ─── migration-history ────────────────────────────────────────────────────────

describe('migration-history', () => {
  const DOCKER = 'FROM oven/bun\nCMD ["sh","-c","bun run db:migrate && bun run start"]\n'

  test('an app that migrates on boot with no migration to replay is an error', () => {
    // The measured shape of FJS-345: the image builds, starts, answers /health
    // and 500s on the first write, because `migrate apply` had no files.
    const root = tree('mh-none', {
      'db/schema.lite': SCHEMA, 'deploy/Dockerfile': DOCKER,
    })
    const { findings } = only(root, 'migration-history')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/no migration to replay/)
  })

  test('a migration one directory deep counts — a multi-database schema keeps them there', () => {
    const root = tree('mh-nested', {
      'db/schema.lite': SCHEMA, 'deploy/Dockerfile': DOCKER,
      'db/migrations/main/20260101000000_init.sql': 'CREATE TABLE "lead" ("id" INTEGER);\n',
    })
    expect(only(root, 'migration-history').findings).toEqual([])
  })

  test('an app with no Dockerfile and no litestone to ask is skipped, not passed', () => {
    const root = tree('mh-nodocker', { 'db/schema.lite': SCHEMA })
    const { findings, skipped } = only(root, 'migration-history')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
    expect(JSON.stringify(skipped)).toContain('litestone')
  })

  // FJS-1640: the history is judged against the SCHEMA, by litestone, for every
  // app and not only one with a Dockerfile -- a schema change that ships no
  // migration is the defect, wherever the app deploys.
  describe('against the schema, asked of litestone', () => {
    const THING = 'model Thing {\n  id Int @id\n  name String\n}\n'
    const BUILT = 'CREATE TABLE IF NOT EXISTS "thing" (\n  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  "name" TEXT NOT NULL\n) STRICT;\n'
    const withLitestone = (name, files) => {
      const root = tree(name, files)
      mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
      symlinkSync(join(import.meta.dir, '..', '..', 'litestone'), join(root, 'node_modules', '@frontierjs', 'litestone'))
      return root
    }

    test('a model added with no migration for it is an error naming the table, with no Dockerfile', () => {
      const root = withLitestone('mh-gap', {
        'db/schema.lite': THING + 'model Extra {\n  id Int @id\n}\n',
        'db/migrations/20260101000000_init.sql': BUILT,
      })
      const { findings } = only(root, 'migration-history')
      expect(findings).toHaveLength(1)
      expect(findings[0].severity).toBe('error')
      expect(findings[0].message).toContain('Extra')
    })

    test('a history that builds the schema passes, with no Dockerfile', () => {
      const root = withLitestone('mh-built', {
        'db/schema.lite': THING, 'db/migrations/20260101000000_init.sql': BUILT,
      })
      const res = only(root, 'migration-history')
      expect(res.skipped).toHaveLength(0)
      expect(res.findings).toEqual([])
    })

    test('an entrypoint that does not migrate is still judged', () => {
      const root = withLitestone('mh-noboot-gap', {
        'db/schema.lite': THING, 'deploy/Dockerfile': 'FROM oven/bun\nCMD ["bun","run","start"]\n',
      })
      expect(only(root, 'migration-history').findings).toHaveLength(1)
    })
  })

  test('an entrypoint that does not migrate is skipped', () => {
    // basecamp runs its migrations inside app.ts and has no db:migrate script,
    // on purpose (FJS-417). Asserting the script unconditionally blocked a
    // deploy that works.
    const root = tree('mh-noboot', {
      'db/schema.lite': SCHEMA,
      'deploy/Dockerfile': 'FROM oven/bun\nCMD ["bun","run","start"]\n',
    })
    const { findings, skipped } = only(root, 'migration-history')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

// ─── surface-config ───────────────────────────────────────────────────────────

describe('surface-config', () => {
  const withApi = (extra) => ({ 'db/schema.lite': SCHEMA, 'api/app.ts': '// api\n', ...extra })

  test('an api/ with no config/ is a finding', () => {
    const root = tree('sc-none', withApi({}))
    const { findings } = only(root, 'surface-config')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toMatch(/no config\//)
  })

  test('a config file at the surface root is the sharper finding', () => {
    const root = tree('sc-stray', withApi({ 'api/junction.config.js': 'export default {}\n' }))
    const { findings } = only(root, 'surface-config')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toMatch(/sits at the surface root/)
  })

  test('a config file BESIDE a config/ names the ambiguity', () => {
    const root = tree('sc-both', withApi({
      'api/junction.config.js':        'export default {}\n',
      'api/config/junction.config.js': 'export default {}\n',
    }))
    const { findings } = only(root, 'surface-config')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toMatch(/sits beside/)
  })

  test('config/ present is clean, even holding nothing this rule knows', () => {
    const root = tree('sc-ok', withApi({ 'api/config/junction.config.js': 'export default {}\n' }))
    expect(only(root, 'surface-config').findings).toEqual([])
  })

  test('a surface directory with no source in it is not judged', () => {
    // A directory somebody made is not a surface yet. Scolding it is how a rule
    // gets turned off.
    const root = tree('sc-empty', { 'db/schema.lite': SCHEMA, 'api/notes.md': 'later\n',
                                    'web/config/vite.config.js': 'export default {}\n',
                                    'web/src/main.js': '// x\n' })
    expect(only(root, 'surface-config').findings).toEqual([])
  })

  test('a schema with no surface beside it skips rather than fires', () => {
    const root = tree('sc-fixture', { 'db/schema.lite': SCHEMA })
    expect(only(root, 'surface-config').skipped.length).toBe(1)
  })
})

// ─── plan-size ────────────────────────────────────────────────────────────────

describe('plan-size', () => {
  const phase = (n, box, pad) =>
    `### Phase ${n} — work\n\nGoal: g\n\n- [${box}] ${n}.1 step\n  - ${'found '.repeat(pad)}\n\n`
  const big   = 40 * 1024

  test('a plan past the limit is a finding naming its finished phases, largest first', () => {
    const plan = '# Plan\n\n' + phase(0, 'x', big / 6) + phase(1, 'x', big / 3) + phase(2, ' ', big / 6)
    const { findings } = only(tree('ps-big', { 'PLAN.md': plan }), 'plan-size')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toMatch(/Finished phases still inline: Phase 1 — work \(\d+ KB\), Phase 0 — work/)
    expect(findings[0].message).not.toMatch(/Phase 2/)
    expect(findings[0].message).toMatch(/docs\/plan-done\.md/)
  })

  test('a plan under the limit, and an app with no plan, are silent', () => {
    // Paired with the first: size is what fires, not the presence of a finished phase.
    expect(only(tree('ps-small', { 'PLAN.md': '# Plan\n\n' + phase(0, 'x', 10) }), 'plan-size').findings).toEqual([])
    expect(only(tree('ps-none', { 'db/schema.lite': SCHEMA }), 'plan-size').findings).toEqual([])
  })

  test('a heading inside a fence is not a phase', () => {
    const plan = '# Plan\n\n```md\n' + phase(0, 'x', 10) + '```\n\n' + 'pad '.repeat(big / 4)
    const { findings } = only(tree('ps-fence', { 'PLAN.md': plan }), 'plan-size')
    expect(findings.length).toBe(1)
    expect(findings[0].message).not.toMatch(/Finished phases/)
  })
})

beforeAll(() => { ROOT = mkdtempSync(join(tmpdir(), 'fli-checks-')) })
afterAll(()  => { rmSync(ROOT, { recursive: true, force: true }) })

describe('the clean app', () => {
  test('every app rule runs, and none of them fires', () => {
    const root = tree('clean', CLEAN)
    // Installed, so `mesa-compiles` runs over CLEAN's .mesa rather than skipping.
    mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'sierra'), join(root, 'node_modules', '@frontierjs', 'sierra'))
    // And litestone, which `schema-runs` asks whether the schema opens.
    symlinkSync(join(import.meta.dir, '..', '..', 'litestone'), join(root, 'node_modules', '@frontierjs', 'litestone'))
    // And mesa, whose source `mesa-peer-declared` reads for the peers a subpath loads.
    symlinkSync(join(import.meta.dir, '..', '..', 'mesa'), join(root, 'node_modules', '@frontierjs', 'mesa'))
    // And the migration litestone writes for it: `migration-history` replays the
    // files and diffs them against the schema, which a placeholder .sql does not build.
    rmSync(join(root, 'db', 'migrations'), { recursive: true, force: true })
    const created = spawnSync(process.execPath, [join(import.meta.dir, '..', '..', 'litestone', 'src', 'tools', 'cli.js'),
      'migrate', 'create', 'init', '--schema', 'db/schema.lite'], { cwd: root, encoding: 'utf8' })
    expect(created.status).toBe(0)
    // And typescript, the parser `command-resolves` reads with — a scaffolded
    // app installs it as a devDependency.
    symlinkSync(join(import.meta.dir, '..', '..', '..', 'node_modules', 'typescript'), join(root, 'node_modules', 'typescript'))
    // And a preview worktree whose branch is its base, so `preview-ui-only`
    // grades an empty diff rather than skipping a tree that is not one.
    const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' })
    git('init', '-q', '-b', 'main')
    writeFileSync(join(root, '.git', 'info', 'exclude'), 'node_modules\n')
    git('add', '.')
    git('-c', 'user.email=t@example.test', '-c', 'user.name=T', 'commit', '-q', '-m', 'clean')
    git('remote', 'add', 'origin', root)
    git('fetch', '-q', 'origin')
    git('remote', 'set-head', 'origin', 'main')
    writeFileSync(join(root, '.git', 'fjs-preview'), '')
    const { findings, ran, skipped } = runChecks({ root })

    expect(findings).toEqual([])
    // The claim that matters: nothing was skipped. A green run over a tree the
    // rules could not see is the result this file is written to make impossible.
    expect(skipped).toEqual([])
    expect(ran.length).toBe(RULES.filter(r => r.scope !== 'repo').length)
  })
})

describe('command-resolves', () => {
  const cmd = (title, body, script = '') =>
    `---\ntitle: ${title}\ndescription: d\n---\n\n${script && `<script>\n${script}\n</script>\n\n`}${body}`
  // The rule reads with the project's typescript; the fixture borrows this
  // workspace's, which is what an app's devDependency installs.
  const withTs = (root) => {
    mkdirSync(join(root, 'node_modules'), { recursive: true })
    symlinkSync(join(import.meta.dir, '../../../node_modules/typescript'), join(root, 'node_modules/typescript'), 'junction')
    return root
  }

  test('a free identifier in a body names the .md line; one in the module names the module', () => {
    const root = withTs(tree('cr-free', without('cli/', {
      'cli/src/routes/sup/_module.md': '---\n---\n\nHelpers.\n\n<script>\nconst shout = (s) => echo(s)\n</script>\n',
      'cli/src/routes/sup/show.md':    cmd('sup:show', '```js\nshout(flag.x)\nreadFileSync(arg.file)\n```\n'),
    })))
    const { findings } = only(root, 'command-resolves')
    expect(findings.map(f => [f.file.replace(root + '/', ''), f.line, f.message.split(' ')[0]])).toEqual([
      ['cli/src/routes/sup/_module.md', 7, '`echo`'],
      ['cli/src/routes/sup/show.md',    8, '`readFileSync`'],
    ])
  })

  test('the shim\'s three names and a destructured one are not findings', () => {
    const root = withTs(tree('cr-clean', without('cli/', {
      'cli/src/routes/sup/show.md': cmd('sup:show', '```js\nlog.info(path.join($.paths.root, fs.readdirSync(\'.\')[0]))\n```\n'),
    })))
    expect(only(root, 'command-resolves').findings).toEqual([])
  })

  test('no typescript in the project is a skip that says so', () => {
    const root = tree('cr-nots', without('cli/', {
      'cli/src/routes/sup/show.md': cmd('sup:show', '```js\nnope()\n```\n'),
    }))
    const result = only(root, 'command-resolves')
    expect(result.skipped).toEqual([{ rule: 'command-resolves', why: expect.stringMatching(/typescript/), blind: true }])
    // FJS-2475: a missing parser is not "nothing to grade", and CI must be able to tell.
    expect(blindSkips(result)).toEqual([{ rule: 'command-resolves', severity: 'error', why: expect.stringMatching(/typescript/) }])
  })

  test('nothing to grade is a skip that is not blind', () => {
    const root = tree('cr-none', without('cli/', {}))
    const result = only(root, 'command-resolves')
    expect(result.skipped).toHaveLength(1)
    expect(blindSkips(result)).toEqual([])
  })
})

describe('command-parses', () => {
  const cmd = (title, body, script = '') =>
    `---\ntitle: ${title}\ndescription: d\n---\n\n${script && `<script>\n${script}\n</script>\n\n`}${body}`
  const MODULE = '---\n---\n\nHelpers.\n\n<script>\nconst api = () => 1\nconst paint = (s) => s\n</script>\n'

  test('a helper declared in the module AND the command names the command line and the module', () => {
    const root = tree('cp-clash', without('cli/', {
      'cli/src/routes/sup/_module.md': MODULE,
      'cli/src/routes/sup/show.md':    cmd('sup:show', '```js\necho(api())\n```\n', 'const ok = 1\nconst paint = (s) => s'),
    }))
    const { findings } = only(root, 'command-parses')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/sup\/show\.md$/)
    expect(findings[0].line).toBe(8)
    expect(findings[0].message).toMatch(/'paint' has already been declared.*sup\/_module\.md/)
  })

  test('a broken module is reported once, at its own line, however many commands share it', () => {
    const root = tree('cp-module', without('cli/', {
      'cli/src/routes/sup/_module.md': '---\n---\n\n<script>\nconst a = 1\nconst b = (\n</script>\n',
      'cli/src/routes/sup/one.md':     cmd('sup:one', '```js\necho(1)\n```\n'),
      'cli/src/routes/sup/two.md':     cmd('sup:two', '```js\necho(2)\n```\n'),
    }))
    const { findings } = only(root, 'command-parses')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/sup\/_module\.md$/)
    expect(findings[0].line).toBe(6)
  })

  test('a broken body names its .md line, and a step is compiled with its command\'s module', () => {
    const root = tree('cp-body', without('cli/', {
      'cli/src/routes/dep/_module.md':        MODULE,
      'cli/src/routes/dep/index.md':          cmd('dep:go', '```js\necho(api())\n```\n'),
      // A script block is MODULE scope, so this collides only if the step is
      // compiled with the module — which is how the runtime loads it.
      'cli/src/routes/dep/_steps/01-a.md':    '---\ntitle: step\n---\n\n<script>\nconst paint = 1\n</script>\n',
      'cli/src/routes/dep/_steps/02-b.md':    '---\ntitle: step\n---\n\nProse.\n\n```js\necho(2))\n```\n',
    }))
    const found = only(root, 'command-parses').findings.map(f => [f.file.split('/routes/')[1], f.line])
    expect(found).toEqual([['dep/_steps/01-a.md', 6], ['dep/_steps/02-b.md', 8]])
  })

  test('an indented example in prose is prose', () => {
    const root = tree('cp-indent', without('cli/', {
      'cli/src/routes/sup/show.md': cmd('sup:show', 'The status line:\n\n    ● online  3 waiting\n\n```js\necho(1)\n```\n'),
    }))
    expect(only(root, 'command-parses').findings).toEqual([])
  })

  test('no routes directory is skipped, not passed', () => {
    const root = tree('cp-none', without('cli/'))
    const { findings, skipped } = only(root, 'command-parses')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('a static root serving uploads says so (FJS-D314)', () => {
  // Every firing is PAIRED with the shape one word away, because the rule is a
  // flag's absence and a rule that fired on every static mount would satisfy any
  // test asking only about the unmarked one.
  const app = (mount, provider = "provider: 'local', localPath: STORAGE_ROOT") =>
    "const STORAGE_ROOT = './db/public'\n" +
    `const plugins = [FileStorage({ ${provider} })]\n` +
    `export default { http: { static: { ${mount} } } }\n`

  test('an unmarked mount sharing the provider\'s directory names both', () => {
    const root = tree('uur-bad', { 'api/src/app.ts': app('root: STORAGE_ROOT') })
    const { findings } = only(root, 'untrusted-upload-root')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toContain('STORAGE_ROOT')
    expect(findings[0].message).toContain('untrusted: true')
  })

  test('marking it fires nothing', () => {
    const root = tree('uur-good', { 'api/src/app.ts': app('root: STORAGE_ROOT, untrusted: true') })
    expect(only(root, 'untrusted-upload-root').findings).toEqual([])
  })

  test('an S3 provider is not in this path at all, so the rule SKIPS', () => {
    // The bucket serves those bytes and junction never sees them. A rule that
    // fired here would be telling an app to mark a mount that carries no
    // uploads, which is how a check gets turned off wholesale.
    const root = tree('uur-s3', { 'api/src/app.ts': app('root: STORAGE_ROOT', "provider: 'r2', bucket: 'x'") })
    const { findings, skipped } = only(root, 'untrusted-upload-root')
    expect(findings).toEqual([])
    expect(skipped.length).toBe(1)
  })

  test('a local provider with no static mount skips rather than guessing', () => {
    const root = tree('uur-nomount', {
      'api/src/app.ts': "const STORAGE_ROOT = './db/public'\n" +
                        "const plugins = [FileStorage({ provider: 'local', localPath: STORAGE_ROOT })]\n",
    })
    expect(only(root, 'untrusted-upload-root').skipped.length).toBe(1)
  })
})

describe('a File column has a FileStorage to store it (FJS-1898)', () => {
  const schema = (type) => `model Doc {\n  id     Int @id\n  resume ${type}\n}\n`
  const DB = "import { createClient } from '@frontierjs/litestone'\n" +
             'export const db = await createClient({ plugins: [gate] })\n'

  test('a File column in an app that installs no FileStorage names the column and its line', () => {
    const root = tree('fcs-bad', { 'db/schema.lite': schema('File?'), 'api/src/core/db.ts': DB })
    const { findings } = only(root, 'file-column-storage')
    expect(findings.length).toBe(1)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toContain('resume is a File column')
    expect(findings[0].message).toContain('FileStorage')
  })

  test('a File[] column fires the same way', () => {
    const root = tree('fcs-array', { 'db/schema.lite': schema('File[]'), 'api/src/core/db.ts': DB })
    expect(only(root, 'file-column-storage').findings[0].message).toContain('resume is a File[] column')
  })

  test('installing FileStorage fires nothing', () => {
    const root = tree('fcs-good', {
      'db/schema.lite':     schema('File?'),
      'api/src/core/db.ts': DB.replace('[gate]', "[gate, FileStorage({ provider: 'local' })]"),
    })
    expect(only(root, 'file-column-storage').findings).toEqual([])
  })

  test('FileStorage named only in a comment is not an install', () => {
    // The paragraph explaining the hazard is written in the words the rule
    // matches, and a rule that read it as the fix would never fire.
    const root = tree('fcs-comment', {
      'db/schema.lite':     schema('File?'),
      'api/src/core/db.ts': '// add FileStorage({ provider }) here once a File column exists\n' + DB,
    })
    expect(only(root, 'file-column-storage').findings.length).toBe(1)
  })

  test('a column named for a file but typed otherwise is not a File column, so the rule SKIPS', () => {
    const root = tree('fcs-none', { 'db/schema.lite': schema('String  // a File? later'), 'api/src/core/db.ts': DB })
    const { findings, skipped } = only(root, 'file-column-storage')
    expect(findings).toEqual([])
    expect(skipped.length).toBe(1)
  })
})

describe('a <Table> column names its field (FJS-1081)', () => {
  // Every firing is PAIRED with the legitimate shape one word away. The rule
  // reads a property NAME, and `key` is an ordinary one — a rule that fired on
  // every `key:` would satisfy any test asking only about the broken column.
  const page = (body) =>
    "<script>\n  import Table from '@frontierjs/ui/components/display/Table.mesa'\n" +
    `  ${body}\n</script>\n<Table {columns} rows={[]} />\n`

  test('a column spelled `key` is an error, and it carries the whole fix', () => {
    const root = tree('tck-bad', { 'web/src/routes/a.mesa': page("const columns = [{ key: 'ref', label: 'Reference' }]") })
    const { findings } = only(root, 'table-column-key')
    expect(findings.length).toBe(1)
    expect(findings[0].edit).toMatchObject({ was: 'key', replacement: 'name' })
  })

  test('a column spelled `name` fires nothing', () => {
    const root = tree('tck-good', { 'web/src/routes/a.mesa': page("const columns = [{ name: 'ref', label: 'Reference' }]") })
    expect(only(root, 'table-column-key').findings).toEqual([])
  })

  test('an ordinary property that ENDS in key is not a column', () => {
    // `sshKey:` and `providerKey:` are live in basecamp's own screens. The
    // word boundary is the whole of what tells them apart, so the control is a
    // page that carries both them and a correct column.
    const root = tree('tck-suffix', { 'web/src/routes/a.mesa':
      page("const LABELS = { sshKey: 'SSH key', providerKey: 'Provider key' }\n" +
           "  const columns = [{ name: 'ref', label: 'Reference' }]") })
    expect(only(root, 'table-column-key').findings).toEqual([])
  })

  test('a `{ key, label }` lookup beside a Table is not a column', () => {
    // basecamp's dependencies screen: a status legend read as `s.key`, next to
    // a Table whose own columns are correct. Renaming it broke the legend.
    const root = tree('tck-legend', { 'web/src/routes/a.mesa':
      "<script>\n  import Table from '@frontierjs/ui/components/display/Table.mesa'\n" +
      "  const STATUS = [{ key: 'major', label: 'Major behind' }]\n" +
      "  const COLUMNS = [{ name: 'ref', label: 'Reference' }]\n" +
      "</script>\n<Table columns={COLUMNS} rows={[]} onSort={(c) => c} />\n" +
      "<Table columns={[{ key: 'x', label: 'X' }]} rows={[]} />\n" })
    const { findings } = only(root, 'table-column-key')
    expect(findings.map(f => f.line)).toEqual([7])
  })

  test('a `key` in a file that renders no Table is not judged', () => {
    // Advice that is wrong is worse than none: a keyed each, a KeyboardEvent
    // and a lookup table all spell it `key` and none of them is a column.
    const root = tree('tck-elsewhere', { 'web/src/routes/a.mesa':
      "<script>\n  const rows = [{ key: 'a', label: 'A' }]\n</script>\n" })
    const { findings, skipped } = only(root, 'table-column-key')
    expect(findings).toEqual([])
    expect(skipped.length).toBe(1)
  })

  test('the translating map is reported and is deliberately NOT fixable', () => {
    // Collapsing `cols.map(c => ({…}))` to a spread is a change to the
    // expression around the match, so a partial fix would leave a map that no
    // longer maps anything — which is a green check over the bug.
    const root = tree('tck-map', { 'web/src/routes/a.mesa':
      page('const columns = [...cols.map(c => ({ key: c.name, label: c.label }))]') })
    const { findings } = only(root, 'table-column-key')
    expect(findings.length).toBe(1)
    expect(findings[0].edit).toBeUndefined()
  })
})

describe('the router speaks pathname and search (FJS-1083)', () => {
  const page = (body) => `<script>\n  import { page, goto } from '@frontierjs/sierra/router'\n  ${body}\n</script>\n`

  test('a retired `page.path` is an error', () => {
    const root = tree('ppr-bad', { 'web/src/routes/a.mesa': page("function apply(q) { goto(page.path.split('?')[0], q) }") })
    const { findings } = only(root, 'page-path-retired')
    expect(findings.length).toBe(1)
    // No fix: which half the caller wanted is the whole reason the field split.
    expect(findings[0].edit).toBeUndefined()
  })

  test('`to.path` on a navigation context is retired with it', () => {
    // The live defect was here: an exact publicRoutes rule compared against a
    // path carrying the query stopped matching the URL the guard itself writes.
    const root = tree('ppr-to', { 'web/src/routes/a.mesa': page('const p = to.path') })
    expect(only(root, 'page-path-retired').findings.length).toBe(1)
  })

  test('the two replacements fire nothing', () => {
    const root = tree('ppr-good', { 'web/src/routes/a.mesa':
      page('const here = page.pathname\n  const back = page.pathname + page.search') })
    expect(only(root, 'page-path-retired').findings).toEqual([])
  })

  test('an ordinary `.path` on something else is not judged', () => {
    // `route.path` is the matched PATTERN and `node.path` is a scanner field;
    // both are live in this repo and neither is the retired name.
    const root = tree('ppr-other', { 'web/src/routes/a.mesa':
      page('const a = route.path\n  const b = node.path\n  const c = join(x.path, y)') })
    expect(only(root, 'page-path-retired').findings).toEqual([])
  })
})

describe('a @frontierjs import names a subpath its package exports', () => {
  // A stand-in package, so the exports map under test is the one written here.
  const PKG = {
    'node_modules/@frontierjs/kit/package.json': JSON.stringify({
      name: '@frontierjs/kit',
      exports: { '.': './src/index.js', './resource': './src/resource/index.js',
                 './components/*': './src/components/*.mesa', './components/internal': null },
    }),
    'node_modules/@frontierjs/kit/src/resource/local-db.js': 'export const x = 1\n',
    'node_modules/@frontierjs/kit/src/components/Button.mesa': '<button></button>\n',
  }
  const app = (name, files) => tree(name, { 'package.json': '{}', ...PKG, ...files })
  const route = (body) => `<script>\n  ${body}\n</script>\n`

  test('a retired subpath is an error that lists what is exported', () => {
    const root = app('ise-retired', { 'web/src/routes/a.mesa': route("import { createResource } from '@frontierjs/kit/junction'") })
    const { findings } = only(root, 'import-subpath-exported')
    expect(findings.length).toBe(1)
    expect(findings[0].line).toBe(2)
    expect(findings[0].message).toMatch(/exports: \., \.\/resource, \.\/components\/\*/)
  })

  test('a test file, which no build reaches, is read too', () => {
    const root = app('ise-test', { 'api/test/a.test.ts': "import { x } from '@frontierjs/kit/junction'\n" })
    expect(only(root, 'import-subpath-exported').findings.length).toBe(1)
  })

  test('a relative path into node_modules whose file is gone is an error', () => {
    const root = app('ise-deep', { 'api/test/a.test.ts':
      "import { a } from '../../node_modules/@frontierjs/kit/src/junction/local-db.js'\n" +
      "import { b } from '../../node_modules/@frontierjs/kit/src/resource/local-db.js'\n" })
    const { findings } = only(root, 'import-subpath-exported')
    expect(findings.map(f => f.line)).toEqual([1])
  })

  test('an exported subpath, a pattern match, a query and the root fire nothing', () => {
    const root = app('ise-ok', { 'web/src/routes/a.mesa': route([
      "import { a } from '@frontierjs/kit'",
      "import { b } from '@frontierjs/kit/resource'",
      "import B from '@frontierjs/kit/components/Button'",
      "import css from '@frontierjs/kit/resource?raw'",
      "const c = await import('@frontierjs/kit/resource')",
    ].join('\n  ')) })
    expect(only(root, 'import-subpath-exported').findings).toEqual([])
  })

  test('a pattern match whose target file is gone is an error (FJS-3330)', () => {
    const root = app('ise-gone', { 'web/src/routes/a.mesa': route([
      "import D from '@frontierjs/kit/components/DropdownLabel'",
      "import B from '@frontierjs/kit/components/Button'",
    ].join('\n  ')) })
    const { findings } = only(root, 'import-subpath-exported')
    expect(findings.map(f => f.line)).toEqual([2])
    expect(findings[0].message).toMatch(/src\/components\/DropdownLabel\.mesa/)
  })

  test('a wildcard that makes a double extension from the specifier is an error (FJS-3330)', () => {
    const root = tree('ise-dbl', { 'package.json': '{}',
      'node_modules/@frontierjs/kit/package.json': JSON.stringify({
        name: '@frontierjs/kit', exports: { './stores/*': './src/stores/*.js' } }),
      'node_modules/@frontierjs/kit/src/stores/toast.js': 'export const t = 1\n',
      'web/src/routes/a.mesa': route([
        "import { t } from '@frontierjs/kit/stores/toast'",
        "import { u } from '@frontierjs/kit/stores/toast.js'",
      ].join('\n  ')) })
    expect(only(root, 'import-subpath-exported').findings.map(f => f.line)).toEqual([3])
  })

  test('a null carve-out under a pattern is not exported', () => {
    const root = app('ise-null', { 'web/src/routes/a.mesa': route("import I from '@frontierjs/kit/components/internal'") })
    expect(only(root, 'import-subpath-exported').findings.length).toBe(1)
  })

  test('a package not installed is not graded', () => {
    // Without the manifest there is no authority, and a guess would fire on
    // every app that has not run `bun install`.
    const root = tree('ise-none', { 'package.json': '{}',
      'web/src/routes/a.mesa': route("import { x } from '@frontierjs/kit/junction'") })
    const res = only(root, 'import-subpath-exported')
    expect(res.findings).toEqual([])
    expect(res.skipped.length).toBe(1)
  })
})

describe('mesa-peer-declared (FJS-4465)', () => {
  // A stand-in mesa, so the graph the rule walks is the one written here: a
  // peer loaded at module scope through a static import, one behind a relative
  // import() the rule must not follow, and one named only in a comment.
  const MESA = {
    'node_modules/@frontierjs/mesa/package.json': JSON.stringify({
      name: '@frontierjs/mesa',
      exports: { './render': { import: './src/render.js' }, './render-component': './src/render-component.js',
                 './runtime': './src/runtime.js' },
      peerDependencies: { 'happy-dom': '*', 'css-tree': '*' },
      peerDependenciesMeta: { 'happy-dom': { optional: true }, 'css-tree': { optional: true } },
    }),
    'node_modules/@frontierjs/mesa/src/peer.js': "// await import('css-tree') names the peer in prose only\nexport const p = 1\n",
    'node_modules/@frontierjs/mesa/src/render.js':
      "import { p } from './peer.js'\nconst { Window } = await import('happy-dom').catch(() => {})\nexport const r = p\n",
    'node_modules/@frontierjs/mesa/src/render-component.js':
      "import {\n  r,\n} from './render.js'\nexport const inline = () => import('./css-inliner.js')\n",
    'node_modules/@frontierjs/mesa/src/css-inliner.js': "await import('css-tree')\n",
    'node_modules/@frontierjs/mesa/src/runtime.js': 'export const signal = 1\n',
  }
  const app = (name, pkg, files) => tree(name, { 'package.json': JSON.stringify(pkg), ...MESA, ...files })
  const IMPORT = "import { renderFile } from '@frontierjs/mesa/render-component'\n"

  test('an API importing a server subpath with the peer undeclared is an error naming the install', () => {
    const root = app('mpd-none', {}, { 'api/src/share.ts': IMPORT })
    const { findings } = only(root, 'mesa-peer-declared')
    expect(findings.map(f => [f.line, f.ships])).toEqual([[1, true]])
    expect(findings[0].message).toMatch(/loads happy-dom, an optional peer/)
    expect(findings[0].message).toMatch(/bun add -d happy-dom/)
    expect(findings[0].message).not.toMatch(/css-tree/)
  })

  test('a peer under devDependencies does not ship, so the API is still refused', () => {
    const root = app('mpd-dev', { devDependencies: { 'happy-dom': '*' } }, { 'api/src/share.ts': IMPORT })
    const { findings } = only(root, 'mesa-peer-declared')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toMatch(/under devDependencies.*--production/)
    expect(findings[0].message).toMatch(/bun add happy-dom/)
  })

  test('a test or a web/ build may take the peer from devDependencies', () => {
    const root = app('mpd-test', { devDependencies: { 'happy-dom': '*' } }, {
      'api/test/share.test.ts': IMPORT, 'web/src/prerender.js': IMPORT })
    expect(only(root, 'mesa-peer-declared').findings).toEqual([])
  })

  test('a test with the peer declared nowhere is a finding that does not ship', () => {
    const root = app('mpd-test-none', {}, { 'api/test/share.test.ts': IMPORT })
    const { findings } = only(root, 'mesa-peer-declared')
    expect(findings.map(f => f.ships)).toEqual([false])
    expect(findings[0].message).toMatch(/a fresh install fails/)
  })

  test('a peer declared in dependencies, here or in a surface package.json, is quiet', () => {
    expect(only(app('mpd-ok', { dependencies: { 'happy-dom': '*' } }, { 'api/src/share.ts': IMPORT }),
      'mesa-peer-declared').findings).toEqual([])
    expect(only(app('mpd-surface', {}, { 'api/package.json': JSON.stringify({ dependencies: { 'happy-dom': '*' } }),
      'api/src/share.ts': IMPORT }), 'mesa-peer-declared').findings).toEqual([])
  })

  test('a client subpath loads no peer', () => {
    const root = app('mpd-client', {}, { 'web/src/a.js': "import { signal } from '@frontierjs/mesa/runtime'\n" })
    expect(only(root, 'mesa-peer-declared').findings).toEqual([])
  })

  test('an app with no mesa installed is skipped, not passed', () => {
    const root = tree('mpd-uninstalled', { 'package.json': '{}', 'api/src/share.ts': IMPORT })
    const res = only(root, 'mesa-peer-declared')
    expect(res.findings).toEqual([])
    expect(res.skipped.length).toBe(1)
  })
})

describe('a co-located part that names a folder (FJS-D250)', () => {
  // The rule grades a CLAIM, not a convention: sierra rules the roles of a
  // route file and says nothing about what a component is called, and neither
  // does this. Only a dotted lowercase prefix claims a folder, so every other
  // spelling below is a control — a rule that fired on them would be a naming
  // mandate, which is the thing that was deliberately not ruled.

  test('a prefix naming another folder is an error', () => {
    const root = tree('rpp-fork', {
      ...CLEAN,
      'web/src/routes/contacts/index.mesa':        '<div></div>\n',
      'web/src/routes/contacts/_clients.Row.mesa': '<tr></tr>\n',
    })
    const { findings } = only(root, 'route-part-prefix')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toContain('_clients.Row.mesa')
    // The remedy is in the message, because the fork that produces this has
    // four files and the reader needs the new name rather than the rule.
    expect(findings[0].message).toContain('_contacts.Row.mesa')
  })

  test('the same shape one character right is silent', () => {
    // The negative control, and it is the test: a rule that fired on every
    // dotted prefix would satisfy the case above on its own.
    const root = tree('rpp-ok', {
      ...CLEAN,
      'web/src/routes/contacts/index.mesa':         '<div></div>\n',
      'web/src/routes/contacts/_contacts.Row.mesa': '<tr></tr>\n',
    })
    expect(only(root, 'route-part-prefix').findings).toEqual([])
  })

  test('a name that claims no folder is not graded', () => {
    // `_module` is the layout and reserved; `_Plural.mesa` and `Row.mesa` are
    // legal co-located components under sierra's own rules and say nothing
    // about where they live.
    const root = tree('rpp-unclaimed', {
      ...CLEAN,
      'web/src/routes/contacts/index.mesa':   '<div></div>\n',
      'web/src/routes/contacts/_module.mesa': '<div></div>\n',
      'web/src/routes/contacts/_Plural.mesa': '<ul></ul>\n',
      'web/src/routes/contacts/Row.mesa':     '<tr></tr>\n',
    })
    expect(only(root, 'route-part-prefix').findings).toEqual([])
  })

  test('a dynamic segment is a folder no prefix can match', () => {
    // `routes/[id]/` is named by the parameter, so grading a part against it
    // would report every app that puts one there — a rule firing on a shape it
    // cannot have an opinion about.
    const root = tree('rpp-dynamic', {
      ...CLEAN,
      'web/src/routes/contacts/[id]/index.mesa':        '<div></div>\n',
      'web/src/routes/contacts/[id]/_contacts.Row.mesa': '<tr></tr>\n',
    })
    expect(only(root, 'route-part-prefix').findings).toEqual([])
  })

  test('an app with no dotted prefix anywhere skips', () => {
    const root = tree('rpp-none', { 'db/schema.lite': SCHEMA, 'web/src/routes/index.mesa': '<div></div>\n' })
    expect(only(root, 'route-part-prefix').skipped.length).toBe(1)
  })
})

describe('a nav link names a route (nav-href-routes)', () => {
  const app = (name, nav, routes = ROUTES('/', '/leads/', '/leads/:id/', '/settings/team/')) =>
    tree(name, { 'web/src/lib/nav.js': nav, 'web/routes.snapshot.md': routes })
  const run = (root) => only(root, 'nav-href-routes').findings

  test('an href with no route is a warning on its line', () => {
    const root = app('nhr-dead', NAV("{ href: '/leads/', label: 'Leads' }", "{ href: '/contacts/', label: 'Contacts' }"))
    const findings = run(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].line).toBe(4)
    expect(findings[0].message).toContain('/contacts/')
  })

  test('a param, a query, a hash and a missing trailing slash all resolve', () => {
    const root = app('nhr-ok', NAV(
      "{ href: '/', label: 'Today', exact: true }",
      "{ href: '/leads/?kind=customer', label: 'Clients' }",
      "{ href: '/leads/42/#notes', label: 'Lead 42' }",
      "{ href: '/leads', label: 'Leads' }"))
    expect(run(root)).toEqual([])
  })

  test('a match is case-sensitive, as the router is (FJS-D210)', () => {
    expect(run(app('nhr-case', NAV("{ href: '/Leads/', label: 'Leads' }")))).toHaveLength(1)
  })

  test('only § Routes is read — a path in another section is no route', () => {
    // The fixture's § Publishes and § Layouts each hold one path in the row shape.
    const root = app('nhr-sections', NAV("{ href: '/drafts/', label: 'D' }", "{ href: '/orphan/', label: 'O' }"))
    expect(run(root)).toHaveLength(2)
  })

  test('a root catch-all vouches for nothing; a nested spread answers beneath itself', () => {
    const routes = ROUTES('/', '/docs/*', '*')
    expect(run(app('nhr-spread', NAV("{ href: '/docs/intro/', label: 'Docs' }"), routes))).toEqual([])
    expect(run(app('nhr-404', NAV("{ href: '/nowhere/', label: 'X' }"), routes))).toHaveLength(1)
  })

  test('a section path needs a route at or beneath it, and `/` only itself', () => {
    const nav = (path) => NAV("{ href: '/leads/', label: 'Leads' }") +
      `export const sections = [{ path: '${path}', tabs: [{ href: '/leads/', label: 'Open' }] }]\n`
    expect(run(app('nhr-sec-under', nav('/settings/')))).toEqual([])
    expect(run(app('nhr-sec-dead', nav('/billing/')))).toHaveLength(1)
    expect(run(app('nhr-sec-root', nav('/'), ROUTES('/leads/')))).toHaveLength(1)
  })

  test('an action href is graded like any other', () => {
    const nav = NAV("{ href: '/leads/', label: 'Leads' }") +
      "export const sections = [{ path: '/leads/', tabs: [], action: { href: '/contacts/create/', label: 'New' } }]\n"
    expect(run(app('nhr-action', nav)).map(f => f.message)).toEqual([expect.stringContaining('/contacts/create/')])
  })

  test('a relative href is reported; an external one, a template and a match predicate are not', () => {
    const root = app('nhr-shapes', NAV(
      "{ href: 'leads/', label: 'Rel' }",
      "{ href: 'https://example.com/help', label: 'Help' }",
      "{ href: 'mailto:help@example.com', label: 'Mail' }",
      "{ href: `/leads/${id}/`, label: 'Tpl' }",
      "{ href: '/leads/', label: 'Leads', match: (path, query) => path.startsWith('/nowhere/') }"))
    const findings = run(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toContain('relative')
  })

  test('a commented-out entry is not graded', () => {
    const root = app('nhr-comment', NAV("{ href: '/leads/', label: 'Leads' }") + "// { href: '/gone/' }\n")
    expect(run(root)).toEqual([])
  })

  test('a nav with no committed route table skips and names the surface', () => {
    const root = tree('nhr-unread', { 'web/src/lib/nav.js': NAV("{ href: '/x/', label: 'X' }") })
    const res = only(root, 'nav-href-routes')
    expect(res.findings).toEqual([])
    expect(res.skipped[0].why).toContain('web/')
  })

  test('an app with no nav skips', () => {
    expect(only(tree('nhr-none', { 'web/routes.snapshot.md': ROUTES('/') }), 'nav-href-routes').skipped).toHaveLength(1)
  })
})

describe('naming rulings (FJS-D1748 to FJS-D1751)', () => {
  const schema = body => ({ ...CLEAN, 'db/schema.lite': SCHEMA + body })

  describe('enum-value-case', () => {
    test('a snake_case value is a warning at its own line, naming the camelCase spelling', () => {
      const root = tree('ev-snake', schema('\nenum DeployStatus {\n  pending\n  rolled_back\n}\n'))
      const { findings } = only(root, 'enum-value-case')
      expect(findings).toHaveLength(1)
      expect(findings[0].severity).toBe('warn')
      expect(findings[0].message).toMatch(/DeployStatus value rolled_back.*rolledBack/)
      const text = readFileSync(join(root, 'db/schema.lite'), 'utf8').split('\n')
      expect(text[findings[0].line - 1]).toMatch(/rolled_back/)
    })

    test('an inline enum, an attribute and a nested transitions block are read as values only', () => {
      const root = tree('ev-shapes', schema(
        '\nenum Plan {\n  starter  @label("Starter Plan")\n  pro_plus // not_a_value\n  transitions {\n    starter -> pro_plus\n  }\n}\n' +
        'enum Role { admin Member viewer }\n'))
      const names = only(root, 'enum-value-case').findings.map(f => f.message.match(/value (\S+)/)[1])
      expect(names).toEqual(['pro_plus', 'Member'])
    })

    test('a quoted @label holding a paren or a brace is not read as values (FJS-4166)', () => {
      const root = tree('ev-label-paren', schema(
        '\nenum Queue {\n  internalIntake @label("New ticket (intake)")\n  braced @label("a { b } c")\n  snake_one\n}\n'))
      const names = only(root, 'enum-value-case').findings.map(f => f.message.match(/value (\S+)/)[1])
      expect(names).toEqual(['snake_one'])
    })

    test('camelCase, cancelled and a digit-bearing value pass', () => {
      const root = tree('ev-camel', schema('\nenum S { pastDue cancelled sha256 v2 }\n'))
      expect(only(root, 'enum-value-case').findings).toEqual([])
    })

    test('a model name, a notification file name and an HTTP method are exempt (FJS-D1755)', () => {
      const root = tree('ev-exempt', {
        ...schema('\nenum Subject { Lead Account }\nenum Kind { DeployFailed MonitorDown }\nenum HttpMethod { GET POST }\n'),
        'api/src/notifications/DeployFailed.notification.ts': 'export default {}\n',
      })
      const names = only(root, 'enum-value-case').findings.map(f => f.message.match(/value (\S+)/)[1])
      expect(names).toEqual(['MonitorDown'])
    })
  })

  describe('boolean-prefix', () => {
    test('a bare Boolean is a warning, on a model and on a type block', () => {
      const root = tree('bp-bare', schema(
        '\nmodel Flag {\n  id Int @id\n  active Boolean @default(true)\n  island Boolean?\n}\n' +
        'type FlagChange {\n  proxied Boolean\n}\n'))
      const { findings } = only(root, 'boolean-prefix')
      expect(findings.map(f => f.message.match(/^(\S+) /)[1])).toEqual(['Flag.active', 'Flag.island', 'FlagChange.proxied'])
      expect(findings[0].severity).toBe('warn')
    })

    test('a "/*" inside a quoted string opens no block comment (FJS-3825)', () => {
      const root = tree('bp-glob', schema(
        '\nmodel Flag {\n  id Int @id\n  logo File? @accept("image/*")\n  active Boolean\n  note String? @label("a // b")\n  island Boolean?\n}\n'))
      const { findings } = only(root, 'boolean-prefix')
      expect(findings.map(f => f.message.match(/^(\S+) /)[1])).toEqual(['Flag.active', 'Flag.island'])
    })

    test('is*, has*, a channel name, a non-Boolean and an @@external model pass', () => {
      const root = tree('bp-ok', schema(
        '\nmodel Flag {\n  id Int @id\n  isActive Boolean\n  hasReplica Boolean?\n  email Boolean?\n  inApp Boolean?\n  active String\n}\n' +
        'model legacy_x {\n  id Int @id\n  active Boolean\n  @@external\n}\n'))
      expect(only(root, 'boolean-prefix').findings).toEqual([])
    })

    test('an allow names one field, and the schema-wide key excuses none', () => {
      const root = tree('bp-allow', schema('\nmodel Flag {\n  id Int @id\n  muted Boolean\n  active Boolean\n}\n'))
      const KEY = 'boolean-prefix:db/schema.lite'
      expect(only(root, 'boolean-prefix', { allow: { [KEY]: 'file-wide' } }).findings).toHaveLength(2)
      const one = only(root, 'boolean-prefix', { allow: { [`${KEY}:Flag.muted`]: 'a mirror keeps the source name' } })
      expect(one.allowed.map(f => f.subject)).toEqual(['Flag.muted'])
      expect(one.findings.map(f => f.subject)).toEqual(['Flag.active'])
    })

    test('the channel exemption mirrors the notifications package', () => {
      const types = readFileSync(join(import.meta.dir, '../../notifications/types.ts'), 'utf8')
      const shipped = types.match(/BUILT_IN_TRANSPORTS\s*=\s*\[([^\]]*)\]/)[1].match(/'(\w+)'/g).map(s => s.slice(1, -1))
      const root = tree('bp-channels', schema(`\nmodel Pref {\n  id Int @id\n${shipped.map(c => `  ${c} Boolean?`).join('\n')}\n}\n`))
      expect(only(root, 'boolean-prefix').findings).toEqual([])
    })
  })

  describe('duration-unit-spelled', () => {
    test('Sec, Secs, Mins and Hr endings are warnings that spell the unit', () => {
      const root = tree('du-bad', schema(
        '\nmodel Monitor {\n  id Int @id\n  intervalSec Int\n  retryMins Int\n  ttlHr Int\n}\n'))
      const { findings } = only(root, 'duration-unit-spelled')
      expect(findings).toHaveLength(3)
      expect(findings[0].message).toMatch(/intervalSeconds/)
      expect(findings[1].message).toMatch(/retryMinutes/)
      expect(findings[2].message).toMatch(/ttlHours/)
    })

    test('spelled units, Ms, Mb, Gb and an ordinary name pass', () => {
      const root = tree('du-ok', schema(
        '\nmodel Monitor {\n  id Int @id\n  timeoutSeconds Int\n  retryMinutes Int\n  ageHours Int\n  latencyMs Int\n  sizeMb Int\n  quotaGb Int\n  isAdmin Boolean\n  minimum Int\n}\n'))
      expect(only(root, 'duration-unit-spelled').findings).toEqual([])
    })

    // FJS-4203
    test('a Min column beside its Max sibling is a minimum, not minutes', () => {
      const root = tree('du-band', schema(
        '\nmodel Rule {\n  id Int @id\n  bandMin Float?\n  bandMax Float?\n}\n' +
        '\nmodel Job {\n  id Int @id\n  retryMin Int\n  otherMax Int\n}\n'))
      const { findings } = only(root, 'duration-unit-spelled')
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toMatch(/Job\.retryMin/)
    })
  })

  describe('resource-export-name', () => {
    test('the clean app passes', () => {
      expect(only(tree('ren-clean', CLEAN), 'resource-export-name').findings).toEqual([])
    })

    test('a Resource over a model that exports the singular is a warning', () => {
      const root = tree('ren-singular', {
        ...CLEAN,
        'web/src/resources/Lead.mesa': resource('lead'),
      })
      const { findings } = only(root, 'resource-export-name')
      expect(findings).toHaveLength(1)
      expect(findings[0].severity).toBe('warn')
      expect(findings[0].message).toMatch(/exports lead, and the service for Lead is leads/)
    })

    test('a Resource that exports the plural but registers another name is a warning', () => {
      const root = tree('ren-literal', {
        ...CLEAN,
        'web/src/resources/Lead.mesa':
          "<script module>\n  import { createResource } from '@frontierjs/sierra/resource'\n" +
          "  export const leads = createResource('leadList')\n</script>\n",
      })
      const { findings } = only(root, 'resource-export-name')
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toMatch(/createResource\('leadList'\) over Lead/)
    })

    test('a kebab name is a warning anywhere in a surface src, not only in a resource file', () => {
      const root = tree('ren-kebab', {
        ...CLEAN,
        'web/src/lib/notes.js': "import { createResource } from '@frontierjs/sierra/resource'\nexport const notes = createResource('lead-notes')\n",
      })
      const { findings } = only(root, 'resource-export-name')
      expect(findings).toHaveLength(1)
      expect(findings[0].line).toBe(2)
      expect(findings[0].message).toMatch(/leadNotes/)
    })

    test('a Resource over no model, over model: null or over another model keeps its noun', () => {
      const root = tree('ren-noun', {
        ...CLEAN,
        'web/src/resources/Hub.mesa': resource('hub', 'model: null'),
        'web/src/resources/Pipeline.mesa': resource('pipeline'),
        'web/src/resources/Door.mesa': resource('doors', "model: 'Account'"),
      })
      expect(only(root, 'resource-export-name').findings).toEqual([])
    })

    test('a Resource disagreeing with itself over no model is still a warning', () => {
      const root = tree('ren-self', {
        ...CLEAN,
        'web/src/resources/Pipeline.mesa':
          "<script module>\n  import { createResource } from '@frontierjs/sierra/resource'\n" +
          "  export const stages = createResource('pipeline')\n</script>\n",
      })
      expect(only(root, 'resource-export-name').findings).toHaveLength(1)
    })

    test('a one-row model (a constant-string @id default) stays singular, and a uuid model does not', () => {
      const body = '\nmodel SiteConfig {\n  id String @id @default("site")\n  name String\n}\n' +
                   'model Thing {\n  id String @id @default(uuid())\n}\n'
      const one = tree('ren-one', {
        ...schema(body),
        'web/src/resources/SiteConfig.mesa': resource('siteConfig'),
      })
      expect(only(one, 'resource-export-name').findings).toEqual([])

      const plural = tree('ren-one-plural', {
        ...schema(body),
        'web/src/resources/SiteConfig.mesa': resource('siteConfigs'),
      })
      expect(only(plural, 'resource-export-name').findings[0].message).toMatch(/service for SiteConfig is siteConfig\b/)

      const many = tree('ren-uuid', { ...schema(body), 'web/src/resources/Thing.mesa': resource('thing') })
      expect(only(many, 'resource-export-name').findings[0].message).toMatch(/service for Thing is things/)
    })

    test('any surface src/resources/ is read, not only web', () => {
      const root = tree('ren-site', {
        ...CLEAN,
        'site/src/resources/Account.mesa': resource('account'),
      })
      const { findings } = only(root, 'resource-export-name')
      expect(findings).toHaveLength(1)
      expect(findings[0].file).toMatch(/site\/src\/resources\/Account\.mesa$/)
    })
  })
})

describe('model names', () => {
  test('a lowercase model name is an error', () => {
    const root = tree('m-case', { ...CLEAN, 'db/schema.lite': 'model lead { id Int @id }\n' })
    const { findings } = only(root, 'model-name-case')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(1)
    expect(findings[0].message).toMatch(/PascalCase/)
  })

  test('a plural model name is a warning', () => {
    const root = tree('m-plural', { ...CLEAN, 'db/schema.lite': 'model Leads { id Int @id }\n' })
    const { findings } = only(root, 'model-name-plural')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
  })

  test('a singular name ending in s is not a plural', () => {
    // Address, Status, Progress, Analysis. These are why the rule is narrow and
    // an allow-list was refused: the words it would hold are the ones a schema
    // uses, so the list is the maintenance.
    const root = tree('m-ss', {
      ...CLEAN,
      'db/schema.lite': ['Address', 'Status', 'Progress', 'Analysis', 'Business']
        .map(n => `model ${n} { id Int @id }`).join('\n'),
    })
    expect(only(root, 'model-name-plural').findings).toEqual([])
  })

  test('an @@external model is exempt', () => {
    const root = tree('m-ext', {
      ...CLEAN,
      'db/schema.lite': 'model legacy_users {\n  id Int @id\n  @@external\n}\n',
    })
    expect(only(root, 'model-name-case').findings).toEqual([])
  })
})

describe('package-model-drift', () => {

  // A package that ships a `.lite` and an app that declares one of its models
  // anyway. Both halves happen legitimately — `@frontierjs/auth` ships one file
  // to be IMPORTED and one to be appended and grown — so the copy itself decides
  // nothing and the rule is about the columns the package declares.

  const DEP = (files) => Object.fromEntries(Object.entries(files)
    .map(([k, v]) => [`node_modules/@acme/kit/${k}`, v]))

  const KIT = {
    ...DEP({
      'package.json': JSON.stringify({ name: '@acme/kit', exports: { './schema.lite': './db/kit.lite' } }),
      'db/kit.lite': [
        'model Token {',
        '  id      String  @id @default(uuid())',
        '  secret  String  @secret',
        '  label   String?',
        '}',
      ].join('\n'),
    }),
    'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*', '@acme/skin': '*' } }),
  // A dependency that ships CSS, so `css-token-undefined` RUNS on the clean tree
  // rather than skipping. The token below is the one the clean page reads.
  'node_modules/@acme/skin/package.json':
    JSON.stringify({ name: '@acme/skin', exports: { './index.css': './src/index.css' } }),
  'node_modules/@acme/skin/src/index.css':
    ':root { --gap: 1rem; --rule: #ddd; }\n',
  }

  const withModel = (body) => ({ ...CLEAN, ...KIT, 'db/schema.lite': SCHEMA + '\n' + body })

  // FJS-2316: the allowance names the model.column it excuses, so excusing one
  // deliberate deviation leaves the next drift of the same file reported.
  test('an allowance names the model.column it excuses, not the file', () => {
    const root = tree('pmd-allow', withModel([
      'model Token {',
      '  id      String  @id @default(uuid())',
      '  secret  String  @guarded',
      '  label   String',
      '}',
    ].join('\n')))
    const KEY = 'package-model-drift:db/schema.lite'

    const wide = only(root, 'package-model-drift', { allow: { [KEY]: 'file-wide' } })
    expect(wide.findings).toHaveLength(2)
    expect(wide.allowed).toEqual([])
    expect(wide.stale).toEqual([KEY])

    const one = only(root, 'package-model-drift', { allow: { [`${KEY}:Token.secret`]: 'guarded on purpose' } })
    expect(one.allowed).toHaveLength(1)
    expect(one.allowed[0].subject).toBe('Token.secret')
    expect(one.findings.map(f => f.subject)).toEqual(['Token.label'])
    expect(one.stale).toEqual([])

    const both = only(root, 'package-model-drift', {
      allow: { [`${KEY}:Token.secret`]: 'a', [`${KEY}:Token.label`]: 'b' } })
    expect(both.findings).toEqual([])
  })

  test('a column declared differently from the package is a warning naming both', () => {
    // The measured case: `@secret` becomes `@guarded` in the copy, so the
    // column stops being encrypted and the package goes on writing to it.
    const root = tree('pmd-drift', withModel([
      'model Token {',
      '  id      String  @id @default(uuid())',
      '  secret  String  @guarded',
      '  label   String?',
      '}',
    ].join('\n')))

    const { findings } = only(root, 'package-model-drift')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toContain('@secret')       // what the package says
    expect(findings[0].message).toContain('@guarded') // what this says
    expect(findings[0].message).toContain('@acme/kit')
  })

  test('a copy in a tenant schema beside schema.lite is compared too', () => {
    const root = tree('pmd-tenant', { ...CLEAN, ...KIT, 'db/tenant.lite': 'model Token {\n  id String @id @default(uuid())\n  secret String @guarded\n  label String?\n}\n' })
    const { findings } = only(root, 'package-model-drift')
    expect(findings.map(f => f.subject)).toEqual(['Token.secret'])
    expect(findings[0].message).toContain('package-model-drift:db/tenant.lite:Token.secret')
  })

  test("an app's own model of the same name is not a copy when the parent it would need is not there", () => {
    const FAMILY = { 'node_modules/@acme/kit/db/kit.lite': [
      'model Site {', '  id String @id', '  builds Build[]', '}',
      'model Build {', '  id String @id', '  siteId String',
      '  site Site @relation(fields: [siteId], references: [id])', '  log String?', '}',
    ].join('\n') }
    const own  = 'model Build {\n  id String @id\n  appName String\n}\n'
    const site = 'model Site {\n  id String @id\n  builds Build[]\n}\n'
    const subjects = (name, body) => only(tree(name, { ...withModel(body), ...FAMILY }), 'package-model-drift').findings.map(f => f.subject)
    expect(subjects('pmd-namesake', own)).toEqual([])
    // With the parent there, it is the package's set and every missing column is named.
    expect(subjects('pmd-family', own + site)).toEqual(['Build.siteId', 'Build.site', 'Build.log'])
  })

  test('a column the package declares and the copy omits is a warning too', () => {
    // The package's code still writes to it; the copy has no column to take it.
    const root = tree('pmd-missing', withModel([
      'model Token {',
      '  id      String  @id @default(uuid())',
      '  secret  String  @secret',
      '}',
    ].join('\n')))

    const { findings } = only(root, 'package-model-drift')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/missing its column 'label'/)
  })

  // ── and the half that makes it a rule rather than a tripwire ───────────────

  test('a column the APP added is not a finding', () => {
    // This is what an app does to a model a package ships to be extended —
    // auth's `User` grows a dozen. A rule that fired here would fire on every
    // correct install, which is why it is keyed on the package's columns alone.
    const root = tree('pmd-added', withModel([
      'model Token {',
      '  id        String    @id @default(uuid())',
      '  secret    String    @secret',
      '  label     String?',
      '  ownerId   String?',
      '  createdAt DateTime  @default(now())',
      '}',
    ].join('\n')))

    expect(only(root, 'package-model-drift').findings).toEqual([])
  })

  test('a model-level attribute the app added is not a finding', () => {
    // `@@tenant(none)`, `@@trail(audit)` and the app's own policies are the app's
    // business by construction — they are the three things a package cannot know.
    const root = tree('pmd-attrs', withModel([
      'model Token {',
      '  id      String  @id @default(uuid())',
      '  secret  String  @secret',
      '  label   String?',
      '  @@tenant(none)',
      '  @@trail(audit)',
      '  @@allow(read, ownerId == auth().id)',
      '}',
    ].join('\n')))

    expect(only(root, 'package-model-drift').findings).toEqual([])
  })

  test('realigning a column is not a change to it', () => {
    // The declaration is compared with runs of whitespace collapsed, because
    // this house aligns columns and a formatter pass is not a schema change.
    const root = tree('pmd-align', withModel([
      'model Token {',
      '  id String @id @default(uuid())',
      '  secret        String   @secret',
      '  label   String?   // what a person calls it',
      '}',
    ].join('\n')))

    expect(only(root, 'package-model-drift').findings).toEqual([])
  })

  test('a model the app does not declare at all is silent — that is the import', () => {
    // The whole point: import the file and the rule has nothing to compare,
    // because there is no second declaration to disagree with the first.
    const root = tree('pmd-imported', { ...CLEAN, ...KIT })
    expect(only(root, 'package-model-drift').findings).toEqual([])
  })

  // Two rules pulling against each other, reconciled here. `polymorphic-subject`
  // asks an app to constrain exactly this kind of column, and a package cannot
  // ship the constraint because it cannot know the app's set — so an app that
  // takes the advice must not be reported for having taken it.
  describe('a bare scalar tightened into a declared set', () => {
    const LOOSE = {
      ...DEP({
        'package.json': JSON.stringify({ name: '@acme/kit', exports: { './schema.lite': './db/kit.lite' } }),
        'db/kit.lite': [
          'model Event {',
          '  id           String  @id @default(uuid())',
          '  subjectType  String?',
          '}',
        ].join('\n'),
      }),
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*' } }),
    }
    const app = (name, line) => tree(`pmd-narrow-${name}`, {
      ...CLEAN, ...LOOSE,
      'db/schema.lite': SCHEMA +
        '\nenum Subject { Order Invoice }\n\nmodel Event {\n  id           String  @id @default(uuid())\n' +
        line + '\n}\n',
    })

    // A brace inside a note used to END the model: `declaredColumns` closes one
    // when its depth reaches zero, and it counted braces in comment text — so
    // every field after the note was invisible, and the rule compared half a
    // model against the package's whole one.
    //
    // The brace is UNBALANCED on purpose. A note carrying both nets to zero and
    // the depth never moves, so it proves nothing — which is what the first
    // version of these two rows did, passing either way.
    test('an unbalanced brace in a note does not end the model', () => {
      // The row that fires: under the old reading the model closes early, and
      // what the rule reports about a schema it can only half see is a finding
      // this schema does not deserve.
      const root = app('brace-note-clean',
        '  filler       String?   // …and closes like } this\n  subjectType  Subject?')
      expect(only(root, 'package-model-drift').findings).toEqual([])
    })

    test('…and real drift after such a note is still found', () => {
      // The control. It passes either way by design — its job is to show the
      // fix did not simply blind the rule, which is the other way to make the
      // row above green.
      const root = app('brace-note-drift',
        '  filler       String?   // …and closes like } this\n  subjectType  Subject')
      const { findings } = only(root, 'package-model-drift')
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toContain('subjectType')
    })

    test('an enum in place of the package’s String is not drift', () => {
      expect(only(app('enum', '  subjectType  Subject?'), 'package-model-drift').findings).toEqual([])
    })

    test('but dropping the ? is, because it refuses a write the package makes', () => {
      const { findings } = only(app('required', '  subjectType  Subject'), 'package-model-drift')
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toContain('subjectType')
    })

    test('and a different scalar is a change rather than a narrowing', () => {
      expect(only(app('scalar', '  subjectType  Int?'), 'package-model-drift').findings).toHaveLength(1)
    })

    test('an attribute the package declares still has to survive the narrowing', () => {
      // The narrowing is about the TYPE alone. Everything after it is compared
      // as before, or an attribute could be dropped by spelling the type as an
      // enum.
      expect(only(app('attr', '  subjectType  Subject? @default("Order")'), 'package-model-drift').findings).toHaveLength(1)
    })
  })

  test('a dependency that ships no .lite is skipped by name', () => {
    const root = tree('pmd-none', {
      ...CLEAN,
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/plain': '*' } }),
      'node_modules/@acme/plain/package.json': JSON.stringify({ name: '@acme/plain', exports: { '.': './index.js' } }),
    })
    expect(only(root, 'package-model-drift').skipped).toBeTruthy()
  })
})

describe('resources', () => {
  test('a .js in src/resources/ is an error', () => {
    const root = tree('r-js', { ...CLEAN, 'web/src/resources/helpers.js': 'export const x = 1\n' })
    const { findings } = only(root, 'resource-dir-mesa')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/\.mesa file/)
  })

  test('a resource with only a plain <script> is an error', () => {
    const root = tree('r-script', {
      ...CLEAN,
      'web/src/resources/Account.mesa': '<script>\n  export const accounts = 1\n</script>\n<div>hi</div>\n',
    })
    const { findings } = only(root, 'resource-script')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/script module/)
  })

  // Invariant 18 as amended (`FJS-D112`): the markup IS the model's default
  // form, so a resource that carries one must not be a finding. This is the
  // case the rule used to fail, and it is the shape every scaffolded page is
  // about to be written against.
  test('markup and an instance <script> beside the module script are fine', () => {
    const root = tree('r-form', {
      ...CLEAN,
      'web/src/resources/Account.mesa':
        "<script module>\n  import { createResource } from '@frontierjs/sierra/resource'\n" +
        "  export const accounts = createResource('accounts')\n</script>\n" +
        '<script>\n  let record = {}\n</script>\n<Form resource={accounts} {record} />\n',
    })
    expect(only(root, 'resource-script').findings).toEqual([])
  })

  test('a filename that is neither a model nor its own service noun is an error', () => {
    // The rule cannot tell a misnamed file from a legitimate Resource over no
    // model when the service pluralizes regularly from the filename — and it
    // should not try, because both are correct shapes. What it CAN say is that
    // this file matches neither.
    const root = tree('r-name', { ...CLEAN, 'web/src/resources/Prospect.mesa': resource('pipeline') })
    const { findings } = only(root, 'resource-file-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/no model named Prospect/)
    expect(findings[0].message).toMatch(/the service is 'pipeline'/)
  })

  test('a Resource over no model may take its service noun, singularized', () => {
    // basecamp's `Hub.mesa` is `createResource('hub')` and is correct — judging
    // against the schema alone refuses every cross-cutting resource an app has.
    const root = tree('r-noun', { ...CLEAN, 'web/src/resources/Hub.mesa': resource('hub') })
    expect(only(root, 'resource-file-name').findings).toEqual([])
  })

  test('a stated model must match the filename', () => {
    const root = tree('r-stated', {
      ...CLEAN,
      'web/src/resources/Alert.mesa': resource('alerts', `model: 'AlertRule'`),
    })
    const { findings } = only(root, 'resource-file-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/named Alert\.mesa/)
  })

  test('a lowercase plural filename says what it should be called', () => {
    const root = tree('r-lower', { ...CLEAN, 'web/src/resources/leads.mesa': resource('leads') })
    const { findings } = only(root, 'resource-file-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/should be Lead\.mesa/)
  })

  // ── a Resource over a VIEW ─────────────────────────────────────────────────
  //
  // `FJS-999` closed the gap that made one possible, and the rule then reported
  // `example`'s first one twice over: it read the `model:` out of a DOC COMMENT
  // explaining the convention, and it knew only models, so a legitimate
  // projection resource had nowhere to be correct.

  const VIEW = `
view revenueByStatus {
  status String
  total  Int
  @@sql("SELECT status, SUM(id) AS total FROM lead GROUP BY status")
  @@gate(5)
  @@tenant(none)
}
`

  test('a Resource over a view takes its service noun, and states the view', () => {
    // A projection is named like an accessor — `revenueByStatus` — so no
    // PascalCase filename can BE its name, which is Invariant 19's second half
    // with a declaration behind it rather than nothing.
    const root = tree('r-view', {
      ...CLEAN,
      'db/schema.lite': SCHEMA + VIEW,
      'web/src/resources/Revenue.mesa': resource('revenue', `model: 'revenueByStatus'`),
    })
    expect(only(root, 'resource-file-name').findings).toEqual([])
  })

  test('a singular ending in a bare s passes both rules a generator is graded by', () => {
    // `fli make:resource Lens` wrote this file and the next `fli check` refused
    // it as `Len.mesa`, failing CI on generated code (`FJS-1421`).
    const root = tree('r-lens', {
      ...CLEAN,
      'db/schema.lite': 'model Lens { id Int @id }\n',
      'web/src/resources/Lens.mesa': resource('lenses', `model: 'Lens'`),
    })
    expect(only(root, 'resource-file-name').findings).toEqual([])
    expect(only(root, 'model-name-plural').findings).toEqual([])
  })

  test('and it is still judged — a name the service does not give is an error', () => {
    // The control. Without it the branch above is "a view states anything and
    // the rule stops looking", which passes every misnamed projection file.
    const root = tree('r-view-bad', {
      ...CLEAN,
      'db/schema.lite': SCHEMA + VIEW,
      'web/src/resources/Ledger.mesa': resource('revenue', `model: 'revenueByStatus'`),
    })
    const { findings } = only(root, 'resource-file-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/Revenue\.mesa/)
  })

  test('a model: quoted in a comment is not this file\'s declaration', () => {
    // The rule matched the whole file, so a resource explaining the convention
    // — `createResource('lenses', { model: 'Lens' })` in its own doc comment —
    // was reported as naming a model it does not use.
    const root = tree('r-comment', {
      ...CLEAN,
      'web/src/resources/Lead.mesa':
        `<script module>\n  // The escape a service that does not pluralize takes:\n` +
        `  //   createResource('lenses', { model: 'Lens' })\n` +
        `  import { createResource } from '@frontierjs/sierra/resource'\n` +
        `  export const leads = createResource('leads')\n</script>\n`,
    })
    expect(only(root, 'resource-file-name').findings).toEqual([])
  })

  test('and a real stated model is still read, one line below a comment', () => {
    // The pair: blanking comments must not blank the declaration.
    const root = tree('r-comment-real', {
      ...CLEAN,
      'web/src/resources/Alert.mesa':
        `<script module>\n  // Named for the model, which is not the service noun.\n` +
        `  import { createResource } from '@frontierjs/sierra/resource'\n` +
        `  export const alerts = createResource('alerts', { model: 'AlertRule' })\n</script>\n`,
    })
    const { findings } = only(root, 'resource-file-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/states model: 'AlertRule'/)
  })

  test('two Resources in one file is an error', () => {
    const root = tree('r-two', {
      ...CLEAN,
      'web/src/resources/Lead.mesa':
        `<script module>\n  import { createResource } from '@frontierjs/sierra/resource'\n` +
        `  export const leads = createResource('leads')\n` +
        `  export const tags  = createResource('tags')\n</script>\n`,
    })
    const { findings } = only(root, 'resource-one-per-file')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/leads, tags/)
  })
})

describe('the silent config hazards', () => {
  test('a vite config with no strictPort is an error', () => {
    const root = tree('v-port', {
      ...CLEAN,
      'web/config/vite.config.js': 'export default { server: { port: 8010 } }\n',
    })
    const { findings } = only(root, 'vite-strict-port')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/hops to the next free port/)
  })

  // The flag is a property of the config a surface RETURNS, so a config that
  // hands its server block to a factory is graded by what the factory returns.
  test('a vite config whose factory sets strictPort is clean', () => {
    const root = tree('v-port-factory', {
      ...CLEAN,
      'web/config/factory.js': 'export const make = () => ({ server: { port: 8010, strictPort: true } })\n',
      'web/config/vite.config.js': `import { make } from './factory.js'\nexport default make()\n`,
    })
    expect(only(root, 'vite-strict-port').findings).toEqual([])
  })

  test('a vite config whose factory leaves strictPort off is an error', () => {
    const root = tree('v-port-factory-off', {
      ...CLEAN,
      'web/config/factory.js': 'export const make = () => ({ server: { port: 8010 } })\n',
      'web/config/vite.config.js': `import { make } from './factory.js'\nexport default make()\n`,
    })
    expect(only(root, 'vite-strict-port').findings).toHaveLength(1)
  })

  test('the word in a comment is not the flag, and a function export is called', () => {
    const root = tree('v-port-comment', {
      ...CLEAN,
      'web/config/vite.config.js': `// strictPort\nexport default () => ({ server: { port: 8010 } })\n`,
    })
    expect(only(root, 'vite-strict-port').findings).toHaveLength(1)
    const fn = tree('v-port-fn', {
      ...CLEAN,
      'web/config/vite.config.js': `export default ({ mode }) => ({ server: { strictPort: mode === 'development' } })\n`,
    })
    expect(only(fn, 'vite-strict-port').findings).toEqual([])
  })

  test('a config that cannot be loaded is graded by its text', () => {
    const root = tree('v-port-unloadable', {
      ...CLEAN,
      'web/config/vite.config.js': `import 'not-a-package-anywhere'\nexport default { server: { strictPort: true } }\n`,
      'widgets/config/vite.config.js': `import 'not-a-package-anywhere'\nexport default { server: { port: 8200 } }\n`,
    })
    const { findings } = only(root, 'vite-strict-port')
    expect(findings.map(f => relative(root, f.file))).toEqual(['widgets/config/vite.config.js'])
  })

  test('a surface script under dev:<dir> with none named for the dir is an error (FJS-D1083)', () => {
    const root = tree('surface-script', {
      ...CLEAN,
      'api/index.ts': '',
      'web/index.html': '',
      'package.json': JSON.stringify({ scripts: { 'dev:api': 'bun run api/index.ts', 'dev:web': 'cd web && vite', web: 'vite' } }),
    })
    const { findings } = only(root, 'surface-script')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/^`dev:api` starts api\/ and no `api` script does/)

    const named = tree('surface-script-named', {
      ...CLEAN,
      'api/index.ts': '',
      'package.json': JSON.stringify({ scripts: { api: 'bun run api/index.ts' } }),
    })
    expect(only(named, 'surface-script').findings).toEqual([])
  })

  // Port 0 as well as a fixed one: port 0 fixed the collision and left the
  // profile, the sweep and the orphan to every copy to learn again.
  test('a drive that launches Chrome itself is an error, whatever port it asks for', () => {
    for (const port of ['9222', '0']) {
      const root = tree(`cdp-own-${port}`, {
        ...CLEAN,
        'web/test/verify-leads.mjs': `spawn(CHROME, ['--headless=new', '--remote-debugging-port=${port}'])\n`,
      })
      const { findings } = only(root, 'drive-opens-chrome')
      expect(findings).toHaveLength(1)
      expect(findings[0].line).toBe(1)
      expect(findings[0].message).toMatch(/openChrome\(\)/)
    }
  })

  test('in the repo run it reads nested drive directories and bench/, and leaves a nested app to its own run', () => {
    const launch = "spawn(CHROME, ['--remote-debugging-port=0'])\n"
    const root = tree('cdp-repo', {
      'packages/store/test/browser/verify-studio.mjs': launch,
      'packages/store/bench/studio-sidebar.mjs':       launch,
      // A page that reports through the dumped DOM has no port to pin.
      'packages/css/test/run.js':                      "spawnSync(bin, ['--headless', '--dump-dom', url])\n",
      'packages/fleet/db/schema.lite':                 'model Server { id Integer @id }\n',
      'packages/fleet/web/test/verify.mjs':            launch,
    })
    const { findings } = only(root, 'drive-opens-chrome', { scope: 'repo' })
    expect(findings.map(f => relative(root, f.file)).sort())
      .toEqual(['packages/store/bench/studio-sidebar.mjs', 'packages/store/test/browser/verify-studio.mjs'])
    // …and the app's own run is where its drive is graded.
    expect(only(join(root, 'packages/fleet'), 'drive-opens-chrome').findings).toHaveLength(1)
  })

  // FJS-4242: a gate cloned the app under a gitignored folder and linked the
  // framework checkout beside it, and the app's check graded both — 344 errors
  // from packages it does not own.
  test('a gitignored folder and a directory link out of the tree are not graded', () => {
    const launch  = "spawn(CHROME, ['--remote-debugging-port=0'])\n"
    const outside = tree('cdp-outside', { 'packages/x/test/verify.mjs': launch, 'packages/x/test/a.test.js': 'test()\n' })
    const root = tree('cdp-owned', {
      ...CLEAN,
      '.gitignore':                          'measure/results/\n',
      'web/test/verify.mjs':                 launch,
      'measure/results/run/web/test/v.mjs':  launch,
    })
    symlinkSync(outside, join(root, 'framework'))
    const files = () => only(root, 'drive-opens-chrome').findings.map(f => relative(root, f.file))
    // No repository: the link is still not the tree's.
    expect(files().filter(f => f.startsWith('framework'))).toEqual([])
    spawnSync('git', ['init', '-q'], { cwd: root })
    expect(files()).toEqual(['web/test/verify.mjs'])
  })

  // `FJS-2277`: a literal ignores the branch offset, so the drive passes against
  // the parent's server. The negatives are what the text pattern must not trip on.
  test('a port literal in a test dir is an error, at the line, and the fixtures beside it are not', () => {
    const root = tree('port-literal', {
      ...CLEAN,
      'api/test/serve.test.ts':
        "const memory = 8192\n" +
        "const sink = Bun.serve({ port: 7123, fetch })\n" +
        "const BASE = process.env.FRONTIER_API_URL ?? 'http://localhost:8110'\n" +
        "// listen on 8110 -- a comment is prose\n" +
        "const API = `http://localhost:${await portFor(import.meta.url, 'be')}`\n" +
        "const tooling = 'http://localhost:5503'\n" +
        "const moved = 'http://localhost:18110'\n",
      'web/src/dev.js': "const PORT = 8110\n",
    })
    const { findings } = only(root, 'test-port-literal')
    expect(findings.map(f => f.line)).toEqual([2, 3])
    expect(findings[0].message).toMatch(/portFor\(\)/)
    expect(findings.every(f => f.file.endsWith('serve.test.ts'))).toBe(true)
  })

  // `port` inside `export` let a UUID's `-8000-` group read as port 8000 (ELA's
  // Graph stand-in tenant id). The word is read, and a number joined to a hyphen is not.
  test('port is a word, not a substring, and a UUID group is not a port', () => {
    const root = tree('port-literal-word', {
      ...CLEAN,
      'api/test/standin.ts':
        "export const TENANT_ID = '00000000-0000-4000-8000-00000000e1a0'\n" +
        "import { report } from './fixtures/7123.js'\n" +
        "const supported = [7200, 8300]\n" +
        "const apiPort = 8120\n" +
        "const API_PORT = 8121\n" +
        "fetch('http://localhost:8122/' + '00000000-0000-4000-8000-00000000e1a0')\n",
    })
    const { findings } = only(root, 'test-port-literal')
    expect(findings.map(f => [f.line, f.message.match(/port (\d+)/)?.[1]])).toEqual([[4, '8120'], [5, '8121'], [6, '8122']])
  })

  // The env: port and env: shared db rows: a drive `fli prove` cannot queue
  // because it never said what it binds.
  test('a drive reaching its port block or db/ undeclared is an error, read one import deep', () => {
    const root = tree('drive-holds', {
      'package.json': JSON.stringify({ name: 'app', scripts: {
        'verify':        'node web/test/verify.mjs',
        'verify:held':   'bun web/test/verify-held.mjs',
        'verify:direct': 'bun web/test/verify-direct.mjs',
        'verify:prose':  'bun web/test/verify-prose.mjs',
      } }),
      'web/test/lib/preflight.mjs': "export const API = await portFor(import.meta.url, 'be', { env: 'dev' })\n",
      'web/test/verify.mjs':        "import { API } from './lib/preflight.mjs'\n",
      'web/test/verify-held.mjs':
        "export const holds = ['ports', 'db']\nimport { API } from './lib/preflight.mjs'\nopen('../../db/shop.db')\n",
      'web/test/verify-direct.mjs':
        "const reg = new Database(new URL('../../db/registry.db', import.meta.url).pathname)\n",
      'web/test/verify-prose.mjs':
        "// reads db/shop.db and portFor(\nassert(ok, 'the row is in db/app.db')\n",
    })
    const { findings } = only(root, 'drive-holds')
    expect(findings.map(f => [relative(root, f.file), f.line, f.message.match(/holds = \[[^\]]*\]/)[0]])).toEqual([
      ['web/test/verify.mjs',        1, "holds = ['ports']"],
      ['web/test/verify-direct.mjs', 1, "holds = ['db']"],
    ])
    expect(findings[0].message).toMatch(/web\/test\/lib\/preflight\.mjs:1/)
  })

  test('a held name outside the closed set is an error at the declaration', () => {
    const root = tree('drive-holds-name', {
      'package.json': JSON.stringify({ name: 'app', scripts: { 'verify': 'bun test/verify.mjs' } }),
      'test/verify.mjs': "// header\nexport const holds = ['ports', 'chrome']\n",
    })
    const { findings } = only(root, 'drive-holds')
    expect(findings.map(f => f.line)).toEqual([2])
    expect(findings[0].message).toMatch(/"chrome"/)
  })

  test('in the repo run a nested app\'s drives are left to its own run', () => {
    const drive = "import { P } from './p.mjs'\n"
    const root = tree('drive-holds-repo', {
      'package.json':                     JSON.stringify({ workspaces: ['packages/*'] }),
      'packages/store/package.json':      JSON.stringify({ name: 'store', scripts: { 'verify:studio': 'bun test/verify.mjs' } }),
      'packages/store/test/verify.mjs':   drive,
      'packages/store/test/p.mjs':        "export const P = process.env.FRONTIER_PORT_API\n",
      'packages/fleet/db/schema.lite':    'model Server { id Integer @id }\n',
      'packages/fleet/package.json':      JSON.stringify({ name: 'fleet', scripts: { 'verify': 'bun web/test/verify.mjs' } }),
      'packages/fleet/web/test/verify.mjs': drive,
      'packages/fleet/web/test/p.mjs':    "export const P = await portFor(import.meta.url, 'be')\n",
    })
    expect(only(root, 'drive-holds', { scope: 'repo' }).findings.map(f => relative(root, f.file)))
      .toEqual(['packages/store/test/verify.mjs'])
    expect(only(join(root, 'packages/fleet'), 'drive-holds').findings).toHaveLength(1)
  })

  // A collected test runs beside every other suite on the machine, so a fixed
  // port or a real Chrome is a failure filed as environment.
  test('a collected test binding a fixed port or launching Chrome is an error', () => {
    const root = tree('not-hermetic', {
      'package.json':               JSON.stringify({ name: 'app' }),
      'api/test/block.test.ts':     "const PORT = await portFor(import.meta.url, 'be', { service: 7 })\n",
      'api/test/literal.test.ts':   "// header\nconst s = Bun.serve({ fetch, port: 3011 })\n",
      'api/test/listen.test.js':    "server.listen(4000)\n",
      'api/test/browser.test.js':   "const b = await openChrome()\n",
      'api/test/probe.test.js':     "const CHROME = findChrome()\n",
      'api/test/mocked.test.ts':    "import { mock } from 'bun:test'\nmock.module('../src/mail.ts', () => ({}))\n",
      'api/test/hermetic.test.ts':
        "const s = Bun.serve({ port: 0, fetch })\n" +
        "await handler(new Request('http://localhost:8110/x'))\n" +
        "await fetch(`http://localhost:${s.port}/`)\n" +
        "await portFor(join(scratch, 'api'), 'be', { lockFile })\n" +
        "const fixture = \"await portFor(import.meta.url, 'be'); Bun.serve({ port: 7123 })\"\n" +
        "// openChrome() and findChrome() are the drive's\n" +
        "await expect(openChrome({ args })).rejects.toThrow(/own flag/)\n" +
        "expect(findChrome({ ...world })).toBe(null)\n" +
        "process.env.FRONTIER_PORT_BE = '8120'\n",
      'api/test/fixtures/served.test.js': "Bun.serve({ port: 8000 })\n",
      'api/test/verify.spec.mjs':   "const b = await openChrome()\n",
    })
    const { findings } = only(root, 'test-not-hermetic')
    expect(findings.map(f => [relative(root, f.file), f.line, f.message.match(/test (.+?), so/)[1]])).toEqual([
      ['api/test/block.test.ts',   1, "asks for this checkout's port block"],
      ['api/test/browser.test.js', 1, 'launches Chrome'],
      ['api/test/listen.test.js',  1, 'binds a literal port'],
      ['api/test/literal.test.ts', 2, 'binds a literal port'],
      ['api/test/mocked.test.ts',  2, 'mocks a module for the whole bun process'],
      ['api/test/probe.test.js',   1, 'launches Chrome'],
    ])
    expect(findings[0].message).toMatch(/port: 0.*specs\//s)
  })

  test('in the repo run a nested app\'s collected tests are left to its own run', () => {
    const test = "await portFor(import.meta.url, 'be')\n"
    const root = tree('not-hermetic-repo', {
      'packages/store/package.json':       JSON.stringify({ name: 'store' }),
      'packages/store/test/a.test.js':     test,
      'packages/fleet/db/schema.lite':     'model Server { id Integer @id }\n',
      'packages/fleet/package.json':       JSON.stringify({ name: 'fleet' }),
      'packages/fleet/api/test/a.test.ts': test,
    })
    expect(only(root, 'test-not-hermetic', { scope: 'repo' }).findings.map(f => relative(root, f.file)))
      .toEqual(['packages/store/test/a.test.js'])
    expect(only(join(root, 'packages/fleet'), 'test-not-hermetic').findings).toHaveLength(1)
  })

  test('the clean tree has a collected test, and it is hermetic', () => {
    const { findings, skipped } = only(tree('not-hermetic-clean', CLEAN), 'test-not-hermetic')
    expect(skipped).toEqual([])
    expect(findings).toEqual([])
  })

  // A package timeout and an inline one are two answers to how long a test may
  // take; with no package timeout an inline one is the only answer.
  test('an inline timeout in a package that sets its own is a warning', () => {
    const root = tree('timeout-inline', {
      'package.json':          JSON.stringify({ name: 'app', scripts: { test: 'bun test --timeout=20000' } }),
      'api/test/slow.test.ts':
        "test('builds', async () => {\n  await build()\n}, 60_000)\n" +
        "it('options', { timeout: 9000 }, () => {})\n" +
        "beforeAll(async () => { await boot() }, BOOT_MS * 2)\n" +
        "test.each([[1], [2]])('row %d', n => {}, 5000)\n",
      'api/test/fine.test.ts':
        "test('plain', () => { expect(f(1, 2, 3)).toBe(6) })\n" +
        "test('a job timeout is not a test timeout', () => q.dispatch(job, { timeout: 50 }))\n" +
        "const re = test('x', () => [...s.matchAll(/a(b/g)], 'not a timeout')\n" +
        "const fixture = \"test('x', fn, 1000)\"\n",
      'tools/package.json':    JSON.stringify({ name: 'tools', scripts: { test: 'bun test' } }),
      'tools/test/own.test.js': "test('slow', fn, 30000)\n",
      'kit/package.json':      JSON.stringify({ name: 'kit', scripts: { test: 'vitest run' } }),
      'kit/vitest.config.js':  'export default { test: { testTimeout: 30000 } }\n',
      'kit/test/a.test.js':    "it('slow', fn, 45000)\n",
    })
    const { findings } = only(root, 'test-timeout-inline')
    expect(findings.map(f => [relative(root, f.file), f.line, f.message.match(/timeout \((.+?)\)/)[1]])).toEqual([
      ['api/test/slow.test.ts', 1, '60_000'],
      ['api/test/slow.test.ts', 4, '9000'],
      ['api/test/slow.test.ts', 5, 'BOOT_MS * 2'],
      ['api/test/slow.test.ts', 6, '5000'],
      ['kit/test/a.test.js',    1, '45000'],
    ])
    expect(findings[0].message).toMatch(/`--timeout` in its `test` script/)
    expect(findings[4].message).toMatch(/`testTimeout` in vitest\.config\.js/)
  })

  test('with no package timeout the rule skips and says why', () => {
    const root = tree('timeout-inline-none', {
      'package.json':          JSON.stringify({ name: 'app', scripts: { test: 'bun test' } }),
      'api/test/slow.test.ts': "test('builds', fn, 60_000)\n",
    })
    expect(only(root, 'test-timeout-inline')).toMatchObject({ findings: [], skipped: [{ why: 'no package sets a test timeout' }] })
  })

  test('a port literal is excused by an allowance keyed to the file, with its reason', () => {
    const root = tree('port-literal-allow', {
      ...CLEAN,
      'api/test/data.test.ts': "await app.create({ port: 8443 })\n",
    })
    const { findings } = only(root, 'test-port-literal')
    expect(findings).toHaveLength(1)
    const run = runChecks({ root, only: ['test-port-literal'], allow: { 'test-port-literal:api/test/data.test.ts': 'a column value' } })
    expect(run.findings).toHaveLength(0)
    expect(run.allowed).toHaveLength(1)
  })

  test('a commented body tag ABOVE the real one is an error, at the mention', () => {
    const root = tree('b-comment', {
      ...CLEAN,
      'web/index.html': '<!doctype html>\n<!--\n  a theme goes on <body>\n-->\n<body></body>\n',
    })
    const { findings } = only(root, 'body-tag-in-comment')
    expect(findings).toHaveLength(1)
    // The mention, not the comment it sits in — that is the token to delete.
    expect(findings[0].line).toBe(3)
  })

  test('a body tag outside a comment is fine', () => {
    expect(only(tree('b-ok', CLEAN), 'body-tag-in-comment').findings).toEqual([])
  })

  // `FJS-329`. Vite injects at the FIRST textual match, so a mention below the
  // real tag is already too late to do harm — and flagging it made this rule
  // fire on a file that documents its own markup. A check that cries wolf is
  // the failure the engine exists to prevent.
  test('a commented body tag BELOW the real one is not a finding', () => {
    const root = tree('b-below', {
      ...CLEAN,
      'web/index.html':
        '<!doctype html>\n<body>\n<!--\n  the scripts below are inside <body>, so the shell renders into a div\n-->\n<div id="app"></div>\n</body>\n',
    })
    expect(only(root, 'body-tag-in-comment').findings).toEqual([])
  })

  test('a file whose ONLY body tag is commented is still an error', () => {
    const root = tree('b-only', {
      ...CLEAN,
      'web/index.html': '<!doctype html>\n<!--\n  <body> goes here eventually\n-->\n<div id="app"></div>\n',
    })
    expect(only(root, 'body-tag-in-comment').findings).toHaveLength(1)
  })

  test('a closing tag is not the injection point, so it is not a match', () => {
    const root = tree('b-closing', {
      ...CLEAN,
      'web/index.html': '<!doctype html>\n<!--\n  everything before </body>\n-->\n<body></body>\n',
    })
    expect(only(root, 'body-tag-in-comment').findings).toEqual([])
  })
})

// ─── surface-src ──────────────────────────────────────────────────────────────

describe('surface-src', () => {
  test('a surface with every file at its root is a finding', () => {
    // `example`'s measured shape: api/app.ts, api/db.ts, api/gate.ts and the
    // rest beside them, with no src/ and no entry. It passed `app-layout` and
    // `surface-config` — both of which it satisfies — for as long as it existed.
    const root = tree('ss-flat', without('api/', {
      'api/config/junction.config.js': 'export default {}\n',
      'api/app.ts':                    '// api\n',
      'api/db.ts':                     '// db\n',
    }))
    const { findings } = only(root, 'surface-src')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/api\/ has no src\//)
    // The names are in the message: "no src/" is a shape, and what the reader
    // needs is which files it is talking about.
    expect(findings[0].message).toMatch(/app\.ts/)
  })

  test('a stray module beside src/ is a finding, and the entry is not', () => {
    const root = tree('ss-stray', { ...CLEAN, 'api/seed.ts': '// seed\n' })
    const { findings } = only(root, 'surface-src')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/api\/seed\.ts$/)
  })

  test('a directory of loaded source beside src/ is a finding (FJS-1268)', () => {
    // `api/notifications/` was where the notifications loader probed first, and
    // a directory of application source at the surface root reported nothing.
    const root = tree('ss-dir', { ...CLEAN, 'api/notifications/ShiftReminder.notification.ts': '// n\n' })
    const { findings } = only(root, 'surface-src')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/api\/notifications$/)
    expect(findings[0].message).toMatch(/api\/src\/notifications/)
  })

  test('a surface with no src/ and only a loaded directory is a finding too', () => {
    const root = tree('ss-dir-flat', without('api/', {
      'api/config/junction.config.js': 'export default {}\n',
      'api/services/x.service.ts':     '// s\n',
    }))
    const { findings } = only(root, 'surface-src')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/api\/ has no src\/.*services/)
  })

  test('a directory that is not a loader\'s is left alone', () => {
    const root = tree('ss-dir-ok', { ...CLEAN, 'api/deploy/Dockerfile': 'FROM scratch\n' })
    expect(only(root, 'surface-src').findings).toEqual([])
  })

  test('a config file at the surface root belongs to surface-config, not here', () => {
    // Two rules pointing at one file teaches the reader to skip both.
    const root = tree('ss-config', {
      ...CLEAN,
      'web/vite.config.js': 'export default { server: { strictPort: true } }\n',
    })
    expect(only(root, 'surface-src').findings).toEqual([])
    expect(only(root, 'surface-config').findings).toHaveLength(1)
  })

  test('a surface entered through index.html has no root script and does not fire', () => {
    // web/ and widgets/ are two of the four surfaces and neither has an entry
    // script. A rule that read "no entry beside src/" as a finding would fire
    // on the normal case for half of them.
    expect(only(tree('ss-html', CLEAN), 'surface-src').findings).toEqual([])
  })

  test('a surface directory with nothing in it is skipped, not passed', () => {
    const root = tree('ss-empty', { 'db/schema.lite': SCHEMA, 'web/.keep': '' })
    const { findings, skipped } = only(root, 'surface-src')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('what the runner reports about itself', () => {
  test('a rule with nothing to look at is skipped, not passed', () => {
    const root = tree('bare', { 'db/schema.lite': SCHEMA, 'api/app.ts': '// api\n' })
    const { findings, skipped } = runChecks({ root, only: ['vite-strict-port', 'resource-file-name'] })
    expect(findings).toEqual([])
    expect(skipped.map(s => s.rule).sort()).toEqual(['resource-file-name', 'vite-strict-port'])
  })

  test('an allowance moves a finding aside and keeps its reason', () => {
    const root = tree('allowed', {
      ...CLEAN,
      'web/config/vite.config.js': 'export default { server: { port: 8010 } }\n',
    })
    const { findings, allowed, stale } = runChecks({
      root, only: ['vite-strict-port'],
      allow: { 'vite-strict-port:web/config/vite.config.js': 'the drive starts it on a claimed port' },
    })
    expect(findings).toEqual([])
    expect(allowed).toHaveLength(1)
    expect(allowed[0].why).toMatch(/claimed port/)
    expect(stale).toEqual([])
  })

  test('an allowance nothing used is reported as stale', () => {
    const { stale } = runChecks({
      root: tree('stale', CLEAN), only: ['vite-strict-port'],
      allow: { 'vite-strict-port:web/config/vite.config.js': 'fixed long ago' },
    })
    // An exception that outlives the thing it excused is an unenforced rule
    // nobody knows is unenforced.
    expect(stale).toEqual(['vite-strict-port:web/config/vite.config.js'])
  })

  test('findApps finds a schema, and does not descend into node_modules', () => {
    tree('apps/one', CLEAN)
    tree('apps/node_modules/pkg', { 'db/schema.lite': SCHEMA })
    const found = findApps(join(ROOT, 'apps')).map(p => p.replace(ROOT + '/', ''))
    expect(found).toEqual(['apps/one'])
  })
})

// A web-only app is a whole project (`app-layout`'s own comment says so), and
// a root with no db/ is where `mesa-compiles` passed a .mesa that does not
// parse as "✓ 0 rule(s) checked" (`FJS-1617`).
describe('an app root with no schema (FJS-1617)', () => {
  const WEB_ONLY = {
    'package.json':                 '{ "name": "web-only" }\n',
    'web/config/sierra.config.js':  'export default {}\n',
    'web/src/routes/index.mesa':    '<h1>hi</h1>\n',
    'web/src/Broken.mesa':          '<script>\nconst a = (\n</script>\n\n<p>x</p>\n',
  }
  const installSierra = root => {
    mkdirSync(join(root, 'web', 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'sierra'), join(root, 'web', 'node_modules', '@frontierjs', 'sierra'))
  }

  test('mesa-compiles runs, and finds the .mesa that does not parse', () => {
    const root = tree('web-only', WEB_ONLY)
    installSierra(root)
    const r = only(root, 'mesa-compiles')
    expect(r.skipped).toEqual([])
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].file).toMatch(/Broken\.mesa$/)
  })

  // orion's flow page did not compile for two days with this rule green (FJS-3352).
  test('mesa-compiles follows a mount to a package directory outside src/', () => {
    const root = tree('web-mount', {
      'package.json':                     '{ "name": "web-mount" }\n',
      'web/config/sierra.config.js':      'export default {}\n',
      'web/src/routes/index.mesa':        '<h1>hi</h1>\n',
      'web/src/routes/section.mount.js':  "export default new URL('../../../pkg/routes/', import.meta.url)\n",
      'pkg/routes/Broken.mesa':           WEB_ONLY['web/src/Broken.mesa'],
    })
    installSierra(root)
    const r = only(root, 'mesa-compiles')
    expect(r.skipped).toEqual([])
    expect(r.findings.map(f => f.file)).toEqual([expect.stringMatching(/pkg\/routes\/Broken\.mesa$/)])
  })

  test('the surface rules run over it rather than skipping as not an app root', () => {
    const root = tree('web-only-rules', WEB_ONLY)
    for (const id of ['app-layout', 'surface-config', 'surface-src'])
      expect(only(root, id).skipped).toEqual([])
  })

  test('a bare package.json with no surface beside it is still not an app root', () => {
    const root = tree('pkg-only', { 'package.json': '{ "name": "lib" }\n', 'src/index.js': '\n' })
    expect(only(root, 'mesa-compiles').skipped[0]?.why).toMatch(/not an app root/)
  })

  test('the rules about the schema skip, and say it is the schema that is missing', () => {
    const root = tree('web-only-db', WEB_ONLY)
    for (const id of ['migration-history', 'log-db-unbound'])
      expect(only(root, id).skipped[0]?.why).toMatch(/no db\/schema\.lite/)
  })
})

describe('the desktop surface (FJS-D263)', () => {
  test('a desktop-only project is an app, not a fixture', () => {
    const root = tree('d-only', {
      'db/schema.lite':                     SCHEMA,
      'desktop/config/desktop.config.js':   'export default {}\n',
      'desktop/src/routes/index.mesa':      '<h1>hi</h1>\n',
    })
    const r = only(root, 'app-layout')
    expect(r.skipped).toEqual([])
    expect(r.findings).toEqual([])
  })

  // The control for the row above: the same schema with nothing beside it is
  // the fixture case, so a rule that never skipped would not pass both.
  test('the same schema with no surface beside it is still skipped', () => {
    const root = tree('d-none', { 'db/schema.lite': SCHEMA })
    expect(only(root, 'app-layout').skipped[0]?.why).toMatch(/desktop\//)
  })

  // A rule that reads client source must reach a desktop app's own src/, or a
  // desktop-only app is a surface every source rule is blind to.
  test('a source rule reads desktop/src as it reads web/src', () => {
    const body = `<script>\n  import { page, goto } from '@frontierjs/sierra/router'\n  const p = page.path\n</script>\n`
    expect(only(tree('d-src', { 'desktop/src/routes/a.mesa': body }), 'page-path-retired').findings.length).toBe(1)
    expect(only(tree('w-src', { 'web/src/routes/a.mesa': body }),     'page-path-retired').findings.length).toBe(1)
  })
})

describe('the widget surface', () => {
  test('a widgets-only project is a whole project, not a broken one', () => {
    // No api/, no web/. The product is the embeddable scripts; a rule that
    // demands the other two surfaces here would be turned off rather than obeyed.
    const root = tree('w-only', {
      'db/schema.lite':                  SCHEMA,
      'widgets/config/vite.config.js':   'export default { server: { strictPort: true } }\n',
      'widgets/src/embeds/Booking.mesa': '<button>book</button>\n',
    })
    expect(only(root, 'app-layout').findings).toEqual([])
    expect(only(root, 'widget-entry-name').findings).toEqual([])
  })

  test('widgets inside web/ are a surface in the wrong place', () => {
    // Silent when wrong: they build with the SPA, share its port and its
    // release, and the first symptom is a widget shipping when the app does.
    const root = tree('w-nested', { ...CLEAN, 'web/src/embeds/Booking.mesa': '<button>b</button>\n' })
    const { findings } = only(root, 'app-layout')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/peer of web\//)
  })

  test('a lowercase widget name is an error, because it is also the tag', () => {
    const root = tree('w-case', { ...CLEAN, 'widgets/src/embeds/booking.mesa': '<button>b</button>\n' })
    const { findings } = only(root, 'widget-entry-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/no dash/)
  })

  test('a directory of components with no index builds nothing, and says so', () => {
    // Discovery is per directory. Without an index this is another widget's
    // parts — correct for `Shared/`, and wrong for a widget half-written.
    const root = tree('w-noindex', { ...CLEAN, 'widgets/src/embeds/Chat/Bubble.mesa': '<p></p>\n' })
    const { findings } = only(root, 'widget-entry-name')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/no index\.mesa/)
  })

  test('a widget with parts is one widget', () => {
    // CLEAN already carries LeadForm/index.mesa + Field.mesa. The assertion is
    // that the part does not fire anything — it is not a widget with a bad name.
    expect(only(tree('w-parts', CLEAN), 'widget-entry-name').findings).toEqual([])
  })
})

describe('the site surface', () => {
  test('a site-only project is a whole project', () => {
    // db/ + api/ + site/ and no SPA: a project whose whole product is a public
    // site with live islands is a normal FrontierJS project.
    const root = tree('s-only', {
      'db/schema.lite':             SCHEMA,
      'site/config/sierra.config.js': "export default { target: 'static' }\n",
      'site/config/vite.config.js':   'export default { server: { strictPort: true } }\n',
      'site/src/routes/index.mesa':   '<h1>hi</h1>\n',
    })
    expect(only(root, 'app-layout').findings).toEqual([])
    expect(only(root, 'surface-config').findings).toEqual([])
  })

  test("a `target: 'static'` config inside web/ is a surface in the wrong place", () => {
    // The one folded surface that reads as reasonable while it is written: a
    // second config beside the first looks like two targets of one app. Four
    // answers differ, and the OUTPUT is the decisive one — one Vite root means
    // the site's dist/ sits inside the SPA's, and `vite build` empties outDir.
    const root = tree('s-nested', {
      ...CLEAN,
      'web/config/sierra.static.config.js':
        "export default { target: 'static', routesDir: 'src/public-site' }\n",
    })
    const { findings } = only(root, 'app-layout')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/prerendered site inside web\//)
    expect(findings[0].message).toMatch(/empties outDir/)
  })

  test('the SPA\'s own config is not a static site, whatever else it says', () => {
    // The rule reads `target:` and nothing else. A config mentioning the word
    // static in a comment or a path must not fire it, or the rule is noise.
    const root = tree('s-spa', {
      ...CLEAN,
      'web/config/sierra.config.js':
        "// static assets live in public/\nexport default { target: 'spa' }\n",
    })
    expect(only(root, 'app-layout').findings).toEqual([])
  })

  test('site/ keeps its configuration in config/, like every other surface', () => {
    const root = tree('s-stray', {
      'db/schema.lite':             SCHEMA,
      'site/sierra.config.js':      "export default { target: 'static' }\n",
      'site/src/routes/index.mesa': '<h1>hi</h1>\n',
    })
    const { findings } = only(root, 'surface-config')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/site\/config\//)
  })
})

describe('the extension surface', () => {
  test('an extension-only project is a whole project', () => {
    const root = tree('e-only', {
      'db/schema.lite':                    SCHEMA,
      'extension/config/jetty.config.js':  'export default { name: "x" }\n',
      'extension/src/harbor/index.js':     '// harbor\n',
    })
    expect(only(root, 'app-layout').findings).toEqual([])
  })

  test('an extension inside web/ is a surface in the wrong place', () => {
    // `src/harbor/` is jetty's service worker and belongs to nothing else, so
    // it is the one marker that cannot mean something in another realm.
    const root = tree('e-nested', { ...CLEAN, 'web/src/harbor/index.js': '// harbor\n' })
    const { findings } = only(root, 'app-layout')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/MANIFEST/)
  })
})

describe('home-path-literal', () => {
  test('this machine\'s home is a finding, a placeholder home is not', () => {
    // The finding is paired with placeholders that must stay silent, or a rule
    // returning nothing would pass.
    const home = homedir()
    const root = tree('home-path', {
      'bench/run.mjs':     `const R = '${home}/code/repo'\n`,
      'test/fixture.js':   "const HOME = '/home/user'\nconst NODE = '/home/node/app'\n",
      'docs/notes.md':     'clone it to `~/code/repo`\n',
    })
    const { findings } = only(root, 'home-path-literal', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(relative(root, findings[0].file)).toBe('bench/run.mjs')
    expect(findings[0].line).toBe(1)
  })

  test('a path that only starts with the home string is not the home', () => {
    const root = tree('home-prefix', { 'a.js': `const P = '${homedir()}name/x'\n` })
    expect(only(root, 'home-path-literal', { scope: 'repo' }).findings).toEqual([])
  })
})

describe('home-dir-join', () => {
  test('a join onto homedir() in cli/core is a finding; paths.js and a parameter are not', () => {
    const root = tree('home-dir-join', {
      'packages/cli/core/a.js':     "const f = join(homedir(), '.fli', 'x')\n",
      'packages/cli/core/b.js':     "const home = homedir()\nexport const p = (home) => join(home, 'x')\n",
      'packages/cli/core/paths.js': "export const s = () => join(homedir(), '.fli')\n",
      'packages/cli/core/cloud.js': "const c = `${homedir()}/.ssh/config`\n",
    })
    const { findings } = only(root, 'home-dir-join', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(relative(root, findings[0].file)).toBe('packages/cli/core/a.js')
  })
})

describe('the repo scope', () => {
  test('a fourth markdown file at a package root is a WARNING that names it', () => {
    // Ruled 2026-08-14: the four are the standard and a fifth is a question, not
    // a refused build — the rule cannot tell a stray design note from the next
    // thing everyone needs at the root, and it was refusing both. The severity
    // is the assertion here: as an error this stopped CI for a generated
    // snapshot file, which is how the ruling got asked for.
    const root = tree('repo', {
      'packages/thing/package.json':     '{}',
      'packages/thing/README.md':        '#\n',
      'packages/thing/CLAUDE.md':        '#\n',
      'packages/thing/PROJECT_STATE.md': '#\n',
      'packages/thing/NOTES.md':         '#\n',
    })
    const { findings } = runChecks({ root, scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toMatch(/NOTES\.md/)
  })

  test('a MISSING one of the three is a finding that names it', () => {
    // The other half of the same rule, and the half that was never reported:
    // building `allowed` and reporting what is not in it catches a fifth file
    // and can never catch an absent fourth. Seven packages were short a
    // standard file with this check green over all of them (FJS-309).
    const root = tree('repo-short', {
      'packages/thing/package.json': '{}',
      'packages/thing/README.md':    '#\n',
      'packages/thing/CLAUDE.md':    '#\n',
    })
    const { findings } = runChecks({ root, scope: 'repo' })
    expect(findings.map(f => f.message).join(' ')).toMatch(/PROJECT_STATE\.md is missing/)
    expect(findings).toHaveLength(1)
  })

  test('a missing file is allowed by its own PATH, not by its package', () => {
    // The finding points at the absent file rather than at the directory,
    // because an allowance is keyed by path: excusing a package its fifth file
    // would otherwise excuse it every missing one too.
    const root = tree('repo-allow', {
      'packages/thing/package.json':     '{}',
      'packages/thing/README.md':        '#\n',
      'packages/thing/CLAUDE.md':        '#\n',
      'packages/thing/NOTES.md':         '#\n',
    })
    const { findings, allowed } = runChecks({
      root, scope: 'repo',
      allow: { 'package-root-md:packages/thing': 'NOTES.md belongs at the root' },
    })
    expect(allowed).toHaveLength(1)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/PROJECT_STATE\.md is missing/)
  })

  test('a generated *.snapshot.md at a package root says nothing at all', () => {
    // Gated output, not documentation. It cannot move — CI reruns each
    // snapshot's generator from the file's own directory — so warning about it
    // every run would be a permanent note nobody can act on.
    const root = tree('repo-snap', {
      'packages/thing/package.json':       '{}',
      'packages/thing/README.md':          '#\n',
      'packages/thing/CLAUDE.md':          '#\n',
      'packages/thing/PROJECT_STATE.md':   '#\n',
      'packages/thing/routes.snapshot.md': '#\n',
    })
    expect(runChecks({ root, scope: 'repo' }).findings).toEqual([])
  })

  test('the three named ones are not', () => {
    const root = tree('repo-ok', {
      'packages/thing/package.json':     '{}',
      'packages/thing/README.md':        '#\n',
      'packages/thing/CLAUDE.md':        '#\n',
      'packages/thing/PROJECT_STATE.md': '#\n',
      'packages/thing/docs/DEPTH.md':    '#\n',
    })
    expect(runChecks({ root, scope: 'repo' }).findings).toEqual([])
  })
})


describe('package-row', () => {

  // A workspace member the root CLAUDE.md table forgets is not an error where
  // the table is read (it is drawn unplaced), so this is the rule that says so.
  const table = (...names) => '# Map\n\n<!--\n| Package | Realm/Domain | What it is | State | Ring |\n' +
    names.map(n => `| ${n} | API / D4 | thing | Working. | conduits |`).join('\n') + '\n-->\n'
  const files = (claude) => ({
    'package.json':                          JSON.stringify({ name: 'ws', workspaces: ['packages/*', 'packages/conduits/*'] }),
    'CLAUDE.md':                             claude,
    'packages/a/package.json':               '{"name":"@x/a"}',
    'packages/conduits/conduit-b/package.json': '{"name":"@x/conduit-b"}',
  })
  const ids = (root) => runChecks({ root, scope: 'repo' }).findings.filter(f => f.rule === 'package-row')

  test('a member with no row is a finding that names it and its path', () => {
    const root = tree('row-missing', files(table('a')))
    const found = ids(root)
    expect(found).toHaveLength(1)
    expect(found[0].message).toMatch(/@x\/conduit-b is a workspace member with no row/)
    expect(found[0].file).toBe('packages/conduits/conduit-b')
  })

  test('a row by folder name or by package name pairs the member', () => {
    expect(ids(tree('row-both', files(table('a', 'conduit-b'))))).toEqual([])
    expect(ids(tree('row-pkgname', files(table('a', '@x/conduit-b'))))).toEqual([])
  })

  test('a project with no package table is skipped, not flagged', () => {
    expect(ids(tree('row-none', files('# no table here\n')))).toEqual([])
  })
})


describe('drive-preamble', () => {

  // `DRIVES.md`'s *Start first* column is now read: `runnables.js` puts it on the
  // drive's row so one button runs the whole thing. Which makes a renamed script
  // worse than it was — the advice is no longer only read by a person who can
  // see it is wrong, it is pressed.

  const withTable = (cell) => ({
    'package.json':          '{"name":"ws"}',
    'shop/db/schema.lite':   'model Order {\n  id Int @id\n}\n',
    'shop/api/index.ts':     '',
    'shop/package.json':     JSON.stringify({ name: 'shop', scripts: { api: 'x', 'db:seed': 'y', 'verify:live': 'z' } }),
    'DRIVES.md': [
      '| Drive | Start first | Covers |', '| --- | --- | --- |',
      `| \`shop\`: \`verify:live\` | ${cell} | x |`, '',
    ].join('\n'),
  })

  test('a step the directory does not declare is an error naming both', () => {
    const root = tree('dp-gone', withTable('`bun run db:reseed`'))
    const { findings } = only(root, 'drive-preamble', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(findings[0].message).toMatch(/db:reseed/)
    expect(findings[0].message).toMatch(/shop declares no such script/)
  })

  test('a step that resolves is not', () => {
    const root = tree('dp-ok', withTable('`bun run db:seed`, then `bun run api`'))
    expect(only(root, 'drive-preamble', { scope: 'repo' }).findings).toEqual([])
  })

  test('prose after the em-dash is not graded as a step', () => {
    // The rule inherits the parser's guard, and without it every parenthetical
    // in the real table is an error against a script nobody meant to name.
    const root = tree('dp-prose', withTable('`bun run api` — it also starts `bun run nonsense` on 8112'))
    expect(only(root, 'drive-preamble', { scope: 'repo' }).findings).toEqual([])
  })

  test('a project with no drive table skips rather than passing', () => {
    // A rule that silently passes where it cannot see anything is a rule that
    // reads as green over a workspace it never ran on.
    const root = tree('dp-none', { 'package.json': '{"name":"ws"}' })
    const { skipped } = only(root, 'drive-preamble', { scope: 'repo' })
    expect(skipped.map(s => s.rule)).toContain('drive-preamble')
  })

})


describe('a rule\'s verdict', () => {

  // runChecks read `out.findings ?? []`, so a rule returning a bare array — what
  // a body building `findings` reads like — contributed nothing, counted as RAN,
  // and wrote 0 into the baseline as its ceiling (FJS-1049). Every refusal here
  // is paired with the legitimate shapes, or a guard refusing everything passes.

  const rule = { id: 'some-rule' }

  test('the two legitimate shapes pass through untouched', () => {
    const found = { findings: [{ file: '/x', line: 1, message: 'm' }] }
    expect(verdictOf(rule, found)).toBe(found)
    expect(verdictOf(rule, { findings: [] })).toEqual({ findings: [] })
    expect(verdictOf(rule, { skipped: 'no web/' })).toEqual({ skipped: 'no web/' })
  })

  test('a bare array throws naming the rule, rather than reading as a clean run', () => {
    expect(() => verdictOf(rule, [{ file: '/x', line: 1, message: 'm' }]))
      .toThrow(/rule `some-rule` returned an array of 1/)
  })

  test('both keys, neither key, an empty reason and no object at all each throw', () => {
    expect(() => verdictOf(rule, { findings: [], skipped: 'why' })).toThrow(/keys \[findings, skipped\]/)
    expect(() => verdictOf(rule, {})).toThrow(/keys \[\]/)
    expect(() => verdictOf(rule, { skipped: '' })).toThrow(/some-rule/)
    expect(() => verdictOf(rule, { findings: 'none' })).toThrow(/some-rule/)
    expect(() => verdictOf(rule, undefined)).toThrow(/returned undefined/)
    expect(() => verdictOf(rule, null)).toThrow(/returned null/)
  })

  test('every rule in the table answers a legitimate shape over the clean tree', () => {
    // runChecks calls verdictOf on every rule it runs, so a rule answering a bad
    // shape on this tree throws here rather than reporting nothing.
    const root = tree('verdict-shapes', CLEAN)
    const res  = runChecks({ root, scope: 'both' })
    expect(res.ran.length + res.skipped.length).toBe(RULES.length)

    // No rule here answers a bad shape, so nothing above can see runChecks
    // stop asking. The call is the seam, and it is read off the source.
    const src  = readFileSync(new URL('../core/checks.js', import.meta.url), 'utf8')
    const body = src.slice(src.indexOf('export function runChecks('), src.indexOf('// ─── the baseline'))
    expect(body).toMatch(/verdictOf\(rule, CHECKS\[rule\.id\]\(/)
  })

})


describe('skill-pointer', () => {

  // A router skill is nothing but names, so a skill renamed out from under it
  // leaves every other line of the router reading correctly. Its tables are
  // graded like CLAUDE.md's; its prose is not, since a skill's prose is full of
  // backticked words that are not skills.

  const skill = (name, body = '') => ({
    [`.claude/skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: x\n---\n\n${body}`,
  })
  const router = (...names) =>
    `| Situation | Skill |\n| --- | --- |\n${names.map(n => `| x | \`${n}\` |`).join('\n')}\n`
  const claude = { 'CLAUDE.md': '| Realm | Skill |\n| --- | --- |\n| Data | `data-hazards` |\n' }

  test('a skill whose table names a skill that is not in the tree is an error on the citing skill', () => {
    const root = tree('skill-router-dead', {
      ...claude, ...skill('data-hazards'),
      ...skill('which-skill', router('data-hazards', 'gone-hazards')),
    })
    const { findings } = only(root, 'skill-pointer', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(findings[0].file).toMatch(/which-skill\/SKILL\.md$/)
    expect(findings[0].message).toMatch(/`gone-hazards`/)
  })

  test('every name resolving is clean, and backticked prose in a skill is not read as a pointer', () => {
    const root = tree('skill-router-ok', {
      ...claude, ...skill('data-hazards'),
      ...skill('which-skill', `Run \`bun run test\` first.\n\n${router('data-hazards', 'which-skill')}`),
    })
    expect(only(root, 'skill-pointer', { scope: 'repo' }).findings).toEqual([])
  })

  test('a frontmatter name disagreeing with the directory is reported once, however many cite it', () => {
    const root = tree('skill-router-name', {
      ...claude,
      '.claude/skills/data-hazards/SKILL.md': '---\nname: data\ndescription: x\n---\n',
      ...skill('which-skill', router('data-hazards')),
    })
    const { findings } = only(root, 'skill-pointer', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/declares `name: data`/)
  })

})


describe('spec-rule-id', () => {

  // An id nobody issued reads exactly like one that resolves. Each failure is
  // beside the clean tree it was made from, so a rule that stopped reading
  // `spec/` would fail the first test rather than pass them all.

  const entry = (name, text, cases) => ({
    [`spec/${name}/README.md`]: text,
    ...(cases ? { [`spec/${name}/vectors.json`]: JSON.stringify({ count: cases.length, cases }) } : {}),
  })
  const envelope = 'r[envelope.window.total]\n`total` is the count.\n\nr[envelope.window.hasMore]\nWhether a row lies past it.\n'
  const errors   = 'r[errors.body.data]\nThe payload, at `data.errors` on a 422. See `envelope.window.total` and `envelope.window`.\n'

  test('ids issued once, a citation of a rule or of its group, and a case naming one are clean', () => {
    const root = tree('spec-rule-ok', {
      ...entry('envelope', envelope, [{ id: 'counted', rule: 'envelope.window.total' },
                                      { id: 'both', rule: ['envelope.window.hasMore', 'errors.body.data'] }]),
      ...entry('errors', errors),
    })
    expect(only(root, 'spec-rule-id', { scope: 'repo' }).findings).toEqual([])
  })

  test('an id issued twice is an error on the second', () => {
    const root = tree('spec-rule-twice', entry('envelope', envelope + '\nr[envelope.window.total]\nAgain.\n'))
    const { findings } = only(root, 'spec-rule-id', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(findings[0].line).toBe(7)
    expect(findings[0].message).toMatch(/issued twice/)
  })

  test('an id outside the form is named with what is wrong with it', () => {
    const root = tree('spec-rule-form', entry('envelope',
      'r[errors.body.data]\nx\n\nr[envelope]\nx\n\nr[envelope.end-cursor]\nx\n\nr[envelope.Window]\nx\n'))
    const said = only(root, 'spec-rule-id', { scope: 'repo' }).findings.map(f => f.message)
    expect(said).toHaveLength(4)
    expect(said[0]).toMatch(/starts with `errors`/)
    expect(said[1]).toMatch(/no rule in it/)
    expect(said[2]).toMatch(/`end-cursor`/)
    expect(said[3]).toMatch(/`Window`/)
  })

  test('a citation of a rule nobody issues is an error on the citing entry', () => {
    const root = tree('spec-rule-dead', {
      ...entry('envelope', envelope),
      ...entry('errors', errors + '\nAs `envelope.window.count` says.\n'),
    })
    const { findings } = only(root, 'spec-rule-id', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/spec\/errors\/README\.md$/)
    expect(findings[0].message).toMatch(/`envelope\.window\.count`/)
  })

  test('a case naming a rule nobody issues is an error on the vectors file', () => {
    const root = tree('spec-rule-case', entry('envelope', envelope,
      [{ id: 'both', rule: ['envelope.window.total', 'envelope.window.hasMore'] }, { id: 'gone', rule: 'envelope.window.count' }]))
    const { findings } = only(root, 'spec-rule-id', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/spec\/envelope\/vectors\.json$/)
    expect(findings[0].message).toMatch(/`gone`.*`envelope\.window\.count`/)
  })

  // Coverage is read off the cases, so the two silent gaps are a case that
  // names nothing and a rule nothing names. The second is allowed where the
  // entry says so, and the saying is graded too.
  const withList = (cases, unpinned) => ({
    'spec/envelope/README.md':    envelope,
    'spec/envelope/vectors.json': JSON.stringify({ count: cases.length, unpinned, cases }),
  })

  test('a case naming no rule is an error', () => {
    const root = tree('spec-rule-untagged', entry('envelope', envelope,
      [{ id: 'both', rule: ['envelope.window.total', 'envelope.window.hasMore'] }, { id: 'untagged' }]))
    const { findings } = only(root, 'spec-rule-id', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/`untagged` names no rule/)
  })

  test('a rule no case names is an error on its line, and clean once the entry lists it', () => {
    const cases = [{ id: 'counted', rule: 'envelope.window.total' }]
    const { findings } = only(tree('spec-rule-bare', entry('envelope', envelope, cases)), 'spec-rule-id', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/spec\/envelope\/README\.md$/)
    expect(findings[0].line).toBe(4)
    expect(findings[0].message).toMatch(/`r\[envelope\.window\.hasMore\]` is named by no case/)

    const listed = tree('spec-rule-listed', withList(cases, ['envelope.window.hasMore']))
    expect(only(listed, 'spec-rule-id', { scope: 'repo' }).findings).toEqual([])
  })

  test('an unpinned line a case has since named, or that names no rule of the entry, is an error', () => {
    const root = tree('spec-rule-stale', withList(
      [{ id: 'both', rule: ['envelope.window.total', 'envelope.window.hasMore'] }], ['envelope.window.hasMore', 'envelope.window.count']))
    const said = only(root, 'spec-rule-id', { scope: 'repo' }).findings.map(f => f.message)
    expect(said).toHaveLength(2)
    expect(said[0]).toMatch(/`envelope\.window\.hasMore`, and the case `both` names it/)
    expect(said[1]).toMatch(/`envelope\.window\.count`, and this entry issues no rule/)
  })

  test('a case naming a group is an error, and pins none of the rules beneath it', () => {
    const root = tree('spec-rule-group', entry('envelope', envelope, [{ id: 'all', rule: 'envelope.window' }]))
    const said = only(root, 'spec-rule-id', { scope: 'repo' }).findings.map(f => f.message)
    expect(said).toHaveLength(3)
    expect(said[0]).toMatch(/`all` names `envelope\.window`, which is a group/)
    expect(said[1]).toMatch(/`r\[envelope\.window\.total\]` is named by no case/)
  })

  test('an entry with no vectors file is not graded for cases', () => {
    const root = tree('spec-rule-ahead', entry('envelope', envelope))
    expect(only(root, 'spec-rule-id', { scope: 'repo' }).findings).toEqual([])
  })

})


describe('threat-row', () => {

  // A renamed suite leaves a THREATS.md row reading as proved. Each failure
  // below is paired with the clean row beside it, so a rule that stopped
  // reading the table would fail the first test rather than pass them all.

  const table = (...rows) => ({
    'THREATS.md': '| # | Adversary | Proved by | Open |\n| --- | --- | --- | --- |\n' +
                  rows.map(r => `| ${r} |`).join('\n') + '\n',
    'pkg/test/a.test.js': '',
    'pkg/src/a.js':       '',
  })

  test('a row whose test is in the tree is clean', () => {
    const root = tree('threat-ok', table('B1 | anon | `pkg/test/a.test.js` § x | —'))
    const res  = only(root, 'threat-row', { scope: 'repo' })
    expect(res.ran).toEqual(['threat-row'])
    expect(res.findings).toEqual([])
  })

  test('a row naming no test, a missing path or a source file is an error each', () => {
    const root = tree('threat-bad', table(
      'B1 | anon | `pkg/test/a.test.js` | —',
      'B2 | tenant | none yet | —',
      'B3 | names | `pkg/test/gone.test.js` | —',
      'B4 | csrf | `pkg/test/a.test.js`, `pkg/src/a.js` | —',
    ))
    const { findings } = only(root, 'threat-row', { scope: 'repo' })
    expect(findings.every(f => f.severity === 'error')).toBe(true)
    expect(findings.map(f => f.message.match(/^row (\S+)/)[1])).toEqual(['B2', 'B3', 'B4'])
    expect(findings[1].message).toMatch(/`pkg\/test\/gone\.test\.js`, which is not in the tree/)
    expect(findings[2].message).toMatch(/which is not a test/)
  })

  test('with an ASVS column, a row citing no requirement is an error, a bare chapter included', () => {
    const root = tree('threat-asvs', {
      'THREATS.md': '| # | ASVS | Proved by |\n| --- | --- | --- |\n' +
                    '| B1 | V8 | `pkg/test/a.test.js` |\n' +
                    '| B2 | V4, V12.3.5 | `pkg/test/a.test.js` |\n' +
                    '| B3 | Authorization | `pkg/test/a.test.js` |\n',
      'pkg/test/a.test.js': '',
    })
    const { findings } = only(root, 'threat-row', { scope: 'repo' })
    expect(findings.map(f => f.message.match(/^row (\S+)/)[1])).toEqual(['B1', 'B3'])
    expect(findings[0].message).toMatch(/cites no ASVS requirement/)
  })

  // A fixed hole left under *Open* while its tests stay out of *Proved by*.
  // Each failure is paired with the row that is still honestly open.
  const issues = (...rows) => ({
    'package.json': JSON.stringify({ name: 't', registers: { prefix: 'T' } }),
    'ISSUES.md':    '## S2\n\n| Id | Title | Verified | Detail |\n| --- | --- | --- | --- |\n' +
                    rows.map(r => `| ${r} |`).join('\n') + '\n\n## Closed\n\n| Id | Title | Closed | How |\n| --- | --- | --- | --- |\n' +
                    '| T-1 | pkg — **fixed hole** | 2026-10-01 | fixed |\n',
    'pkg/test/audit.test.js':   "test('closed', () => {})\n",
    'pkg/test/hole.test.js':    "// T-2\ntest.failing('open', () => {})\n",
  })

  test('an Open cell whose every FJS-### is closed is an error, a still-open one is clean', () => {
    const root = tree('threat-open-closed', {
      ...table(
        'B1 | anon | `pkg/test/a.test.js` | [T-1](ISSUES.md#t-1) and T-1 again',
        'B2 | anon | `pkg/test/a.test.js` | T-1, T-2',
        'B3 | anon | `pkg/test/a.test.js` | a limit held by design (T-D9)',
      ),
      ...issues('T-2 | pkg — **still open** | 2026-10-02 | x'),
    })
    const { findings } = only(root, 'threat-row', { scope: 'repo' })
    expect(findings.map(f => f.message.match(/^row (\S+)/)[1])).toEqual(['B1'])
    expect(findings[0].message).toMatch(/lists T-1 under \*Open\*, and every one is closed/)
  })

  test('a test named under Open without test.failing is an error, one with it is clean', () => {
    const root = tree('threat-open-test', {
      ...table(
        'B1 | anon | `pkg/test/a.test.js` | `pkg/test/audit.test.js` asserts the fix',
        'B2 | anon | `pkg/test/a.test.js` | `pkg/test/hole.test.js` asserts the hole',
        'B3 | anon | `pkg/test/a.test.js` | `pkg/test/gone.test.js` asserts the hole',
      ),
      ...issues(),
    })
    const { findings } = only(root, 'threat-row', { scope: 'repo' })
    expect(findings.map(f => f.message.match(/^row (\S+)/)[1])).toEqual(['B1', 'B3'])
    expect(findings[0].message).toMatch(/carries no `test\.failing`/)
    expect(findings[1].message).toMatch(/which is not in the tree/)
  })

  test('a tree with no THREATS.md skips rather than passes', () => {
    const root = tree('threat-none', { 'README.md': '' })
    expect(only(root, 'threat-row', { scope: 'repo' }).skipped.map(s => s.id ?? s)).toHaveLength(1)
  })

})


describe('dev-host-unique', () => {

  // A dev name is derived from the package name and the surface, so two
  // packages whose names reduce to one label take one name — and whichever
  // started first answers it. `strictPort`'s failure one layer up, and silent
  // in the same way: the page works, and it is the wrong app.

  const app = (dir, name) => ({
    [`${dir}/db/schema.lite`]: 'model A {\n  id Int @id\n}\n',
    [`${dir}/web/src/main.js`]: '',
    [`${dir}/package.json`]: JSON.stringify({ name, scripts: { web: 'vite' } }),
  })

  test('two packages whose names reduce to one label are an error naming both', () => {
    // The directories are `example` and `basecamp` so the two get DIFFERENT
    // ports off the ports table — two apps sharing a name and a port is a port
    // collision, which `strictPort` already refuses loudly, and not the silent
    // one this rule is about.
    const root = tree('host-clash', {
      'package.json': '{"name":"ws"}',
      ...app('example', '@a/shop'),
      ...app('basecamp', '@b/shop'),
    })
    const { findings } = only(root, 'dev-host-unique', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(findings[0].message).toMatch(/shop\.localhost/)
    expect(findings[0].message).toMatch(/surface:example\/web/)
    expect(findings[0].message).toMatch(/surface:basecamp\/web/)
  })

  test('two apps with distinct names are not', () => {
    const root = tree('host-ok', {
      'package.json': '{"name":"ws"}',
      ...app('example', 'shop'),
      ...app('basecamp', 'admin'),
    })
    expect(only(root, 'dev-host-unique', { scope: 'repo' }).findings).toEqual([])
  })

})


// ─── the source hazards ───────────────────────────────────────────────────────
//
// Five rules that read a line of an app's own JavaScript. Each gets the pair
// this file demands — a tree that violates it and one that does not — plus, for
// three of them, the case that decides whether the rule is usable at all: the
// same words written in a COMMENT, which is how this repo's own api/ files
// describe every one of these hazards.

const api = (body) => ({ ...CLEAN, 'api/src/app.ts': body })

describe('raw-route-param', () => {
  test('a :name segment in a raw route is an error', () => {
    const root = tree('rr-colon', api("app.get('/orders/:id', h)\n"))
    const { findings } = only(root, 'raw-route-param')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(1)
    expect(findings[0].message).toMatch(/'\/orders\/\{id\}'/)
  })

  test('the router beneath the shortcuts is the same matcher', () => {
    const root = tree('rr-router', api("app.http.router.post('/hooks/:provider', h)\n"))
    expect(only(root, 'raw-route-param').findings).toHaveLength(1)
  })

  test('{id} is the spelling and is not reported', () => {
    const root = tree('rr-brace', api("app.get('/orders/{id}', h)\napp.post('/orders', h)\n"))
    expect(only(root, 'raw-route-param').findings).toEqual([])
  })

  test('a route written inside a comment is not a route', () => {
    const root = tree('rr-comment', api("// app.get('/orders/:id', h) is the shape that 404s\n"))
    expect(only(root, 'raw-route-param').findings).toEqual([])
  })
})

describe('ctx-params', () => {
  test('reading ctx.params is an error', () => {
    const root = tree('cp-read', api('export const guard = ctx => ctx.params.user.isAdmin\n'))
    const { findings } = only(root, 'ctx-params')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/does not exist/)
  })

  test('reading ctx.client is an error, since the field is ctx.caller', () => {
    const root = tree('cp-client', api('export const key = ctx => ctx.client.ip\n'))
    const { findings } = only(root, 'ctx-params')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/ctx\.client does not exist/)
  })

  test('the four that do exist are not reported', () => {
    const root = tree('cp-real', api(
      'export const guard = ctx => ctx.user && ctx.route.id && ctx.caller.ip && ctx.locals\n'))
    expect(only(root, 'ctx-params').findings).toEqual([])
  })

  test('a comment saying there is no ctx.params is not a use of it', () => {
    // basecamp's api/src/core/hooks.ts says exactly this, in these words.
    const root = tree('cp-comment', api('/* There is NO ctx.params: the previous version read it. */\n'))
    expect(only(root, 'ctx-params').findings).toEqual([])
  })
})

describe('set-auth-discarded', () => {
  test('calling $setAuth as a statement is an error', () => {
    const root = tree('sa-bare', api('db.$setAuth(user)\nawait db.lead.create({ data })\n'))
    const { findings } = only(root, 'set-auth-discarded')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(1)
    expect(findings[0].message).toMatch(/const scoped = db\.\$setAuth/)
  })

  test('an await in front changes nothing — the client is still dropped', () => {
    const root = tree('sa-await', api('await db.$setAuth(user);\n'))
    expect(only(root, 'set-auth-discarded').findings).toHaveLength(1)
  })

  test('keeping the answer, either way, is the correct shape', () => {
    const root = tree('sa-kept', api(
      'const scoped = db.$setAuth(as("admin", { workspaceId }))\n' +
      'await db.$setAuth(user).lead.create({ data })\n' +
      'return db.$setAuth(user)\n'))
    expect(only(root, 'set-auth-discarded').findings).toEqual([])
  })

  test('a call spanning two lines is left alone rather than guessed at', () => {
    const root = tree('sa-multiline', api('db.$setAuth(\n  user,\n)\n'))
    expect(only(root, 'set-auth-discarded').findings).toEqual([])
  })
})

describe('call-header-declared', () => {
  const CART = "export const CART_HEADER = 'x-cart-token'\n"
  const sets = "getClient().setCallHeader(CART_HEADER, token)\n"

  test('a per-call header the API never declared is an error', () => {
    const root = tree('ch-missing', {
      ...CLEAN,
      'api/src/core/cart.ts': CART,
      'web/src/cart.js':      CART + sets,
    })
    const { findings } = only(root, 'call-header-declared')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'x-cart-token' is set per call/)
    expect(findings[0].message).toMatch(/callHeaders/)
  })

  test('the fix it names is the spelling junction.config.js accepts (FJS-2236)', () => {
    // `http:` is the runtime key; start() refuses it in junction.config.js
    // ("declares 'http', which nothing reads"), where the key is `middleware`.
    const root = tree('ch-spelling', {
      ...CLEAN,
      'api/src/core/cart.ts': CART,
      'web/src/cart.js':      CART + sets,
    })
    const { findings } = only(root, 'call-header-declared')
    expect(findings[0].message).toMatch(/middleware: \{ callHeaders: \['x-cart-token'\] \}/)
    expect(findings[0].message).toMatch(/junction\.config\.js/)
  })

  test('both halves resolve through a shared constant, which is how apps write it', () => {
    const root = tree('ch-declared', {
      ...CLEAN,
      'api/src/core/cart.ts': CART,
      'api/src/app.ts':       "import { CART_HEADER } from './core/cart.ts'\n" +
                              'export const config = { http: { callHeaders: [CART_HEADER] } }\n',
      'web/src/cart.js':      CART + sets,
    })
    expect(only(root, 'call-header-declared').findings).toEqual([])
  })

  test('a header a principal resolver reads through header() is declared (FJS-4212)', () => {
    // declaredCallHeaders() lists every header the installed resolver reads, so
    // restating it in callHeaders is optional and the rule may not demand it.
    const root = tree('ch-resolver', {
      ...CLEAN,
      'api/src/core/principal.ts': "import { membershipClaim } from '@frontierjs/junction'\n" +
                                   "import { header } from '@frontierjs/junction/bearer'\n" +
                                   "export const ACCOUNT_HEADER = 'X-Account-Id'\n" +
                                   'export const principal = membershipClaim({ tenantFrom: header(ACCOUNT_HEADER) })\n',
      'web/src/studio.js':         "export const ACCOUNT_HEADER = 'X-Account-Id'\n" +
                                   'getClient().setCallHeader(ACCOUNT_HEADER, id)\n',
    })
    expect(only(root, 'call-header-declared').findings).toEqual([])
  })

  test('a header() not imported from junction declares nothing', () => {
    const root = tree('ch-other-header', {
      ...CLEAN,
      'api/src/core/mail.ts': "const header = (n) => n\nheader('x-cart-token')\n",
      'web/src/cart.js':      "getClient().setCallHeader('x-cart-token', t)\n",
    })
    expect(only(root, 'call-header-declared').findings).toHaveLength(1)
  })

  test('a // inside a string does not blank the declaration after it', () => {
    // The failure this guards is the expensive direction: blanking from the
    // `//` in an origin URL to the end of the line hides the callHeaders beside
    // it, and the rule then reports a correctly-declared header as undeclared.
    const root = tree('ch-url', {
      ...CLEAN,
      'api/src/app.ts':  "export const config = { http: { cors: { origin: 'http://localhost:8010' }, " +
                         "callHeaders: ['x-cart-token'] } }\n",
      'web/src/cart.js': "getClient().setCallHeader('x-cart-token', t)\n",
    })
    expect(only(root, 'call-header-declared').findings).toEqual([])
  })

  test('a declaration this rule cannot read is skipped, not treated as absent', () => {
    const root = tree('ch-opaque', {
      ...CLEAN,
      'api/src/app.ts':  'export const config = { http: { callHeaders: HEADERS } }\n' +
                         "export const other = { callHeaders: [...BASE, 'x-a'] }\n",
      'web/src/cart.js': "getClient().setCallHeader('x-cart-token', token)\n",
    })
    const { findings, skipped } = only(root, 'call-header-declared')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('an app with no api/ surface is skipped — the server is somebody else’s', () => {
    const root = tree('ch-noapi', without('api/', { 'web/src/cart.js': "c.setCallHeader('x-a', 1)\n" }))
    const { findings, skipped } = only(root, 'call-header-declared')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('auth-service-collision', () => {
  const plugin = (opts = '') =>
    `import { auth as authRoutes } from '@frontierjs/auth'\nexport const plugin = authRoutes({ auth${opts} })\n`
  const SCHEMA3 = SCHEMA + 'model Connection { id Int @id }\n'
  const at = (name, authSrc, schema = SCHEMA3, extra = {}) =>
    tree(name, { ...CLEAN, 'db/schema.lite': schema, 'api/src/core/auth.ts': authSrc, ...extra })

  test('a model whose service name is one auth registers is named before any service is written (FJS-2237)', () => {
    const { findings } = only(at('asc-hit', plugin()), 'auth-service-collision')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/Connection/)
    expect(findings[0].message).toMatch(/connections: false/)
  })

  test('switching auth\'s service off is the answer', () => {
    const root = at('asc-off', plugin(', services: { connections: false }'))
    expect(only(root, 'auth-service-collision').findings).toEqual([])
  })

  test('renaming auth\'s service is the answer', () => {
    const root = at('asc-rename', plugin(", services: { connections: 'linkedProviders' }"))
    expect(only(root, 'auth-service-collision').findings).toEqual([])
  })

  test('services: false registers none, so nothing collides', () => {
    expect(only(at('asc-none', plugin(', services: false')), 'auth-service-collision').findings).toEqual([])
  })

  test('a model auth ships itself is the service over it, not a collision', () => {
    const root = at('asc-shipped', plugin(), SCHEMA + 'model Session { id Int @id }\n', {
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*', '@acme/skin': '*', '@frontierjs/auth': '*' } }),
      'node_modules/@frontierjs/auth/package.json':
        JSON.stringify({ name: '@frontierjs/auth', exports: { './auth.lite': './db/auth.lite' } }),
      'node_modules/@frontierjs/auth/db/auth.lite': 'model Session {\n  id String @id\n}\n',
    })
    expect(only(root, 'auth-service-collision').findings).toEqual([])
  })

  test('the names are the ones auth registers', () => {
    const src = readFileSync(join(import.meta.dir, '../../auth/services.ts'), 'utf8')
    const block = src.match(/DEFAULT_SERVICE_NAMES = \{([^}]*)\}/)[1]
    const theirs = Object.fromEntries([...block.matchAll(/(\w+):\s*'([^']+)'/g)].map(m => [m[1], m[2]]))
    expect(AUTH_SERVICES).toEqual(theirs)
  })

  test('an app that does not install the auth plugin is judged on nothing', () => {
    const root = at('asc-no-auth', 'export const x = 1\n')
    expect(only(root, 'auth-service-collision').skipped[0].why).toMatch(/auth\(\) from/)
  })
})

describe('service-model', () => {
  const SCHEMA2 = SCHEMA + 'model ProductVariant { id Int @id }\nmodel Child { id Int @id }\n'
  const base = (body = '{}') =>
    `import { createService } from '@frontierjs/junction'\nexport default createService(${body})\n`

  test('a hyphenated service name resolves — junction registers the file camelised (FJS-1218)', () => {
    // `product-variants.service.ts` is the service `productVariants`, which
    // singularizes to `productVariant`, the accessor of `ProductVariant`.
    const root = tree('sm-kebab', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/product-variants.service.ts': base(),
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('a service name reaching no model is an error', () => {
    const root = tree('sm-kebab-miss', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/order-lines.service.ts': base(),
    })
    const { findings } = only(root, 'service-model')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/orderLine/)
    // Measured: every CRUD call answers 500 naming the model. Nothing is
    // served, so the message must not claim the service is open (FJS-1252).
    expect(findings[0].message).toMatch(/500/)
    expect(findings[0].message).not.toMatch(/fails? open|served to anyone/)
  })

  test('stating the model is the fix, and it is checked against the schema', () => {
    const root = tree('sm-stated', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/product-variants.service.ts': base("{ model: 'ProductVariant' }"),
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('a model: naming nothing in the schema is the same failure, stated', () => {
    const root = tree('sm-bogus', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/variants.service.ts': base("{ model: 'Varient' }"),
    })
    const { findings } = only(root, 'service-model')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/names no model/)
    expect(findings[0].message).toMatch(/500/)
    expect(findings[0].message).not.toMatch(/fails? open|served to anyone/)
  })

  test('an irregular plural resolves — the singular has one owner and this asks it', () => {
    // `children` → `child` comes from @frontierjs/toolbelt/inflect, the module
    // litestone derives a table name with. A rule with its own rules here would
    // grade an app by an inflection the app does not run (Invariant 2).
    const root = tree('sm-irregular', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/children.service.ts': base(),
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('a service over no model is judged on nothing', () => {
    // A hub, a webhook receiver, a payment callback. It asks for no derived
    // layer, so there is nothing for a missing model to switch off.
    const root = tree('sm-custom', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/hub.service.ts':
        "import { createService } from '@frontierjs/junction'\nexport default createService({ find: () => [] })\n",
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('model: null is a service saying it has no model, and is judged on nothing', () => {
    // junction's own spelling for "there is none" (FJS-D628): its derived layer
    // is the method gates alone, so no @@gate is looked for and none is missed.
    const root = tree('sm-null', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/ela.service.ts': base("{ model: null, methods: [{ method: 'hello', gate: 0 }] }"),
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('a service whose every method states a gate is graded by them, and is quiet (FJS-1448)', () => {
    // Over no model the method gates are the service's whole grade (FJS-D408),
    // so there is no @@gate to miss and nothing fails open.
    const root = tree('sm-gated', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/links.service.ts': base(
        "{ methods: [{ method: 'find', gate: 4 }, { method: 'create', gate: 4 }, { method: 'remove', gate: 4 }] }"),
    })
    expect(only(root, 'service-model').findings).toEqual([])
  })

  test('one method without a gate leaves the service reported (FJS-1448)', () => {
    const root = tree('sm-half-gated', {
      ...CLEAN, 'db/schema.lite': SCHEMA2,
      'api/src/services/links.service.ts': base(
        "{ methods: [{ method: 'find', gate: 4 }, { method: 'create' }] }"),
    })
    expect(only(root, 'service-model').findings).toHaveLength(1)
  })
})


describe('service-definition', () => {
  const file = (body) => ({ ...CLEAN, 'api/src/services/leads.service.ts': body })

  test('a default-exported definition is the shape, and is quiet', () => {
    const root = tree('sd-def', file(
      "import { createService } from '@frontierjs/junction'\nexport default createService({ model: 'Lead' })\n"))
    expect(only(root, 'service-definition').findings).toEqual([])
  })

  test('createBaseService is reported, naming the ruling', () => {
    const root = tree('sd-base', file(
      "import { createBaseService } from '@frontierjs/junction'\nexport const x = createBaseService({})\n"))
    const { findings } = only(root, 'service-definition')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(1)
    expect(findings[0].message).toMatch(/createBaseService/)
    expect(findings[0].message).toMatch(/FJS-D1079/)
  })

  test('an exported create*Service factory is reported', () => {
    const root = tree('sd-factory', file(
      "import { createService } from '@frontierjs/junction'\n\n" +
      "export function createLeadsService() {\n  return createService({})\n}\n"))
    const { findings } = only(root, 'service-definition')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toMatch(/create\*Service factory/)
    expect(findings[0].message).toMatch(/FJS-D1079/)
  })

  test('a default-exported function is reported — the loader refuses it', () => {
    const root = tree('sd-fn', file(
      "import { createService } from '@frontierjs/junction'\nexport default (app) => createService({})\n"))
    const { findings } = only(root, 'service-definition')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/default-exports a function/)
  })

  test('a factory named in a comment is not a factory', () => {
    const root = tree('sd-comment', file(
      "import { createService } from '@frontierjs/junction'\n" +
      "// was export function createLeadsService() { return createBaseService({}) }\n" +
      "export default createService({})\n"))
    expect(only(root, 'service-definition').findings).toEqual([])
  })

  test('a create*Services helper outside a *.service.ts file is not judged', () => {
    const root = tree('sd-helper', {
      ...CLEAN,
      'api/src/services/helpers.ts': "export function createLeadsService() { return 1 }\n",
    })
    expect(only(root, 'service-definition').findings).toEqual([])
  })
})

describe('app-entry', () => {
  const app = (files) => ({ ...CLEAN, 'web/config/sierra.config.js': 'export default {}\n', ...files })

  test('index.html naming virtual:sierra and a main.js of imports is quiet', () => {
    const root = tree('ae-ok', app({
      'web/index.html':  '<div id="app"></div><script type="module" src="virtual:sierra"></script>\n',
      'web/src/main.js': "import '@frontierjs/css'\n",
    }))
    expect(only(root, 'app-entry').findings).toEqual([])
  })

  test('index.html naming /src/main.js is reported', () => {
    const root = tree('ae-html', app({
      'web/index.html': '<div id="app"></div>\n<script type="module" src="/src/main.js"></script>\n',
    }))
    const { findings } = only(root, 'app-entry')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(2)
    expect(findings[0].message).toMatch(/FJS-D1085/)
  })

  test('a main.js that still mounts App.mesa is reported', () => {
    const root = tree('ae-mount', app({
      'web/index.html':  '<script type="module" src="virtual:sierra"></script>\n',
      'web/src/main.js': "import '@frontierjs/css'\nimport { mount } from '@frontierjs/mesa/runtime'\n" +
                         "import App from './App.mesa'\nmount(document.body, App)\n",
    }))
    const { findings } = only(root, 'app-entry')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toMatch(/two/)
  })
})

describe('app-root', () => {
  const svc = { 'api/src/services/notes.service.ts': 'export default {}\n' }
  const mk  = (name, call, extra = {}) => tree(name, {
    ...CLEAN, 'api/src/app.ts': `import { createApp } from '@frontierjs/junction'\nexport default ${call}\n`, ...svc, ...extra,
  })

  test('a createApp stating no root beside a service file is reported (FJS-3909)', () => {
    const root = mk('ar-bad', "createApp({ autoload: 'src/services', configPath: './config' })")
    const { findings } = only(root, 'app-root')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/FJS-D1080/)
    expect(findings[0].line).toBe(2)
  })

  test('a createApp with no argument is reported', () => {
    expect(only(mk('ar-bare', 'createApp()'), 'app-root').findings).toHaveLength(1)
  })

  test('root: import.meta.url is quiet', () => {
    expect(only(mk('ar-ok', 'createApp({ root: import.meta.url })'), 'app-root').findings).toEqual([])
  })

  test('a root only inside a nested option does not count', () => {
    const call = "createApp({ http: { static: { root: './db/public' } } })"
    expect(only(mk('ar-nested', call), 'app-root').findings).toHaveLength(1)
  })

  test('a spread options object is left alone', () => {
    expect(only(mk('ar-spread', 'createApp({ ...opts })'), 'app-root').findings).toEqual([])
  })

  test('no service or job file on disk is quiet', () => {
    const root = tree('ar-none', without('api/', { 'api/src/app.ts': 'export default createApp({})\n' }))
    expect(only(root, 'app-root').findings).toEqual([])
  })
})

// ─── the cross-realm hazards ──────────────────────────────────────────────────
//
// Four more source rules. Two of them are the same question asked twice — *does
// this name reach a model* — from the API realm and the UI realm, which is why
// they share one resolver rather than one regex each.

// A row a screen KEEPS is watched, not fetched once. `service.get(id)` answers a
// plain object and nothing can reach one — not a push, not a job, not another
// tab — so the screen is stale with nothing said (`FJS-518`, `FJS-D138`).
//
// The heuristic is *bare assignment*, and the negative controls are what make it
// usable: a `const` local is a genuinely one-shot read, and a comparison is not
// an assignment at all. A rule that flagged either would be answered by turning
// it off.

describe('money-rendered-raw', () => {
  // `@money` holds MINOR units, so printing one is a price a hundred times too
  // big with nothing refusing it and nothing looking wrong — `FJS-D242`'s whole
  // reason, and a defect the kit's own `<Cell>` then shipped (`FJS-1051`).
  const seed = (models) => ({ ...CLEAN, 'db/schema.lite': models })
  const screen = (schema, body) => ({ ...seed(schema), 'web/src/pages/x.mesa': body })

  const ORDER = 'model Order {\n  id Int @id\n  total Int @money(USD)\n  ref String\n}\n'

  test('a bare interpolation of a @money column is reported by name', () => {
    const root = tree('mrr-bare', screen(ORDER, '<td>{order.total}</td>\n'))
    const { findings } = only(root, 'money-rendered-raw')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/`order\.total` is a `@money` column/)
  })

  test('anything BETWEEN the column and the screen is the fix, and is not reported', () => {
    // The pair. A rule that fired on both would report the fix as the bug, and
    // one that fired on neither is what a silent skip looks like.
    const root = tree('mrr-formatted', screen(ORDER, '<td>{money(order.total)}</td>\n'))
    expect(only(root, 'mrr' && 'money-rendered-raw').findings).toEqual([])
  })

  test('an ATTRIBUTE is handing the column to something whose job is rendering it', () => {
    // `<Cell value={row.total} column={c} />` is the answer this rule tells
    // people to write, so flagging it would make the advice self-defeating.
    const root = tree('mrr-cell', screen(ORDER,
      '<td><Cell value={order.total} column={c} /></td>\n'))
    expect(only(root, 'money-rendered-raw').findings).toEqual([])
  })

  test('a column that is not money is left alone, which is most of them', () => {
    const root = tree('mrr-plain', screen(ORDER, '<td>{order.ref}</td>\n'))
    expect(only(root, 'money-rendered-raw').findings).toEqual([])
  })

  test('a name declared @money on one model and plain on another is DROPPED', () => {
    // The narrowing. A `.mesa` says `{x.total}` and nothing in it says what `x`
    // holds, so an ambiguous name cannot be judged from the interpolation.
    // Silence costs a real finding; reporting it is advice that is wrong.
    const root = tree('mrr-ambiguous', screen(
      ORDER + 'model Basket {\n  id Int @id\n  total Int\n}\n',
      '<td>{order.total}</td>\n'))
    expect(only(root, 'money-rendered-raw').findings).toEqual([])
  })

  test('a VIEW column is not evidence, because a view cannot carry @money', () => {
    // The same shape as the row above and the opposite answer, which is why the
    // narrowing counts MODELS only. A projection is a SELECT and there is
    // nowhere on it to write the attribute, so `revenueByStatus.total` summing
    // a money column is declared `Int` and is cents all the same. Counting it
    // as plain drops the name for every model that DID declare it — which is
    // what happened on this repo's own example app, silently.
    const root = tree('mrr-view', screen(
      ORDER + 'view revenueByStatus {\n  status String\n  total Int\n' +
      '  @@sql("SELECT status, SUM(total) AS total FROM [order] GROUP BY status")\n}\n',
      '<td>{order.total}</td>\n'))
    expect(only(root, 'money-rendered-raw').findings).toHaveLength(1)
  })

  test('.toCurrency() on a @money column is reported: it takes MAJOR units (FJS-3494)', () => {
    // `toMoney` is minor and `toCurrency` major; only the name says which, and
    // the wrong one prints a hundred times the amount with nothing looking odd.
    for (const call of ['{order.total.toCurrency()}', '{order.total?.toCurrency(\'USD\')}']) {
      const root = tree('mrr-tocurrency', screen(ORDER, `<td>${call}</td>\n`))
      const { findings } = only(root, 'money-rendered-raw')
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toMatch(/toCurrency/)
      expect(findings[0].message).toMatch(/toMoney/)
    }
  })

  test('.toMoney() on a @money column, and .toCurrency() on a plain one, are left alone', () => {
    const root = tree('mrr-tomoney', screen(ORDER,
      '<td>{order.total?.toMoney()}</td>\n<td>{(order.ref).toCurrency()}</td>\n<td>{x.rate.toCurrency()}</td>\n'))
    expect(only(root, 'money-rendered-raw').findings).toEqual([])
  })

  test('a seed with no @money column skips rather than passing vacuously', () => {
    const root = tree('mrr-none', screen('model Order {\n  id Int @id\n  total Int\n}\n',
      '<td>{order.total}</td>\n'))
    expect(only(root, 'money-rendered-raw').skipped).toBeTruthy()
  })
})

describe('prose-assembled', () => {
  // A sentence built from pieces can only be English, and it compiles, renders
  // and tests green until a catalog arrives (FJS-D12 constraint 7, FJS-D254).
  // The pairs below are what keep the rule from firing on every sentence with a
  // parameter in it, which is the failure that gets a rule turned off.
  const screen = (body) => ({ ...CLEAN, 'web/src/pages/x.mesa': body })
  const run = (name, body) => only(tree(name, screen(body)), 'prose-assembled')
  const kinds = (body) => proseAssembly(body).map(h => h.kind)

  test('a word picked on a count beside other text is reported, in every spelling', () => {
    for (const body of [
      '<p>{n} {n === 1 ? \'item\' : \'items\'}</p>\n',
      '<p>You have {n} order{n === 1 ? \'\' : \'s\'}</p>\n',
      '<p>{n} order{n !== 1 && \'s\'}</p>\n',
    ]) {
      const { findings } = run('pa-plural', body)
      expect(findings.length).toBeGreaterThan(0)
      expect(findings[0].message).toMatch(/FJS-D254/)
    }
  })

  test('the template-literal and attribute forms are reported', () => {
    expect(kinds('<p>{`${n} ${n === 1 ? \'match\' : \'matches\'}`}</p>\n')).toEqual(['template'])
    expect(kinds('<Callout title={`${n} rule${n === 1 ? \'\' : \'s\'} cannot fire`} />\n')).toEqual(['template'])
    expect(kinds('<Button aria-label="Show {n} more {n === 1 ? \'row\' : \'rows\'}" />\n')).toEqual(['plural'])
  })

  test('an {#if} around a bare word on a count, inside a sentence, is reported', () => {
    expect(kinds('<p>{n} item{#if n !== 1}s{/if} left</p>\n')).toEqual(['block'])
  })

  test('a + chain of prose and two or more pieces is reported', () => {
    expect(kinds('<p>{order.ref + \' goes \' + from + \' to \' + to}</p>\n')).toEqual(['concat'])
    expect(kinds('<p>{\'Orders over the last \' + days + \' days\'}</p>\n')).toEqual(['concat'])
    expect(kinds('<Dialog title={\'Move \' + a + \' to \' + b} />\n')).toEqual(['concat'])
  })

  test('ONE parameter in one sentence is one unit, however it is written', () => {
    for (const body of [
      '<p>You have {n} orders</p>\n',
      '<p>Hello, <b>{name}</b>! You have <a href="/o">{n} orders</a> pending.</p>\n',
      '<p>{\'Invoice #\' + id}</p>\n',
      '<Button aria-label={\'Clear \' + label} />\n',
      '<p>{`You have ${n} orders`}</p>\n',
      '<p>{`${a} of ${b} selected`}</p>\n',
    ]) expect(kinds(body)).toEqual([])
  })

  test('a choice between WHOLE messages is not a word picked', () => {
    for (const body of [
      '<p>{n === 1 ? \'One order\' : `${n} orders`}</p>\n',
      '<span>{open ? \'open\' : \'shut\'}</span>\n',
      '<p>{n === 1 ? \'You have 1 order\' : `You have ${n} orders`}</p>\n',
      '<button aria-label={collapsed ? \'Expand the sidebar\' : \'Collapse the sidebar\'} />\n',
    ]) expect(kinds(body)).toEqual([])
  })

  test('a word picked on something that is not a count is ambiguous: kind pick, not graded', () => {
    const body = '<p>Status: {done ? \'Done\' : \'Open\'}</p>\n'
    expect(kinds(body)).toEqual(['pick'])
    expect(run('pa-pick', body).findings).toEqual([])
  })

  test('only what a person reads is read: script, style, comments and machine attributes', () => {
    for (const body of [
      '<script>\n  const label = `${n} item${n === 1 ? \'\' : \'s\'}`\n</script>\n<p>x</p>\n',
      '<!-- {n} {n === 1 ? \'item\' : \'items\'} -->\n<p>x</p>\n',
      '<div class={\'card \' + tone + \' wide\'} id={\'row-\' + a + \'-\' + b}>x</div>\n',
      '<style>p::after { content: "a" }</style>\n<p>x</p>\n',
    ]) expect(kinds(body)).toEqual([])
  })

  test('a finding names the file, the line and the way out', () => {
    const { findings } = run('pa-line', '<h1>Orders</h1>\n<p>{n} {n === 1 ? \'row\' : \'rows\'}</p>\n')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(2)
    expect(findings[0].file).toMatch(/x\.mesa$/)
    expect(findings[0].message).toMatch(/WHOLE sentences/)
  })

  test('a tree with no client surface skips rather than passing', () => {
    const { skipped } = only(tree('pa-none', { 'db/schema.lite': SCHEMA }), 'prose-assembled')
    expect(skipped).toBeTruthy()
  })
})

describe('detail-read-dead', () => {
  const screen = (body) => ({ ...CLEAN, 'web/src/pages/x.mesa': body })

  test('a bare assignment keeps the row, so it is reported', () => {
    const root = tree('drd-bare', screen(
      "<script>\n  let order = null\n  async function load() {\n" +
      "    order = await orders.service.get(page.params.id)\n  }\n</script>\n"))
    const { findings } = only(root, 'detail-read-dead')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/orders\.record\(id\)/)
    expect(findings[0].message).toMatch(/`order` keeps a row/)
  })

  test('a wrapped ternary is the same read — the assignment is a line up', () => {
    const root = tree('drd-ternary', screen(
      "<script>\n  let customer = null\n  async function load() {\n" +
      "    customer = order?.customerId\n" +
      "      ? await customers.service.get(order.customerId).catch(() => null)\n" +
      "      : null\n  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toHaveLength(1)
  })

  test('a const local is a one-shot read and is left alone', () => {
    const root = tree('drd-const', screen(
      "<script>\n  async function label(id) {\n" +
      "    const row = await orders.service.get(id)\n    return row.reference\n  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('a comparison is not an assignment', () => {
    const root = tree('drd-compare', screen(
      "<script>\n  async function same(id) {\n" +
      "    return current == await orders.service.get(id)\n  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('the assignment inside a .then callback is the same dead read', () => {
    // The spelling a GENERATOR reaches for, and the one that was invisible: the
    // call is a statement and the assignment is forward, inside the callback
    // that resolves it, where the backward walk above cannot see it. It was
    // what `fli admin:generate` emitted once per model, which is the worst
    // place for a blind spot — a hand-written screen is one screen and a
    // generated one is every screen.
    const root = tree('drd-then', screen(
      "<script>\n  let record = null\n" +
      "  orders.service.get(id)\n" +
      "    .then(row => { record = row })\n" +
      "    .catch(e => { failed = e.message })\n</script>\n"))
    const { findings } = only(root, 'detail-read-dead')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/`record` keeps a row/)
  })

  test('FJS-2741: an assignment in .catch is the error path, never the row kept', () => {
    const root = tree('drd-catch-only', screen(
      "<script>\n  function open(id) {\n" +
      "    clients.service.get(id)\n" +
      "      .then((c) => pick(c))\n" +
      "      .catch((e) => { error = e.message })\n" +
      "  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('FJS-2741: the .then on a line shared with .catch names the kept row', () => {
    const root = tree('drd-then-catch-line', screen(
      "<script>\n  let record = null\n  function open(id) {\n" +
      "    clients.service.get(id).then((c) => { record = c }).catch((e) => { error = e.message })\n" +
      "  }\n</script>\n"))
    const { findings } = only(root, 'detail-read-dead')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/`record` keeps a row/)
  })

  test('a .then that keeps nothing is not a dead read', () => {
    // The control beside it. A callback that acts on the row rather than
    // parking it has nothing to go stale, so a rule matching every `.then`
    // after a `get()` would report the shape it should be recommending.
    const root = tree('drd-then-transient', screen(
      "<script>\n  function open(id) {\n" +
      "    orders.service.get(id)\n" +
      "      .then(row => goto('/orders/' + row.reference))\n  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('an unrelated assignment three lines down is not this read', () => {
    // What bounds the forward walk. Without the chain guard the loop scans on
    // from any `get()` and pairs the first `NAME =` inside any arrow function
    // it meets — so a one-shot read followed by an unrelated loop reports a
    // variable that has nothing to do with it, and a rule that fires on
    // everything cannot be told from one that works.
    const root = tree('drd-then-unrelated', screen(
      "<script>\n  async function totals(id) {\n" +
      "    const row = await orders.service.get(id)\n" +
      "    lines.forEach(x => { total = total + x.amount })\n" +
      "    return total\n  }\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('watching it is what silences the rule', () => {
    const root = tree('drd-record', screen(
      "<script>\n  let order = null\n  const row = orders.record(page.params.id)\n" +
      "  row.subscribe(v => { order = v })\n</script>\n"))
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })

  test('a surface with no service.get() at all is SKIPPED, not passed', () => {
    // A rule that found nothing because there was nothing to look at has not
    // run, and reporting the two as one number is how coverage quietly stops.
    // CLEAN carries a legitimate `service.get()` so the rule runs there, so
    // this tree has to drop the whole surface and rebuild the part it needs.
    const root = tree('drd-none', without('web/src/components/',
      { 'web/src/components/x.mesa':"<script>\n  let x = 1\n</script>\n" }))
    const res = only(root, 'detail-read-dead')
    expect(res.findings).toEqual([])
    expect(res.ran).not.toContain('detail-read-dead')
    expect(res.skipped.map(s => s.rule)).toContain('detail-read-dead')
  })

  test('it reads the client surfaces, not the API', () => {
    const root = tree('drd-api', {
      ...CLEAN,
      'api/src/services/x.ts': "let row\nrow = await orders.service.get(1)\n",
    })
    expect(only(root, 'detail-read-dead').findings).toEqual([])
  })
})

describe('envelope-hedge', () => {
  const screen = (body) => ({ ...CLEAN, 'web/src/pages/x.mesa': body })
  const script = (line) => screen(`<script>\n  async function load() {\n    ${line}\n  }\n</script>\n`)

  test('a value read as the envelope OR itself is reported', () => {
    const root = tree('eh-or-self', script('rows = answer?.data ?? answer ?? []'))
    const { findings } = only(root, 'envelope-hedge')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/FJS-D937/)
    expect(findings[0].message).toMatch(/findData\(\)/)
  })

  test('an Array.isArray guard over the same value is the same guess', () => {
    const root = tree('eh-isarray', script('rows = Array.isArray(raw) ? raw : (raw?.data ?? [])'))
    expect(only(root, 'envelope-hedge').findings).toHaveLength(1)
  })

  test('a member path counts as one value', () => {
    const root = tree('eh-path', script('rows = res.body?.data ?? res.body'))
    expect(only(root, 'envelope-hedge').findings).toHaveLength(1)
  })

  test('a guard over a call caught to null is left alone — text cannot tell it from a guess', () => {
    const root = tree('eh-null-guard', script('rows = list?.data ?? []'))
    expect(only(root, 'envelope-hedge').findings).toEqual([])
  })

  test('falling back to a DIFFERENT member of the same value is not a hedge', () => {
    const root = tree('eh-error-body', script('errs = err?.data ?? err?.errors ?? []'))
    expect(only(root, 'envelope-hedge').findings).toEqual([])
  })

  test('falling back to a longer name that starts the same is not the value', () => {
    const root = tree('eh-prefix', script('rows = r?.data ?? rows'))
    expect(only(root, 'envelope-hedge').findings).toEqual([])
  })
})

describe('resource-model-miss', () => {
  const withVariant = (body) => ({
    ...CLEAN,
    'db/schema.lite':      SCHEMA + '\nmodel ProductVariant { id Int @id }\n',
    'web/src/pages/x.mesa': body,
  })

  test('a name that reaches no model, where the model plainly exists, is an error', () => {
    const root = tree('rm-kebab', withVariant("<script module>\n" +
      "export const variants = createResource('product-variants')\n</script>\n"))
    const { findings } = only(root, 'resource-model-miss')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/model: 'ProductVariant'/)
  })

  test('stating the model answers it, even three lines down', () => {
    const root = tree('rm-stated', withVariant("<script module>\n" +
      "export const variants = createResource('product-variants', {\n" +
      "  idField: 'id',\n  model: 'ProductVariant',\n})\n</script>\n"))
    expect(only(root, 'resource-model-miss').findings).toEqual([])
  })

  test('a resource over no model is judged on nothing', () => {
    // `createResource('hub')` with no model Hub is a whole kind of resource.
    // Reporting it is how a rule gets turned off.
    const root = tree('rm-none', withVariant("<script module>\n" +
      "export const hub = createResource('hub')\n</script>\n"))
    expect(only(root, 'resource-model-miss').findings).toEqual([])
  })

  test('a name that resolves is silent — including an irregular', () => {
    const root = tree('rm-ok', {
      ...CLEAN,
      'db/schema.lite':       SCHEMA + '\nmodel Child { id Int @id }\n',
      'web/src/pages/x.mesa': "<script module>\nexport const children = createResource('children')\n" +
                              "export const leads = createResource('leads')\n</script>\n",
    })
    expect(only(root, 'resource-model-miss').findings).toEqual([])
  })
})

describe('service-as-system', () => {
  // FJS-519. `asSystem()` keeps the tenant it is standing in — so which client
  // is elevated decides whether the answer is scoped at all. The app-level
  // client cannot be named positively (`app.own(<any name>, db)`), so the
  // rule tests the other direction.
  // CLEAN already declares row tenancy. `tenancy` REPLACES that block, so ''
  // is an app that declares none.
  const svc = (body, tenancy = null) => ({
    ...CLEAN,
    'db/schema.lite': tenancy === null
      ? CLEAN['db/schema.lite']
      : CLEAN['db/schema.lite'].replace(/^tenancy \{[^}]*\}\n/m, tenancy),
    'api/src/services/leads.service.ts':
      "import { createService } from '@frontierjs/junction'\n" + body,
  })

  test('the app client elevated inside a service is a warning', () => {
    const root = tree('sas-app', svc('export default createService({\n' +
      '  find: () => $.app.data.asSystem().lead.findMany({ where: {} }),\n})\n'))
    const { findings } = only(root, 'service-as-system')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toMatch(/\$\.app\.data\.asSystem\(\)/)
    expect(findings[0].message).toMatch(/EVERY tenant/)
  })

  test('a cast does not hide the receiver', () => {
    // Three of basecamp's sites are spelled this way.
    const root = tree('sas-cast', svc('export default createService({\n' +
      '  find: () => ($.app.data as any).asSystem().lead.findMany({ where: {} }),\n})\n'))
    const { findings } = only(root, 'service-as-system')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/^\$\.app\.data\.asSystem/)
  })

  // FJS-3528. An unread `!` answered no receiver, and the call was skipped.
  test('a non-null assertion does not hide the receiver', () => {
    const root = tree('sas-bang', svc('export default createService({\n' +
      '  find: () => $.app.data!.asSystem().lead.findMany({ where: {} }),\n' +
      '  get:  () => ($.app.data! as any).asSystem().lead.findFirst({ where: {} }),\n' +
      '  own:  () => $.db!.asSystem().lead.findFirst({ where: {} }),\n})\n'))
    const { findings } = only(root, 'service-as-system')
    expect(findings.map(f => f.line)).toEqual([3, 4])
    expect(findings[0].message).toMatch(/^\$\.app\.data\.asSystem/)
    expect(findings[1].message).toMatch(/^\$\.app\.data\.asSystem/)
  })

  test('the request client, either spelling, is the correct shape', () => {
    const root = tree('sas-scoped', svc('export default createService({\n' +
      '  find: () => $.db.asSystem().lead.findMany({ where: {} }),\n' +
      '  get:  (ctx) => $.db.asSystem().lead.findFirst({ where: {} }),\n})\n'))
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  // FJS-2077. `app.withDb(fn)` hands `fn` the client of a call it entered, so
  // the callback's first parameter stays in the tenant `runAs` named.
  test('the client app.withDb hands over is the request shape, in either spelling', () => {
    const root = tree('sas-withdb', svc('export default createService({\n' +
      '  sync: (ctx) => ctx.app.runAs(null, { tenant: 1 }, () => ctx.app.withDb(async (tdb) => {\n' +
      '    await tdb.asSystem().lead.create({ data: {} })\n' +
      '  })),\n' +
      '  other: (ctx) => ctx.app.withDb(function (scoped: any) {\n' +
      '    return scoped.asSystem().lead.findMany({ where: {} })\n' +
      '  }),\n' +
      '  third: (ctx) => ctx.app.withDb(async db => db.asSystem().lead.findMany({ where: {} })),\n' +
      '})\n'))
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  test('a withDb callback does not exempt the app client beside it', () => {
    const root = tree('sas-withdb-app', svc('export default createService({\n' +
      '  sync: (ctx) => ctx.app.withDb(async (tdb) => {\n' +
      '    await $.app.data.asSystem().lead.create({ data: {} })\n' +
      '  }),\n' +
      '})\n'))
    expect(only(root, 'service-as-system').findings).toHaveLength(1)
  })

  test('no tenancy block: a withDb client crosses every user too', () => {
    const root = tree('sas-withdb-none', svc('export default createService({\n' +
      '  sync: (ctx) => ctx.app.withDb(async (tdb) => { await tdb.asSystem().lead.create({ data: {} }) }),\n' +
      '})\n', ''))
    expect(only(root, 'service-as-system').findings).toHaveLength(1)
  })

  // FJS-D2320. A method declared `tenant: false` spans tenants through the
  // request client, so the app client has no reason left inside one.
  test('a tenant: false method elevates the request client, and the app client still warns', () => {
    const run = client => 'export default createService({\n' +
      "  methods: ['find', { method: 'run', tenant: false }],\n" +
      `  run: () => ${client}.asSystem().lead.findMany({ where: {} }),\n})\n`
    expect(only(tree('sas-platform', svc(run('$.db'))), 'service-as-system').findings).toEqual([])
    const { findings } = only(tree('sas-platform-app', svc(run('$.app.db'))), 'service-as-system')
    expect(findings.map(f => f.line)).toEqual([4])
    expect(findings[0].message).toMatch(/tenant: false/)
  })

  test('a local bound to the request client is the same shape', () => {
    const root = tree('sas-local', svc('export default createService({\n' +
      '  find: (ctx) => {\n    const db = $.db\n' +
      '    return db.asSystem().lead.findMany({ where: {} })\n  },\n})\n'))
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  // FJS-1791. With no tenancy block there is no claim to keep, so the request's
  // own client is no safer than the app's: either one crosses every user. The
  // generated apps declare no tenancy (theirs is membership policies), and the
  // rule skipping them is how four elevations went unreported.
  test('no tenancy block: every elevation in a service crosses every user', () => {
    const root = tree('sas-none', svc('export default createService({\n' +
      '  find:  () => $.app.data.asSystem().lead.findMany({ where: {} }),\n' +
      '  place: () => $.db.asSystem().lead.create({ data: {} }),\n' +
      '  get:   (ctx) => $.db.asSystem().lead.findFirst({ where: {} }),\n})\n', ''))
    const { findings } = only(root, 'service-as-system')
    expect(findings.map(f => f.line)).toEqual([3, 4, 5])
    expect(findings[1].message).toMatch(/\$\.db\.asSystem\(\)/)
    expect(findings[1].message).toMatch(/no row tenancy/)
  })

  test('no tenancy block: the module client inside a service is seen too', () => {
    // notifications' README § Sending shows `db.asSystem().user.findUnique(…)`
    // in an `after` hook. service-module-db's pattern cannot match it by design.
    const root = tree('sas-none-db', svc('import { db } from "../core/db.ts"\n' +
      'export default createService({\n' +
      '  after: { create: async () => { await db.asSystem().user.findUnique({ where: { id: 1 } }) } },\n})\n', ''))
    const { findings } = only(root, 'service-as-system')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/^db\.asSystem\(\)/)
  })

  test('no tenancy block: a job is still not inside a call', () => {
    const root = tree('sas-none-job', {
      ...svc('export default createService({})\n', ''),
      'api/src/jobs/sweep.job.ts': 'export default (app) => app.data.asSystem().lead.findMany({ where: {} })\n',
    })
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  // FJS-4713. A principal carrying the tenant claim is a tenant in scope, and
  // `asSystem()` keeps it, whichever client it was set on.
  test('a client whose principal carries the claim is scoped', () => {
    const root = tree('sas-claim', {
      ...svc('export default createService({\n' +
        '  a: () => $.app.data.$setAuth({ userId: "system", workspaceId: 1 }).asSystem().lead.findMany({}),\n' +
        '  b: ({ workspaceId }) => ($.app.data as any).$setAuth({ workspaceId }).asSystem().lead.findMany({}),\n' +
        '  c: () => ($.app.data.$setAuth({ workspaceId: 1 }) as any).asSystem().lead.findMany({}),\n' +
        '  d: (ctx) => $.app.data.$setAuth(ctx.user).asSystem().lead.findMany({}),\n' +
        '  e: () => $.app.data.$setAuth({ ...$.user, type: "x" }).asSystem().lead.findMany({}),\n' +
        '  f: () => {\n    const scoped = $.app.data.$setAuth({ workspaceId: 1 })\n' +
        '    return scoped.asSystem().lead.findMany({})\n  },\n})\n'),
      'api/src/domain/sync.ts': 'export const jobs = (db) => (tenant) =>\n' +
        '  db.$setAuth({ userId: "system", workspaceId: tenant }).asSystem()\n',
    })
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  test('a principal naming no claim is no tenant', () => {
    const root = tree('sas-claimless', svc('export default createService({\n' +
      '  a: () => $.app.data.$setAuth({ userId: "system" }).asSystem().lead.findMany({}),\n' +
      '  b: () => $.app.data.$setAuth(null).asSystem().lead.findMany({}),\n' +
      '  c: () => {\n    const scoped = $.app.data.$setAuth({ userId: 1 })\n' +
      '    return scoped.asSystem().lead.findMany({})\n  },\n})\n'))
    const { findings } = only(root, 'service-as-system')
    expect(findings.map(f => f.line)).toEqual([3, 4, 7])
    expect(findings[0].message).toMatch(/^\$\.app\.data\.\$setAuth\(…\)\.asSystem\(\)/)
    expect(findings[0].message).toMatch(/names no `workspaceId`/)
  })

  test('no tenancy block: a principal is no fence', () => {
    const root = tree('sas-claim-none', svc('export default createService({\n' +
      '  a: () => $.app.data.$setAuth({ workspaceId: 1 }).asSystem().lead.findMany({}),\n})\n', ''))
    expect(only(root, 'service-as-system').findings).toHaveLength(1)
  })

  // A call's arguments are not its receiver: `leadDb(tenant)` was graded as
  // `tenant`. What a helper answers is not in the call, so it is not graded.
  test('the arguments of a call are not its receiver', () => {
    const root = tree('sas-call', svc('export default createService({\n' +
      '  a: (tenant) => leadDb(tenant).asSystem().lead.findMany({}),\n' +
      '  b: async () => await ($.app.data as any).asSystem().lead.findMany({}),\n})\n'))
    expect(only(root, 'service-as-system').findings.map(f => f.line)).toEqual([4])
  })

  // FJS-3527. A domain helper runs in whatever scope called it, and takes the
  // client as a parameter, so only a client the file names itself is graded.
  test('a domain helper reaching for the app client is graded', () => {
    const root = tree('sas-domain-app', {
      ...svc('export default createService({})\n'),
      'api/src/domain/keys/scopes.ts': 'const sysOf = (app) => app.db!.asSystem()\n',
      'api/src/domain/keys/lines.ts':  "import { db } from '../../core/db.ts'\n" +
                                       'export const system = () => db.asSystem()\n',
    })
    const { findings } = only(root, 'service-as-system')
    expect(findings.map(f => f.message.split(' ')[0]).sort()).toEqual(['app.db.asSystem()', 'db.asSystem()'])
  })

  test('a client a domain helper is handed is the caller\'s, in either tenancy', () => {
    const helper = 'export async function merge(db, tx) {\n' +
                   '  await db.asSystem().lead.update({ where: { id: 1 }, data: {} })\n' +
                   '  await tx.asSystem().lead.findFirst({ where: {} })\n}\n'
    for (const tenancy of [null, '']) {
      const root = tree(`sas-domain-param-${tenancy === null ? 'row' : 'none'}`, {
        ...svc('export default createService({})\n', tenancy),
        'api/src/domain/leads/merge.ts': "import type { Db } from '../../core/db.ts'\n" + helper,
      })
      expect(only(root, 'service-as-system').findings).toEqual([])
    }
  })

  test('no tenancy block and no elevation is quiet', () => {
    const root = tree('sas-none-clean', svc('export default createService({\n' +
      '  find: () => $.db.lead.findMany({ where: {} }),\n})\n', ''))
    expect(only(root, 'service-as-system').findings).toEqual([])
  })

  test('strategy database is skipped — one client is one file', () => {
    // The hazard is physical there: a system context cannot reach a second
    // tenant's database, so every finding would be noise. `example` is this.
    const root = tree('sas-db', svc('export default createService({\n' +
      '  find: () => $.app.data.asSystem().lead.findMany({ where: {} }),\n})\n',
      'tenancy { strategy database  dir "./shops" }\n'))
    const { findings, skipped } = only(root, 'service-as-system')
    expect(findings).toEqual([])
    expect(skipped[0].why).toMatch(/strategy database/)
  })

  test('a doc comment naming the block is not the block', () => {
    // This repo's own schema says *declared once in the `tenancy { }` block
    // below*, and an unblanked match reads that empty pair as the declaration
    // and skips the whole app.
    const root = tree('sas-comment', svc('export default createService({\n' +
      '  find: () => $.app.data.asSystem().lead.findMany({ where: {} }),\n})\n',
      '/// scoped by the `tenancy { }` block below\n' +
      'tenancy { strategy row  column workspaceId  claim workspaceId }\n'))
    expect(only(root, 'service-as-system').findings).toHaveLength(1)
  })
})

describe('service-module-db', () => {
  const svc = (body) => ({
    ...CLEAN,
    'api/src/services/leads.service.ts':
      "import { db } from '../core/db.ts'\nimport { createService } from '@frontierjs/junction'\n" + body,
  })

  test('the module client inside a service is an error', () => {
    const root = tree('md-module', svc('export default createService({\n' +
      '  find: () => db.lead.findMany({ where: {} }),\n})\n'))
    const { findings } = only(root, 'service-module-db')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(4)
    expect(findings[0].message).toMatch(/carries no principal/)
  })

  test('the request-scoped client, either spelling, is the correct shape', () => {
    const root = tree('md-scoped', svc('export default createService({\n' +
      '  find:   () => $.db.lead.findMany({ where: {} }),\n' +
      '  get:    (ctx) => $.db.lead.findFirst({ where: {} }),\n})\n'))
    expect(only(root, 'service-module-db').findings).toEqual([])
  })

  test('asSystem() off the module client is the deliberate bypass', () => {
    // It says which client it means, in the one word that means it. The shape
    // this rule is for is the one that says nothing.
    const root = tree('md-system', svc('export default createService({\n' +
      '  find: () => db.asSystem().lead.findMany({ where: {} }),\n})\n'))
    expect(only(root, 'service-module-db').findings).toEqual([])
  })

  test('a local binding off ctx is not the module client', () => {
    const root = tree('md-local', {
      ...CLEAN,
      'api/src/services/leads.service.ts':
        "import { createService } from '@frontierjs/junction'\n" +
        'export default createService({\n' +
        '  find: (ctx) => { const db = $.db; return db.lead.findMany({ where: {} }) },\n})\n',
    })
    expect(only(root, 'service-module-db').findings).toEqual([])
  })
})

describe('service-module-db — in a job', () => {
  const job = (body) => ({
    ...CLEAN,
    'api/src/jobs/sweep.job.ts':
      "import { db } from '../core/db.ts'\nimport { defineJob } from '@frontierjs/caravan'\n" + body,
  })

  test('the module client inside a job is an error that names ctx.app.withDb', () => {
    const root = tree('md-job', job('export default defineJob({\n' +
      '  handle: async () => { await db.lead.deleteMany({ where: {} }) },\n})\n'))
    const { findings } = only(root, 'service-module-db')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toMatch(/sweep\.job\.ts$/)
    expect(findings[0].message).toMatch(/ctx\.app\.withDb/)
  })

  test('a client handed out by ctx.app.withDb is the correct shape', () => {
    const root = tree('md-job-scoped', {
      ...CLEAN,
      'api/src/jobs/sweep.job.ts':
        "import { defineJob } from '@frontierjs/caravan'\n" +
        'export default defineJob({\n' +
        '  handle: (ctx) => ctx.app.withDb((db) => db.lead.deleteMany({ where: {} })),\n})\n',
    })
    expect(only(root, 'service-module-db').findings).toEqual([])
  })
})

describe('scheduler-dispatch', () => {
  test('a timer that dispatches into the queue is an error', () => {
    const root = tree('sd-inline', api(
      "app.scheduler.every('5m', () => app.jobs.dispatch(sweep, { at: 1 }))\n"))
    const { findings } = only(root, 'scheduler-dispatch')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/every replica/)
  })

  test('the callback is read whole, not the line it opened on', () => {
    const root = tree('sd-multiline', api(
      "app.scheduler.cron('*/5 * * * *', async () => {\n" +
      '  const rows = await pending()\n' +
      '  for (const r of rows) await dispatch(bookCourier, r)\n' +
      '})\n'))
    expect(only(root, 'scheduler-dispatch').findings).toHaveLength(1)
  })

  test('the queue owning its own schedule is the fix, and is silent', () => {
    const root = tree('sd-jobs', api(
      "app.jobs.schedule('sweep', '*/5 * * * *', () => dispatch(sweep, {}))\n"))
    expect(only(root, 'scheduler-dispatch').findings).toEqual([])
  })

  test('a timer with no row behind it is what app.scheduler is for', () => {
    const root = tree('sd-cache', api("app.scheduler.every('1m', () => cache.sweep())\n"))
    expect(only(root, 'scheduler-dispatch').findings).toEqual([])
  })
})

describe('battery-raw-secret', () => {
  test('a literal apiKey in a mailer constructor is a warning', () => {
    const root = tree('brs-literal', api(
      "app.configure(mail({ mailer: createResendMailer({ apiKey: 're_live_x', from: 'a@b.test' }) }))\n"))
    const { findings } = only(root, 'battery-raw-secret')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/apiKeyRef/)
  })

  test('a key read from the environment is still a key held in the closure', () => {
    const root = tree('brs-env', api(
      'const mail = createResendMailer({\n  from: "a@b.test",\n  apiKey: process.env.RESEND_API_KEY!,\n})\n'))
    expect(only(root, 'battery-raw-secret').findings).toHaveLength(1)
  })

  test('the shorthand is the same key', () => {
    const root = tree('brs-short', api(
      "const mail = createResendMailer({ apiKey, from: 'a@b.test' })\n"))
    expect(only(root, 'battery-raw-secret').findings).toHaveLength(1)
  })

  test('a credential reference is the shape the rule is asking for, and is silent', () => {
    const root = tree('brs-ref', api(
      "createResendMailer({ credentials: { get: k => process.env[k] }, apiKeyRef: 'RESEND_API_KEY', from: 'a@b.test' })\n"))
    expect(only(root, 'battery-raw-secret').findings).toEqual([])
  })

  test('the hazard described in a comment is not the hazard', () => {
    const root = tree('brs-comment', api(
      '// createResendMailer({ apiKey }) holds the secret for the life of the process\n'))
    expect(only(root, 'battery-raw-secret').findings).toEqual([])
  })
})

describe('queue-operator-verb', () => {
  test('a service that pauses a queue is an error, and names the gate it skips', () => {
    const root = tree('qov-service', {
      'api/src/services/ops.service.ts':
        "export default createService({ halt: (ctx) => ctx.app.jobs.queue('mail').pause() })\n",
    })
    const { findings } = only(root, 'queue-operator-verb')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/ADMINISTRATOR/)
  })

  test('a bound handle is read too, and so is a job file', () => {
    const root = tree('qov-bound', {
      'api/src/jobs/nightly.job.ts':
        "export default defineJob({ run: async (ctx) => {\n" +
        "  const q = ctx.app.jobs.queue('reports')\n" +
        "  await q.drain({ timeout: 1000 })\n" +
        "}})\n",
    })
    const { findings } = only(root, 'queue-operator-verb')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/job file/)
  })

  test('pausing EVERY queue from a service is an error too', () => {
    const root = tree('qov-every', {
      'api/src/services/ops.service.ts':
        "export default createService({ halt: (ctx) => ctx.app.jobs.pause({ reason: 'x' }) })\n",
    })
    const { findings } = only(root, 'queue-operator-verb')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/^jobs\.pause\(\)/)
  })

  test('purging a queue from a service is an error', () => {
    const root = tree('qov-purge', {
      'api/src/services/ops.service.ts':
        "export default createService({ wipe: (ctx) => ctx.app.jobs.queue('mail').purge() })\n",
    })
    const { findings } = only(root, 'queue-operator-verb')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/^queue\(…\)\.purge\(\)/)
  })

  // The pair: the app verbs on the same handle are the app's to call.
  test('reading a queue from a service is silent', () => {
    const root = tree('qov-read', {
      'api/src/services/ops.service.ts':
        "export default createService({ status: (ctx) => ctx.app.jobs.queue('mail').state(), all: (ctx) => ctx.app.jobs.stats() })\n",
    })
    expect(only(root, 'queue-operator-verb').findings).toEqual([])
  })

  // A console script or a deploy hook is where the verb belongs.
  test('the same call outside a service or job file is silent', () => {
    const root = tree('qov-script', {
      'api/scripts/maintenance.ts': "await app.jobs.queue('mail').pause({ reason: 'migration' })\n",
    })
    expect(only(root, 'queue-operator-verb').skipped ?? only(root, 'queue-operator-verb').findings).toBeTruthy()
    expect(only(root, 'queue-operator-verb').findings ?? []).toEqual([])
  })
})

describe('transition-methods', () => {
  // A machine plus the code that drives it. `moves` replaces the schema's
  // clause list; `drives` replaces the service body. The clean tree's
  // `@@commitment(close)` makes `close` the commitment's to drive, so it is
  // dropped unless a case is about exactly that.
  //
  // The service declares a `methods:` list naming no move, because a service
  // over the model serves every move it does not narrow away (`FJS-1255`) — so
  // these cases grade the literal spellings and nothing else. `service`
  // replaces the declaration for the cases about that third spelling.
  const NARROW = "createService({ methods: ['find', 'get'] })"
  const app = (moves, drives, { owed = false, service = NARROW } = {}) => {
    const files = {
      ...CLEAN,
      'db/schema.lite': CLEAN['db/schema.lite'].replace(
        /@@transitions\(status,[\s\S]*?\)\n/,
        `@@transitions(status,\n    ${moves})\n`)
        .replace(owed ? /$^/ : /\n\s*@@commitment\(close[^\n]*/, ''),
      'api/src/services/leads.service.ts':
        "import { createService } from '@frontierjs/junction'\n" +
        `export default () => ${service}\n` + drives,
    }
    if (service === null) delete files['api/src/services/leads.service.ts']
    return files
  }

  test('the clean tree drives every move it declares', () => {
    const root = tree('tm-clean', CLEAN)
    const { findings, skipped } = only(root, 'transition-methods')
    expect(skipped).toHaveLength(0)
    expect(findings).toHaveLength(0)
  })

  test('a move nothing names, by either spelling, is a warning', () => {
    const root = tree('tm-dead', app(
      'qualify: new -> qualified,\n    close: qualified -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n"))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toMatch(/Lead\.close -> closed/)
    // Reported where the declaration is — the service has nothing to point at.
    expect(findings[0].file).toMatch(/schema\.lite$/)
  })

  test('naming the state it moves TO counts as driving it', () => {
    // `update({ data: { status: 'closed' } })` is the same move litestone
    // enforces, spelled by its target. A rule asking only for the move name
    // reports eleven of basecamp's nineteen and is wrong about eight.
    const root = tree('tm-by-state', app(
      'qualify: new -> qualified,\n    close: qualified -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.update({ where: {}, data: { status: 'closed' } })\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  test('a move a @@commitment owes is driven by the commitment', () => {
    // Paired: the same machine with no commitment still reports the move.
    const moves = 'qualify: new -> qualified,\n    close: qualified -> closed'
    const drives = "export const q = () => $.db.lead.transition($.id, 'qualify')\n"
    expect(only(tree('tm-owed', app(moves, drives, { owed: true })), 'transition-methods').findings).toHaveLength(0)
    expect(only(tree('tm-not-owed', app(moves, drives)), 'transition-methods').findings).toHaveLength(1)
  })

  test('a comment naming the move does not count as driving it', () => {
    // readCode blanks comments before any rule sees them. Without that, a file
    // documenting its own machine would silence the rule about it.
    const root = tree('tm-comment', app(
      'qualify: new -> qualified,\n    close: qualified -> closed',
      "// close: qualified -> closed, and the string 'closed' is in this comment\n" +
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(1)
  })

  test('a transition() naming no declared move is the other direction', () => {
    const root = tree('tm-undeclared', app(
      'qualify: new -> qualified,\n    close: [new, qualified] -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n" +
      "export const x = () => $.db.lead.transition($.id, 'archive')\n"))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'archive'\) names no move/)
    expect(findings[0].message).toMatch(/qualify, close/)
    expect(findings[0].file).toMatch(/leads\.service\.ts$/)
  })

  test("the state a move lands on is not a name transition() accepts", () => {
    // The two spellings are not interchangeable in both directions, and this
    // test exists because writing it the other way is what caught it. An
    // `update({ data: { status: 'closed' } })` makes the move; a
    // `transition(id, 'closed')` throws, because transition() resolves a move
    // NAME and this one is called `close`. Only an UNNAMED move is reachable by
    // its target, which is the case below this one.
    const root = tree('tm-target-name', app(
      'qualify: new -> qualified,\n    close: [new, qualified] -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'closed')\n"))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'closed'\) names no move/)
  })

  // ── comments inside the block ──────────────────────────────────────────
  //
  // The clause split is on top-level commas, so a comma inside a comment splits
  // a move in half — the name is lost and the fragments arrive as moves nobody
  // declared. It reached a real schema: basecamp's `loseContact` sits under a
  // six-line note carrying three commas, so the move went missing and a working
  // `transition(id, 'loseContact')` was reported as a call that "has never
  // worked", with a STATE listed among the moves the rule thought were there.
  //
  // Each case is a PAIR — the same machine with the comment removed must still
  // report nothing — because a parse that dropped every clause would satisfy
  // any test asking only that the false positive is gone.

  test('a comma inside a line comment does not split a move', () => {
    const moves = 'qualify: new -> qualified,\n' +
      '    // The counterpart, and the only one nothing asks for: it is noticed,\n' +
      '    // rather than requested, which is a different fact with a different fix.\n' +
      '    close: [new, qualified] -> closed'
    const root = tree('tm-comment-comma', app(moves,
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  test('…and the move it guards is still DECLARED, not merely unreported', () => {
    // The pair that matters, and it is the sharper direction: the row above
    // passes if the comment made the whole block unreadable, because a rule that
    // declared nothing reports nothing. This drives a move that does NOT exist,
    // so the message has to list the two that do.
    const moves = 'qualify: new -> qualified,\n' +
      '    // A note, with a comma in it.\n' +
      '    close: [new, qualified] -> closed'
    const root = tree('tm-comment-declared', app(moves,
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n" +
      "export const x = () => $.db.lead.transition($.id, 'archive')\n"))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'archive'\) names no move/)
    expect(findings[0].message).toMatch(/Declared moves: qualify, close\./)
  })

  test('a trailing comment on a clause line is dropped too', () => {
    const moves = 'qualify: new -> qualified,   // asked for, by a person\n' +
      '    close: [new, qualified] -> closed  // noticed, not asked for'
    const root = tree('tm-comment-trailing', app(moves,
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  test('a block comment is dropped, including the parens inside it', () => {
    // A `(` or `)` in a comment breaks the BALANCE scan rather than the clause
    // split, which is why comments go before it: an unbalanced count runs the
    // block to the end of the file and takes every later model with it.
    const moves = 'qualify: new -> qualified,\n' +
      '    /* close is the one nobody asks for (it is noticed), so: */\n' +
      '    close: [new, qualified] -> closed'
    const root = tree('tm-comment-block', app(moves,
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  test('a from-LIST is one clause, and the move keeps its name', () => {
    // The parse that costs the most: `close: [new, qualified] -> closed` splits
    // on a top-level comma only. Split naively it becomes two clauses, the name
    // is lost, and the move is reported as `closed` — which is also a legal
    // spelling of it, so the bug hides.
    const root = tree('tm-fromlist', app(
      'qualify: new -> qualified,\n    close: [new, qualified] -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualify')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  test('an unnamed move is named after the state it moves to', () => {
    // `new -> qualified` names itself `qualified`, which is the spelling
    // transition() then has to use.
    const root = tree('tm-unnamed', app(
      'new -> qualified,\n    close: qualified -> closed',
      "export const q = () => $.db.lead.transition($.id, 'qualified')\n" +
      "export const c = () => $.db.lead.transition($.id, 'close')\n"))
    expect(only(root, 'transition-methods').findings).toHaveLength(0)
  })

  // ── A @system move is not served, so a service over the model excuses nothing ──
  //
  // Junction leaves it out of the methods it derives, so `createService({})`
  // gives a caller no way to make it; only code the app wrote does.
  test('a @system move behind a base service nothing runs is reported', () => {
    const root = tree('tm-system-unrun', app(
      'qualify: new -> qualified,\n    close: qualified -> closed @system',
      QUALIFY, { service: 'createService({})' }))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/Lead\.close -> closed is @system and nothing under api\/ runs it/)
    expect(findings[0].message).toMatch(/drop @system/)
    expect(findings[0].file).toMatch(/schema\.lite$/)
  })

  test('a @system move the app runs is silent, by call, by state or by an authored method', () => {
    const moves = 'qualify: new -> qualified,\n    close: qualified -> closed @system'
    for (const [name, drives] of [
      ['tm-system-call',   "export const c = () => $.db.lead.transition($.id, 'close', { system: true })\n"],
      ['tm-system-state',  "export const c = () => $.db.lead.update({ where: {}, data: { status: 'closed' }, system: ['status'] })\n"],
      ['tm-system-method', 'export const m = { async close(ctx) { return ctx.id } }\n'],
    ]) expect(only(tree(name, app(moves, QUALIFY + drives, { service: 'createService({})' })),
      'transition-methods').findings).toHaveLength(0)
  })

  test('the same move without @system is still reached by the base service', () => {
    expect(only(tree('tm-system-paired', app(
      'qualify: new -> qualified,\n    close: qualified -> closed', QUALIFY,
      { service: 'createService({})' })), 'transition-methods').findings).toHaveLength(0)
  })

  // ── A service over the model serves the moves by name (FJS-1255) ──────
  //
  // Paired throughout: the same machine behind a `methods:` list that leaves
  // the move out still reports it, so a rule that went silent for any tree
  // holding a service could not pass.

  const MOVES = 'qualify: new -> qualified,\n    close: qualified -> closed'
  const QUALIFY = "export const q = () => $.db.lead.transition($.id, 'qualify')\n"

  test('a base service with no methods: list reaches every move by its own name', () => {
    expect(only(tree('tm-served', app(MOVES, '', { service: 'createService({})' })),
      'transition-methods').findings).toHaveLength(0)
    const narrowed = only(tree('tm-served-narrow', app(MOVES, QUALIFY)), 'transition-methods').findings
    expect(narrowed).toHaveLength(1)
    expect(narrowed[0].message).toMatch(/Lead\.close -> closed/)
    expect(narrowed[0].message).toMatch(/leads\.service\.ts leaves it out/)
  })

  test('a methods: list reaches the moves it names, bare or as { method }', () => {
    for (const [name, service] of [
      ['tm-list-bare', "createService({ methods: ['find', 'close'] })"],
      ['tm-list-obj',  "createService({ methods: ['find', { method: 'close', gate: 5 }] })"],
    ]) expect(only(tree(name, app(MOVES, QUALIFY, { service })), 'transition-methods').findings).toHaveLength(0)
  })

  test("'readOnly' serves no move", () => {
    const service = "createService({ methods: 'readOnly' })"
    expect(only(tree('tm-readonly', app(MOVES, QUALIFY, { service })), 'transition-methods').findings).toHaveLength(1)
  })

  test('a model with no service yet is graded on nothing — the schema is written first', () => {
    // FJS-1778: a schema written before its services was never clean, and the
    // only reply was deleting the machine. The other direction still holds: a
    // transition() naming no move is reported with no service in sight.
    const root = tree('tm-schema-first', {
      ...app(MOVES, '', { service: null }),
      'api/src/jobs/sweep.job.ts': "export const x = () => $.db.lead.transition($.id, 'archive')\n",
    })
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'archive'\) names no move/)
  })

  test('a hand-written method naming a move the schema dropped is still reported', () => {
    const root = tree('tm-dropped', app(MOVES,
      QUALIFY + "export const r = () => $.db.lead.transition($.id, 'reopen')\n",
      { service: 'createService({})' }))
    const { findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/'reopen'\) names no move/)
  })

  test('a schema with no machine skips rather than passing', () => {
    const root = tree('tm-none', {
      ...CLEAN,
      'db/schema.lite': CLEAN['db/schema.lite'].replace(/@@transitions\(status,[\s\S]*?\)\n/, ''),
    })
    const { skipped, findings } = only(root, 'transition-methods')
    expect(findings).toHaveLength(0)
    expect(skipped[0].why).toMatch(/no @@transitions/)
  })

  test('an app with no api/ source skips — the machine is driven elsewhere', () => {
    const root = tree('tm-noapi', without('api/'))
    expect(only(root, 'transition-methods').skipped[0].why).toMatch(/no api\/ source/)
  })
})

describe('required-system-unfilled', () => {
  // The clean tree's `Lead.code` is required, @system and undefaulted, and its
  // service fills it in a hook. `service` replaces the service file; `extra`
  // adds files beside it.
  const STAMP = "export const stamp   = (ctx) => { ctx.data.code = 'L-1'; ctx.system.add('code') }\n"
  const SERVICE = CLEAN['api/src/services/leads.service.ts']
  const app = ({ service = SERVICE.replace(STAMP, ''), extra = {}, schema } = {}) => {
    const files = { ...CLEAN, 'api/src/services/leads.service.ts': service, ...extra }
    if (service === null) delete files['api/src/services/leads.service.ts']
    if (schema) files['db/schema.lite'] = schema(CLEAN['db/schema.lite'])
    return files
  }

  test('the clean tree fills its column, so the rule runs and finds nothing', () => {
    const { findings, skipped } = only(tree('rsu-clean', CLEAN), 'required-system-unfilled')
    expect(skipped).toHaveLength(0)
    expect(findings).toHaveLength(0)
  })

  test('a column nothing fills, under a service serving create, is a warning', () => {
    // FJS-1825: Project.apiToken, and no person could create a Project.
    const { findings } = only(tree('rsu-unfilled', app()), 'required-system-unfilled')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toMatch(/Lead\.code is required and @system/)
    expect(findings[0].message).toMatch(/leads\.service\.ts serves create/)
    expect(findings[0].message).toMatch(/ctx\.system\.add\('code'\)/)
  })

  test('system: [...] on a write anywhere under api/ fills it', () => {
    const extra = { 'api/src/domain/leads.ts':
      "export const open = (db, data) => db.lead.create({ data: { ...data, code: 'L-1' }, system: ['code'] })\n" }
    expect(only(tree('rsu-system-key', app({ extra })), 'required-system-unfilled').findings).toHaveLength(0)
  })

  test('an asSystem() create of the model naming the column fills it', () => {
    const extra = { 'api/src/domain/leads.ts':
      "export const open = (db, data) => db.asSystem().lead.create({ data: { ...data, code: 'L-1' } })\n" }
    expect(only(tree('rsu-as-system', app({ extra })), 'required-system-unfilled').findings).toHaveLength(0)
  })

  test('a test seeding the column is not the application filling it', () => {
    const extra = { 'api/test/leads.test.ts':
      "await db.lead.create({ data: { name: 'x', code: 'L-1' }, system: ['code'] })\n" }
    expect(only(tree('rsu-test-only', app({ extra })), 'required-system-unfilled').findings).toHaveLength(1)
  })

  test('the column named only in a comment does not fill it', () => {
    const service = SERVICE.replace(STAMP, "// ctx.system.add('code') belongs here\n")
    expect(only(tree('rsu-comment', app({ service })), 'required-system-unfilled').findings).toHaveLength(1)
  })

  test('a model with no service yet is graded on nothing — the schema is written first', () => {
    expect(only(tree('rsu-schema-first', app({ service: null })), 'required-system-unfilled').findings).toHaveLength(0)
  })

  test('a methods: list serves create only when it names it', () => {
    const svc = (methods) => "import { createService } from '@frontierjs/junction'\n" +
      `export default createService({ methods: ${methods} })\n`
    expect(only(tree('rsu-readonly', app({ service: svc("'readOnly'") })), 'required-system-unfilled').findings).toHaveLength(0)
    expect(only(tree('rsu-no-create', app({ service: svc("['find', 'get']") })), 'required-system-unfilled').findings).toHaveLength(0)
    expect(only(tree('rsu-create', app({ service: svc("['find', 'create']") })), 'required-system-unfilled').findings).toHaveLength(1)
  })

  test('a @@mirror model is the sync\'s to fill, even under a service serving create', () => {
    // Workbench's chat mirror: 58 findings on columns no caller ever creates.
    const schema = (text) => text + '\nmodel Room {\n  id         Int @id\n  externalId String\n  name       String\n\n' +
      '  @@mirror(key: externalId)\n  @@allow(read, true)\n}\n'
    const extra = { 'api/src/services/rooms.service.ts':
      "import { createService } from '@frontierjs/junction'\nexport default createService({ model: 'Room' })\n" }
    const { findings, skipped } = only(tree('rsu-mirror', app({ service: SERVICE, schema, extra })), 'required-system-unfilled')
    expect(skipped).toHaveLength(0)
    expect(findings).toHaveLength(0)
  })

  // FJS-3978: Grant's tokenHash arrives through @@trait, so a line scan of the
  // file never saw it and the rule skipped on an app that owed a filler.
  describe('a column that arrives through @@trait', () => {
    const viaTrait = (text) => text.replace('  code        String @system\n', '  @@trait(Tok)\n') +
      '\ntrait Tok {\n  code String @unique @guarded @system\n}\n'
    const MINT = { 'api/src/core/bearer.ts':
        "export const bearer = bearerClaim({ model: 'Lead', column: 'code', claims: {} })\n",
      'api/src/services/leads.service.ts':
        SERVICE.replace(STAMP, '').replace('createService({', 'createService({ hooks: bearer.mintOnCreate(),') }

    test('is graded, and unfilled is a warning on the model', () => {
      const { findings, skipped } = only(tree('rsu-trait', app({ schema: viaTrait })), 'required-system-unfilled')
      expect(skipped).toHaveLength(0)
      expect(findings).toHaveLength(1)
      expect(findings[0].message).toMatch(/Lead\.code is required and @system/)
    })

    test('a mintOnCreate() hook on a bearer naming the column fills it', () => {
      const { findings, skipped } = only(tree('rsu-mint', app({ schema: viaTrait, extra: MINT, service: MINT['api/src/services/leads.service.ts'] })), 'required-system-unfilled')
      expect(skipped).toHaveLength(0)
      expect(findings).toHaveLength(0)
    })
  })

  test('a default, an optional column, a scalar list and a @system move are not owed a filler', () => {
    for (const [name, spelling] of [
      ['rsu-default',  'code        String @system @default("L")'],
      ['rsu-optional', 'code        String? @system'],
      // FJS-2044: the column is NOT NULL DEFAULT '[]', so a create omitting it succeeds.
      ['rsu-list',     'code        String[] @system'],
      ['rsu-move',     ''],
    ]) {
      const schema = (text) => text.replace('code        String @system', spelling)
        .replace('close:   [new, qualified] -> closed)', 'close:   [new, qualified] -> closed,\n    reopen:  closed -> new @system)')
      const { findings, skipped } = only(tree(name, app({ schema })), 'required-system-unfilled')
      expect(findings).toHaveLength(0)
      expect(skipped[0].why).toMatch(/no required @system column/)
    }
  })
})

describe('commitment-swept', () => {
  // `Order` as `example` declared it the day step 3 of `IDEAS/ontology.md`
  // landed, and the sweep that step deleted — which made `cancel`, not the
  // committed `abandon`, because `abandon` was declared after it existed.
  const ORDER = `
enum OrderStatus { pending paid shipped cancelled }
model Order {
  id        Int         @id
  status    OrderStatus @default(pending)
  createdAt DateTime    @default(now())
  @@transitions(status,
    pay:     pending         -> paid,
    ship:    paid            -> shipped,
    cancel:  [pending, paid] -> cancelled,
    abandon: pending         -> cancelled @system
  )
  @@commitment(abandon, on: createdAt + 14d)
}
`
  const SWEEP =
    "export default defineJob({\n" +
    "  cron: '0 3 * * *',\n" +
    "  handler: async (ctx) => {\n" +
    "    const { data } = await ctx.app.service('orders').find({ status: 'pending' })\n" +
    "    for (const o of data) await ctx.app.service('orders').call('cancel', o.id, null)\n" +
    "  },\n" +
    "})\n"

  test('the sweep a commitment replaced is a finding, though it names another move', () => {
    const root = tree('cs-sweep', { 'db/schema.lite': ORDER, 'api/src/jobs/abandoned-orders-sweep.job.ts': SWEEP })
    const { findings } = only(root, 'commitment-swept')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toMatch(/Order\.abandon \(it names 'cancel'\)/)
    expect(findings[0].line).toBe(5)
  })

  test('the move on a RELATED model is graded on that model', () => {
    const root = tree('cs-relation', {
      'db/schema.lite': `
enum SubStatus { active pastDue cancelled }
enum InvoiceStatus { issued paid }
model Subscription {
  id     Int       @id
  status SubStatus @default(active)
  @@transitions(status, lapse: active -> pastDue, cancel: [active, pastDue] -> cancelled)
}
model Invoice {
  id             Int           @id
  status         InvoiceStatus @default(issued)
  dueOn          DateTime
  subscription   Subscription  @relation(fields: [subscriptionId], references: [id])
  subscriptionId Int
  @@commitment(subscription.lapse, on: dueOn + 7d, while: status == 'issued')
}
`,
      'api/src/jobs/subscriptions-dun.job.ts':
        "export default defineJob({ handler: async () => {\n" +
        "  for (const s of await sys.subscription.findMany({})) await sys.subscription.transition(s.id, 'lapse')\n" +
        "} })\n",
    })
    const { findings } = only(root, 'commitment-swept')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/Subscription\.lapse .* Invoice declares @@commitment\(subscription\.lapse\)/)
  })

  // Each silence is paired with the sweep above still firing over the same
  // schema, because a rule that stopped reading the schema would pass all four.
  test('a job moving the model somewhere else is silent', () => {
    const root = tree('cs-other', { 'db/schema.lite': ORDER, 'api/src/jobs/orders-ship.job.ts':
      "export default defineJob({ handler: async (ctx) => { await ctx.app.db.order.transition(ctx.data.id, 'ship') } })\n" })
    expect(only(root, 'commitment-swept').findings).toEqual([])
  })

  test("a job naming the state but not the model is silent", () => {
    const root = tree('cs-no-model', { 'db/schema.lite': ORDER, 'api/src/jobs/bookings-tidy.job.ts':
      "export default defineJob({ handler: async (ctx) => { await ctx.app.db.booking.updateMany({ data: { status: 'cancelled' } }) } })\n" })
    expect(only(root, 'commitment-swept').findings).toEqual([])
  })

  test('a service making the move is somebody asking for it early, and silent', () => {
    const root = tree('cs-service', { 'db/schema.lite': ORDER, 'api/src/services/orders.service.ts': SWEEP,
      'api/src/jobs/orders-ship.job.ts': "export default defineJob({ handler: async () => {} })\n" })
    expect(only(root, 'commitment-swept').findings).toEqual([])
  })

  test('the move named only in a comment is silent', () => {
    const root = tree('cs-comment', { 'db/schema.lite': ORDER, 'api/src/jobs/orders-report.job.ts':
      "// the old sweep called service('orders').call('cancel') here\n" +
      "export default defineJob({ handler: async (ctx) => ctx.app.db.order.count({}) })\n" })
    expect(only(root, 'commitment-swept').findings).toEqual([])
  })

  // The grader of a state-machine row works on rows a commitment lands in the
  // to-state, so it names that state to read it and moves them elsewhere.
  test('a job reading the to-state as a guard or a filter, and moving the row elsewhere, is silent', () => {
    const job = (body) => ({ 'db/schema.lite': ORDER, 'api/src/jobs/orders-ship.job.ts':
      `export default defineJob({ handler: async (ctx) => {\n${body}\n} })\n` })
    for (const [name, body] of [
      ['not-equals guard',  "  const o = await ctx.app.db.order.findUnique({ where: { id: 1 } })\n  if (o.status !== 'cancelled') return\n  await ctx.app.db.order.transition(o.id, 'ship')"],
      ['equals guard',      "  const o = await ctx.app.db.order.findUnique({ where: { id: 1 } })\n  if ('cancelled' === o.status) return\n  await ctx.app.db.order.transition(o.id, 'ship')"],
      ['includes guard',    "  const o = await ctx.app.db.order.findUnique({ where: { id: 1 } })\n  if (['cancelled', 'shipped'].includes(o.status)) return\n  await ctx.app.db.order.transition(o.id, 'ship')"],
      ['where filter',      "  const rows = await ctx.app.db.order.findMany({ where: { status: 'cancelled' } })\n  for (const o of rows) await ctx.app.db.order.transition(o.id, 'ship')"],
    ]) {
      const root = tree(`cs-read-${name.replace(/\W/g, '-')}`, job(body))
      expect(only(root, 'commitment-swept').findings, name).toEqual([])
    }
  })

  test('a job writing the to-state still fires beside a guard that reads it', () => {
    const root = tree('cs-read-then-write', { 'db/schema.lite': ORDER, 'api/src/jobs/orders-tidy.job.ts':
      "export default defineJob({ handler: async (ctx) => {\n" +
      "  if (o.status !== 'cancelled') return\n" +
      "  await ctx.app.db.order.update({ where: { id: 1 }, data: { status: 'cancelled' } })\n" +
      "} })\n" })
    const { findings } = only(root, 'commitment-swept')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
  })
})

describe('commitment-unadmitted', () => {
  const app = (name, policies, { options = 'system: SYSTEM', claims = "id: 'system', role: 'system'" } = {}) => tree(name, {
    'db/schema.lite': `
claim isAdmin
claim isSystem
claim role
claim estimateId
enum EstimateStatus { open expired }
model Estimate {
  id         Int            @id
  status     EstimateStatus @default(open)
  validUntil DateTime
  @@transitions(status, expire: open -> expired @system)
  @@commitment(expire, on: validUntil + 1d)
  ${policies}
}
`,
    'api/src/core/gate.ts': `export const SYSTEM = { ${claims} } as const\n`,
    'api/src/app.ts': `import { SYSTEM } from './core/gate.ts'\nconst app = createApp({ root: import.meta.url, ${options} })\n`,
  })
  const found = (...args) => only(app(...args), 'commitment-unadmitted').findings

  test('a read policy the system principal can never meet is a finding (FJS-4846)', () => {
    const findings = found('cu-read', '@@allow(read, auth().isAdmin || id == auth().estimateId)')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].line).toBe(12)
    expect(findings[0].message).toMatch(/Estimate's read policy admits that principal on no row/)
  })

  test('update, postUpdate and a deny reading an absent claim refuse the fire too', () => {
    expect(found('cu-update', '@@allow(update, auth().isAdmin)')[0].message).toMatch(/update policy/)
    expect(found('cu-post', '@@allow(postUpdate, auth().isAdmin)')[0].message).toMatch(/postUpdate policy/)
    expect(found('cu-deny', '@@deny(read, auth().isAdmin)')).toHaveLength(1)
    expect(found('cu-role', "@@allow(read, auth().role == 'admin')")).toHaveLength(1)
  })

  test('a policy that admits the principal, or could on some row, is silent', () => {
    for (const [i, policy] of [
      '',
      '@@allow(read, auth().isAdmin || auth().isSystem)',
      "@@allow(read, auth().role == 'system')",
      '@@allow(read, auth().isAdmin)\n  @@allow(read, auth() != null)',
      "@@allow(read, status == 'open')",
      '@@allow(read, auth().level >= 5)',
      '@@allow(create, auth().isAdmin)',
      '@@deny(read, auth().isAdmin && !auth().isSystem)',
    ].entries()) expect(found(`cu-ok-${i}`, policy), policy).toEqual([])
  })

  test('a claim on the principal is read inline or off its const, and an unreadable one is not guessed', () => {
    const policy = '@@allow(read, auth().isAdmin)'
    expect(found('cu-const', policy, { claims: "id: 'system', isAdmin: true" })).toEqual([])
    expect(found('cu-inline', policy, { options: "system: { id: 'system', isAdmin: true }" })).toEqual([])
    expect(found('cu-inline-no', policy, { options: "system: { id: 'system' }" })).toHaveLength(1)
    expect(found('cu-computed', policy, { claims: "id: 'system', isAdmin: flag()" })).toEqual([])
    expect(found('cu-spread', policy, { claims: "id: 'system', ...BASE" })).toEqual([])
  })

  // A fire carries no request, so a resolver reading a grant or a header adds no
  // claim; Dueday, where this was met, states one.
  test('a principal: resolver does not excuse a missing claim', () => {
    expect(found('cu-resolver', '@@allow(read, id == auth().estimateId)',
      { options: 'system: SYSTEM, principal: claims' })).toHaveLength(1)
  })

  test('the tenancy claim is the row\'s own tenant on a fire, so a policy reading it is silent', () => {
    const root = app('cu-tenant', 'workspaceId Int\n  @@allow(read, workspaceId == auth().workspaceId)')
    const path = join(root, 'db/schema.lite')
    expect(only(root, 'commitment-unadmitted').findings).toHaveLength(1)
    writeFileSync(path, 'tenancy { strategy row  column workspaceId  claim workspaceId }\n' + readFileSync(path, 'utf8'))
    expect(only(root, 'commitment-unadmitted').findings).toEqual([])
    expect(only(root, 'commitment-unadmitted').skipped).toEqual([])
  })

  test('a move on a RELATED model is graded on that model', () => {
    const root = app('cu-relation', '')
    writeFileSync(join(root, 'db/schema.lite'), `
claim isAdmin
enum SubStatus { active pastDue }
model Subscription {
  id       Int       @id
  status   SubStatus @default(active)
  invoices Invoice[]
  @@transitions(status, lapse: active -> pastDue)
  @@allow(read, auth().isAdmin)
}
model Invoice {
  id             Int          @id
  dueOn          DateTime
  subscription   Subscription @relation(fields: [subscriptionId], references: [id])
  subscriptionId Int
  @@commitment(subscription.lapse, on: dueOn + 7d)
}
`)
    const { findings } = only(root, 'commitment-unadmitted')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/moves a Subscription .* Subscription's read policy/)
  })
})

describe('polymorphic-subject', () => {
  // The clean tree already carries a correctly-declared pair (`Note`), so these
  // add the shapes that are NOT one, and the two spellings that answer it.
  const withModel = (body) => ({ ...CLEAN, 'db/schema.lite': SCHEMA + body })

  test('a bare String discriminator is reported', () => {
    const root = tree('ps-bare', withModel(`
model Comment {
  id          Int    @id
  workspaceId Int
  subjectType String
  subjectId   Int
}
`))
    const { findings } = only(root, 'polymorphic-subject')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/Comment\.subjectType names what subjectId points at/)
    expect(findings[0].message).toMatch(/make subjectType an enum/)
  })

  // The line has to be the FIELD's, not the model's — a schema is long and a
  // finding that points at the top of a model is a finding nobody can act on.
  test('it points at the discriminator, not the model', () => {
    const root = tree('ps-line', withModel(`
model Comment {
  id          Int    @id
  workspaceId Int
  body        String
  subjectType String
  subjectId   Int
}
`))
    const { findings } = only(root, 'polymorphic-subject')
    const line = readFileSync(join(root, 'db/schema.lite'), 'utf8').split('\n')[findings[0].line - 1]
    expect(line).toMatch(/^\s+subjectType\s/)
  })

  test('@@check naming the column is the other answer, and it is accepted', () => {
    const root = tree('ps-check', withModel(`
model Comment {
  id          Int    @id
  workspaceId Int
  subjectType String
  subjectId   Int
  @@check("subjectType IN ('Account', 'Lead')")
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  // A declared set enforced at the Data boundary. That it is not also a table
  // CHECK is `@values`' own trade, not this rule's question.
  test('@values is a declared set and is accepted', () => {
    const root = tree('ps-values', withModel(`
model Comment {
  id          Int    @id
  workspaceId Int
  subjectType String @values(SubjectSet, strength: open)
  subjectId   Int
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  // A real foreign key is not this shape — the relation already names the table.
  test('a column a @relation owns is not a pair', () => {
    const root = tree('ps-relation', withModel(`
model Comment {
  id          Int     @id
  workspaceId Int
  accountType String
  accountId   Int
  account     Account @relation(fields: [accountId], references: [id])
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  test('a type column with no id beside it is not a pair', () => {
    const root = tree('ps-lonely', withModel(`
model Comment {
  id          Int    @id
  workspaceId Int
  subjectType String
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  // The spelling the population this rule is FOR actually uses. A schema read
  // out of somebody's existing database keeps the database's names — `litestone
  // introspect --no-camel`, a Rails `subject_type`/`subject_id` — and matching
  // camelCase alone reported every one of those as having no pair at all.
  test('a snake_case pair is the same pair', () => {
    const root = tree('ps-snake', withModel(`
model ActivityLog {
  id           Int    @id
  workspaceId  Int
  subject_type String
  subject_id   Int
}
`))
    const { findings } = only(root, 'polymorphic-subject')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/ActivityLog\.subject_type names what subject_id points at/)
  })

  test('and @@check answers it in that spelling too', () => {
    const root = tree('ps-snake-check', withModel(`
model ActivityLog {
  id           Int    @id
  workspaceId  Int
  subject_type String
  subject_id   Int
  @@check("subject_type IN ('Account', 'Lead')")
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  // The control that keeps the two spellings apart: a snake_case discriminator
  // whose id is spelled the OTHER way is not a pair, and reporting it would be
  // the fix over-reaching rather than working.
  test('a snake_case type with a camelCase id beside it is not a pair', () => {
    const root = tree('ps-mixed', withModel(`
model ActivityLog {
  id           Int    @id
  workspaceId  Int
  subject_type String
  subjectId    Int
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  // FJS-2275: a polymorphic id points at a subject many rows share, so a column
  // that is unique on its own is a delivery's key, and its `*Type` neighbor
  // names a kind of event rather than a model.
  test('a unique id beside a type is a delivery key, not a pair', () => {
    const root = tree('ps-delivery', withModel(`
model InboundEvent {
  id        Int    @id
  eventType String
  eventId   String @unique
}
`))
    expect(only(root, 'polymorphic-subject').findings).toEqual([])
  })

  test('a unique id on a composite pair is still reported', () => {
    const root = tree('ps-composite', withModel(`
model Pin {
  id          Int    @id
  subjectType String
  subjectId   Int
  @@unique([subjectType, subjectId])
}
`))
    expect(only(root, 'polymorphic-subject').findings).toHaveLength(1)
  })

  test('an app with no schema is skipped rather than passed', () => {
    const root = tree('ps-noschema', without('db/'))
    const { findings, skipped } = only(root, 'polymorphic-subject')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('gate-unreachable', () => {
  // Everything but the resolver: the app declares the gate and has nothing that
  // can grade a caller up to it.
  const app5 = (extra = {}) => without('api/src/core/', extra)

  test('a gate at ADMINISTRATOR with nothing that can reach it is a warning', () => {
    const root = tree('gu-named', app5())
    const { findings } = only(root, 'gate-unreachable')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toMatch(/never interprets a role STRING/)
  })

  test('the compact spelling is the same declaration', () => {
    const root = tree('gu-compact', app5({
      'db/schema.lite': 'model Lead {\n  id Int @id\n  @@gate(0.4.4.5)\n}\n',
    }))
    expect(only(root, 'gate-unreachable').findings).toHaveLength(1)
  })

  // ── a gate that is only a note ─────────────────────────────────────────
  //
  // `declaredGates` skipped a line that STARTS with `//` and read one that ends
  // with it, so a trailing note mentioning a level declared it. The rule then
  // reports a rung nobody can reach that nobody wrote — and it is the shape
  // that survives, because the finding reads exactly like a real one.
  //
  // A PAIR: the same schema with a real gate at that level must still be
  // reported, or a fix that read no gates at all would satisfy the first row.

  test('a level named only in a trailing comment is not a declaration', () => {
    const root = tree('gu-comment-only', app5({
      'db/schema.lite':
        'model Lead {\n  id Int @id\n  status String  // was @@gate(5) once\n  @@gate(0.0.0.0)\n}\n',
    }))
    expect(only(root, 'gate-unreachable').findings).toHaveLength(0)
  })

  test('…and the same level declared for real still is', () => {
    const root = tree('gu-comment-real', app5({
      'db/schema.lite':
        'model Lead {\n  id Int @id\n  status String  // a note, mentioning nothing\n  @@gate(0.0.0.5)\n}\n',
    }))
    expect(only(root, 'gate-unreachable').findings).toHaveLength(1)
  })

  test('a block comment spanning lines hides what is inside it', () => {
    const root = tree('gu-comment-block', app5({
      'db/schema.lite':
        'model Lead {\n  id Int @id\n  /* the old shape was\n     @@gate(5)\n     and is not any more */\n  @@gate(0.0.0.0)\n}\n',
    }))
    expect(only(root, 'gate-unreachable').findings).toHaveLength(0)
  })

  test('a standing column the shipped resolver reads answers it', () => {
    const root = tree('gu-column', app5({
      'db/schema.lite': SCHEMA + '\nmodel User {\n  id Int @id\n  isAdmin Boolean?\n}\n',
    }))
    expect(only(root, 'gate-unreachable').findings).toEqual([])
  })

  test('a getLevel of the app’s own answers everything below it', () => {
    expect(only(tree('gu-resolver', CLEAN), 'gate-unreachable').findings).toEqual([])
  })

  test('8 and 9 are deliberate and are not reported at all', () => {
    // `8` means nothing outside asSystem() has anything to say to this model —
    // the identity models ship that way — and `9` is locked. Neither is a level
    // a resolver was supposed to reach.
    const root = tree('gu-eight', app5({
      'db/schema.lite': 'model Session {\n  id Int @id\n  @@gate(8)\n}\n',
    }))
    const { findings, skipped } = only(root, 'gate-unreachable')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})


// ─── --fix ────────────────────────────────────────────────────────────────────
//
// The assertion that matters for every one of these is not the bytes — it is
// that the RULE IS QUIET AFTERWARDS, checked from disk. A fix that satisfies the
// test and not the rule is the failure mode, and a byte comparison is exactly
// how you would not notice.

describe('applyFixes', () => {
  const fixAll = (root, id) => {
    const first  = only(root, id)
    const result = applyFixes(first.findings)
    return { ...result, before: first.findings, after: only(root, id).findings }
  }
  const read = (root, path) => readFileSync(join(root, path), 'utf8')

  test('a raw route is rewritten in the quotes it was written in, and the rule goes quiet', () => {
    const root = tree('fx-route', api(
      "app.get('/orders/:id', h)\n" +
      'app.post("/orders/:id/lines/:line", h)\n' +
      "// app.get('/left/:alone') — a comment stays one\n"))

    const { fixed, after } = fixAll(root, 'raw-route-param')
    expect(fixed).toHaveLength(2)
    expect(after).toEqual([])

    const src = read(root, 'api/src/app.ts')
    expect(src).toContain("app.get('/orders/{id}', h)")
    expect(src).toContain('app.post("/orders/{id}/lines/{line}", h)')
    expect(src).toContain("// app.get('/left/:alone')")
  })

  test('a resource with no options gets the whole option, one with options gets the key', () => {
    const root = tree('fx-resource', {
      ...CLEAN,
      'db/schema.lite': SCHEMA + '\nmodel ProductVariant { id Int @id }\n',
      'web/src/pages/x.mesa': '<script module>\n' +
        "export const a = createResource('product-variants')\n" +
        "export const b = createResource('product-variants', { idField: 'id' })\n</script>\n",
    })
    const { fixed, after } = fixAll(root, 'resource-model-miss')
    expect(fixed).toHaveLength(2)
    expect(after).toEqual([])

    const src = read(root, 'web/src/pages/x.mesa')
    expect(src).toContain("createResource('product-variants', { model: 'ProductVariant' })")
    expect(src).toContain("createResource('product-variants', { model: 'ProductVariant', idField: 'id' })")
  })

  test('two fixes in one file both land — the later one is applied first', () => {
    // Back to front, or the second edit is written at an offset the first one
    // moved. Two on ONE line is the sharp case.
    const root = tree('fx-order', api("app.get('/a/:id', h); app.get('/b/:key', h)\n"))
    const { after } = fixAll(root, 'raw-route-param')
    expect(after).toEqual([])
    expect(read(root, 'api/src/app.ts')).toBe("app.get('/a/{id}', h); app.get('/b/{key}', h)\n")
  })

  test('a file that changed since the check is refused, not written at a stale offset', () => {
    const root = tree('fx-stale', api("app.get('/orders/:id', h)\n"))
    const { findings } = only(root, 'raw-route-param')
    writeFileSync(join(root, 'api/src/app.ts'), "// moved\napp.get('/orders/:id', h)\n")

    const { fixed, failed } = applyFixes(findings)
    expect(fixed).toEqual([])
    expect(failed).toHaveLength(1)
    expect(failed[0].why).toMatch(/has changed/)
    expect(read(root, 'api/src/app.ts')).toBe("// moved\napp.get('/orders/:id', h)\n")
  })

  test('a finding with no fix is left alone — and most of them have none', () => {
    // set-auth-discarded is the argument: `const scoped = …` would silence the
    // rule and leave every write below it going through the unscoped client.
    const root = tree('fx-nofix', api('db.$setAuth(user)\nexport const g = ctx => ctx.params.user\n'))
    const findings = [...only(root, 'set-auth-discarded').findings, ...only(root, 'ctx-params').findings]
    expect(findings).toHaveLength(2)
    expect(findings.every(f => !f.edit)).toBe(true)

    const { fixed, failed } = applyFixes(findings)
    expect(fixed).toEqual([])
    expect(failed).toEqual([])
    expect(read(root, 'api/src/app.ts')).toBe('db.$setAuth(user)\nexport const g = ctx => ctx.params.user\n')
  })

  test('running it twice changes nothing the second time', () => {
    const root = tree('fx-idempotent', api("app.get('/orders/:id', h)\n"))
    fixAll(root, 'raw-route-param')
    const src = read(root, 'api/src/app.ts')

    const second = fixAll(root, 'raw-route-param')
    expect(second.fixed).toEqual([])
    expect(read(root, 'api/src/app.ts')).toBe(src)
  })
})


// ─── the baseline ─────────────────────────────────────────────────────────────
//
// Invariant 14's ratchet, applied to a second kind of count. The two tests that
// matter are the two that are not about arithmetic: `--update` must be unable to
// raise, and a rule that did not RUN must not be read as a rule that improved.

describe('the baseline', () => {
  const run  = (root, ids) => runChecks({ root, only: ids })
  const file = (root) => JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8'))

  const dirty = (extra = {}) => api(
    "app.get('/orders/:id', h)\nexport const g = ctx => ctx.params.user\n", extra)

  test('an absent file is not an empty one, and both mean clean', () => {
    const root = tree('bl-absent', CLEAN)
    const baseline = readBaseline(root)
    expect(baseline.present).toBe(false)
    expect(baseline.counts).toEqual({})
  })

  test('a `//` key is a comment, not a rule', () => {
    const root = tree('bl-comment', { ...CLEAN, [BASELINE_FILE]: '{ "//": "why", "ctx-params": 2 }' })
    expect(readBaseline(root).counts).toEqual({ 'ctx-params': 2 })
  })

  test('above is a regression, below is an improvement, equal is neither', () => {
    const root = tree('bl-grade', { ...dirty(), [BASELINE_FILE]:
      '{ "raw-route-param": 0, "ctx-params": 1, "set-auth-discarded": 3 }' })
    const ids  = ['raw-route-param', 'ctx-params', 'set-auth-discarded']
    const grade = gradeBaseline(run(root, ids), readBaseline(root))

    expect(grade.regressions).toEqual([{ rule: 'raw-route-param', count: 1, ceiling: 0 }])
    expect(grade.improvements).toEqual([{ rule: 'set-auth-discarded', count: 0, ceiling: 3 }])
    expect(grade.ok).toBe(false)
  })

  test('a rule that did not RUN is held, not improved', () => {
    // It reports 0 findings, which is what a fixed rule reports. Ratcheting it
    // to nothing locks in a baseline no later run can meet — the same doctrine
    // as `skipped` in the summary, one layer along.
    const root = tree('bl-held', without('web/', { [BASELINE_FILE]: '{ "resource-file-name": 2 }' }))
    const result = run(root, ['resource-file-name'])
    expect(result.skipped).toHaveLength(1)

    const grade = gradeBaseline(result, readBaseline(root))
    expect(grade.held).toEqual([{ rule: 'resource-file-name', ceiling: 2 }])
    expect(grade.improvements).toEqual([])
    expect(grade.ok).toBe(true)

    writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root) })
    expect(file(root)['resource-file-name']).toBe(2)
  })

  test('a ceiling for a rule that no longer exists is reported, like a stale allowance', () => {
    const root = tree('bl-unknown', { ...CLEAN, [BASELINE_FILE]: '{ "rule-we-deleted": 4 }' })
    const grade = gradeBaseline(run(root, ['ctx-params']), readBaseline(root))
    expect(grade.unknown).toEqual([{ rule: 'rule-we-deleted', ceiling: 4 }])
  })

  test('--update cannot raise a number', () => {
    // The whole ratchet. One flag that both locks in a fix and records a
    // regression is how a ceiling goes up with nobody deciding to raise it.
    const root = tree('bl-noraise', { ...dirty(), [BASELINE_FILE]: '{ "ctx-params": 0 }' })
    const result = run(root, ['ctx-params'])
    const grade  = gradeBaseline(result, readBaseline(root))

    writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root) })
    // Not 1. A zero is not written at all, since it says what an absent key says.
    expect(file(root)['ctx-params']).toBeUndefined()
  })

  test('--adopt does raise, which is why it is its own verb', () => {
    const root = tree('bl-adopt', dirty())
    const result = run(root, ['ctx-params', 'raw-route-param'])
    const grade  = gradeBaseline(result, readBaseline(root))

    writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root), mode: 'adopt' })
    expect(file(root)['ctx-params']).toBe(1)
    expect(file(root)['raw-route-param']).toBe(1)

    // And the app is now green against what it just recorded.
    expect(gradeBaseline(run(root, ['ctx-params', 'raw-route-param']), readBaseline(root)).ok).toBe(true)
  })

  test('a rule that ran clean loses its entry rather than keeping a ceiling nobody needs', () => {
    const root = tree('bl-clear', { ...CLEAN, [BASELINE_FILE]: '{ "ctx-params": 3 }' })
    const result = run(root, ['ctx-params'])
    const grade  = gradeBaseline(result, readBaseline(root))

    writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root) })
    expect(file(root)['ctx-params']).toBeUndefined()
  })

  test('the written file carries its own instructions and is sorted', () => {
    const root = tree('bl-header', dirty())
    const result = run(root, ['ctx-params', 'raw-route-param', 'set-auth-discarded'])
    const grade  = gradeBaseline(result, readBaseline(root))
    writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root), mode: 'adopt' })

    const keys = Object.keys(file(root))
    expect(keys[0]).toBe('//')
    expect(file(root)['//']).toMatch(/may never rise/)
    expect(keys.slice(1)).toEqual([...keys.slice(1)].sort())
  })

  describe('the reasons beside the counts (FJS-2887)', () => {
    const RULES_RAN = ['ctx-params', 'raw-route-param', 'set-auth-discarded']
    const rewrite = (root, mode) => {
      const result = run(root, RULES_RAN)
      const grade  = gradeBaseline(result, readBaseline(root))
      writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root), mode })
    }

    test('readBaseline keeps a `//<rule>` reason out of the counts', () => {
      const root = tree('bl-note-read', { ...CLEAN, [BASELINE_FILE]:
        JSON.stringify({ '//ctx-params': 'why this many', 'ctx-params': 2 }) })
      const baseline = readBaseline(root)
      expect(baseline.counts).toEqual({ 'ctx-params': 2 })
      expect(baseline.notes).toEqual({ 'ctx-params': 'why this many' })
    })

    test('--adopt carries the reason of a rule that still has debt', () => {
      const root = tree('bl-note-adopt', { ...dirty(), [BASELINE_FILE]:
        JSON.stringify({ '//ctx-params': 'why this many', 'ctx-params': 1 }) })
      rewrite(root, 'adopt')
      expect(file(root)['//ctx-params']).toBe('why this many')
      expect(Object.keys(file(root)).indexOf('//ctx-params'))
        .toBe(Object.keys(file(root)).indexOf('ctx-params') - 1)
    })

    test('what writeBaseline returns is the counts alone', () => {
      const root = tree('bl-note-return', { ...dirty(), [BASELINE_FILE]:
        JSON.stringify({ '//ctx-params': 'why this many', 'ctx-params': 1 }) })
      const result = run(root, RULES_RAN)
      const grade  = gradeBaseline(result, readBaseline(root))
      const counts = writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root), mode: 'adopt' })
      expect(Object.values(counts).every(Number.isFinite)).toBe(true)
    })

    test('--update carries it too', () => {
      const root = tree('bl-note-update', { ...dirty(), [BASELINE_FILE]:
        JSON.stringify({ '//ctx-params': 'why this many', 'ctx-params': 99 }) })
      rewrite(root, 'lower')
      expect(file(root)['//ctx-params']).toBe('why this many')
    })

    test('a reason is dropped with the debt it explained', () => {
      const root = tree('bl-note-clean', { ...CLEAN, [BASELINE_FILE]:
        JSON.stringify({ '//ctx-params': 'why this many', 'ctx-params': 2 }) })
      rewrite(root, 'lower')
      expect(file(root)['//ctx-params']).toBeUndefined()
      expect(file(root)['ctx-params']).toBeUndefined()
    })
  })

  // An `allow` object sits beside the counts (`FJS-D508`): `'<rule>:<path>'` to
  // why. `fli check` passed `runChecks` none, so the only exception an app could
  // state was a count, which also excused the next real finding (`FJS-1428`).
  describe('the allowances beside the counts (FJS-1428)', () => {
    const KEY  = 'resource-file-name:web/src/resources/Prospect.mesa'
    const LENS = { ...CLEAN, 'web/src/resources/Prospect.mesa': resource('pipeline') }

    test('readBaseline reads `allow` and keeps it out of the counts', () => {
      const root = tree('bl-allow-read', { ...CLEAN, [BASELINE_FILE]:
        JSON.stringify({ 'ctx-params': 1, allow: { [KEY]: 'a legacy name' } }) })
      const baseline = readBaseline(root)
      expect(baseline.allow).toEqual({ [KEY]: 'a legacy name' })
      expect(baseline.counts).toEqual({ 'ctx-params': 1 })
    })

    test('an allowance with no reason is not read as one', () => {
      const root = tree('bl-allow-bare', { ...CLEAN, [BASELINE_FILE]:
        JSON.stringify({ allow: { [KEY]: '', 'x:y': 3 } }) })
      expect(readBaseline(root).allow).toEqual({})
    })

    test('an absent file has no allowances', () => {
      expect(readBaseline(tree('bl-allow-none', CLEAN)).allow).toEqual({})
    })

    test('writing the counts back keeps the allowances', () => {
      const root = tree('bl-allow-write', { ...dirty(), [BASELINE_FILE]:
        JSON.stringify({ allow: { [KEY]: 'a legacy name' } }) })
      const result = run(root, ['ctx-params', 'raw-route-param', 'set-auth-discarded'])
      const grade  = gradeBaseline(result, readBaseline(root))
      writeBaseline(root, { counts: grade.counts, ran: result.ran, baseline: readBaseline(root), mode: 'adopt' })
      expect(file(root).allow).toEqual({ [KEY]: 'a legacy name' })
      expect(file(root)['ctx-params']).toBeGreaterThan(0)
    })

    test('a named allowance excuses that finding and no other', () => {
      const root = tree('bl-allow-run', LENS)
      expect(only(root, 'resource-file-name').findings).toHaveLength(1)
      const { findings, allowed } = only(root, 'resource-file-name', { allow: { [KEY]: 'why' } })
      expect(findings).toEqual([])
      expect(allowed).toHaveLength(1)
    })

    test('a stale allowance is judged only for a rule that ran', () => {
      const root = tree('bl-allow-stale', LENS)
      const allow = { [KEY]: 'why', 'ctx-params:api/gone.ts': 'old' }
      expect(only(root, 'resource-file-name', { allow }).stale).toEqual([])
      expect(only(root, 'ctx-params', { allow }).stale).toEqual(['ctx-params:api/gone.ts'])
    })

    test('`fli check` honors the allowance in the file, and says why', () => {
      const root = tree('bl-allow-cmd', { ...LENS, 'package.json': '{ "name": "x" }\n',
        [BASELINE_FILE]: JSON.stringify({ allow: { [KEY]: 'a legacy name' } }) })
      const run = () => JSON.parse(spawnSync(process.execPath,
        [join(import.meta.dir, '..', 'bin', 'fli.js'), 'check', '--only', 'resource-file-name', '--json'],
        { cwd: root, encoding: 'utf8' }).stdout)
      const out = run()
      expect(out.findings).toEqual([])
      expect(out.allowed.map(a => a.why)).toEqual(['a legacy name'])
    })
  })
})


// ─── the build-time half ──────────────────────────────────────────────────────
//
// Sierra proves a prerendered page at BUILD time — reads tapped around the
// route's companion, graded against @@gate, fail-closed — and no text rule can
// replace that. What text can see is whether the proof is switched on.

describe('log-db-unbound', () => {
  const DEPLOY = "export default { deploy: { server: 'x.test', path: '/apps/x' } }\n"
  const LOGGER = (path) => SCHEMA + `\ndatabase audit { path ${path} driver trail retention 90d }\n`

  test('a literal path cannot be pointed at the volume, and that is certain', () => {
    // basecamp's real shape. The app root is /app and the volume is /db, so the
    // trail is written into the image and the next swap takes it — with the app
    // working perfectly throughout, which is why nothing has ever noticed.
    const root = tree('ldu-literal', {
      'db/schema.lite': LOGGER('"./db/audit/"'), 'frontier.config.js': DEPLOY,
    })
    const { findings } = only(root, 'log-db-unbound')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/cannot be pointed at the mounted volume/)
    expect(findings[0].message).toMatch(/AUDIT_PATH/)   // it names the way out
  })

  test('an env() nothing declares is reported, because the env check will not require it', () => {
    const root = tree('ldu-undeclared', {
      'db/schema.lite': LOGGER('env("AUDIT_PATH", "./db/audit/")'),
      'frontier.config.js': DEPLOY,
      '.env.example': 'DATABASE_URL=\n',
    })
    const { findings } = only(root, 'log-db-unbound')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/nothing in this app declares AUDIT_PATH/)
  })

  test('an env() the key file declares is clean', () => {
    const root = tree('ldu-declared', {
      'db/schema.lite': LOGGER('env("AUDIT_PATH", "./db/audit/")'),
      'frontier.config.js': DEPLOY,
      '.env.example': '# the trail lives on the volume\nAUDIT_PATH=/db/audit/\n',
    })
    expect(only(root, 'log-db-unbound').findings).toEqual([])
  })

  test('.env.keys counts too — an app may declare keys without example values', () => {
    const root = tree('ldu-keys', {
      'db/schema.lite': LOGGER('env("AUDIT_PATH", "./db/audit/")'),
      'frontier.config.js': DEPLOY,
      '.env.keys': 'AUDIT_PATH\n',
    })
    expect(only(root, 'log-db-unbound').findings).toEqual([])
  })

  test('a sqlite-only schema is skipped, not passed', () => {
    // The rule must not fire on the app that has no trail to lose; `fli new`
    // scaffolds exactly this.
    const root = tree('ldu-sqlite', { 'db/schema.lite': SCHEMA, 'frontier.config.js': DEPLOY })
    const { findings, skipped } = only(root, 'log-db-unbound')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('no deploy block is skipped — nothing mounts a volume to be outside of', () => {
    const root = tree('ldu-nodeploy', { 'db/schema.lite': LOGGER('"./db/audit/"') })
    const { findings, skipped } = only(root, 'log-db-unbound')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('deploy-image-needs', () => {
  const PRINTS   = JSON.stringify({ dependencies: { '@frontierjs/print-kit': '^0.1.0' } })
  const SLIM     = 'FROM oven/bun:1 AS base\nCOPY api ./api\nCOPY db ./db\nFROM oven/bun:1-slim\nCOPY --from=base /app .\n'
  const CHROME   = SLIM + 'RUN apt-get update && apt-get install -y chromium\n'
  const RENDERS  = "import { resolve } from 'path'\nexport const file = resolve(root, 'web/src/components/Report.mesa')\n"

  test('an app that prints, on an image with no Chrome, will not start — and that is reported', () => {
    // transit, lago and serpgrid all carried make:deploy's slim image unchanged.
    const root = tree('din-nochrome', { 'package.json': PRINTS, 'deploy/Dockerfile': SLIM })
    const { findings } = only(root, 'deploy-image-needs')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toBe('deploy/Dockerfile')
    expect(findings[0].message).toMatch(/print-kit.*no Chrome/)
  })

  test('chromium installed, or $FRONTIER_CHROME named, is clean', () => {
    expect(only(tree('din-chrome', { 'package.json': PRINTS, 'deploy/Dockerfile': CHROME }),
      'deploy-image-needs').findings).toEqual([])
    expect(only(tree('din-env', { 'package.json': PRINTS, 'deploy/Dockerfile': SLIM + 'ENV FRONTIER_CHROME=/opt/chrome/chrome\n' }),
      'deploy-image-needs').findings).toEqual([])
  })

  test('a Chrome named only in a comment is not a Chrome', () => {
    const root = tree('din-comment', { 'package.json': PRINTS, 'deploy/Dockerfile': '# needs chromium someday\n' + SLIM })
    expect(only(root, 'deploy-image-needs').findings).toHaveLength(1)
  })

  test('print-kit as a devDependency needs no browser: the image installs --production', () => {
    const root = tree('din-dev', {
      'package.json': JSON.stringify({ devDependencies: { '@frontierjs/print-kit': '^0.1.0' } }),
      'deploy/Dockerfile': SLIM,
    })
    const { findings, skipped } = only(root, 'deploy-image-needs')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('an API reading a template from web/src, with web/ ignored whole, is reported', () => {
    // serpgrid's ScanReport.mesa: Chrome present, and the render still fails.
    const root = tree('din-websrc', {
      'package.json': PRINTS, 'deploy/Dockerfile': CHROME + 'COPY web/src ./web/src\n',
      '.dockerignore': 'node_modules\nweb/\n', 'api/src/report.ts': RENDERS,
    })
    const { findings } = only(root, 'deploy-image-needs')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/web\/src/)
  })

  test('web/src copied and let back through .dockerignore is clean', () => {
    const root = tree('din-websrc-ok', {
      'package.json': PRINTS, 'deploy/Dockerfile': CHROME.replace('COPY db ./db', 'COPY db ./db\nCOPY web/src ./web/src'),
      '.dockerignore': 'node_modules\nweb/*\n!web/src\n', 'api/src/report.ts': RENDERS,
    })
    expect(only(root, 'deploy-image-needs').findings).toEqual([])
  })

  test('web/src named only in a comment asks nothing of the image', () => {
    const root = tree('din-websrc-comment', {
      'deploy/Dockerfile': SLIM, '.dockerignore': 'web/\n',
      'api/src/app.ts': "// the share page lives in web/src/pages\nexport const x = 1\n",
    })
    const { findings, skipped } = only(root, 'deploy-image-needs')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('an API importing mesa/drive needs a Chrome as print-kit does', () => {
    const drives = "import { openChrome } from '@frontierjs/mesa/drive'\nexport const open = () => openChrome()\n"
    const root = tree('din-drive', { 'deploy/Dockerfile': SLIM, 'api/src/runs.ts': drives })
    const { findings } = only(root, 'deploy-image-needs')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/mesa\/drive.*no Chrome/)
    expect(only(tree('din-drive-ok', { 'deploy/Dockerfile': CHROME, 'api/src/runs.ts': drives }),
      'deploy-image-needs').findings).toEqual([])
  })

  test('an API importing #shared/* on an image that drops shared/ is reported, and carrying it is clean', () => {
    // capture's devices service: the release exited at start with Cannot find package '#shared'.
    const imports = "import { connectRefusal } from '#shared/connect.js'\nexport const x = connectRefusal\n"
    const bad = tree('din-shared', {
      'deploy/Dockerfile': SLIM, '.dockerignore': '*\n!api\n!db\n', 'api/src/devices.ts': imports,
    })
    const { findings } = only(bad, 'deploy-image-needs')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/#shared/)
    const good = tree('din-shared-ok', {
      'deploy/Dockerfile': SLIM.replace('COPY db ./db', 'COPY db ./db\nCOPY shared ./shared'),
      '.dockerignore': '*\n!api\n!db\n!shared\n', 'api/src/devices.ts': imports,
    })
    expect(only(good, 'deploy-image-needs').findings).toEqual([])
  })

  test('playwright in dependencies is off the road, whatever the image installs (FJS-3113)', () => {
    // page-performer's tests service: a pinned browser build no reading here knows.
    const root = tree('din-playwright', {
      'package.json': JSON.stringify({ dependencies: { playwright: '1.62.1' } }), 'deploy/Dockerfile': CHROME,
    })
    const { findings } = only(root, 'deploy-image-needs')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/playwright.*FJS-D1214/)
  })

  test('playwright as a devDependency drives only tests and asks nothing', () => {
    const root = tree('din-playwright-dev', {
      'package.json': JSON.stringify({ devDependencies: { playwright: '1.62.1' } }), 'deploy/Dockerfile': SLIM,
    })
    const { findings, skipped } = only(root, 'deploy-image-needs')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('no Dockerfile is skipped — not deployed this way', () => {
    const { findings, skipped } = only(tree('din-nodocker', { 'package.json': PRINTS }), 'deploy-image-needs')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('static-publish-db', () => {
  const site = (config, extra = {}) => ({
    ...CLEAN,
    'site/config/sierra.config.js': config,
    ...extra,
  })

  test('a static surface that loads data and wires no client is an error', () => {
    const root = tree('sp-nodb', site("export default { target: 'static', routesDir: 'src/routes' }\n"))
    const { findings } = only(root, 'static-publish-db')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/publish check taps that client/)
  })

  test('a static surface with no companion reads nothing and needs no client', () => {
    // Nothing to observe, so nothing to prove. Scolding it is how a rule gets
    // turned off by the app that had it right.
    const { 'site/src/routes/index.meta.js': _c, ...rest } = CLEAN
    const root = tree('sp-nodata', {
      ...rest,
      'site/config/sierra.config.js': "export default { target: 'static', routesDir: 'src/routes' }\n",
    })
    expect(only(root, 'static-publish-db').findings).toEqual([])
  })

  test('an SPA is not a prerendered site', () => {
    const root = tree('sp-spa', without('site/'))
    const { findings, skipped } = only(root, 'static-publish-db')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })

  test('db: wired is the answer, and CLEAN carries it', () => {
    expect(only(tree('sp-ok', CLEAN), 'static-publish-db').findings).toEqual([])
  })
})

// ─── test-files-run ───────────────────────────────────────────────────────────
//
// Found its own first case: `packages/cli`'s `test/pipe.test.js` pins FJS-379
// and had never been run by `bun run test`. A green suite, a rising count, and
// the unlisted file is the one written last — which is the one written for the
// defect just fixed.

describe('test-files-run', () => {
  // Labeled explicitly: deriving the directory name from the file list made two
  // trees collide, and a stale file from the first one failed the second — a
  // fixture leak, which reads exactly like a rule that over-fires.
  const pkg = (label, scripts, files) => tree('tf-' + label, {
    'packages/thing/package.json': JSON.stringify({ name: 'thing', scripts }),
    ...Object.fromEntries(Object.entries(files).map(([f, body]) => [`packages/thing/${f}`, body])),
  })
  const check = (root) => runChecks({ root, scope: 'repo', only: ['test-files-run'] })

  test('a file no script names is an error', () => {
    const root = pkg('missing', { test: 'bun test test/a.test.js test/b.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/c.test.js': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/test\/c\.test\.js/)
  })

  test('a complete list is silent', () => {
    const root = pkg('complete', { test: 'node test/a.test.js && node test/b.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n' })
    expect(check(root).findings).toEqual([])
  })

  test('another test:* script naming it counts — the question is whether ANYTHING runs it', () => {
    const root = pkg('other-script', { test: 'bun test test/a.test.js test/b.test.js',
                       'test:browser': 'node test/drive.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/drive.test.js': '//\n' })
    expect(check(root).findings).toEqual([])
  })

  test('a runner that walks the directory cannot forget a file, so it is not graded', () => {
    // vitest, jest, `node --test`, and `bun test` pointed at a directory. The
    // whole rule is about a script that names its files one at a time.
    for (const [i, script] of ['vitest run', 'bun test test/', 'node --test'].entries()) {
      const root = tree(`tf-walk-${i}`, {
        'packages/thing/package.json': JSON.stringify({
          name: 'thing', scripts: { test: script, 'test:one': 'bun test test/a.test.js', 'test:two': 'bun test test/b.test.js' } }),
        'packages/thing/test/a.test.js': '//\n',
        'packages/thing/test/b.test.js': '//\n',
        'packages/thing/test/c.test.js': '//\n',
      })
      expect(check(root).findings).toEqual([])
    }
  })

  test('a :watch script is not read — it is the bare runner by nature', () => {
    // Reading it would make every hand-listing package look like it discovers,
    // which is how this rule would quietly stop covering anything.
    const root = pkg('watch', { test: 'bun test test/a.test.js test/b.test.js', 'test:watch': 'bun test --watch' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/c.test.js': '//\n' })
    expect(check(root).findings).toHaveLength(1)
  })

  // The fixture used to leave `stub.js` unreferenced, which does not model what
  // this case is called: support code is support code because a test IMPORTS
  // it. Unimported and unrun, it is indistinguishable from a dead harness —
  // which is exactly what jetty's two `.mjs` HMR files were (`FJS-481`).
  test('a harness beside the tests is support code, not an unrun test', () => {
    const root = pkg('harness', { test: 'node test/a.test.js && node test/b.test.js' },
      { 'test/a.test.js': "import './stub.js'\n", 'test/b.test.js': '//\n', 'test/stub.js': '//\n' })
    expect(check(root).findings).toEqual([])
  })

  test('a file bunfig.toml preloads runs before every test, so it is support code', () => {
    const root = pkg('preload', { test: 'bun test test/a.test.js test/b.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/setup.js': '//\n',
        'bunfig.toml': '[test]\npreload = ["./test/setup.js"]\n' })
    expect(check(root).findings).toEqual([])
  })

  test('a file no script runs and no test imports is dead, whatever it is called', () => {
    const root = pkg('dead', { test: 'node test/a.test.js && node test/b.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/hmr-fullflow.mjs': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toContain('test/hmr-fullflow.mjs')
  })

  // FJS-2376: a second `bun test` chained on `&&` runs only while the first
  // passes, so its files are unrun in exactly the tree where the first is red.
  test('a file behind `&&` after a test runner is not run, even though a script names it', () => {
    const root = pkg('gated', { test: "node ../../scripts/tmp-run.mjs 'bun test test/a.test.js test/b.test.js && bun test test/c.test.js test/d.test.js'" },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/c.test.js': '//\n', 'test/d.test.js': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/test\/c\.test\.js, test\/d\.test\.js/)
    expect(findings[0].message).toMatch(/&&/)
  })

  test('`;` and `||` do not gate the next segment, and a second script naming the file ungates it', () => {
    const chained = pkg('ungated', { test: 'bun test test/a.test.js test/b.test.js || r=$?; bun test test/c.test.js test/d.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/c.test.js': '//\n', 'test/d.test.js': '//\n' })
    expect(check(chained).findings).toEqual([])

    const named = pkg('gated-named', { test: 'bun test test/a.test.js test/b.test.js && bun test test/c.test.js',
                                       'test:c': 'bun test test/c.test.js' },
      { 'test/a.test.js': '//\n', 'test/b.test.js': '//\n', 'test/c.test.js': '//\n' })
    expect(check(named).findings).toEqual([])
  })

  test('a repo where nobody hand-lists is skipped, not passed', () => {
    const root = pkg('nolist', { test: 'vitest run' }, { 'test/a.test.js': '//\n' })
    const { findings, skipped } = check(root)
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('a styled value names a token the stylesheets define', () => {
  // The declaration is dropped WHOLE, so this is not a wrong color — it is no
  // border at all, with the stylesheet present in the bundle and every selector
  // matching. It took this repo's own storefront apart while its drive stayed
  // green, because a drive asserts what a page says.
  const styled = (css) => ({ ...CLEAN, 'web/src/pages/panel.mesa': `<style>\n  .p { ${css} }\n</style>\n` })

  test('a token nothing declares is reported, naming it', () => {
    const root = tree('token-bad', styled('gap: var(--space-4)'))
    const { findings } = only(root, 'css-token-undefined')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/var\(--space-4\)/)
    expect(findings[0].line).toBe(2)
  })

  test('a token the dependency declares is not', () => {
    const root = tree('token-dep', styled('gap: var(--gap)'))
    expect(only(root, 'css-token-undefined').findings).toEqual([])
  })

  // FJS-1532: an app's theme sets a token once for every component reading it.
  test("a token the app's own stylesheet declares is not", () => {
    const root = tree('token-app', {
      ...styled('letter-spacing: var(--star-tracking)'),
      'web/src/themes/site.scss': ':root {\n  --star-tracking: 3px;\n}\n',
    })
    expect(only(root, 'css-token-undefined').findings).toEqual([])
  })

  test('a token only a built stylesheet declares still is', () => {
    const root = tree('token-dist', {
      ...styled('gap: var(--only-built)'),
      'web/dist/assets/app.css': ':root { --only-built: 1px }\n',
    })
    expect(only(root, 'css-token-undefined').findings).toHaveLength(1)
  })

  test('a token the file itself declares is not', () => {
    const root = tree('token-local', styled('--mine: 2px; gap: var(--mine)'))
    expect(only(root, 'css-token-undefined').findings).toEqual([])
  })

  // The line between a defect and a knob. A fallback is an author saying the
  // token may be absent, and it is what a component's own knob looks like from
  // outside — `var(--cp-accent, var(--color-primary))`. Nothing is dropped.
  test('an undeclared token carrying a fallback is not', () => {
    const root = tree('token-fallback', styled('gap: var(--knob, 1rem)'))
    expect(only(root, 'css-token-undefined').findings).toEqual([])
  })

  test('one finding per token per file, not one per use', () => {
    const root = tree('token-dedupe', styled('gap: var(--space-4); padding: var(--space-4)'))
    expect(only(root, 'css-token-undefined').findings).toHaveLength(1)
  })

  test('an app whose dependencies ship no CSS is skipped, not passed', () => {
    const bare = { ...CLEAN }
    delete bare['node_modules/@acme/skin/package.json']
    delete bare['node_modules/@acme/skin/src/index.css']
    bare['package.json'] = JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*' } })
    const root = tree('token-nocss', { ...bare, 'web/src/pages/panel.mesa': '<style>\n  .p { gap: var(--nope) }\n</style>\n' })
    const { findings, skipped } = only(root, 'css-token-undefined')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('a model graded by capability is not also graded by ladder', () => {
  // `FJS-D146`: the grid and the gate are ANDed, with the gate as the floor. That
  // is what keeps standing that crosses tenants available — and it means a write
  // level above the read level is the ladder answering what the grid was declared
  // to answer, so every grant is silently narrowed by it. The shape is a model
  // moved onto capabilities with its old gate left behind.
  const grid = (gate) => ({
    ...CLEAN,
    'db/schema.lite': SCHEMA + `\nmodel Invoice {\n  id Int @id\n  workspaceId Int\n  ${gate}\n  @@capabilities\n}\n`,
  })

  test('a laddered gate on a grid model is reported, naming the operations', () => {
    const root = tree('cap-ladder', grid('@@gate(2.5.5.6)'))
    const { findings } = only(root, 'capability-ladder')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/create, update, delete need level 5\/5\/6 where read needs 2/)
    expect(findings[0].message).toMatch(/ANDed/)
  })

  test('a flat gate is the shape it is asking for, and says nothing', () => {
    const root = tree('cap-flat', grid('@@gate(2)'))
    expect(only(root, 'capability-ladder').findings).toEqual([])
  })

  test('a laddered gate on a model with no grid is untouched', () => {
    const root = tree('cap-nogrid', {
      ...CLEAN,
      'db/schema.lite': SCHEMA + '\nmodel Plain {\n  id Int @id\n  workspaceId Int\n  @@gate(2.5.5.6)\n}\n',
    })
    expect(only(root, 'capability-ladder').findings).toEqual([])
  })

  test('a gate whose writes sit above its read is the finding', () => {
    // The pair to the row above: that one is flat and says nothing, this one
    // climbs and must. Both are written as digits — `FJS-D239` deleted the
    // named form, and the tests here used to assert the rule read it "because
    // `example` and `basecamp` both write it that way", which was true of
    // neither and of no app: five declarations against 320.
    const root = tree('cap-climbing', {
      ...CLEAN,
      'db/schema.lite': SCHEMA +
        '\nmodel Invoice {\n  id Int @id\n  workspaceId Int\n' +
        '  @@gate(2.4.4.5)\n  @@capabilities\n}\n',
    })
    const { findings } = only(root, 'capability-ladder')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/create, update, delete need level 4\/4\/5 where read needs 2/)
  })

  test('a gate that is flat says nothing', () => {
    const root = tree('cap-flat', {
      ...CLEAN,
      'db/schema.lite': SCHEMA +
        '\nmodel Invoice {\n  id Int @id\n  workspaceId Int\n  @@gate(2.2.2.2)\n  @@capabilities\n}\n',
    })
    expect(only(root, 'capability-ladder').findings).toEqual([])
  })

  test('a write only the system makes (8) is not a climb, and says nothing', () => {
    // A site provisioned by the operator: members read it by the grid, and no
    // grant can create one, because nobody climbs to SYSTEM. The grid cannot
    // say "nobody's" — an owner holding every capability could grant it.
    const root = tree('cap-system', grid('@@gate(4.8)'))
    expect(only(root, 'capability-ladder').findings).toEqual([])
  })

  test('beside a system-only write, a write that does climb is still reported, alone', () => {
    const root = tree('cap-system-mixed', grid('@@gate(2.5.8.9)'))
    const { findings } = only(root, 'capability-ladder')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/create needs level 5 where read needs 2/)
  })

  test('it skips rather than passing when no model declares the grid', () => {
    // A rule reporting nothing because it found nothing to look at has not
    // passed, and this file is written to keep the two apart.
    const root = tree('cap-none', { ...CLEAN, 'db/schema.lite': 'model Lead { id Int @id }\n' })
    const { skipped } = runChecks({ root, only: ['capability-ladder'] })
    expect(skipped).toHaveLength(1)
  })
})

describe('schema-runs', () => {

  // Every other rule reads the schema as text, so a schema litestone refuses to
  // open passes them all and the app fails at boot (FJS-1242). The rule asks
  // litestone, so the tree needs one installed to be asked.
  const withLitestone = (name, schema) => {
    const root = tree(name, { ...CLEAN, 'db/schema.lite': schema })
    mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'litestone'), join(root, 'node_modules', '@frontierjs', 'litestone'))
    return root
  }

  test('a schema that parses and that createClient refuses is an error naming the refusal', () => {
    const root = withLitestone('sr-bad', 'model Thing {\n  id Int @id\n  @@gate(6.4.5.6)\n}\n')
    const { findings } = only(root, 'schema-runs')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('error')
    expect(findings[0].message).toContain('non-decreasing')
  })

  // `litestone advise` exits 0 over its rules unless asked `--strict`, so the
  // rule read the exit only and every advise rule, warning or error, missed the
  // gate CI runs (FJS-3808). A suggestion nobody declared stays out: a word
  // never failed anything.
  test('an advise rule on a schema litestone opens is a warning naming its grade and id', () => {
    const root = withLitestone('sr-advise', 'model Thing {\n  id Int @id\n  token String @guarded\n}\n')
    const { findings } = only(root, 'schema-runs')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toContain('(error) required-guarded-uncreatable')
    expect(findings[0].message).toContain('Thing.token')
  })

  // An app whose service answers the rule (FJS-3816: basecamp writes Invitation.token
  // through asSystem) excuses that column by name, and a second advise rule on the
  // same column still counts.
  test('an advise finding is excused by an allow entry naming its rule and column', () => {
    const root = withLitestone('sr-allow', 'model Thing {\n  id Int @id\n  token String @guarded\n  other String @guarded\n}\n')
    const run = runChecks({ root, only: ['schema-runs'], allow: {
      'schema-runs:db/schema.lite:required-guarded-uncreatable:Thing.token': 'minted through asSystem',
      'schema-runs:db/schema.lite:gate-over-own-standing:Thing.other':       'a different rule',
    } })
    expect(run.findings.map(f => f.subject)).toEqual(['required-guarded-uncreatable:Thing.other'])
    expect(run.allowed.map(f => f.subject)).toEqual(['required-guarded-uncreatable:Thing.token'])
  })

  test('a suggestion nobody declared is not a finding', () => {
    const root = withLitestone('sr-opp', 'model Thing {\n  id Int @id\n  deletedAt DateTime?\n}\n')
    expect(only(root, 'schema-runs').findings).toEqual([])
  })

  test('a schema litestone opens passes', () => {
    const root = withLitestone('sr-good', 'model Thing {\n  id Int @id\n  name String\n}\n')
    expect(only(root, 'schema-runs').findings).toEqual([])
  })

  test('a tree with no litestone installed skips and says why', () => {
    const root = tree('sr-none', CLEAN)
    const res  = only(root, 'schema-runs')
    expect(res.findings ?? []).toEqual([])
    expect(JSON.stringify(res.skipped)).toContain('litestone')
  })
})

describe('schema-in-memory', () => {

  // An app that hands `createClient` a schema STRING while `db/schema.lite`
  // exists is running models no tool can read — every schema tool takes a path.
  // The cost is not documentation: `release:check` compares release surfaces, so
  // a contract on a model absent from both grades as an expand.
  //
  // Measured on `example`, which appended auth's fragments at boot: 39 models
  // ran and 32 were in each of the four committed artefacts, the identity model
  // and the credential store among the seven missing (`FJS-626`).

  test('a schema: string beside a schema.lite is a warning naming the artefacts', () => {
    const root = tree('sim-inline', {
      ...CLEAN,
      'api/src/db.ts': [
        "import { createClient } from '@frontierjs/litestone'",
        "export const db = await createClient({",
        "  path:   './db/schema.lite',",
        "  schema: appSchema + authSchemaFragments('main'),",
        "})",
      ].join('\n'),
    })

    const { findings } = only(root, 'schema-in-memory')
    expect(findings).toHaveLength(1)
    expect(findings[0].severity).toBe('warn')
    expect(findings[0].message).toContain('createClient')
    expect(findings[0].message).toContain('release:check')
    // The way out, spelled: a path is read with parseFile, which resolves imports.
    expect(findings[0].message).toContain('parseFile')
  })

  test('a schema held as data, built with untrusted: true, is not the app\'s schema and passes (FJS-1644)', () => {
    const root = tree('sim-untrusted', {
      ...CLEAN,
      'api/src/landing.ts': [
        "import { createClient } from '@frontierjs/litestone'",
        "export const open = (row) => createClient({ schema: row.schemaText, db: row.file, untrusted: true })",
        "export const loose = (row) => createClient({ schema: row.schemaText, db: row.file, untrusted: false })",
      ].join('\n'),
    })
    // The second is the same call without the guard, and still a finding.
    const { findings } = only(root, 'schema-in-memory')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
  })

  test('createTenantRegistry is the same call and is named as itself', () => {
    const root = tree('sim-registry', {
      ...CLEAN,
      'api/src/db.ts': [
        "import { createTenantRegistry } from '@frontierjs/litestone'",
        "const registry = await createTenantRegistry({ schema: full, path: FILE })",
      ].join('\n'),
    })

    const { findings } = only(root, 'schema-in-memory')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toContain('createTenantRegistry')
  })

  // The three controls. Each is a legitimate shape that an over-eager version of
  // this rule reports, and the first two are how it would get switched off.

  test('a TEST states its own schema inline, and that is how a test is written', () => {
    // Found by running the rule over basecamp, where its only finding was
    // `db/test/schema.test.ts`.
    const root = tree('sim-test', {
      ...CLEAN,
      'db/test/schema.test.ts': "await createClient({ schema: 'model X { id Int @id }', db: ':memory:' })\n",
      'api/src/thing.spec.ts':  "await createClient({ schema: 'model Y { id Int @id }' })\n",
    })
    expect(only(root, 'schema-in-memory').findings).toHaveLength(0)
  })

  test('the word in a COMMENT is prose, because this rule describes its own hazard', () => {
    const root = tree('sim-comment', {
      ...CLEAN,
      'api/src/db.ts': [
        '// Never pass createClient({ schema: … }) here — see FJS-626.',
        "export const db = await createClient({ path: './db/schema.lite' })",
      ].join('\n'),
    })
    expect(only(root, 'schema-in-memory').findings).toHaveLength(0)
  })

  test('an app handed a path alone is what the rule is for, and is silent', () => {
    const root = tree('sim-clean', {
      ...CLEAN,
      'api/src/db.ts': "export const db = await createClient({ path: './db/schema.lite' })\n",
    })
    expect(only(root, 'schema-in-memory').findings).toHaveLength(0)
  })

  test('no db/schema.lite is a skip, not a pass — an app may declare none', () => {
    const files = { ...CLEAN }
    delete files['db/schema.lite']
    const root = tree('sim-noschema', {
      ...files,
      'api/src/db.ts': "await createClient({ schema: 'model X { id Int @id }' })\n",
    })
    expect(only(root, 'schema-in-memory').skipped).toBeTruthy()
  })
})


// ─── doc-examples-run ─────────────────────────────────────────────────────────
//
// Invariant 16's wiring half. The verdict is the package's own runner (FJS-D860);
// this grades that one exists and that a test script reaches it.

describe('doc-examples-run', () => {
  const pkg = (label, files, scripts = { test: 'bun test test/' }) => tree('de-' + label, {
    'packages/thing/package.json': JSON.stringify({ name: 'thing', scripts }),
    ...Object.fromEntries(Object.entries(files).map(([f, body]) => [`packages/thing/${f}`, body])),
  })
  const check = (root) => runChecks({ root, scope: 'repo', only: ['doc-examples-run'] })
  const README = '# thing\n\n```js\nimport { x } from "thing"\nx()\n```\n'

  test('a runnable fence and no runner is a finding naming the count', () => {
    const { findings } = check(pkg('none', { 'README.md': README, 'docs/guide.md': '```lite\nmodel A { id Int @id }\n```\n' }))
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/2 runnable fence\(s\) \(js, lite\)/)
    expect(findings[0].invariant).toBe(16)
  })

  test('a runner the test script walks to is silent', () => {
    expect(check(pkg('walked', { 'README.md': README, 'test/doc-examples.test.ts': '//\n' })).findings).toEqual([])
  })

  test('a runner named by a hand-listed script is silent', () => {
    const root = pkg('listed', { 'README.md': README, 'test/doc-examples.test.js': '//\n' },
      { test: 'bun test test/a.test.js test/doc-examples.test.js' })
    expect(check(root).findings).toEqual([])
  })

  test('a script that walks and then runs another command is still a walk', () => {
    const root = pkg('chained', { 'README.md': README, 'test/doc-examples.test.ts': '//\n' },
      { test: "node ../../scripts/tmp-run.mjs 'bun test test/ && bun bench/statements.mjs'" })
    expect(check(root).findings).toEqual([])
  })

  test('a runner no test script reaches is a finding', () => {
    const root = pkg('unrun', { 'README.md': README, 'test/doc-examples.test.ts': '//\n' },
      { test: 'bun test test/a.test.js' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/no test script runs it/)
  })

  test('only fragments, prose fences and shell is nothing to run', () => {
    const docs = '```js fragment\n{ a: 1 }\n```\n```sh\nbun install\n```\n```json\n{}\n```\n```\nplain\n```\n'
    expect(check(pkg('fragments', { 'README.md': docs })).findings).toEqual([])
  })

  test('a generated snapshot page is not docs', () => {
    expect(check(pkg('snapshot', { 'docs/app.snapshot.md': README })).findings).toEqual([])
  })
})

// ─── seams ────────────────────────────────────────────────────────────────────
//
// Both rules grade a CLAIM rather than the code: the `bridge-index` skill says
// where a seam lives, and a claim that has rotted reads as correct from every
// angle. The cases that matter are the two ways the parser was wrong on its
// first run — a bullet naming where a seam is consumed as well as where it
// lives, and a bullet carrying two verbs where the owner declares one of them.

const SEAMS = (body) => ({
  '.claude/skills/bridge-index/SKILL.md': `# Bridge index\n\n**Data → API**\n${body}\n`,
})

describe('seam-owner', () => {
  test('a stated owner that is not in the tree fails', () => {
    // The package is real and the file is not — which is how a seam that moved
    // inside its own package reads, and the only shape that rots quietly.
    const root = tree('seam-gone', {
      ...SEAMS('- `$setAuth(user)` — the checkpoint — `litestone/src/core/client.js`'),
      'packages/litestone/package.json': '{"name":"@frontierjs/litestone"}',
      'packages/litestone/src/index.js': 'export const x = 1\n',
    })
    const { findings } = only(root, 'seam-owner', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/is not in the tree/)
  })

  test('only a real package may be an owner — a specifier and an alias are not paths', () => {
    // All three are shaped exactly like a path and none of them is one: a
    // relative mention, an import specifier, and a Vite alias. Reading any of
    // them as the owner reports a dead path against prose that is correct.
    const root = tree('seam-lookalike', SEAMS([
      '- `generateJsonSchema(schema)` — consumed by sierra\'s `build/schema-plugin.js`',
      '- `resource.options(field)` — said where the count is, in `@frontierjs/ui/utils`',
      '- `appSrcDir(root)` — `@` is the surface\'s own src, so `@/api.js` differs per surface',
    ].join('\n')))
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('a stated owner that only re-exports fails, and names where from', () => {
    // The shape that rots invisibly: the name IS in that module's surface, so
    // every import of it works and the declaration is somewhere else entirely.
    const root = tree('seam-reexport', {
      ...SEAMS('- `matchesQuery(fields, record, query)` — the decision — `sierra/src/resource/field-rules.js`'),
      'packages/sierra/package.json': '{"name":"@frontierjs/sierra"}',
      'packages/sierra/src/resource/field-rules.js': "export { matchesQuery } from '@frontierjs/toolbelt/match'\n",
    })
    const { findings } = only(root, 'seam-owner', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/@frontierjs\/toolbelt\/match/)
  })

  test('a stated owner that forwards what an imported factory handed it fails, and names where from', () => {
    // The forwarding property and the empty stub beside it are both the shape
    // of a declaration, so the file read as the owner of a function it never wrote.
    const forward = [
      "import { makeOptions } from './options.js'",
      'export function createResource() {',
      '  const { options, noteOf: note } = makeOptions({})',
      '  const live = {',
      '    options: (...args) => options(...args),',
      '  }',
      '  const none = {',
      '    options: () => Promise.resolve({ options: [] }),',
      '  }',
      '}',
    ].join('\n')
    const files = {
      ...SEAMS('- `resource.options(field)` — what a picker offers — `sierra/src/resource/resource.js`'),
      'packages/sierra/package.json': '{"name":"@frontierjs/sierra"}',
      'packages/sierra/src/resource/resource.js': forward,
      'packages/sierra/src/resource/options.js': 'export function makeOptions() {\n  function options(field) {}\n  return { options }\n}\n',
    }
    const { findings } = only(tree('seam-handed', files), 'seam-owner', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/only forwards it from `\.\/options\.js`/)

    // Named at the module that writes it, the same tree passes.
    const right = tree('seam-handed-right', {
      ...files,
      ...SEAMS('- `resource.options(field)` — what a picker offers — `sierra/src/resource/options.js`'),
    })
    expect(only(right, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('the owner is the FIRST path — a second one is where the seam is consumed', () => {
    const root = tree('seam-consumed', {
      ...SEAMS('- `createJunctionClient()` — `junction/src/client/index.ts`, consumed at `sierra/src/resource/index.js`'),
      'packages/junction/package.json': '{"name":"@frontierjs/junction"}',
      'packages/junction/src/client/index.ts': 'export function createJunctionClient() {}\n',
      'packages/sierra/package.json': '{"name":"@frontierjs/sierra"}',
      'packages/sierra/src/resource/index.js': "export { createJunctionClient } from '@frontierjs/junction/client'\n",
    })
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('a bullet carries every verb the seam answers to, and one of them is enough', () => {
    const root = tree('seam-pair', {
      ...SEAMS('- `ctx.enqueue(job, payload)` / `deliverOutbox(app)` — `junction/src/plugins/outbox/engine.ts`'),
      'packages/junction/package.json': '{"name":"@frontierjs/junction"}',
      'packages/junction/src/plugins/outbox/engine.ts': 'export function deliverOutbox(app) {}\n',
    })
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('a bullet naming no owner is silent — that gap is published, not failed', () => {
    // Fifty-nine of eighty-five name none. A red build for that honesty makes
    // deleting the bullet the fastest way to green.
    const root = tree('seam-unowned', SEAMS('- `$tapEvents(fn)` — every write, announced'))
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('a key is graded by MENTION — it has no declaration to point at', () => {
    const root = tree('seam-key', {
      ...SEAMS('- `x-frontier-build` — which build this is — `junction/src/core/build-id.ts`'),
      'packages/junction/src/core/build-id.ts': 'export const H = "x-frontier-build"\n',
    })
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('a key its stated owner never mentions fails', () => {
    const root = tree('seam-key-gone', {
      ...SEAMS('- `x-frontier-build` — which build this is — `junction/src/core/build-id.ts`'),
      'packages/junction/package.json': '{"name":"@frontierjs/junction"}',
      'packages/junction/src/core/build-id.ts': 'export const H = "x-other-header"\n',
    })
    const { findings } = only(root, 'seam-owner', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/never mentions/)
  })

  test('a key whose literal is an extension asks about the wrong string', () => {
    // `*.mount.js` is about `mount`. Taking the last dotted segment asked
    // whether the owner contains `js`, which every JavaScript file does.
    expect(keyLiteral('*.mount.js')).toBe('mount')
    expect(keyLiteral('ctx.$raw.rawBody')).toBe('rawBody')
    expect(keyLiteral('client.auth.*')).toBe('auth')
  })

  test('identifierOf drops a wildcard and an extension the way keyLiteral does', () => {
    expect(identifierOf('*.mount.js')).toBe('mount')
    expect(identifierOf('stage.js')).toBe('stage')
    expect(identifierOf('client.auth.*')).toBe('auth')
    expect(identifierOf('app.runAs(id, fn)')).toBe('runAs')
    expect(identifierOf('@label')).toBe('label')
  })

  test('the key list holds the entry lines only, not the prose naming the skill', () => {
    const root = tree('keylist-prose', {
      'CLAUDE.md': '# x\n\n## Bridge index\n\n**Entries are the `bridge-index` skill** (`.claude/skills/`).\n\n**Data → API** — `*.mount.js` · `client.auth.*`\n\n## Next\n',
    })
    expect([...readKeyList(root)].sort()).toEqual(['auth', 'mount'])
  })

  test('a weak check is marked weak, not passed off as a strong one', () => {
    expect(weakLiteral('log')).toBe(true)
    expect(weakLiteral('$')).toBe(true)
    expect(weakLiteral('x-frontier-build')).toBe(false)
    expect(weakLiteral('transients')).toBe(false)
  })

  // `$` is in every file, so a mention of it proves nothing about an owner whose
  // bullet goes on to name a function that file would declare.
  test('a weak key beside a callable is graded by the callable', () => {
    const seams = SEAMS('- `$` / `enterCall(ctx, fn)` — the call in progress — `junction/src/core/context.ts`')
    const files = (body) => ({
      ...seams,
      'packages/junction/package.json': '{"name":"@frontierjs/junction"}',
      'packages/junction/src/core/context.ts': body,
    })

    // `const $store` holds the key and is no declaration of the seam.
    const moved = only(tree('seam-weak-moved', files('const $store = 1\n')), 'seam-owner', { scope: 'repo' })
    expect(moved.findings).toHaveLength(1)
    expect(moved.findings[0].message).toMatch(/declares no `enterCall`/)

    const held = tree('seam-weak-held', files('export function enterCall(ctx, fn) {}\n'))
    expect(only(held, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
    expect(seamOwnership({ root: held })[0]).toMatchObject({ kind: 'fn', id: 'enterCall', inOwner: true })
  })

  test('a key its mention can prove stays a key beside a callable declared elsewhere', () => {
    const root = tree('seam-strong-pair', {
      ...SEAMS('- `$after` / `tethered().more()` — a list grows a window — `toolbelt/src/directives.js`'),
      'packages/toolbelt/package.json': '{"name":"@frontierjs/toolbelt"}',
      'packages/toolbelt/src/directives.js': "export const AFTER = '$after'\n",
    })
    expect(only(root, 'seam-owner', { scope: 'repo' }).findings).toEqual([])
  })

  test('no skill is a skip, not a pass', () => {
    const root = tree('seam-noskill', { 'CLAUDE.md': '# x\n' })
    expect(only(root, 'seam-owner', { scope: 'repo' }).skipped).toBeTruthy()
  })
})

describe('seam-listed', () => {
  const KEYS = (names) => ({ 'CLAUDE.md': `# x\n\n## Bridge index\n\n**Data → API** — ${names}\n\n## Next\n` })

  test('a seam the skill explains and the key list never named fails', () => {
    // `signIn` was exactly this: its own bullet, its own ruling, and § Bridge
    // index answered *is there an owner for this already* with no.
    const root = tree('seam-unlisted', {
      ...SEAMS('- `signIn` → `completeSignIn(code)` — the client holds the ticket'),
      ...KEYS('`client.auth.*`'),
    })
    const { findings } = only(root, 'seam-listed', { scope: 'repo' })
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/signIn/)
    expect(findings[0].message).toMatch(/Data → API/)
  })

  test('a seam the key list names under any spelling is silent', () => {
    const root = tree('seam-listed-ok', {
      ...SEAMS('- `signIn` → `completeSignIn(code)` — the client holds the ticket'),
      ...KEYS('`client.auth.*` · `signIn` → `completeSignIn(code)`'),
    })
    expect(only(root, 'seam-listed', { scope: 'repo' }).findings).toEqual([])
  })

  test('no § Bridge index at all reports nothing — an app has no key list to keep', () => {
    const root = tree('seam-nosection', {
      ...SEAMS('- `signIn` — the client holds the ticket'),
      'CLAUDE.md': '# x\n',
    })
    expect(only(root, 'seam-listed', { scope: 'repo' }).findings).toEqual([])
  })
})

describe('a seam is restated by a second declaration, not by its name', () => {
  const others = (name, bullet, files) => {
    const [row] = seamOwnership({ root: tree(name, { ...SEAMS(bullet), 'packages/a/package.json': '{"name":"a"}', ...files }) })
    return row.sites.map(s => s.split(':')[0]).filter(p => p !== row.owner)
  }

  test('another receiver\'s method is no restatement, and a declaration file is', () => {
    expect(others('seam-receiver', '- `resource.move(id, { after, before })` — reorders — `a/resource.js`', {
      'packages/a/resource.js':   'export function make() {\n  async function move(id, { after, before } = {}) {}\n}\n',
      // The empty stub is first in the file and the real member is below it.
      'packages/a/resource.d.ts': 'export function none(): {\n  move: () => never;\n}\nexport function make(): {\n  move: (id: any, { after, before }?: {\n    after?: any;\n  }) => any;\n}\n',
      'packages/a/router.js':     'class Router {\n  move(method, from, to) {}\n}\n',
      'packages/a/drag.js':       'function move(e) {}\n',
      'packages/a/sink.js':       'const sink = {\n  move(id, folderKey) {},\n}\n',
    })).toEqual(['packages/a/resource.d.ts'])
  })

  test('a local value and a call are not declarations', () => {
    expect(others('seam-local', '- `app.principal()` — who is calling — `a/app.js`', {
      'packages/a/app.js':   'export const app = {\n  principal: () => null,\n}\n',
      'packages/a/types.ts': 'interface App {\n  principal: () => unknown\n}\nlet app: App\n',
      'packages/a/local.js': 'function f(app) {\n  const principal = app.who()\n  const x = 1\n}\n',
      'packages/a/paren.js': 'function f(app) {\n  const principal = (app.who() ?? {}).id\n}\n',
      'packages/a/call.js':  'function f(app) {\n  principal()\n}\n',
      // Nothing to compare, and nothing here says whose `principal` it is.
      'packages/a/other.js': 'const school = {\n  principal() {},\n}\n',
    })).toEqual(['packages/a/types.ts'])
  })

  test('an owner holding only a local value of the name does not declare it', () => {
    const files = body => ({
      ...SEAMS('- `app.principal()` — who is calling — `a/app.js`'),
      'packages/a/package.json': '{"name":"a"}',
      'packages/a/app.js':       body,
    })
    const held = (name, body) => seamOwnership({ root: tree(name, files(body)) })[0].inOwner
    expect(held('seam-held-local', 'function f(ctx) {\n  const principal = who(ctx)\n}\n')).toBe(false)
    expect(held('seam-held-arrow', 'function f(ctx) {\n  const principal = async () => who(ctx)\n}\n')).toBe(true)
    expect(held('seam-held-top', 'const principal = memo(who)\nexport { principal }\n')).toBe(true)
  })
})

// The seams page is committed, so it is read off what a clone holds: a built
// `out/` beside the source counted two extra callers here and none on a runner,
// and the snapshot phase failed on every fresh checkout (FJS-009).
describe('the seams index reads the tree, not the disk', () => {
  test('an ignored build output is not indexed', () => {
    const root = mkdtempSync(join(tmpdir(), 'fli-seams-tree-'))
    mkdirSync(join(root, 'packages', 'a', 'src'), { recursive: true })
    mkdirSync(join(root, 'packages', 'a', 'out'), { recursive: true })
    writeFileSync(join(root, '.gitignore'), 'out/\n')
    writeFileSync(join(root, 'packages', 'a', 'src', 'x.js'), 'export const x = 1\n')
    writeFileSync(join(root, 'packages', 'a', 'out', 'x.js'), 'export const x = 1\n')
    expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0)
    try {
      expect(buildIndex(root).map(f => f.path)).toEqual(['packages/a/src/x.js'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

// ─── mesa-compiles ────────────────────────────────────────────────────────────

describe('mesa-compiles', () => {
  // The fixture links this repo's sierra in, as an installed app would have it:
  // the rule resolves `@frontierjs/sierra/check` from the surface, and a tmp
  // tree resolves nothing.
  const withSierra = (name, files) => {
    const root = tree(name, { ...CLEAN, ...files })
    mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'sierra'), join(root, 'node_modules', '@frontierjs', 'sierra'))
    return root
  }

  test('a route that does not compile is a finding naming the file and Mesa\'s error', () => {
    // The two errors FJS-1228 measured passing the whole `bun run check`.
    const root = withSierra('mc-broken', {
      'web/src/routes/index.mesa':
        '---\ntitle: Home\n---\n<script>\n  let n = 0\n  function begin() {}\n  $: n, begin()\n</script>\n{#if n}\n  <p>{n}</p>\n',
      'web/src/routes/ok.mesa': '---\ntitle: Ok\n---\n<p>fine</p>\n',
    })
    const { findings } = only(root, 'mesa-compiles')
    expect(findings).toHaveLength(1)
    expect(findings[0].file).toBe(join(root, 'web/src/routes/index.mesa'))
    expect(findings[0].message).toMatch(/does not compile/)
  })

  test('frontmatter, a fenced block and a slot compile as the build compiles them', () => {
    const root = withSierra('mc-clean', {
      'web/src/routes/index.mesa':
        '---\ntitle: Home\n---\n```js\nconst x = {a}\n```\n<mesa:slot name="aside"><p>hi</p></mesa:slot>\n',
      'web/src/routes/_module.mesa': '<nav></nav>\n<slot />\n',
    })
    const out = only(root, 'mesa-compiles')
    expect(out.skipped).toEqual([])
    expect(out.findings).toEqual([])
  })

  // FJS-D2520: 33 reactivity hints sat in shipped .mesa no src/ walk reached.
  const BROKEN = '<script>\nconst a = (\n</script>\n\n<p>x</p>\n'
  const track = (root, ...paths) => {
    spawnSync('git', ['init', '-q'], { cwd: root })
    spawnSync('git', ['add', '--', ...paths], { cwd: root })
  }

  test('a test or fixture folder anywhere on the path is not shipped; a file named for one is', () => {
    for (const rel of ['editor/Editor.mesa', 'web/src/routes/index.mesa', 'console/Console.mesa', 'test.mesa', 'web/src/testing/A.mesa'])
      expect(isShipped(rel)).toBe(true)
    for (const rel of ['test/A.mesa', 'tests/A.mesa', 'web/test/fixtures/app/src/routes/index.mesa',
                       'pkg/fixtures/A.mesa', 'pkg/fixture/A.mesa', 'a/__tests__/B.mesa', 'a/__fixtures__/B.mesa'])
      expect(isShipped(rel)).toBe(false)
  })

  test('a tracked .mesa outside every src/ is compiled; an untracked one and a fixture are not', () => {
    const root = withSierra('mc-tracked', {
      'editor/Broken.mesa':             BROKEN,
      'editor/test/fixtures/Bad.mesa':  BROKEN,
      'scratch/Broken.mesa':            BROKEN,
    })
    track(root, 'editor', 'web')
    const { findings } = only(root, 'mesa-compiles')
    expect(findings.map(f => relative(root, f.file))).toEqual(['editor/Broken.mesa'])
  })

  test('a file both under src/ and tracked is one finding', () => {
    const root = withSierra('mc-twice', { 'web/src/Broken.mesa': BROKEN })
    track(root, 'web')
    expect(only(root, 'mesa-compiles').findings.map(f => relative(root, f.file))).toEqual(['web/src/Broken.mesa'])
  })

  // FJS-D2520: a package is no app, so only the repo run reaches its .mesa.
  const HINT = '<script>\n  let n = 0\n  function total() { return n * 2 }\n  const twice = total()\n</script>\n<p>{twice}</p>\n<button onclick={() => n++}>+</button>\n'
  test('the repo run grades a package\'s tracked .mesa and leaves an app\'s to the app run', () => {
    const root = tree('mc-repo', {
      'packages/ui/package.json':   '{"name":"ui"}',
      'packages/ui/Panel.mesa':     HINT,
      'apps/shop/package.json':     '{"name":"shop"}',
      'apps/shop/db/schema.lite':   'model Item {\n  id Int @id\n}\n',
      'apps/shop/editor/Pane.mesa': HINT,
    })
    mkdirSync(join(root, 'node_modules', '@frontierjs'), { recursive: true })
    symlinkSync(join(import.meta.dir, '..', '..', 'sierra'), join(root, 'node_modules', '@frontierjs', 'sierra'))
    track(root, 'packages', 'apps')
    const repo = only(root, 'mesa-reacts', { scope: 'repo' })
    expect(repo.findings.map(f => relative(root, f.file))).toEqual(['packages/ui/Panel.mesa'])
    expect(repo.findings[0].message).toMatch(/function's body is not tracked/)
    const app = only(join(root, 'apps/shop'), 'mesa-reacts')
    expect(app.findings.map(f => relative(root, f.file))).toEqual(['apps/shop/editor/Pane.mesa'])
  })

  // 104 of ui's files were never compiled: ui cannot resolve sierra from where
  // it sits, and the run still printed nothing to report.
  test('a package that cannot resolve sierra is graded by the sierra fli resolves', () => {
    const root = tree('mc-repo-nosierra', { 'packages/ui/package.json': '{"name":"ui"}', 'packages/ui/Panel.mesa': BROKEN })
    track(root, 'packages')
    const out = only(root, 'mesa-compiles', { scope: 'repo' })
    expect(out.skipped).toEqual([])
    expect(out.findings.map(f => relative(root, f.file))).toEqual(['packages/ui/Panel.mesa'])
    expect(out.findings[0].message).toMatch(/does not compile/)
  })

  test('a surface that cannot resolve sierra is graded by the sierra fli resolves', () => {
    const root = tree('mc-nosierra', { ...CLEAN, 'web/src/routes/index.mesa': '{#if x}\n' })
    const out = only(root, 'mesa-compiles')
    expect(out.skipped).toEqual([])
    expect(out.findings.map(f => relative(root, f.file))).toEqual(['web/src/routes/index.mesa'])
  })

  // FJS-D2520: a stale read kept on purpose is excused by name, and that must
  // never excuse a file that does not compile.
  test('an allowance for mesa-reacts does not excuse a compile error in the same file', () => {
    const root = withSierra('mc-allow', { 'web/src/Broken.mesa': BROKEN })
    const out = runChecks({ root, only: ['mesa-compiles', 'mesa-reacts'],
                            allow: { 'mesa-reacts:web/src/Broken.mesa': 'kept on purpose' } })
    expect(out.findings.map(f => [f.rule, relative(root, f.file)])).toEqual([['mesa-compiles', 'web/src/Broken.mesa']])
  })

  test('a file with only a reactivity hint fails mesa-reacts and not mesa-compiles', () => {
    const root = withSierra('mc-hint', { 'web/src/Hint.mesa': HINT })
    const out = runChecks({ root, only: ['mesa-compiles', 'mesa-reacts'] })
    expect(out.ran).toEqual(expect.arrayContaining(['mesa-compiles', 'mesa-reacts']))
    expect(out.findings.map(f => [f.rule, relative(root, f.file)])).toEqual([['mesa-reacts', 'web/src/Hint.mesa']])
    expect(out.findings[0].message).toMatch(/function's body is not tracked/)
  })

  // The file is graded by the sierra its app installed, and one published before
  // `reactivity` was its own list answers `{ file, errors }` with the hints in
  // `errors`: mesa-reacts threw on the missing list and took the run with it.
  test('an installed sierra that answers no reactivity list still reports the compile error', () => {
    const root = tree('mc-old-sierra', {
      ...CLEAN,
      'web/src/Broken.mesa': BROKEN,
      'node_modules/@frontierjs/sierra/package.json':
        '{"name":"@frontierjs/sierra","type":"module","exports":{"./check":"./check.js"}}',
      'node_modules/@frontierjs/sierra/check.js':
        `export const checkMesaFiles = async files =>
           files.filter(f => f.endsWith('Broken.mesa')).map(file => ({ file, errors: ['Unexpected token'] }))\n`,
    })
    const out = runChecks({ root, only: ['mesa-compiles', 'mesa-reacts'] })
    expect(out.findings.map(f => [f.rule, relative(root, f.file)])).toEqual([['mesa-compiles', 'web/src/Broken.mesa']])
    expect(out.findings[0].message).toMatch(/Unexpected token/)
  })

  test('the two rules compile a root once between them', () => {
    const root = withSierra('mc-once', { 'web/src/Hint.mesa': HINT, 'web/src/Broken.mesa': BROKEN })
    let compiles = 0
    const shared = new (class extends Map { set(k, v) { compiles++; return super.set(k, v) } })()
    const compiled = CHECKS['mesa-compiles']({ root, shared })
    const reacts   = CHECKS['mesa-reacts']({ root, shared })
    expect(compiles).toBe(1)
    expect(compiled.findings.map(f => relative(root, f.file))).toEqual(['web/src/Broken.mesa'])
    expect(reacts.findings.map(f => relative(root, f.file))).toEqual(['web/src/Hint.mesa'])
  })
})

describe('a .mesa <style> holds no raw color, size or spacing value', () => {
  // FJS-1429: css-token-undefined reads only var() references, so a hex color
  // in a hand-written <style> passed `fli check` while the docs cited it.
  const styled = (css) => ({ ...CLEAN, 'web/src/pages/panel.mesa': `<p style="color: #fff">x</p>\n<style>\n  .p { ${css} }\n</style>\n` })

  test('a hex color, a color function and a spacing length are each reported', () => {
    const root = tree('raw-bad', styled('color: #c0ffee; background: rgb(0 0 0); gap: 16px'))
    const { findings } = only(root, 'css-raw-literal')
    expect(findings).toHaveLength(3)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toMatch(/#c0ffee/)
  })

  test('a token read, a size token declared, a hairline and a zero are not', () => {
    const root = tree('raw-ok', styled('--mine: 16px; color: var(--mine, 0); border: 1px solid; margin: 0'))
    expect(only(root, 'css-raw-literal').findings).toEqual([])
  })

  // FJS-2493 (FJS-D1001): a color that is the data is declared in --data-*, the
  // one custom property a raw color may sit in; the name is graded, not honored.
  test('a raw color sits in a --data-* custom property, and in no other', () => {
    const ramp = 'linear-gradient(to right, black, white)'
    expect(only(tree('raw-data-ok', styled(`--data-ramp: ${ramp}; --data-red: #f00; background: var(--data-ramp)`)), 'css-raw-literal').findings).toEqual([])
    const bad = tree('raw-data-bad', styled(`--mine: #fff;\n --ramp: ${ramp}; --dataset: rgb(0 0 0)`))
    const { findings } = only(bad, 'css-raw-literal')
    expect(findings.map(f => f.message.split(' ')[0])).toEqual(['#fff', 'black', 'white', 'rgb(…)'])
    expect(findings[0].message).toMatch(/--data-/)
  })

  test('a raw color is still reported on a rule that reads a --data-* token without var()', () => {
    const root = tree('raw-data-use', styled('--data-ramp: #000; background: #000'))
    expect(only(root, 'css-raw-literal').findings).toHaveLength(1)
  })

  // FJS-1430: a breakpoint was reported with a var() fix no media query can
  // take, and a bare 1rem passed as if it were a hairline.
  test('a breakpoint is not reported, and 1rem is a length where 1px is a hairline', () => {
    const root = tree('raw-media', {
      ...CLEAN,
      'web/src/pages/panel.mesa': '<style>\n  @media (max-width: 40rem) {\n    .p { gap: 1rem; border: 1px solid }\n  }\n</style>\n',
    })
    const { findings } = only(root, 'css-raw-literal')
    expect(findings.map(f => [f.line, f.message.split(' ')[0]])).toEqual([[3, '1rem']])
  })

  // FJS-1432: a color keyword passed, since RAW matched hex and color functions only.
  test('a named color in a value is reported, and a class named for one is not', () => {
    const root = tree('raw-named', styled('background: blue; border: 1px solid DarkRed } .blue:hover { color: currentColor; background: transparent'))
    const { findings } = only(root, 'css-raw-literal')
    expect(findings.map(f => f.message.split(' ')[0])).toEqual(['blue', 'DarkRed'])
  })

  // The scaffold's home page: a comment naming the <style> block opened one
  // there, and the markup's `&#123;#each&#125;` read as two colors.
  test('a comment that names a <style> block does not open one', () => {
    const root = tree('raw-comment', {
      ...CLEAN,
      'web/src/pages/panel.mesa': '<!--\n  The <style> block below holds no color.\n-->\n<p><code>&#123;#each&#125;</code></p>\n<style>\n  .p { gap: 16px }\n</style>\n',
    })
    const { findings } = only(root, 'css-raw-literal')
    expect(findings.map(f => [f.line, f.message.split(' ')[0]])).toEqual([[6, '16px']])
  })

  // FJS-4726: haven's editor/ is a tool's page and no surface, so a whole theme
  // in raw colors there was never read.
  test('a tracked .mesa outside every surface is read, and a fixture or a nested app is not', () => {
    const css  = '<style>\n  .p { --bg: #181825 }\n</style>\n'
    const root = tree('raw-outside', {
      ...CLEAN, 'editor/Tool.mesa': css, 'editor/test/Fixture.mesa': css,
      'demo/db/schema.lite': 'model Lead {\n  id Int @id\n}\n', 'demo/package.json': '{"name":"demo"}', 'demo/tool/Own.mesa': css,
    })
    spawnSync('git', ['init', '-q'], { cwd: root })
    spawnSync('git', ['add', '-f', 'editor', 'demo'], { cwd: root })
    expect(only(root, 'css-raw-literal').findings.map(f => relative(root, f.file))).toEqual(['editor/Tool.mesa'])
  })

  // FJS-1453: the surfaces `fli new` writes are an app's first files, so a
  // warning there is one the owner never wrote.
  test('the widget and extension starters carry no raw literal', () => {
    const root = tree('raw-scaffold', CLEAN)
    scaffoldWidgetSurface({ root })
    scaffoldExtensionSurface({ root })
    expect(only(root, 'css-raw-literal').findings.map(f => [relative(root, f.file), f.message.split(' ')[0]])).toEqual([])
  })
})

describe('a .mesa <style> changes layout only at a width on the @frontierjs/css scale', () => {
  // FJS-D2022: a width cannot read a token, so the installed package's own
  // vocabulary.json is the scale, and the -1px and .99 twins are on it.
  const scaled = (css) => tree('width-' + Math.abs([...css].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7)), {
    ...CLEAN,
    'web/src/pages/panel.mesa': `<p>x</p>\n<style>\n${css}\n</style>\n`,
  })

  test('a width off the scale is reported with its line, and the scale is named', () => {
    const { findings } = only(scaled('@media (max-width: 900px) {\n  .p { gap: var(--space) }\n}'), 'css-width-off-scale')
    expect(findings).toHaveLength(1)
    expect(findings[0].line).toBe(3)
    expect(findings[0].message).toMatch(/^@media \(max-width: 900px\) — 900px is not on the scale \(640 · 768 · 1024 · 1280 · 1536; container 320 · 480\)/)
  })

  test('a step, its twins and a container step are on it; a non-width feature is skipped', () => {
    const css = [
      '@media (min-width: 768px) { .a { gap: var(--space) } }',
      '@media (max-width: 767px) { .b { gap: var(--space) } }',
      '@media (max-width: 47.99rem) { .c { gap: var(--space) } }',
      '@media (width >= 64rem) { .d { gap: var(--space) } }',
      '@container fjs (inline-size < 30rem) { .e { gap: var(--space) } }',
      '@media (prefers-reduced-motion) { .f { gap: var(--space) } }',
      '@media (hover: hover) and (orientation: landscape) { .g { gap: var(--space) } }',
    ].join('\n')
    expect(only(scaled(css), 'css-width-off-scale').findings).toEqual([])
  })

  test('a range, a rem and a container width off the scale are each reported', () => {
    const css = '@media (min-width: 50rem) and (max-width: 63.99rem) { .a { gap: var(--space) } }\n' +
                '@container fjs (inline-size < 25rem) { .b { gap: var(--space) } }'
    const { findings } = only(scaled(css), 'css-width-off-scale')
    expect(findings.map(f => f.message.split(' — ')[1].split(' ')[0])).toEqual(['800px', '400px'])
  })

  test('an app with no installed @frontierjs/css is skipped', () => {
    const root = tree('width-nopkg', without('node_modules/@frontierjs/css/', { 'web/src/pages/panel.mesa': '<style>\n@media (max-width: 900px) { .p { gap: 0 } }\n</style>\n' }))
    const out = only(root, 'css-width-off-scale')
    expect(out.findings).toEqual([])
    expect(out.skipped).toBeTruthy()
  })
})

// FJS-1888: `src/` layout (FJS-D625, FJS-D626, FJS-D627). Each case is the
// clean tree plus one file in the wrong place, graded as a warning by
// `app-layout` — the same rule, so the allowance and the baseline are one.
describe('app-layout grades the src/ layout (FJS-1888)', () => {
  const layout = (name, files) => only(tree(name, { ...CLEAN, ...files }), 'app-layout').findings
  const _about  = (findings, re) => findings.filter(f => re.test(f.message))

  test('a clean tree, with the scaffold files where fli new writes them, finds nothing', () => {
    expect(layout('lay-clean', {
      'web/src/main.js': '\n', 'web/src/App.mesa': '<p>a</p>\n', 'web/src/lib/sugar.js': '\n', 'web/src/lib/db.d.ts': '\n',
      'web/src/components/Card.mesa': '<p>c</p>\n', 'web/src/lib/money.js': '\n',
      'api/src/routes/hook.ts': "app.post('/hook', () => {})\n",
    })).toEqual([])
  })

  // FJS-D1320: shared/ is not a surface. Both sides import it by alias; it imports
  // neither side, and a file only one side reaches belongs to that side.
  test('shared/ is pure, aliased and reached by two surfaces', () => {
    const f = layout('lay-shared', {
      'shared/ok.js':     'export const two = 2\n',
      'shared/helper.js': "import { two } from './ok.js'\nexport const h = two\n",
      'shared/bad.js':    "import { a } from '../api/src/domain/a.ts'\nexport const bad = a\n",
      'shared/lonely.js': 'export const lonely = 1\n',
      'api/src/domain/a.ts': "import { h } from '#shared/helper.js'\nimport { bad } from '#shared/bad.js'\nimport { lonely } from '#shared/lonely.js'\nexport const a = 1\n",
      'web/src/lib/w.js':    "import { h } from '#shared/helper.js'\nimport { bad } from '../../../shared/bad.js'\n",
    })
    const at = (re) => f.filter(x => re.test(x.message)).map(x => x.file.replace(/.*lay-shared[^/]*\//, '')).sort()
    expect(at(/a shared\/ file imports/)).toEqual(['shared/bad.js'])
    expect(at(/imports shared\/ by relative path/)).toEqual(['web/src/lib/w.js'])
    expect(at(/a shared\/ file only api\/ imports/)).toEqual(['shared/bad.js', 'shared/lonely.js'])
    expect(f).toHaveLength(4)
  })

  // FJS-4709: a test under shared/ is imported by nobody and bundled nowhere. The
  // module only it imports is still unreached.
  test('a test beside a shared/ module is not a shared module', () => {
    const f = layout('lay-shared-test', {
      'shared/game/rules.js':      'export const rules = 1\n',
      'shared/game/rules.test.js': "import { rules } from './rules.js'\nimport { a } from '../../api/src/a.ts'\n",
      'api/src/a.ts':              'export const a = 1\n',
    })
    expect(f.map(x => x.file.replace(/.*lay-shared-test[^/]*\//, ''))).toEqual(['shared/game/rules.js'])
    expect(f[0].message).toMatch(/no surface imports/)
  })

  // FJS-4167: cli/ is a surface (Invariant 3), and its commands are .md files. A
  // surface's test/ is not the surface running the code, so it reaches nothing.
  test('cli/ counts as a surface that reaches shared/, and a test/ does not', () => {
    const f = layout('lay-shared-cli', {
      'shared/engine.js': 'export const step = 1\n',
      'shared/solver.js': 'export const solve = 1\n',
      'site/src/pages/index.js':   "import { step } from '#shared/engine.js'\n",
      'site/test/play.drive.mjs':  "import { solve } from '#shared/solver.js'\n",
      'cli/src/lib/game.js':       "export * from '#shared/engine.js'\n",
      'cli/src/routes/game/solve.md': "# solve\n\n```js\nimport { solve } from '#shared/solver.js'\n```\n",
    })
    const at = (re) => f.filter(x => re.test(x.message)).map(x => x.file.replace(/.*lay-shared-cli[^/]*\//, '')).sort()
    expect(at(/a shared\/ file only cli\/ imports/)).toEqual(['shared/solver.js'])
    expect(f).toHaveLength(1)
  })

  test('a library with a cli/ folder is not an app root', () => {
    const out = only(tree('lay-lib-cli', {
      'package.json':    '{"name":"lib"}\n',
      'cli/src/main.js': 'export const main = 1\n',
    }), 'app-layout')
    expect(out.skipped).toEqual([{ rule: 'app-layout', why: 'not an app root' }])
  })

  test('a surface reaches db/ through #db/*, not a relative path', () => {
    const f = layout('lay-db', {
      'db/computed.js':           'export const total = 1\n',
      'api/src/domain/q/quote.ts': "import { total } from '#db/computed.js'\nconst schema = new URL('../../../../db/schema.lite', import.meta.url)\n",
      'web/src/lib/q.js':          "import { total } from '../../../db/computed.js'\n",
    })
    expect(f.map(x => x.file.replace(/.*lay-db[^/]*\//, ''))).toEqual(['web/src/lib/q.js'])
    expect(f[0].message).toMatch(/imports db\/ by relative path/)
  })

  test('a module or declaration file loose in web/src', () => {
    const f = layout('lay-loose', { 'web/src/money.js': 'export const m = 1\n', 'web/src/db.d.ts': '\n' })
    expect(f.map(x => x.file.replace(/.*\/web\//, 'web/')).sort()).toEqual(['web/src/db.d.ts', 'web/src/money.js'])
    expect(f[0].message).toMatch(/lib\//)
  })

  test('a .mesa outside routes/, resources/ and components/', () => {
    const f = layout('lay-mesa', {
      'web/src/RelationCell.mesa': '<p>r</p>\n',
      'web/src/lib/Chip.mesa':     '<p>c</p>\n',
    })
    expect(f.map(x => x.file.replace(/.*\/web\//, 'web/')).sort()).toEqual(['web/src/RelationCell.mesa', 'web/src/lib/Chip.mesa'])
    expect(f[0].message).toMatch(/components\//)
  })

  test('app.get and app.post outside api/src/routes/', () => {
    const f = layout('lay-route', {
      'api/src/core/search.ts': "export const s = app => app.get('/search', () => {})\n",
      'api/src/plugins/hook.ts': 'app.post(`/hook`, () => {})\n',
      'api/src/core/note.ts':   "// app.get('/x') in a comment\nconst c = cache.get('k')\napp.get('db')\n",
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/')).sort()).toEqual(['api/src/core/search.ts', 'api/src/plugins/hook.ts'])
    expect(f[0].message).toMatch(/routes\//)
  })

  test('a loader-folder helper imported from another folder', () => {
    const f = layout('lay-helper', {
      'api/src/services/orders/fees.ts':            'export const fee = 1\n',
      'api/src/services/orders/order.service.ts':   "import { fee } from './fees.js'\n",
      'api/src/jobs/send.ts':                       'export const send = 1\n',
      'api/src/domain/billing.ts':                  "import { send } from '../jobs/send.js'\n",
      'api/src/services/private.ts':                'export const p = 1\n',
    })
    expect(f).toHaveLength(1)
    expect(f[0].file).toMatch(/jobs\/send\.ts$/)
    expect(f[0].message).toMatch(/domain\//)
  })

  // FJS-1933 (FJS-D708): the loader globs its own folder, so a loaded segment beside it is never loaded.
  test('a loaded segment outside its kind folder', () => {
    const f = layout('lay-stray', {
      'api/src/services/orders/order.service.ts': 'export default {}\n',
      'api/src/jobs/send.job.ts':                 'export default {}\n',
      'api/src/notifications/Paid.notification.ts': 'export default {}\n',
      'api/src/domain/billing.service.ts':        'export default {}\n',
      'api/src/core/sweep.job.ts':                'export default {}\n',
      'api/src/services/Mail.notification.ts':    'export default {}\n',
      'api/src/domain/billing.service.test.ts':   '\n',
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/')).sort())
      .toEqual(['api/src/core/sweep.job.ts', 'api/src/domain/billing.service.ts', 'api/src/services/Mail.notification.ts'])
    expect(f.find(x => /billing/.test(x.file)).message).toMatch(/services\//)
  })

  test('a core/ file that exports a plugin', () => {
    const f = layout('lay-plugin', {
      'api/src/core/mine.ts': "import type { Plugin } from '@frontierjs/junction'\nexport const mine: Plugin = { name: 'mine', register() {} }\n",
      'api/src/core/env.ts':  'export const env = process.env\n',
    })
    expect(f).toHaveLength(1)
    expect(f[0].file).toMatch(/core\/mine\.ts$/)
    expect(f[0].message).toMatch(/plugins\//)
  })

  // FJS-3518: basecamp's core/ held 45 files, 18 of them nothing app.ts reaches.
  test('a core/ file app.ts never reaches, directly or through core/', () => {
    const f = layout('lay-core-reach', {
      'api/src/app.ts':           "import { db } from './core/db.ts'\nimport { auth } from './core/auth.ts'\nimport { principal } from './core/principal'\n",
      'api/src/core/db.ts':       "import { gate } from './gate.ts'\nexport const db = gate\n",
      'api/src/core/gate.ts':     'export const gate = 1\n',
      'api/src/core/principal/index.ts': 'export const principal = 1\n',
      'api/src/core/types.d.ts':  'export type T = 1\n',
      'api/src/core/uptime.ts':   'export const uptime = 1\n',
      'api/src/jobs/sweep.job.ts': "import { uptime } from '../core/uptime.ts'\n",
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/'))).toEqual(['api/src/core/uptime.ts'])
    expect(f[0].message).toMatch(/domain\/<area>\//)
  })

  test('an app.ts that reaches no core/ file grades none of them', () => {
    expect(layout('lay-core-noapp', { 'api/src/core/uptime.ts': 'export const uptime = 1\n' })).toEqual([])
  })

  // FJS-D1516: no check that finds files by kind looks inside an area folder.
  test('a folder at the top of api/src/ that is not a kind', () => {
    const f = layout('lay-area', {
      'api/src/documents/compose.ts':  'export const c = 1\n',
      'api/src/providers/telnyx/x.ts': 'export const t = 1\n',
      'api/src/domain/billing/fee.ts': 'export const f = 1\n',
      'api/src/app.ts':                '\n',
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/'))).toEqual(['api/src/documents'])
    expect(f[0].message).toMatch(/domain\/documents\//)
  })

  // FJS-D1520: a .mesa code renders sits in its area; one another .mesa imports, in components/.
  test('a .mesa under api/src/ in the wrong place', () => {
    const f = layout('lay-api-mesa', {
      'api/src/domain/documents/Invoice.mesa':   "<script>\n  import Letterhead from './Letterhead.mesa'\n  import Footing from '../../components/Footing.mesa'\n</script>\n<Letterhead />\n",
      'api/src/domain/documents/Letterhead.mesa': '<p>l</p>\n',
      'api/src/components/Footing.mesa':         '<p>f</p>\n',
      'api/src/components/documents/Lines.mesa': '<p>p</p>\n',
      'api/src/routes/Receipt.mesa':             '<p>r</p>\n',
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/')).sort())
      .toEqual(['api/src/domain/documents/Letterhead.mesa', 'api/src/routes/Receipt.mesa'])
    expect(f.find(x => /Letterhead/.test(x.file)).message).toMatch(/components\//)
    expect(f.find(x => /Receipt/.test(x.file)).message).toMatch(/domain\/<area>\//)
  })

  // The kinds are the check's; README § Project Structure is where a person reads them.
  test('README § Project Structure names every kind the check accepts', () => {
    const readme = readFileSync(join(import.meta.dir, '../../../README.md'), 'utf8')
    const tree   = readme.slice(readme.indexOf('## Project Structure'))
    const block  = (from, to) => tree.slice(tree.indexOf(`\n  ${from}/`), tree.indexOf(`\n  ${to}/`))
    const named  = text => new Set([...text.matchAll(/^ {6}(\w+)\//gm)].map(m => m[1]))
    const api = named(block('api', 'web')), web = named(block('web', 'site'))
    expect(api.has('services')).toBe(true)
    expect([...API_SRC_KINDS].filter(k => !api.has(k))).toEqual([])
    expect([...WEB_SRC_KINDS].filter(k => !web.has(k))).toEqual([])
  })

  // FJS-2088: a plugin function is installed by app.configure(fn), so `app` is its ONLY
  // parameter. A core/ helper taking `app` first and more after it is called with them.
  test('a core/ helper taking app and more is not a plugin', () => {
    const f = layout('lay-core-helper', {
      'api/src/core/channels.ts': "import type { App } from '@frontierjs/junction'\nexport function joinChannels(app: App, session: unknown, conn: unknown): void {}\n",
      'api/src/core/texting.ts':  "import type { App } from '@frontierjs/junction'\nexport const configureTexting = (app: App, opts: object) => {}\n",
      'api/src/core/mine.ts':     "import type { App } from '@frontierjs/junction'\nexport function mine(app: App): void {}\n",
      'api/src/core/arrow.ts':    "import type { App } from '@frontierjs/junction'\nexport const arrow = (app: App) => {}\n",
      'api/src/core/getter.ts':   "import type { App } from '@frontierjs/junction'\nexport function manager(app: App): Manager | undefined { return undefined }\n",
    })
    expect(f.map(x => x.file.replace(/.*\/api\//, 'api/')).sort()).toEqual(['api/src/core/arrow.ts', 'api/src/core/mine.ts'])
  })

  test('a relative import from one surface into another', () => {
    const f = layout('lay-cross', {
      'api/src/domain/report.ts': "import { Q } from '../../../web/src/reports/Q.query.js'\n",
      'web/src/lib/api-types.js': "import type { T } from '../../../api/src/types.ts'\nimport { y } from './own.js'\n",
    })
    expect(f).toHaveLength(2)
    expect(f.map(x => x.message).join('\n')).toMatch(/service/)
  })

  // FJS-3087: a prerender cannot fetch the API at build time, so a route's .meta.js reads
  // through the client the static config's `db:` names, which lives in api/.
  describe('a prerendered route reaching the db: client', () => {
    const SITE = "export default { target: 'static', db: '../api/src/core/db.ts' }\n"
    const files = (extra) => ({
      'site/config/sierra.config.js': SITE,
      'api/src/core/db.ts':           'export const sys = {}\n',
      'api/src/domain/fees.ts':       'export const fee = 1\n',
      ...extra,
    })

    test('the .meta.js importing the module db: names is the one allowed import', () => {
      const f = layout('lay-meta-db', files({
        'site/src/routes/products/[slug].meta.js': "import { sys } from '../../../../api/src/core/db.ts'\n",
      }))
      expect(f.filter(x => /imports api\//.test(x.message))).toEqual([])
    })

    test('any other import from api/, in a .meta.js or beside it, is still found', () => {
      const f = layout('lay-meta-other', files({
        'site/src/routes/a.meta.js': "import { fee } from '../../../api/src/domain/fees.ts'\n",
        'site/src/routes/b.mesa':    "<script module>\nimport { sys } from '../../../api/src/core/db.ts'\n</script>\n",
      }))
      expect(f.map(x => x.file.replace(/.*\/site\//, 'site/')).sort()).toEqual(['site/src/routes/a.meta.js', 'site/src/routes/b.mesa'])
    })

    test('a surface whose config names no db: has nothing to exempt', () => {
      const f = layout('lay-meta-nodb', files({
        'site/config/sierra.config.js':       "export default { target: 'static' }\n",
        'site/src/routes/p/[slug].meta.js':   "import { sys } from '../../../../api/src/core/db.ts'\n",
      }))
      expect(f.filter(x => /imports api\//.test(x.message))).toHaveLength(1)
    })
  })
})

// FJS-373: css-token-undefined and css-raw-literal read a stylesheet; the class
// attribute is where an app out-competes the vocabulary under deadline.
describe('an app\'s markup names things, not colors (FJS-373)', () => {
  const VOCAB = JSON.stringify({
    terms: [{ term: 'Button', class: 'btn' }, { term: 'Card', class: 'card' }, { term: 'Heading', class: null }],
    notATerm: { tone: ['primary', 'danger'], treatment: ['outlined', 'ghost'], density: ['dense'] },
  })
  const withCss = (name, pages) => tree(name, {
    ...CLEAN,
    'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*', '@acme/skin': '*', '@frontierjs/css': '*' } }),
    'node_modules/@frontierjs/css/package.json':
      JSON.stringify({ name: '@frontierjs/css', exports: { './vocabulary.json': './vocabulary.json' } }),
    'node_modules/@frontierjs/css/vocabulary.json': VOCAB,
    ...pages,
  })

  test('more raw color utilities than semantic classes is one finding naming the worst files', () => {
    const root = withCss('rawutil-bad', {
      'web/src/pages/a.mesa': '<p class="text-gray-500 bg-gray-100 hover:text-red-600">x</p>\n<button class="btn">y</button>\n',
      'web/src/pages/b.mesa': '<p class="bg-white">x</p>\n',
    })
    const { findings } = only(root, 'css-raw-utility')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/4 raw color/)
    expect(findings[0].message).toMatch(/1 semantic/)
    expect(findings[0].message).toMatch(/a\.mesa \(3\)/)
  })

  test('semantic classes outnumbering the raw ones is quiet', () => {
    const root = withCss('rawutil-ok', {
      'web/src/pages/a.mesa': '<button class="btn outlined danger">x</button>\n<p class="card text-gray-500">y</p>\n',
    })
    expect(only(root, 'css-raw-utility').findings).toEqual([])
  })

  test('a layout utility and a word in prose are not colors', () => {
    const root = withCss('rawutil-layout', {
      'web/src/pages/a.mesa': '<p class="flex gap-2 p-4 text-sm font-bold">text-gray-500 in prose</p>\n',
    })
    expect(only(root, 'css-raw-utility').findings).toEqual([])
  })

  test('an app without @frontierjs/css is skipped', () => {
    const root = tree('rawutil-none', { ...CLEAN, 'web/src/pages/a.mesa': '<p class="text-gray-500">x</p>\n' })
    expect(only(root, 'css-raw-utility').skipped).toBeTruthy()
  })
})

// ─── connector-contract ───────────────────────────────────────────────────────
//
// FJS-D890: an official connector ships a sink and a drive, always, and rides on
// conduit as a peer. Nothing graded it, so a connector missing its sink was
// silent until an app's drive found a request leaving the process (FJS-2544).

describe('connector-contract', () => {
  const PEER = JSON.stringify({ name: '@frontierjs/conduit-thing', peerDependencies: { '@frontierjs/conduit': '^0.1.0' } })
  const conn = (label, files) => tree('cc-' + label, Object.fromEntries(
    Object.entries(files).map(([f, body]) => [`packages/conduit-thing/${f}`, body])))
  const check = (root) => runChecks({ root, scope: 'repo', only: ['connector-contract'] })

  test('a connector holding a sink, a drive and the peer is silent', () => {
    const root = conn('whole', { 'package.json': PEER, 'src/sink.ts': '//\n', 'test/drive.test.ts': '//\n' })
    expect(check(root).findings).toEqual([])
  })

  test('a connector with no sink is an error naming the sink', () => {
    const root = conn('no-sink', { 'package.json': PEER, 'test/drive.test.ts': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/sink/)
    expect(findings[0].message).not.toMatch(/drive.*peer/)
  })

  test('a connector with no drive is an error naming the drive', () => {
    const root = conn('no-drive', { 'package.json': PEER, 'src/stripe-sink.ts': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/drive/)
  })

  test('a connector that does not declare conduit as a peer is an error', () => {
    const root = conn('no-peer', {
      'package.json': JSON.stringify({ name: '@frontierjs/conduit-thing', dependencies: { '@frontierjs/conduit': '^0.1.0' } }),
      'src/sink.ts': '//\n', 'test/drive.test.ts': '//\n' })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/peer/)
  })

  test('a sink or drive under node_modules does not count', () => {
    const root = conn('vendored', { 'package.json': PEER, 'node_modules/x/sink.ts': '//\n', 'node_modules/x/drive.ts': '//\n' })
    expect(check(root).findings).toHaveLength(1)
  })

  // FJS-D1559: a connector may sit in a grouping folder; membership is the root
  // `workspaces` list, so the walk reaches it and grades it.
  test('a connector under packages/conduits/ is checked, and the grouping folder is not a package', () => {
    const root = tree('cc-nested', {
      'package.json': JSON.stringify({ workspaces: ['packages/*', 'packages/conduits/*'] }),
      'packages/conduits/conduit-x/package.json': JSON.stringify({ name: '@frontierjs/conduit-x' }),
      'packages/conduits/conduit-x/src/sink.ts': '//\n',
    })
    const { findings } = check(root)
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/@frontierjs\/conduit-x is missing a drive/)
    expect(findings[0].message).toMatch(/peerDependencies/)
  })

  test('with no conduit-* package the rule skips, and names why', () => {
    const root = tree('cc-none', { 'packages/conduit/package.json': '{"name":"@frontierjs/conduit"}' })
    const { findings, skipped } = check(root)
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

// FJS-2512: a component's own `.item` takes the kit's `.item { display: flex }`
// too, since Mesa's scope hash narrows the component's rule and not the kit's.
describe('a .mesa <style> names no class the kit already owns (FJS-2512)', () => {
  const VOCAB = JSON.stringify({
    terms: [{ term: 'Button', class: 'btn' }, { term: 'Item', class: 'item' }, { term: 'Bar', class: 'bar' }, { term: 'Heading', class: null }],
    notATerm: { tone: ['danger'] },
  })
  const styled = (name, css) => tree(name, {
    ...CLEAN,
    'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/kit': '*', '@acme/skin': '*', '@frontierjs/css': '*' } }),
    'node_modules/@frontierjs/css/package.json':
      JSON.stringify({ name: '@frontierjs/css', exports: { './vocabulary.json': './vocabulary.json' } }),
    'node_modules/@frontierjs/css/vocabulary.json': VOCAB,
    'web/src/pages/panel.mesa': `<div class="item">x</div>\n<style>\n${css}\n</style>\n`,
  })

  test('a selector naming a term\'s class is reported once, at its line, naming the term', () => {
    const root = styled('collide-bad', '  .item { gap: var(--gap) }\n  .item:hover { color: red }\n  @media (max-width: 40rem) { .bar > span { display: block } }')
    const { findings } = only(root, 'css-class-collision')
    expect(findings.map(f => [f.line, f.message.split(' ')[0]])).toEqual([[3, '.item'], [5, '.bar']])
    expect(findings[0].message).toMatch(/Item/)
  })

  test('an own name, a :global reach, a declaration value and a null-class term are not', () => {
    const root = styled('collide-ok', '  .queue-item { gap: var(--gap); animation: item 1s }\n  :global(.item) { gap: var(--gap) }\n  .btn-row { margin: 0 }\n  .heading { margin: 0 }')
    expect(only(root, 'css-class-collision').findings.map(f => f.message)).toEqual([])
  })

  // FJS-4164: the exemption ended at the first `)`, so a nested paren leaked the rest.
  test('a :global() holding a nested paren exempts all of it, and a class after it is still read', () => {
    const ok = styled('collide-nested', '  :global(.shell:has(.item) > :is(.item, .bar)) { gap: 0 }')
    expect(only(ok, 'css-class-collision').findings.map(f => f.message)).toEqual([])
    const bad = styled('collide-nested-bad', '  :global(.a:has(.b)) .item { gap: 0 }')
    expect(only(bad, 'css-class-collision').findings.map(f => f.message.split(' ')[0])).toEqual(['.item'])
  })

  test('an app without @frontierjs/css is skipped', () => {
    expect(only(tree('collide-skip', CLEAN), 'css-class-collision').skipped).toBeTruthy()
  })
})

// FJS-4940: a browser says nothing about a class no stylesheet defines.
describe('a class written in markup is defined or selected somewhere (FJS-4940)', () => {
  const screen = (name, page, files = {}) => tree(name, {
    ...CLEAN,
    'package.json': JSON.stringify({ name: 'app', dependencies: { '@frontierjs/css': '*' } }),
    'node_modules/@frontierjs/css/package.json': JSON.stringify({ name: '@frontierjs/css', exports: { './index.css': './index.css' } }),
    'node_modules/@frontierjs/css/index.css': '.btn { padding: 0.5em } .ghost, .align-end { color: red } .toolbar { gap: 0 }',
    'web/src/pages/panel.mesa': page,
    ...files,
  })
  const named = root => only(root, 'css-class-undefined').findings.map(f => [f.line, f.message])

  test('a spelling from another framework is one finding per file, at its line, naming the kit\'s', () => {
    const found = named(screen('undef-sm', '<button class="btn ghost sm">x</button>\n<td class="text-right">1</td>\n<td class="text-right">2</td>\n'))
    expect(found).toHaveLength(2)
    expect(found[0]).toEqual([1, expect.stringMatching(/class="sm".*class="dense"/)])
    expect(found[1]).toEqual([2, expect.stringMatching(/class="text-right".*class="align-end"/)])
  })

  test('a class another component scopes is reported, naming that component', () => {
    const found = named(screen('undef-scoped', '<b class="chipset">x</b>\n',
      { 'web/src/components/other.mesa': '<b class="chipset">y</b>\n<style>\n  .chipset { color: red }\n</style>\n' }))
    expect(found).toEqual([[1, expect.stringMatching(/other\.mesa styles that name/)]])
  })

  test('names nothing defines share one finding', () => {
    const found = named(screen('undef-labels', '<p class="alpha">x</p>\n<p class="beta">y</p>\n'))
    expect(found).toEqual([[1, expect.stringMatching(/^2 class names .*alpha, beta/)]])
  })

  test('its own style, an app stylesheet, a :global() and a selector in a drive each count as defined', () => {
    const root = screen('undef-ok',
      '<p class="own sheet reached picked held" class:lit={on}>x</p>\n<style>\n  .own, .lit { color: red }\n</style>\n', {
        'web/src/app.css': '.sheet { color: red }',
        'web/src/components/other.mesa': '<b></b>\n<style>\n  .own :global(.x:has(.y) .reached) { color: red }\n</style>\n',
        'web/test/verify-panel.mjs': "await t.click('.picked')\nel.classList.contains('held')\n",
      })
    expect(named(root)).toEqual([])
  })

  test('a property read is not a selector, so it excuses nothing', () => {
    const root = screen('undef-prop', '<b class="btn sm">x</b>\n', { 'web/src/sizes.js': 'export const f = (SIZES) => SIZES.sm\nlist.sm(1)\n' })
    expect(named(root)).toHaveLength(1)
  })

  test('half a name beside a {…}, and a class an expression answers, are left alone', () => {
    const root = screen('undef-dyn', '<b class="feed-{kind} {on ? \'zeta\' : \'\'} btn">x</b>\n<b class={pick()}>y</b>\n')
    expect(named(root)).toEqual([])
  })

  test('an app with no kit, or with a utility engine, is skipped', () => {
    expect(only(tree('undef-skip', { 'package.json': '{}', 'web/src/a.mesa': '<b class="sm"></b>' }), 'css-class-undefined').skipped).toHaveLength(1)
    const uno = screen('undef-uno', '<b class="sm">x</b>\n', { 'web/package.json': JSON.stringify({ devDependencies: { unocss: '*' } }) })
    expect(only(uno, 'css-class-undefined').skipped).toHaveLength(1)
  })

  test('every spelling it offers is one @frontierjs/css ships', () => {
    const src = join(import.meta.dir, '..', '..', 'css', 'src')
    const css = [...new Bun.Glob('**/*.css').scanSync(src)].map(f => readFileSync(join(src, f), 'utf8')).join('\n')
    const shipped = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([A-Za-z_][\w-]*)/g)].map(m => m[1]))
    const offered = Object.values(KIT_SPELLING).flatMap(a => [...a.matchAll(/class="([^"]+)"/g)]).flatMap(m => m[1].split(' '))
    expect(offered.filter(name => !shipped.has(name))).toEqual([])
    expect(Object.keys(KIT_SPELLING).filter(name => shipped.has(name))).toEqual([])
  })
})

// FJS-1648: a name a kit component does not declare is its `$attributes`,
// spread onto the root element, so `<EmptyState sub="…">` rendered no text.
describe('a kit component is passed only props it declares or attributes HTML has (FJS-1648)', () => {
  const KIT = {
    'node_modules/@frontierjs/ui/package.json': '{"name":"@frontierjs/ui"}',
    'node_modules/@frontierjs/ui/components/display/EmptyState.mesa':
      '<script>\n  export let title = \'\'\n  export let compact = false\n  export var side = \'right\'\n</script>\n<div {...$attributes}></div>\n',
    'node_modules/@frontierjs/ui/components/display/Loose.mesa':
      '<script>\n  export let title = \'\'\n  const all = $$props\n</script>\n<div></div>\n',
  }
  const IMPORTS =
    '<script>\n  import EmptyState from \'@frontierjs/ui/components/display/EmptyState.mesa\'\n' +
    '  import Loose from \'@frontierjs/ui/components/display/Loose.mesa\'\n</script>\n'
  const screen = (name, markup) => tree(name, { ...CLEAN, ...KIT, 'web/src/pages/panel.mesa': IMPORTS + markup })

  test('a prop the component does not declare is reported at its line, naming the props it has', () => {
    const root = screen('kpu-bad', '<EmptyState title="None" sub="Pick another." />\n')
    const { findings } = only(root, 'kit-prop-unknown')
    expect(findings.map(f => [f.line, f.message.split(' — ')[0]])).toEqual([[5, '<EmptyState sub>']])
    expect(findings[0].message).toMatch(/declares title, compact, side/)
  })

  test('a declared prop, an HTML attribute, data-*, aria-*, an event and a directive are not', () => {
    const root = screen('kpu-ok', [
      '<EmptyState title="x" compact id="a" class="b" data-test="c" aria-label="d" onclick={() => go(a > b)}',
      '  bind:this={el} side="left" role="status" {...rest} {title} />',
    ].join('\n') + '\n')
    expect(only(root, 'kit-prop-unknown').findings).toEqual([])
  })

  test('a component reading $$props takes undeclared names itself and is left alone', () => {
    expect(only(screen('kpu-loose', '<Loose title="x" anything="y" />\n'), 'kit-prop-unknown').findings).toEqual([])
  })

  test('a tag in a comment, a script or a style is not a use', () => {
    const root = screen('kpu-blank', '<!-- <EmptyState sub="x" /> -->\n<style>\n  /* <EmptyState sub="x" /> */\n</style>\n')
    expect(only(root, 'kit-prop-unknown').findings).toEqual([])
  })

  test('an app importing no kit component is skipped', () => {
    expect(only(tree('kpu-skip', CLEAN), 'kit-prop-unknown').skipped).toBeTruthy()
  })
})

// A kit term's class takes the kit's css and leaves the role behind; the page
// renders and a drive asserting its text passes. The kit is the authority.
describe('an element written with a kit term\'s class carries what the aria kit says it owes', () => {
  const VOCAB = {
    'node_modules/@frontierjs/css/vocabulary.json': JSON.stringify({ terms: [
      { term: 'Toolbar', class: 'toolbar' }, { term: 'Lane', class: 'lane' }, { term: 'Tabs', class: 'tabs' },
      { term: 'Nav', class: 'navlist' }, { term: 'Switch', class: 'switch' },
    ] }),
  }
  const screen = (name, markup) => tree(name, { ...CLEAN, ...VOCAB, 'web/src/pages/panel.mesa': markup })
  const heads  = findings => findings.map(f => [f.line, f.message.split(' — ')[0]])

  test('a term class with no role, a wrong role, and a part class with no role are each reported at their line', () => {
    const root = screen('ao-role', [
      '<div class="toolbar">',
      '  <span class="toolbar" role="status"></span>',
      '</div>',
      '<div class="tabs"><div class="tablist" role="tablist" aria-label="Views"><button class="tab active" aria-controls="v1">One</button></div></div>',
    ].join('\n') + '\n')
    const { findings } = only(root, 'aria-owed')
    expect(heads(findings)).toEqual([[1, '<div class="toolbar">'], [2, '<span class="toolbar">'], [4, '<button class="tab">']])
    expect(findings[0].message).toMatch(/a Toolbar is role="toolbar" .* writes none/)
    expect(findings[1].message).toMatch(/writes role="status"/)
    expect(findings[2].message).toMatch(/Tabs's \.tab is role="tab"/)
  })

  test('a term that owes a name or a control and names none is reported, and one that does is not', () => {
    const root = screen('ao-requires', [
      '<section class="lane"><h2>Todo</h2></section>',
      '<section class="lane" aria-labelledby={id}><h2>Done</h2></section>',
      '<div class="tablist" role="tablist"><button class="tab" role="tab">One</button></div>',
    ].join('\n') + '\n')
    const { findings } = only(root, 'aria-owed')
    expect(heads(findings)).toEqual([[1, '<section class="lane">'], [3, '<div class="tablist">'], [3, '<button class="tab">']])
    expect(findings[0].message).toMatch(/owes an accessible name \(aria-labelledby or aria-label\)/)
    expect(findings[2].message).toMatch(/owes aria-controls/)
  })

  test('a role written as an expression, a spread, a class built at runtime and a part that only tracks state are left alone', () => {
    const root = screen('ao-ok', [
      '<div class="toolbar" role={role}></div>',
      '<div class="toolbar" {...rest}></div>',
      '<div class={`toolbar ${tone}`}></div>',
      '<ul class="navlist"><li><a class="navlink" href="/">Home</a></li></ul>',
      '<input class="switch" type="checkbox" role="switch">',
      '<div class="toolbar {tone}" role="toolbar"></div>',
    ].join('\n') + '\n')
    expect(only(root, 'aria-owed').findings).toEqual([])
  })

  test('a term the installed vocabulary does not hold owes nothing here', () => {
    const root = tree('ao-vocab', { ...CLEAN, 'web/src/pages/panel.mesa': '<section class="lane"></section>\n' })
    expect(only(root, 'aria-owed').findings).toEqual([])
  })

  test('a tag in a comment, a script or a style is not an element', () => {
    const root = screen('ao-blank', '<!-- <div class="toolbar"></div> -->\n<script>\n  const s = \'<div class="toolbar">\'\n</script>\n')
    expect(only(root, 'aria-owed').findings).toEqual([])
  })

  test('an app without @frontierjs/css is skipped', () => {
    const files = { ...CLEAN }
    delete files['node_modules/@frontierjs/css/vocabulary.json']
    expect(only(tree('ao-skip', files), 'aria-owed').skipped).toBeTruthy()
  })
})

describe('db-path-committed', () => {
  const MAIN = 'database main { path env("DATABASE_URL", "./db/app.db") }\n'
  const DBS = (path) => SCHEMA + `\ndatabase audit { path "${path}" driver trail retention 90d }\n`

  test('a trail directory no .gitignore names is reported', () => {
    // FJS-1297's shape: the hand-written `./db/audit/` a `db/*.db` rule never reaches.
    const root = tree('dpc-dir', { 'db/schema.lite': DBS('./db/audit/'), '.gitignore': 'node_modules/\ndb/*.db\n' })
    const { findings } = only(root, 'db-path-committed')
    expect(findings).toHaveLength(1)
    expect(findings[0].message).toMatch(/db\/audit\/.*no \.gitignore covers/s)
  })

  test('a directory rule, an unanchored name and a covering parent all clear it', () => {
    for (const [name, ignore] of [['anchored', 'db/audit/\n'], ['bare', 'audit/\n'], ['parent', 'db/\n']]) {
      const root = tree(`dpc-ok-${name}`, { 'db/schema.lite': DBS('./db/audit/'), '.gitignore': ignore })
      expect(only(root, 'db-path-committed').findings).toEqual([])
    }
  })

  test('a later negation puts the directory back', () => {
    const file = tree('dpc-negated', { 'db/schema.lite': DBS('./db/audit/'), '.gitignore': 'db/audit/\n!db/audit/\n' })
    expect(only(file, 'db-path-committed').findings).toHaveLength(1)
  })

  test('a sqlite file is graded by db/*.db', () => {
    const covered = tree('dpc-sqlite', { 'db/schema.lite': SCHEMA + MAIN, '.gitignore': 'db/*.db\n' })
    expect(only(covered, 'db-path-committed').findings).toEqual([])
    const bare = tree('dpc-sqlite-bare', { 'db/schema.lite': SCHEMA + MAIN, '.gitignore': 'node_modules/\n' })
    expect(only(bare, 'db-path-committed').findings).toHaveLength(1)
  })

  test('no .gitignore is skipped, not passed', () => {
    const root = tree('dpc-none', { 'db/schema.lite': DBS('./db/audit/') })
    const { findings, skipped } = only(root, 'db-path-committed')
    expect(findings).toEqual([])
    expect(skipped).toHaveLength(1)
  })
})

describe('fli check at the workspace root (FJS-2372)', () => {
  test('a tree holding scripts/ci-allowances.json is the workspace: repo scope, its "." allowances', () => {
    const root = tree('ws-root', {
      'packages/thing/package.json': '{}',
      'scripts/ci-allowances.json': JSON.stringify({
        structure: { '.': { 'drive-opens-chrome:packages/a/test/x.test.js': 'its own fixture' } },
      }),
    })
    const ws = workspaceChecks(root)
    expect(ws.scope).toBe('repo')
    expect(ws.allow).toEqual({ 'drive-opens-chrome:packages/a/test/x.test.js': 'its own fixture' })
  })

  test('an app, with no allowances file, stays on the app scope', () => {
    const root = tree('ws-app', { 'db/schema.lite': 'model Lead {\n  id Int @id\n}\n' })
    expect(workspaceChecks(root)).toBeNull()
  })
})

// FJS-1282. The numbered Invariant list lives in the framework repo's CLAUDE.md,
// which no installed app has, so a refusal that cites a number points at nothing.
// The message states the rule; the number stays on `rule.invariant` for ws:invariants.
describe('output an app developer reads names the rule, not an Invariant number', () => {
  const NUMBERED = /invariants?\s*\d/i

  test('formatFindings prints no invariant number beside a rule', () => {
    const rule = RULES.find(r => r.invariant)
    expect(rule.invariant).toBeTruthy()
    const out = formatFindings([{ rule: rule.id, file: '/app/x', message: 'm' }], '/app').join('\n')
    expect(out).toContain(rule.id)
    expect(out).not.toMatch(NUMBERED)
  })

  test('a widget-name refusal and its finding state the rule', () => {
    expect(() => scaffoldWidgetSurface({ root: join(ROOT, 'inv-w'), name: 'bad' })).toThrow(/PascalCase/)
    let msg = ''
    try { scaffoldWidgetSurface({ root: join(ROOT, 'inv-w'), name: 'bad' }) } catch (e) { msg = e.message }
    expect(msg).not.toMatch(NUMBERED)

    const root = tree('inv-widget', { 'db/schema.lite': SCHEMA, 'widgets/src/widgets/bad.mesa': '<div></div>\n' })
    const { findings } = only(root, 'widget-entry-name')
    for (const f of findings) expect(f.message).not.toMatch(NUMBERED)
  })

  test('a surface-config finding states the rule', () => {
    const root = tree('inv-sc', { 'db/schema.lite': SCHEMA, 'api/app.ts': '// api\n' })
    for (const f of only(root, 'surface-config').findings) expect(f.message).not.toMatch(NUMBERED)
  })
})

// ─── desktop-tray-depends ─────────────────────────────────────────────────────

describe('desktop-tray-depends', () => {
  const CARGO_TRAY = '[dependencies]\ntauri = { version = "2", features = ["tray-icon"] }\n'
  const conf = (bundle) => JSON.stringify({ productName: 'x', bundle })
  const shell = (cargo, bundle) => ({
    'db/schema.lite': SCHEMA,
    'desktop/shell/Cargo.toml': cargo,
    'desktop/shell/tauri.conf.json': conf(bundle),
  })

  test('a tray in a bundled .deb with no depends is a finding', () => {
    const root = tree('dtd-bad', shell(CARGO_TRAY, { active: true }))
    const { findings } = only(root, 'desktop-tray-depends')
    expect(findings.length).toBe(1)
    expect(findings[0].message).toContain('libayatana-appindicator3-1')
  })

  test('naming the library in bundle.linux.deb.depends is clean', () => {
    const root = tree('dtd-ok', shell(CARGO_TRAY, {
      active: true, linux: { deb: { depends: ['libayatana-appindicator3-1'] } },
    }))
    expect(only(root, 'desktop-tray-depends').findings).toEqual([])
  })

  test('the scaffold\'s inactive bundle is not judged', () => {
    const root = tree('dtd-inactive', shell(CARGO_TRAY, { active: false }))
    expect(only(root, 'desktop-tray-depends').skipped[0].why).toMatch(/bundle\.active/)
  })

  test('a bundle that does not target deb is not judged', () => {
    const root = tree('dtd-appimage', shell(CARGO_TRAY, { active: true, targets: ['appimage'] }))
    expect(only(root, 'desktop-tray-depends').skipped[0].why).toMatch(/deb/)
  })

  test('a shell with no tray is not judged', () => {
    const root = tree('dtd-notray', shell('[dependencies]\ntauri = { version = "2", features = [] }\n', { active: true }))
    expect(only(root, 'desktop-tray-depends').skipped[0].why).toMatch(/no tray/)
  })

  test('a commented-out tray feature is not a tray', () => {
    const root = tree('dtd-comment', shell('# tauri = { features = ["tray-icon"] }\n', { active: true }))
    expect(only(root, 'desktop-tray-depends').skipped[0].why).toMatch(/no tray/)
  })
})

// ─── catch-names-its-error (FJS-D2131) ─────────────────────────────────────────

describe('catch-names-its-error', () => {
  test('a catch that names nothing and says nothing is found, clause and promise alike', async () => {
    const { looseCatches } = await import('../core/catches.js')
    const src = [
      'try { a() } catch { return null }',
      'try { b() } catch (err) {',
      '  return { ok: false }',
      '}',
      'p.catch(() => {})',
      'q.catch(err => log(err))',
    ].join('\n')
    expect(looseCatches(src).map(c => c.line)).toEqual([1, 2, 5, 6])
  })

  test('one that tests what it caught, rethrows it, or says why is not', async () => {
    const { looseCatches } = await import('../core/catches.js')
    const src = [
      'try { a() } catch (e) { if (e instanceof NotFound) return null; throw e }',
      'try { b() } catch (e) { if (e.code === "ENOENT") return null; throw e }',
      'try { c() } catch (e) { if (e?.name !== "AbortError") throw e }',
      'try { d() } catch { /* a closed socket has nothing left to tell */ }',
      'try { e() } catch {',
      '  // best-effort: the row is rebuilt on the next read',
      '}',
      'p.catch(() => {})   // the cancel of a body already read',
      '// try { x() } catch { }',
    ].join('\n')
    expect(looseCatches(src)).toEqual([])
  })

  test('only the request and Data path of the three packages is read', async () => {
    const { catchFindings } = await import('../core/catches.js')
    const root = mkdtempSync(join(tmpdir(), 'fli-catch-'))
    try {
      const put = (p, text) => { mkdirSync(join(root, p, '..'), { recursive: true }); writeFileSync(join(root, p), text) }
      put('packages/junction/src/core/a.ts',       'try { a() } catch { return null }\n')
      put('packages/junction/src/client/b.ts',     'try { a() } catch { return null }\n')
      put('packages/litestone/src/tools/cli.js',   'try { a() } catch { return null }\n')
      put('packages/litestone/src/core/q.js',      'try { a() } catch { return null }\n')
      put('packages/auth/token.ts',                'try { a() } catch { return null }\n')
      put('packages/auth/test/t.test.ts',          'try { a() } catch { return null }\n')
      put('packages/mesa/src/x.js',                'try { a() } catch { return null }\n')
      expect(catchFindings(root).map(f => relative(root, f.file)).sort())
        .toEqual(['packages/auth/token.ts', 'packages/junction/src/core/a.ts', 'packages/litestone/src/core/q.js'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

// ─── claude-package-isolated, claude-spawn-owned, claude-login-owned (IDEAS/claude-calls.md 2.3, 5.2) ──
//
// The fixtures build a start call with `start()`, and the login's names from
// halves, so this file never holds the text a rule looks for: a literal one here
// would list the test itself.

describe('claude boundary', () => {
  const start = (fn, arg) => `${fn}(${arg}, ['-p'])\n`
  const BARE  = "'" + 'claude' + "'"
  const CREDS = '.credentials' + '.json'
  const USAGE = 'oauth' + '/usage'
  const files = (extra = {}) => ({ 'packages/claude/index.ts': 'export {}\n', ...extra })
  const run   = (name, rule, extra) => only(tree(name, files(extra)), rule, { scope: 'repo' })

  test('claude-package-isolated: an import of the cli by name or by path fails; the package\'s own files do not', () => {
    const { findings } = run('claude-iso-bad', 'claude-package-isolated', {
      'packages/cli/core/x.js':           'export const x = 1\n',
      'packages/claude/src/a.ts':         "import { x } from '@frontierjs/cli/core/x.js'\n",
      'packages/claude/src/b.ts':         "import { x } from '../../cli/core/x.js'\n",
      'packages/claude/src/c.ts':         "const m = await import('@frontierjs/cli')\n",
      'packages/claude/src/d.ts':         "import { y } from './a.ts'\n// import '@frontierjs/cli'\n",
      'packages/claude/package.json':     JSON.stringify({ name: '@frontierjs/claude', devDependencies: { '@frontierjs/cli': '*' } }),
    })
    expect(findings.map(f => relative(join(ROOT, 'claude-iso-bad'), f.file)).sort())
      .toEqual(['packages/claude/package.json', 'packages/claude/src/a.ts', 'packages/claude/src/b.ts', 'packages/claude/src/c.ts'])
  })

  test('claude-package-isolated: a package that imports only itself and node passes', () => {
    const { findings } = run('claude-iso-ok', 'claude-package-isolated', {
      'packages/claude/src/a.ts': "import { spawn } from 'node:child_process'\nimport { y } from './b.ts'\n",
      'packages/cli/core/uses.js': "import { runAsk } from '@frontierjs/claude'\n",
    })
    expect(findings).toEqual([])
  })

  test('claude-spawn-owned: a starter outside the package fails, whatever shape the start takes', () => {
    const { findings } = run('claude-spawn-bad', 'claude-spawn-owned', {
      'packages/a/one.js':   start('spawn', BARE),
      'packages/a/two.ts':   start('Bun.spawn', `[${BARE}`).replace(', [\'-p\']', ''),
      'packages/a/three.mjs': `const bin = process.env.CLAUDE_BIN || ${BARE}\n` + start('execFile', 'bin'),
      'scripts/four.mjs':    '$' + '`' + 'claude -p hi`\n',
      'example/five.js':     start('spawn', 'env.CLAUDE_BIN'),
    })
    expect(findings.map(f => relative(join(ROOT, 'claude-spawn-bad'), f.file)).sort())
      .toEqual(['example/five.js', 'packages/a/one.js', 'packages/a/three.mjs', 'packages/a/two.ts', 'scripts/four.mjs'])
  })

  test('claude-spawn-owned: the package itself is exempt', () => {
    const { findings } = run('claude-spawn-own', 'claude-spawn-owned', {
      'packages/claude/src/run.ts':   start('spawn', 'bin') + `export const BIN = ${BARE}\n`,
    })
    expect(findings).toEqual([])
  })

  test('claude-login-owned: the credentials file or the usage endpoint named outside the package fails', () => {
    const { findings } = run('claude-login-bad', 'claude-login-owned', {
      'scripts/loop.mjs':             `readFileSync(join(home, '.claude', '${CREDS}'))\n`,
      'packages/a/quota.ts':          `await fetch('https://api.anthropic.com/api/${USAGE}')\n`,
      'packages/a/note.ts':           `// the token lives in ${CREDS}\nexport {}\n`,
      'packages/claude/src/quota.ts': `const URL = 'https://api.anthropic.com/api/${USAGE}'\nreadFileSync('${CREDS}')\n`,
    })
    expect(findings.map(f => relative(join(ROOT, 'claude-login-bad'), f.file)).sort())
      .toEqual(['packages/a/quota.ts', 'scripts/loop.mjs'])
  })

  test('claude-spawn-owned: a bare bin in a file that never names claude, a comment, and a fake on PATH are not starters', () => {
    const { findings } = run('claude-spawn-quiet', 'claude-spawn-owned', {
      'packages/a/lathe.ts':  start('spawn', 'bin'),
      'packages/a/note.js':   `// ${start('spawn', BARE)}`,
      'packages/a/fake.mjs':  `writeFileSync(join(binDir, ${BARE}), '#!/bin/sh')\nconst env = { PATH: binDir }\n` + start('spawnSync', 'cmd'),
    })
    expect(findings).toEqual([])
  })

  test('every rule skips a tree with no packages/claude', () => {
    const root = tree('claude-none', { 'scripts/a.mjs': start('spawn', BARE) })
    for (const id of ['claude-spawn-owned', 'claude-package-isolated', 'claude-login-owned']) {
      const out = only(root, id, { scope: 'repo' })
      expect(out.skipped.map(s => s.rule)).toEqual([id])
      expect(out.findings).toEqual([])
    }
  })
})
