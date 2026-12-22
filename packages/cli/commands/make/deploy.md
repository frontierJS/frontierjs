---
title: make:deploy
description: Scaffold deployment artifacts — Dockerfile, deploy config, and health endpoint
alias: mkdeploy
examples:
  - fli make:deploy
  - fli make:deploy --server myapp.com
  - fli make:deploy --server myapp.com --domain myapp.com --open
flags:
  server:
    char: s
    type: string
    description: Server hostname or IP to pre-fill in frontier.config.js
    defaultValue: ''
  domain:
    char: d
    type: string
    description: Web domain to pre-fill in frontier.config.js
    defaultValue: ''
  widgets-domain:
    type: string
    description: Widget origin's domain, written as deploy.widgets.domain when widgets/ exists
    defaultValue: ''
  open:
    char: o
    type: boolean
    description: Open created files in editor after scaffolding
    defaultValue: false
---

<script>
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { resolve, dirname } from 'path'

// ─── Dockerfile ───────────────────────────────────────────────────────────────

// The layout is the one in the root README § Project Structure, which is
// canonical (Invariant 3) and is what `fli new` writes: ONE manifest at the app
// root, `api/index.ts` as the entry, and the schema under `db/`. This template
// used to assume an `api/package.json`, an `api/tsconfig.json` and an
// `api/src/server.ts` — none of which the scaffold produces — so `fli new` →
// `fli make:deploy` → `fli deploy` could never have completed once (FJS-232).
//
// `db/` is copied, not just `api/`: the entrypoint migrates and the deploy's
// pre-swap backup runs `litestone backup`, and both resolve databases by
// reading the schema.
//
// It installs from deploy/generated/ rather than from package.json, and that is
// not an optimization. An app scaffolded with `--source local` depends on the
// framework by `link:`, which resolves to the workspace on the machine that made
// it and to nothing inside a build — so `bun install` failed five times over and
// this image could not be built at all (FJS-241). `fli deploy:local` and the
// deploy's build step now run the vendor step first, which packs those packages
// into deploy/generated/vendor and writes a manifest pointing at the tarballs.
// With nothing linked it writes a verbatim copy and the lockfile beside it, so
// ONE template serves both source modes — which it has to, because the source
// mode can change long after `fli make:deploy` ran once.
// What the image takes from the build context, as [source, destination]. The
// Dockerfile's source COPY lines and .dockerignore's ! lines are both written
// from it: a .dockerignore that listed what to leave out let in every surface
// and every kind of file nobody had named yet (FJS-3524, FJS-D1600).
const imageSources = (needs = {}) => [
  ['tsconfig*.json', './'],
  ['api',            './api'],
  ['db',             './db'],
  ...(needs.webSrc ? [['web/src', './web/src']] : []),
  ...(needs.shared ? [['shared', './shared']] : []),
]

const makeDockerfile = (appId, needs = {}) => `# FrontierJS API — ${appId}
# Built on the server via: docker build -t ${appId}:latest -f deploy/Dockerfile .
# No registry required — image lives on the server.
#
# Requires deploy/generated/, which \`fli deploy:local\` and \`fli deploy\` write
# before they build. A bare \`docker build\` from a clean tree has none of it —
# run \`fli deploy:vendor\` first.

# Bun is the version fli ran under when this file was written, so the image
# runs what the app was developed on. Move both FROM lines together.
FROM oven/bun:${Bun.version} AS base
WORKDIR /app

# Dependencies first, so a source edit does not re-resolve the tree. The manifest
# and the tarballs it names have to land in the same layer: the specs are
# relative to the manifest, which sits right here.
COPY deploy/generated/ ./deploy/generated/

# A rewritten manifest has no lockfile that matches it — \`--frozen-lockfile\`
# refuses rather than resolving — so the freeze is conditional. A lock present
# means npm sources and a lock worth honouring; absent means \`file:\` specs,
# which name their own content and are the stronger pin. The tarballs are removed
# in the same layer they were installed from, so the runtime image never carries
# them.
#
# \`--production\` skips INSTALLING devDependencies and still RESOLVES them, so a
# dev-only package this image would never run can fail the build outright — an
# unpublished one 404s here with the app otherwise perfect. Pruning them from the
# vendored manifest was tried and rejected: a manifest that no longer matches the
# lockfile beside it fails \`--frozen-lockfile\` on the line above.
RUN cp deploy/generated/app-manifest.json package.json \\
 && (cp deploy/generated/bun.lock* ./ 2>/dev/null || true) \\
 && if [ -f bun.lock ] || [ -f bun.lockb ]; \\
    then bun install --frozen-lockfile --production; \\
    else bun install --production; fi \\
 && rm -rf deploy/generated

# Source. db/ carries schema.lite and migrations/ -- the entrypoint and the
# deploy's backup both read the schema to find the databases.${needs.webSrc ? `
# web/src is the template the API renders, the same .mesa file the browser draws.` : ''}
# .dockerignore lets in only what a COPY names: one added here needs its ! line
# there, or the build stops on a path it cannot find.
${imageSources(needs).map(([from, to]) => `COPY ${from} ${to}`).join('\n')}

# Runtime image
FROM oven/bun:${Bun.version}-slim
WORKDIR /app
${needs.chrome ? `
# ${needs.chrome} drives a headless Chrome, and its first launch fails
# without one.
${CHROME_RUN}
` : ''}
COPY --from=base /app .

# Mount point for the live database — the deploy runs --volume {db path}:/db.
# The database files themselves are NOT in the image: point DATABASE_URL at /db
# in .env.production, or the app opens a copy inside the container and every
# write is lost on the next swap.
#
# The audit trail is the same problem and is easy to forget, because nothing
# fails when it is wrong: a logger-driver database is a DIRECTORY of JSONL,
# and left on its default the container writes it beside the code and the next
# swap takes it with the rows in it. Bind AUDIT_PATH=/db/audit/ beside
# DATABASE_URL -- fli check's log-db-unbound is what says so.
#
# A Caravan jobs database is the third, and its default path is inside the
# container too: a deploy starts an empty queue and a deploy while paused starts
# one with no pause in it. Put it beside DATABASE_URL. The deploy asks the running
# app where its jobs database is before the swap, and says so when it is not here.
#
# The process runs as \`${IMAGE_USER.name}\`, not root, so the directory is handed to it here.
# On a server the deploy starts it with --user as the app's own host user instead,
# and the HOST directory bound over /db belongs to that user -- \`fli deploy:setup\`
# creates it so, and \`fli deploy:doctor --remote\` says when it is not.
RUN mkdir -p /db && chown ${IMAGE_USER.name}:${IMAGE_USER.name} /db

# After every RUN above, which needs root.
USER ${IMAGE_USER.name}

# What the API binds, said by the file that exposes it: a machine that reads
# the EXPOSE maps traffic there, and junction otherwise binds its development
# slot. The deploy starts it with its own --env FRONTIER_PORT_BE, the port it
# maps and probes, over any Variable of that name.
ENV FRONTIER_PORT_BE=3000
EXPOSE 3000

# Migrate, then serve. A failed migration exits non-zero, the health check fails
# and the pipeline restores the previous container. Without the exec, sh stays
# PID 1 and never forwards SIGTERM: every stop waits out Docker's grace and
# SIGKILLs the app mid-request, its drain never run (FJS-3943).
CMD ["sh", "-c", "bun run db:migrate && exec bun run start"]
`

// docker refuses a COPY of a path that is not there and git keeps no empty
// directory, so an app with nothing in shared/ yet gets a file to commit.
const keepSharedDir = (root) => {
  const dir = resolve(root, 'shared')
  if (existsSync(dir)) return false
  mkdirSync(dir)
  writeFileSync(resolve(dir, '.gitkeep'), '', 'utf8')
  return true
}

// ─── Health endpoint hint ─────────────────────────────────────────────────────

const healthHint = `// Add this route to your Junction API server (api/src/server.ts)
//
// Junction health endpoint — deploy pipeline polls this after container swap.
// Returns 200 once the server is ready. Keep it fast and dependency-free.
//
// app.get('/health', (ctx) => ctx.json({ ok: true }))
`

// ─── frontier.config.js deploy block ─────────────────────────────────────────

// `resolveHealthPath` and `declaresHealth` both live in core/health-target.js:
// `fli deploy:doctor` asks the same two questions, and the copies disagreed —
// neither read `plugins: { health: true }` out of junction.config.js, which is
// where `fli new` puts it, so the scaffold warned about the app it had just
// written.
const { resolveHealthPath, declaresHealth } =
  await import(new URL('file://' + global.fliRoot + '/core/health-target.js'))

// What the image needs beyond api/ and db/ is core/deploy-image.js's to say:
// `fli check`'s deploy-image-needs grades a Dockerfile written before the app
// printed, and two readings of one app would disagree about it.
const { imageNeeds, declaresShared, CHROME_RUN, IMAGE_USER } =
  await import(new URL('file://' + global.fliRoot + '/core/deploy-image.js'))

// Live keys only. The options an app does not set (`user`, `transport`,
// `builder`, `api.domain`, per-target overrides) are documented in the deploy
// namespace's own config reference, where one copy serves every app, and a
// commented-out key here is a line to delete. A server or domain nobody named
// is absent rather than a placeholder: `ssh your-server.com` reaches a stranger.
//
// widgets/ is written only with a hostname: a widget origin is routed by name
// and a name nobody stated would write DNS for a guess (FJS-D2033).
//
// An app with no web/ gets `web: false` and its domain on the API: a web block
// sent the first deploy to build a web/ that does not exist, and it refused at
// 08-release-web after the API was already live (FJS-4003).
const makeDeployBlock = (appId, server, domain, healthPath, hasWeb, widgetsDomain = '') => {
  const serverLine = server ? `    server: '${server}',\n` : ''
  const domainLine = domain ? `      domain: '${domain}',\n` : ''
  const apiDomain  = domain && !hasWeb ? `      domain:     '${domain}',\n` : ''
  const web = hasWeb ? `    web: {
${domainLine}      keep_releases: 3,
    },` : `    web: false,`

  return `  deploy: {
${serverLine}    path: '/apps/${appId}',
    app_id: '${appId}',

    api: {
${apiDomain}      port:       3000,
      // Must include the app's apiPrefix. A wrong path here rolls back a good deploy.
      health:     '${healthPath}',
      dockerfile: 'deploy/Dockerfile',
      env:        '/apps/${appId}/.env.production',
      envCheck:   true,
    },

${web}
${widgetsDomain ? `
    // widgets/ is static files on a hostname of its own, served beside web/.
    widgets: {
      domain: '${widgetsDomain}',
      keep_releases: 3,
    },
` : ''}
    db: {
      path:         '/apps/${appId}/db',
      file:         'production.db',
      keep_backups: 5,
    },

    // Docker's default log driver caps nothing, so a container that logs on
    // every request fills the disk and the database stops writing first.
    logs: {
      max_size:  '10m',
      max_files: 5,
    },
  },`
}

// ─── Inject deploy block into existing frontier.config.js ────────────────────

const injectDeployBlock = (existing, deployBlock) => {
  // Try to inject before the closing brace of the default export object
  const lastBrace = existing.lastIndexOf('}')
  if (lastBrace === -1) return null

  // Check if there's already a deploy block
  if (/deploy\s*:/.test(existing)) return null  // already exists

  // Find a good insertion point — after the last property
  const before = existing.slice(0, lastBrace).trimEnd()
  const after  = existing.slice(lastBrace)
  const comma  = before.endsWith(',') ? '' : ','

  return `${before}${comma}\n\n${deployBlock}\n${after}\n`
}
</script>

```js
// ─── Resolve app identity ─────────────────────────────────────────────────────
const appId    = $.paths.root.split('/').pop().replace(/[^a-z0-9-]/gi, '-').toLowerCase()
const server   = flag.server  || ''
const domain   = flag.domain  || ''
const editor   = process.env.EDITOR || 'vi'
const created  = []
const needs    = imageNeeds($.paths.root)
needs.shared ||= declaresShared($.paths.root)

echo(chalk`\n{dim Scaffolding deploy artifacts for:} {bold ${appId}}\n`)

// ─── 1. Dockerfile ────────────────────────────────────────────────────────────
const dockerfileDir  = resolve($.paths.root, 'deploy')
const dockerfilePath = resolve(dockerfileDir, 'Dockerfile')

if (existsSync(dockerfilePath)) {
  log.warn(`Dockerfile already exists: deploy/Dockerfile — skipping`)
} else {
  if (!flag.dry) {
    mkdirSync(dockerfileDir, { recursive: true })
    writeFileSync(dockerfilePath, makeDockerfile(appId, needs), 'utf8')
    if (needs.shared && keepSharedDir($.paths.root)) log.done('Created: shared/.gitkeep')
  }
  log.done(`Created: deploy/Dockerfile`)
  if (needs.chrome) log.info(`  with Chromium: the app uses ${needs.chrome}`)
  if (needs.webSrc) log.info('  with web/src: the API reads a template from it')
  if (needs.shared) log.info('  with shared/: the app imports it as #shared/*')
  created.push(dockerfilePath)
}

// ─── 2. .dockerignore ─────────────────────────────────────────────────────────
const dockerignorePath = resolve($.paths.root, '.dockerignore')
if (existsSync(dockerignorePath)) {
  log.info(`.dockerignore already exists — skipping`)
} else {
  const dockerignore = [
    '# FrontierJS .dockerignore: everything is out, then each path deploy/Dockerfile',
    '# copies is let back in. A COPY added there needs its ! line here.',
    '*',
    '!deploy/generated/',
    ...imageSources(needs).map(([from]) => `!${from}`),
    '',
    '# Inside what is let in.',
    '**/node_modules',
    // `**/` and every SQLite sidecar, and both halves are measured. A plain `*`
    // does not cross a separator (`FJS-555`), and `*.db` alone never matched
    // `app.db-wal`, so the running app's write-ahead log reached every image and
    // moved its digest, which made an unchanged redeploy a new Release.
    '**/*.db',
    '**/*.db-wal',
    '**/*.db-shm',
    '**/*.sqlite',
    '**/*.sqlite3',
    'db/backups/',
    // A logger-driver database is a directory of JSONL, and `**/*.db` catches
    // only its index.
    '**/*.jsonl',
    // Same `**/` reason: `*.test.ts` matched the root only, so api/test/ shipped.
    '**/*.test.ts',
    '**/*.test.js',
    '**/test/',
    '**/tests/',
  ].join('\n') + '\n'

  if (!flag.dry) writeFileSync(dockerignorePath, dockerignore, 'utf8')
  log.done(`Created: .dockerignore`)
  created.push(dockerignorePath)
}

// ─── 3. frontier.config.js deploy block ──────────────────────────────────────
const configPath = resolve($.paths.root, 'frontier.config.js')
const health      = resolveHealthPath($.paths.root)
const widgetsDomain = existsSync(resolve($.paths.root, 'widgets')) ? flag['widgets-domain'] || '' : ''
if (existsSync(resolve($.paths.root, 'widgets')) && !widgetsDomain)
  log.info('widgets/ is not deployed yet -- pass --widgets-domain <host> to write deploy.widgets')
const deployBlock = makeDeployBlock(appId, server, domain, health.path, existsSync(resolve($.paths.root, 'web')), widgetsDomain)

// Written when the caller says where it deploys. Without a server or a domain
// the block would be a file of defaults an app already has, and a missing config
// is what every deploy command answers by naming this command.
if (!server && !domain) {
  log.info('frontier.config.js not written — pass --server and/or --domain to write the deploy block')
} else if (!existsSync(configPath)) {
  // Create a minimal frontier.config.js
  const content = `export default {\n\n${deployBlock}\n}\n`
  if (!flag.dry) writeFileSync(configPath, content, 'utf8')
  log.done(`Created: frontier.config.js (with deploy block)`)
  created.push(configPath)
} else {
  const existing = readFileSync(configPath, 'utf8')
  if (/deploy\s*:/.test(existing)) {
    log.warn(`frontier.config.js already has a deploy block — skipping`)
  } else {
    const updated = injectDeployBlock(existing, deployBlock)
    if (updated) {
      if (!flag.dry) writeFileSync(configPath, updated, 'utf8')
      log.done(`Updated: frontier.config.js (deploy block added)`)
      created.push(configPath)
    } else {
      log.warn(`Could not inject deploy block into frontier.config.js — add it manually`)
      echo('')
      echo(deployBlock)
    }
  }
}

// ─── 4. .env.example hint ─────────────────────────────────────────────────────
// An app with an env module is graded by its defineEnv spec, and needs neither.
const { ENV_MODULES } = await import(new URL('file://' + global.fliRoot + '/core/release-preflight.js'))
const envExamplePath = resolve($.paths.root, '.env.example')
if (!existsSync(envExamplePath) && !ENV_MODULES.some(m => existsSync(resolve($.paths.root, m)))) {
  log.warn(`.env.example not found`)
  log.info('  Create one to enable pre-deploy env validation (deploy.api.envCheck)')
  log.info('  Example: echo "JWT_SECRET=" >> .env.example')
}

// ─── 5. Health endpoint reminder ─────────────────────────────────────────────
// Two places can serve it and both count: `app.configure(health())` in the
// API source, and `plugins: { health: true }` in junction.config.js — which is
// what `fli new` writes, so a reader that only grepped the source warned about
// every scaffold it had just produced. core/health-target.js owns the question.
const declared = declaresHealth($.paths.root, health.path)

if (health.from) {
  log.info(`Health path: ${health.path}  (apiPrefix '${health.prefix}' read from ${health.from.replace($.paths.root + '/', '')})`)
}

if (declared.clash) {
  // start() refuses a plugin configured by hand AND declared in config, by name.
  // A deploy finds that as a container that exits; this finds it here.
  log.warn(`Health is declared twice — health() in the API source and plugins.health in the config.`)
  log.info(`  Junction refuses both at start(). Keep one: the config, unless you pass checks or authFn.`)
} else if (declared.declared) {
  const where = declared.sources.map(s => s.file).join(', ')
  log.done(`Health endpoint: declared in ${where} — the deploy will poll ${health.path}`)
} else {
  log.warn(`Nothing found that answers ${health.path}`)
  log.info(`  Declare it:  plugins: { health: true }  in api/config/junction.config.js`)
  log.info(`  Or by hand:  app.configure(health())  where the plugin needs checks or authFn.`)
  log.info(`  apiPrefix moves it, which is why the deploy block above names the full`)
  log.info(`  path rather than '/health'.`)
}

// ─── Summary ──────────────────────────────────────────────────────────────────
echo('')
log.done('Done. Next steps:')
echo('')
echo('  1. Review deploy/Dockerfile and adjust for your app')
echo(server || domain ? '  2. Review the deploy block in frontier.config.js' : '  2. Write the deploy block:  fli make:deploy --server <host> --domain <domain>')
echo(`  3. Make sure something answers ${health.path} (plugins: { health: true })`)
echo('  4. Create .env.example with your required env keys')
echo(`  5. Test locally:      ${chalk.cyan('fli deploy:local')}`)
echo(`  6. Set up server:     ${chalk.cyan('fli deploy:setup')}`)
echo(`  7. Deploy:            ${chalk.cyan('fli deploy')}`)
echo('')

if (flag.open && created.length && !flag.dry) {
  for (const f of created) {
    try { $.exec({ command: `${editor} "${f}"` }) } catch {}
  }
}
```
