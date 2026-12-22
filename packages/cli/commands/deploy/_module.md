---
namespace: deploy
description: Deploy FrontierJS apps to a server via SSH + Docker + Caddy
defaults:
  flags:
    server:
      type: string
      description: "An ssh destination for this run: an alias from ~/.ssh/config, or user@host. Replaces every configured server and user"
      defaultValue: ''
    domain:
      type: string
      description: "The web hostname for this run. Replaces deploy.web.domain"
      defaultValue: ''
---

<script>
const { loadFrontierConfig, dockerfileScripts, unexecdEntrypoint } = await import(new URL('file://' + global.fliRoot + '/core/utils.js'))
const { vendorApp, linkedDeps, GENERATED_DIR } = await import(new URL('file://' + global.fliRoot + '/core/vendor.js'))
const { createMachine, shQuote } = await import(new URL('file://' + global.fliRoot + '/core/machine.js'))
const { createSwap, runFlags, sshRunner, shWord, portOf, livePivot, swapFor, swapSetting, healthBudgetS, checkHealthTimeout, HEALTHY_STATUS, HEALTH_INTERVAL_S, HEALTH_CHECK_TIMEOUT_S } = await import(new URL('file://' + global.fliRoot + '/core/swap.js'))
const { apiContainer } = await import(new URL('file://' + global.fliRoot + '/core/ports.js'))
const { appUser, appUserIds } = await import(new URL('file://' + global.fliRoot + '/core/deploy-image.js'))
const { EDGE_HOPS, edgeNames: edgeNamesOf, widgetsOn, widgetsPathOf, releaseFilesScript, parseReleaseFiles } = await import(new URL('file://' + global.fliRoot + '/core/edge.js'))
const { crossOrigins } = await import(new URL('file://' + global.fliRoot + '/core/shell-origins.js'))
const { installOutpost, SUDO } = await import(new URL('file://' + global.fliRoot + '/core/basecamp.js'))
const { PLACEHOLDER_SERVER, resolveTarget, sshHost, resolveDeployConf, resolveSide, apiFiles } = await import(new URL('file://' + global.fliRoot + '/core/deploy-target.js'))

// The origins the API admits besides its own, for `swapContainer`'s
// `corsOrigins`. Asked by the forward swap and the revert alike, so a revert
// does not restart the container without the list the deploy gave it.
const derivedOrigins = ($, deployConf) => crossOrigins(edgeNamesOf(deployConf), $.paths.root)

// The `--user` an app's container starts with: its own user on a box
// (`FJS-D1484`), made by `deploy:setup`, and nothing on localhost, where the
// image's user runs. Asked before any container is touched, so a box set up
// before the user existed is refused while the running release still serves.
// A dry run asks nothing, so the uid is named, not read: an empty answer
// refused every --dry deploy to a box here.
const runAs = (machine, appId, dry = false) => {
  if (machine.local) return []
  const user = appUser(appId)
  if (dry) return ['--user', `<uid:gid of ${user}>`]
  const ids  = String(machine.capture(appUserIds(user)) ?? '').trim()
  if (!/^\d+:\d+$/.test(ids)) throw new Error(
    `${user} is not a user on this box, so the API has no uid of its own to run as -- run fli deploy:setup, which makes it and hands it ${appId}'s db directory, then deploy again`)
  return ['--user', ids]
}

// Where the API container sees the secrets directory: Docker's own path for a
// secret, which `<KEY>_FILE` then names.
const CONTAINER_SECRETS_DIR = '/run/secrets'

// ─── secretNames ──────────────────────────────────────────────────────────────
// The keys the target's secrets directory holds, one file per key named for it.
// A name that is not an env key is left out and said, because it goes into a
// `docker run` line. A directory that exists and cannot be listed is a throw: an
// empty answer there would start the API without its keys. Read under --dry too,
// or the env check reports every secret as missing.
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const secretNames = (machine, secretsDir, log) => {
  const out = machine.capture(`if [ -d ${secretsDir} ]; then
  ls -1A ${secretsDir} 2>/dev/null || sudo -n ls -1A ${secretsDir} 2>/dev/null || echo '?unreadable'
fi`, { dry: false })
  const names = String(out ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  if (names.includes('?unreadable'))
    throw new Error(`${secretsDir} exists and this login cannot list it — run the deploy as root or as a login with sudo`)
  for (const n of names.filter(n => !SECRET_NAME.test(n)))
    log.warn(`  ${secretsDir}/${n} is not named like an env key — not passed to the container`)
  return names.filter(n => SECRET_NAME.test(n))
}

// Where the API container sees the target's database directory. The only path
// inside a container that outlives a swap: a database anywhere else is in the
// container's own layer and the next deploy starts an empty one (FJS-1095).
const CONTAINER_DB_DIR = '/db'

// ─── machineFor ───────────────────────────────────────────────────────────────
// The one way a step reaches the box. Every command a deploy runs goes through
// `machine.run(script)`, which pipes the script to `sh -s` there — see
// `core/machine.js` for what that replaced and why it is not negotiable.
//
// `deploy.transport` is the escape hatch and is read here rather than in the
// module, so the whole pipeline agrees about one machine per host.
const machineFor = ($, host, path = null, transport = null) => createMachine({
  host, path,
  exec:      $.exec,
  transport: transport ?? $.config?.deployConf?.transport ?? null,
})

// ─── enrollOutpost ────────────────────────────────────────────────────────────
// The API's box joined to the app's own fleet (`FJS-D1191`), for a deploy block
// saying `outpost: true`. Two callers: `08b-outpost` after a release, and
// `deploy:outpost` alone, which `fli basecamp:install` runs once `/setup` has
// made the workspace — the deploy step meets an empty database on a fresh box
// and answers `skip`.
//
// The app's `api/src/domain/host/enroll-host.ts`, run in the serving container, finds or
// makes the host's Server row and mints its token; the install command it
// answers runs on the host. Then, installed now or enrolled before, the box's
// `outpost.env` names the database directory, the env file and the
// ENCRYPTION_KEY this deploy mounts, which `hub.db-mode` and `hub.env-mode`
// grade (`FJS-D1241`). An enrolled box never reruns `install.sh`, so this is the
// one place they are written, and the Outpost restarts only when a line changed.
//
// Every failure warns: a release is live by now. Answers
// `{ outcome: 'installed' | 'enrolled' | 'skip' | 'failed', reason? }`.
const enrollOutpost = async (machine, { appId, deployConf, path, host, log }) => {
  // The script's last stdout line is its whole answer. A failed exec carries it
  // in the error's stdout, and an image older than the script answers nothing.
  const lastJson = (out) => {
    try { return JSON.parse(String(out ?? '').trim().split('\n').pop()) } catch { return null }
  }

  // The address this ssh session reached the box at is the third field sshd
  // sets, and the only one a self box has: no vendor reports it, and a Server
  // row with none is a machine no ingress record can name (`FJS-3515`). Behind
  // a cloud's NAT sshd sees the private side (a droplet's 10.x), so the address
  // this laptop dialed goes too, and the alias names the row.
  // A box with no Outpost unit — retired, or Basecamp restored beside it —
  // says so, or its row's old heartbeat answers `enrolled` and nothing installs.
  const { boxAddress } = await import(new URL('file://' + global.fliRoot + '/core/cloud.js'))
  const alias   = host.split('@').pop()
  const dialed  = await boxAddress(host)
  const outpost = machine.capture('[ -f /etc/systemd/system/outpost.service ] && echo yes || echo no').trim() === 'yes'
  const [before, after] = JSON.stringify({ ip: 'SSH_IP', dialed: dialed ?? undefined, name: alias === dialed ? undefined : alias, outpost }).split('SSH_IP')
  const quote  = (v) => `'${v.replace(/'/g, `'\\''`)}'`
  const enroll = [
    `IP=$(printf '%s' "$SSH_CONNECTION" | cut -d' ' -f3)`,
    `docker exec ${apiContainer(appId, deployConf)} bun api/src/domain/host/enroll-host.ts ${quote(before)}"$IP"${quote(after)}`,
  ].join('\n')

  let answer
  try {
    answer = lastJson(machine.capture(enroll))
  } catch (err) {
    answer = lastJson(err.stdout) ?? { error: err.message.split('\n')[0] }
  }

  let result
  if (!answer) {
    log.warn('Outpost not enrolled: api/src/domain/host/enroll-host.ts answered nothing — pass --no-outpost to stop trying')
    return { outcome: 'failed', reason: 'enroll-host.ts answered nothing' }
  }
  if (answer.error) { log.warn(`Outpost not enrolled: ${answer.error}`); return { outcome: 'failed', reason: answer.error } }
  if (answer.skip)  { log.info(`Outpost not enrolled: ${answer.skip}`);  return { outcome: 'skip', reason: answer.skip } }
  if (answer.enrolled) {
    log.info('Outpost: this box is in the fleet already')
    result = { outcome: 'enrolled' }
  } else {
    result = installOutpost(machine, answer.command, { host, log })
    if (result.outcome === 'failed') return result
  }

  const files = apiFiles(deployConf, path)
  const sq    = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`
  const lines = [
    `OUTPOST_HOST_DB_PATH=${files.dbDir}`,
    `OUTPOST_HOST_ENV_PATH=${files.envFile}`,
    `OUTPOST_HOST_KEY_PATH=${files.secretsDir}/ENCRYPTION_KEY`,
  ]
  // basecamp-litestream.service writes only the app volumes, so the hub's own
  // replica (the Outpost's `host` entry) needs this directory too; ProtectHome
  // hides a /home or /root one entirely and read-only is what a ReadWritePaths
  // under it can lift. Written before the `unchanged` exit: a box enrolled
  // after its first deploy has the lines and not the drop-in.
  const dropIn = ['[Service]', `ReadWritePaths=${files.dbDir}`,
    ...(/^\/(home|root)(\/|$)/.test(files.dbDir) ? ['ProtectHome=read-only'] : [])]
  // Prints `unchanged`, `written` or `no-env` last; the lines are always
  // written in this order, so the grep is compared as one string.
  const script = [
    SUDO,
    'F=/etc/outpost/outpost.env',
    'sudo test -f "$F" || { echo no-env; exit 0; }',
    'D=/etc/systemd/system/basecamp-litestream.service.d',
    'if sudo test -f /etc/systemd/system/basecamp-litestream.service; then',
    `  WANTD=$(printf '%s\\n' ${dropIn.map(sq).join(' ')})`,
    '  HAVED=$(sudo cat "$D/host.conf" 2>/dev/null || true)',
    '  if [ "$WANTD" != "$HAVED" ]; then',
    '    sudo mkdir -p "$D"',
    `    printf '%s\\n' ${dropIn.map(sq).join(' ')} | sudo tee "$D/host.conf" >/dev/null`,
    '    sudo systemctl daemon-reload',
    '    sudo systemctl try-restart basecamp-litestream.service',
    '    echo litestream-written',
    '  fi',
    'fi',
    `WANT=$(printf '%s\\n' ${lines.map(sq).join(' ')})`,
    `HAVE=$(sudo grep -E '^OUTPOST_HOST_(DB|ENV|KEY)_PATH=' "$F" || true)`,
    '[ "$WANT" = "$HAVE" ] && { echo unchanged; exit 0; }',
    `sudo sed -i -E '/^OUTPOST_HOST_(DB|ENV|KEY)_PATH=/d' "$F"`,
    `printf '%s\\n' ${lines.map(sq).join(' ')} | sudo tee -a "$F" >/dev/null`,
    'sudo systemctl restart outpost.service',
    'echo written',
  ].join('\n')
  try {
    const out  = String(machine.capture(script) ?? '').trim().split('\n')
    const said = out.at(-1)
    if (out.includes('litestream-written')) log.info(`Litestream: may now replicate ${files.dbDir}, and restarted`)
    if (said === 'written')     log.info('Outpost: told where the database and env file are, and restarted')
    else if (said === 'no-env') log.warn('Outpost: no /etc/outpost/outpost.env on this box — /hub/security/ cannot grade its database or env file')
  } catch (err) {
    log.warn(`Outpost: the database and env file paths were not written — ${err.message.split('\n')[0]}`)
  }
  return result
}

// ─── deployConfFor ────────────────────────────────────────────────────────────
// The deploy block as this run sees it: `frontier.config.js` § deploy, with
// `--server` and `--domain` applied. Every deploy command reads the block
// through here, so an override cannot reach one command and miss the next.
//
// `--server` is a WHOLE ssh destination — an alias, or `user@host` — and so it
// replaces every server and user the block names, per target and per side. A
// configured `user` left in place would be prefixed onto the alias, and
// `deploy@myvps` overrides the `User` line of the alias it names.
//
// The scaffold's placeholder (`PLACEHOLDER_SERVER`) is refused here, because
// nothing else would: it is a real domain, and `ssh your-server.com` is a
// connection to somebody's box.
const ADDRESS_KEYS = ['server', 'user']

// What an unset server is told. The buy stays in `server:create` (FJS-D1612) —
// a command without `confirm: human` may not bill a cloud account on a `y` —
// so the refusal names the two commands and, with no cloud token stored, where
// one comes from.
const { CLOUDS, storedClouds, boxAddress, markApp } = await import(new URL('file://' + global.fliRoot + '/core/cloud.js'))
const noServerHint = (deployConf) => {
  const name  = appIdOf(deployConf) ?? '<name>'
  const lines = [`No box yet? fli server:create --name ${name} buys one, then fli deploy:setup --server ${name} --auto-install readies it`]
  if (!storedClouds().length)
    lines.push(`A cloud token first: ${Object.values(CLOUDS).map(c => `${c.key} (${c.url})`).join(' or ')}, via fli eset ME <KEY> <token>`)
  return lines
}

const deployConfFor = async ($, flag, log) => {
  const file = await loadFrontierConfig($.paths.root)
  // Every caller's refusal says "no deploy block", which sends a run from the
  // wrong directory off to write one into a root with no app in it. A schema at
  // the root is an app, and a run already there is not told to go there.
  if (!file) {
    const { existsSync } = await import('fs')
    const elsewhere = existsSync(`${$.paths.root}/db/schema.lite`) ? '' : ", or run this from the app's directory"
    log?.error(`No frontier.config.js in ${$.paths.root} — fli make:deploy --server <host> writes one${elsewhere}`)
  }
  const loaded = file?.deploy
  if (!loaded) return null
  const deployConf = flag?.domain ? { ...loaded, web: { ...(loaded.web || {}), domain: flag.domain } } : loaded
  if (flag?.server) return withServer(deployConf, flag.server)
  if (deployConf.server === PLACEHOLDER_SERVER) {
    log?.error(`deploy.server is still the placeholder '${PLACEHOLDER_SERVER}'. Set it, or pass --server <ssh alias>`)
    const { server, ...rest } = deployConf
    return rest
  }
  return deployConf
}

const withServer = (deployConf, server) => {
  const strip = (block) => {
    if (!block || typeof block !== 'object') return block
    const out = { ...block }
    for (const k of ADDRESS_KEYS) delete out[k]
    for (const side of ['api', 'web', 'builder'])
      if (out[side] && typeof out[side] === 'object') out[side] = strip(out[side])
    return out
  }
  const out = strip(deployConf)
  for (const target of ['dev', 'stage', 'production']) if (out[target]) out[target] = strip(out[target])
  return { ...out, server }
}

// ─── appIdOf ──────────────────────────────────────────────────────────────────
// `deploy.app_id`, and nothing derived. It names the container and the Release
// the journal records, so a reading taken from `path` named a different
// container than the deploy made as soon as a target overrode `path`.
const appIdOf = (deployConf) => deployConf?.app_id ?? null

// ─── deployTargetFor ──────────────────────────────────────────────────────────
// The head every deploy command opens with: the target, the deploy block as
// this run sees it, its app id, and where one side lives. `side` is 'api',
// 'web', a list tried in order, or null for the unsplit resolution.
//
// Returns null after naming the refusal and setting `$.config.abort`, so a
// caller's whole head is:
//
//   const head = await deployTargetFor($, flag, log, { side: 'api' })
//   if (!head) return
//
// `why` finishes the no-block sentence with what this command needed it for.
const deployTargetFor = async ($, flag, log, { side = null, why = '' } = {}) => {
  const refuse = (msg) => { log.error(msg); $.config.abort = true; return null }

  const target     = resolveTarget(flag, $.git)
  const deployConf = await deployConfFor($, flag, log)
  if (!deployConf)
    return refuse(`No deploy block in frontier.config.js${why ? ` — ${why}` : ''}`)
  if (!deployConf.server) {
    for (const line of noServerHint(deployConf)) log.info(line)
    return refuse('deploy.server is not set. Set it, or pass --server <ssh alias>')
  }

  const appId = appIdOf(deployConf)
  if (!appId) return refuse('deploy.app_id is not set in frontier.config.js')

  const sides    = side == null ? [null] : [].concat(side)
  const resolved = sides.map(s => s ? resolveSide(deployConf, target, s) : resolveDeployConf(deployConf, target))
                        .find(Boolean)
  if (!resolved)
    return refuse(side == null
      ? `deploy.server or deploy.path is not set for target: ${target}`
      : `Cannot resolve a server and path for the ${sides.join(' or ')} side on target: ${target}`)

  return { target, deployConf, resolved, appId }
}

// ─── litestreamStatus ─────────────────────────────────────────────────────────
// `pgrep -x litestream` answers *is a process by that name alive*, which is not
// *is a supported version replicating anything*. Three commands asked the first
// and reported the second (`FJS-243`).
//
// litestream 0.3.x cannot parse the STRICT tables litestone emits. Pointed at a
// litestone database it starts, prints `replicating to:`, and then loops forever
// on `malformed database schema … near "STRICT": syntax error` **without ever
// exiting** — so the process table says healthy, every check here agreed, and
// the replica stayed empty. Demonstrated, not theorised: v0.3.4 does exactly
// this today.
//
// The floor, the pinned build and its install are litestone's, which this
// package depends on for them: Basecamp's fleet install puts the same build on
// every machine it enrolls.
//
// `run` takes a shell script and returns its stdout as a string — pass
// `machine.capture`, so this stays a question about litestream rather than about
// how a command reaches the box.
const { LITESTREAM_MIN, litestreamInstall } = await import('@frontierjs/litestone/replicate')

const litestreamStatus = (run) => {
  const pid = (run(`pgrep -x litestream 2>/dev/null || echo ''`) ?? '').trim()
  if (!pid) return { running: false }

  const raw = (run(`litestream version 2>/dev/null || echo ''`) ?? '').trim()
  const m   = raw.match(/v?(\d+)\.(\d+)\.(\d+)/)

  // A version we cannot read is UNKNOWN, not fine. Saying so is the whole point:
  // the failure this replaces was a check that assumed.
  if (!m) return { running: true, pid, version: null, supported: null }

  const major = Number(m[1])
  const minor = Number(m[2])
  const supported =
    major > LITESTREAM_MIN.major ||
    (major === LITESTREAM_MIN.major && minor >= LITESTREAM_MIN.minor)

  return { running: true, pid, version: m[0], supported }
}

const LITESTREAM_MIN_LABEL = `v${LITESTREAM_MIN.major}.${LITESTREAM_MIN.minor}`

// ─── aptIdle ──────────────────────────────────────────────────────────────────
// A fresh droplet answers ssh while cloud-init and then unattended-upgrades are
// still running apt, one after the other, so every apt install 02-install-deps
// starts in those minutes dies on the dpkg lock — and get.docker.com's own
// apt-get with it. Waiting out cloud-init is not enough: the second holder
// starts after it. So this waits until nothing holds a lock, then leaves
// DPkg::Lock::Timeout behind so an apt-get that loses a later race waits rather
// than failing. Prints how long it waited, or nothing. No single quote, for the
// same `sudo sh -c '…'` as litestreamInstall. Without fuser it only writes the
// timeout.
const aptIdle = ({ limit = 600, step = 3, confDir = '/etc/apt/apt.conf.d' } = {}) => [
  'if command -v cloud-init >/dev/null 2>&1; then cloud-init status --wait >/dev/null 2>&1 || true; fi',
  'w=0',
  `while fuser /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock >/dev/null 2>&1; do [ $w -ge ${limit} ] && { echo "apt is still busy after ${limit}s: ps -C apt-get,dpkg,unattended-upgr names who holds it" >&2; exit 1; }; sleep ${step}; w=$((w+${step})); done`,
  'if [ $w -gt 0 ]; then echo "$w"; fi',
  `if [ -d ${confDir} ]; then echo "DPkg::Lock::Timeout \\"${limit}\\";" > ${confDir}/90frontier-lock-wait; fi`,
].join('; ')

// ─── distinctHosts ────────────────────────────────────────────────────────────
// The machines a run touches, deduplicated by host AND path — the SSH check, the
// deploy lock, the ship and the cleanup are per machine, not per side, and
// the common case is one machine wearing both hats. Deduplicating on the pair
// matters: two apps sharing a host but not a path are two locks, and one app
// split across two hosts is two ships.
const distinctHosts = (sides) => {
  const seen = new Map()
  for (const side of sides) {
    if (!side) continue
    const key = `${side.host}:${side.path}`
    if (!seen.has(key)) seen.set(key, { host: side.host, path: side.path })
  }
  return [...seen.values()]
}

// ─── deployPlan ───────────────────────────────────────────────────────────────
// Phase 1d. The journal rows a transition WOULD write, built from a minted
// Release and from the REAL step list — `_steps-docker/`, read with the runner's
// own filter and sort, so a plan cannot describe a pipeline that has moved.
//
// One helper rather than two call sites, because `fli deploy --plan` and
// `fli deploy:plan` must print the same document: a plan is a thing people read
// to decide, and two implementations of it is the failure mode the whole Release
// design is arranged against.
//
// It mints rather than being handed a Release, so `--plan` needs no separate
// `release:mint` run and cannot disagree with one.
const deployPlan = async ($, flag, { target, deployConf, doApi, doWeb, doWidgets = false, digest = null }) => {
  const core = (name) => import(new URL('file://' + global.fliRoot + '/core/' + name))
  const { readdirSync, readFileSync } = await import('fs')

  const { configurationSet, schemaSurfaceHash, mintRelease, releaseAppOf, ConfigurationError } = await core('release.js')
  const { stepFilesIn, stepNameOf, planSteps, planTransition, formatPlan } = await core('deploy-plan.js')
  const { extractFrontmatter } = await core('compiler.js')

  let configuration
  try { configuration = configurationSet(deployConf, target) }
  catch (e) {
    if (!(e instanceof ConfigurationError)) throw e
    return { error: e.message }
  }

  // No pivot here. Whether N-1 can still serve is relative to the schema the
  // live container migrated to, which only the target can read; `04c-journal`
  // asks it there and the verdict goes on the transition (`FJS-4004`).
  const schema = schemaSurfaceHash($.paths.db)

  // The id hashes the Basecamp App id where there is one (`FJS-D2230`); the row
  // keeps `deploy.app_id`, which every journal reader keys on.
  const release = { ...mintRelease({
    app:           releaseAppOf(deployConf),
    environment:   target,
    // The bytes, where they exist. `--plan` runs no build and has none, so the
    // id it prints is provisional and says so; the deploy passes what step 04
    // produced, which is what makes the Release name an artefact at all (2.3f).
    digest:        digest ?? flag.digest ?? null,
    configurationHash: configuration.hash,
    schemaHash:    schema.hash,
    createdBy:     $.git.user?.() ?? null,
  }), app: appIdOf(deployConf) }

  // The steps, off disk. `skip:` is evaluated against the same shape the runner
  // hands a predicate, so a step shown as skipped is one that will be skipped.
  const dir   = new URL('file://' + global.fliRoot + '/commands/deploy/_steps-docker').pathname
  const files = stepFilesIn(readdirSync(dir))
  const metas = files.map(f => {
    const fm = extractFrontmatter(readFileSync(`${dir}/${f}`, 'utf8')) ?? {}
    return { name: stepNameOf(f), title: fm.title, skip: fm.skip, runOnAbort: fm.runOnAbort }
  })

  // The context a skip predicate is evaluated against has to be the SHAPE the
  // runner passes — `(config.flag, config)` — so `$.flag.dry` and
  // `$.config.doApi` both resolve. Without `flag` here, `04c-journal`'s
  // predicate threw and the plan could not grade the journal step itself.
  const steps = planSteps(metas, {
    flag,
    $: { flag, config: { doApi, doWeb, doWidgets, deployConf, target } },
  })

  const plan = planTransition({ release, steps, actor: release.createdBy })
  return { ...plan, release, configuration, schema, text: formatPlan({ ...plan, release, configuration }) }
}

// ─── the deploy lock ──────────────────────────────────────────────────────────
// One lock per machine+path pair, and ONE definition of it, because a deploy and
// a revert have to be able to see each other's: two writers on one journal is
// two answers to what is serving, which is the state the whole Release design
// exists to make impossible. Two copies of this script that had drifted on the
// file name or the format would each hold a lock the other could not read.
//
// The format, the scripts and the reading of one are `core/lock.js`, where the
// tests are; this is the wiring. The lock answers *is another run working in this
// directory*; the journal answers *what state did the last run leave*. Two
// questions, not two answers to one — `FJS-D156`, which is also why nothing here
// settles a transition when a lock is dropped.
//
// The failure mode being bought off is a stranded lock: a second machine
// refusing after the first accepted must release the first, or the next deploy
// is blocked by a run that never happened.
const lockCore = () => import(new URL('file://' + global.fliRoot + '/core/lock.js'))

const releaseLocks = async ($, hosts = []) => {
  const { lockPath, releaseScript } = await lockCore()
  for (const h of hosts) {
    try { machineFor($, h.host, h.path).run(releaseScript(lockPath(h.path))) } catch {}
  }
}

const acquireLock = async ($, { hosts, target, takeover = false }) => {
  const { lockPath, acquireScript, parseLock } = await lockCore()
  const { randomUUID } = await import('crypto')

  // --dry writes no lock, but a box with no deploy root is the refusal the real
  // run meets here, and a dry run that passed it read an empty env file next.
  if ($.flag?.dry) {
    for (const h of hosts) {
      const there = machineFor($, h.host, h.path).capture(`[ -d ${h.path} ] && echo yes || echo no`, { dry: false })
      if (there !== 'yes') return { ok: false, host: h.host, lockFile: lockPath(h.path), missing: h.path }
    }
    $.log?.dry?.(`take ${hosts.map(h => lockPath(h.path)).join(', ')}`)
    return { ok: true }
  }

  const run = $.config.lockRun ??= {
    run:     randomUUID().slice(0, 8),
    actor:   $.config.deployConf?.actor ?? process.env.USER ?? 'unknown',
    target,
    started: new Date().toISOString(),
  }

  const locked = []
  for (const h of hosts) {
    const lockFile = lockPath(h.path)
    const machine  = machineFor($, h.host, h.path)
    try {
      const out = machine.capture(acquireScript(lockFile, run, { takeover }))
      const took = /^TOOK: (.*)$/m.exec(out)
      if (took) $.config.lockTookOver = took[1].replace(/;+$/, '').replace(/;/g, ' · ')
      locked.push(h)
    } catch (err) {
      // The refusal carries the lock's own body on STDOUT — reading the file a
      // second time is a second answer, and the run that holds it may have moved
      // on between them. `attribute` folds stderr into the message and leaves
      // stdout where it is, which is where the script wrote this.
      const stdout = String(err?.stdout ?? '')
      const body = /HELD\n([\s\S]*)/.exec(stdout)
      await releaseLocks($, locked)
      if (/^MISSING$/m.test(stdout)) return { ok: false, host: h.host, lockFile, missing: h.path }
      return { ok: false, host: h.host, lockFile, held: parseLock(body?.[1] ?? '') }
    }
  }
  $.config.lockHosts  = hosts
  // The step runner's one reader. Installed here rather than by the step, so a
  // run that never took a lock never refreshes one.
  $.config.beforeStep = (step) => refreshLock($, step)
  return { ok: true }
}

// ─── refreshLock ──────────────────────────────────────────────────────────────
// Say which step the run is inside.
//
// The step runner calls this before every step, which is the only place it can
// be called from: the build is the longest thing a deploy does and it runs
// BEFORE the journal opens (`04c-journal`), so for the window where *is this
// alive* is asked most, the journal has nothing to say. `fli` cannot heartbeat
// on a timer either — `execSync` blocks the loop for the whole of a step — so a
// step boundary is the finest grain there is.
//
// It is a fact for a person to weigh, never one anything here decides on: the
// time recorded is when a step STARTED, so a fresh one is as consistent with a
// run three seconds into a five-minute build as with one killed three seconds
// into it. What it buys is that a duration means something beside a step name —
// four minutes in `04-build-api` reads differently from four minutes in
// `06-swap`.
const refreshLock = async ($, step) => {
  const run   = $.config.lockRun
  const hosts = $.config.lockHosts
  if (!run || !hosts?.length) return

  const { lockPath, refreshScript } = await lockCore()
  const fields = { ...run, step, stepAt: new Date().toISOString() }

  for (const h of hosts) {
    try {
      const out = machineFor($, h.host, h.path).capture(refreshScript(lockPath(h.path), fields))
      if (/stolen/.test(out) && !$.config.lockStolen) {
        $.config.lockStolen = true
        $.log?.warn?.(`  The deploy lock on ${h.host} is now held by another run — this one no longer owns it.`)
      }
    } catch {}
  }
}

// ─── lockRefusal ──────────────────────────────────────────────────────────────
// What an operator reads when the lock refuses them.
//
// It reports and never judges, because the fact that would settle it — is that
// other `fli` still running — is on a machine this one cannot see. So it prints
// what is known and names both ways out, and the two are not the same choice:
// `--resume` continues what the journal is holding, which is safe because a
// succeeded step replays into a no-op and a step is claimed compare-and-set;
// `deploy:unlock` drops the lock and deploys fresh.
const lockRefusal = async (lock, { verb = 'deploy' } = {}) => {
  if (lock.missing) return [
    ['error', `${lock.missing} does not exist on ${lock.host} — this server has not been set up`],
    ['info', `    fli deploy:setup --server ${lock.host}`],
  ]
  const { describeLock } = await lockCore()
  const d = describeLock(lock.held)
  // A revert takes the same lock and cannot resume — `j.attempt` gives it an
  // attempt number and it opens a new transition either way — so pointing its
  // operator at `--resume` would be advice for a command they are not running.
  // What they can do is drop the lock, which is why `unlock` settles nothing.
  const resume = verb === 'deploy'
    ? '    fli deploy --resume    continue it — the journal knows how far it got'
    : '    fli deploy --resume    continue it, if what died was a deploy'
  return [
    ['error', `A deploy is already in progress on ${lock.host}`],
    ...d.lines.map(line => ['error', `  ${line}`]),
    ['info', ''],
    ['info', '  If that run is dead:'],
    ['info', resume],
    ['info', `    fli deploy:unlock      drop the lock and ${verb === 'deploy' ? 'start over' : verb} (${lock.lockFile})`],
  ]
}

// ─── swapContainer ────────────────────────────────────────────────────────────
// Put a named container onto a given image and answer once it is healthy, or
// put back the one it replaced. The sequence is Outpost's `createSwap`
// (`core/swap.js`, `FJS-D1866`), so the put-back here is the one a Basecamp
// release runs; this side builds the `docker run` line and says what healthy
// means over ssh. Three callers — `_steps-docker/06-swap`, `_steps-revert/03-swap`
// and `_steps-rollback/02-rollback-api` — because the going-back paths are the
// ones nobody exercises until the day it matters.
//
// `deployConf` is an OPTION rather than a read off `$.config`: a free name here
// threw after the running container had been stopped (`FJS-726`).
//
// A key in `secretsDir` is mounted read-only and passed as `<KEY>_FILE`, so
// `docker inspect` shows a path where it showed the value. The same key also in
// the env file or the configuration set is refused by the app at boot, which
// here would stop the running container and then restore it, so it is refused
// before anything is touched.
//
// Healthy is `healthPath` answering Outpost's probe (`HEALTHY_STATUS` within
// `HEALTH_CHECK_TIMEOUT_S`, `FJS-4019`) and no database open outside
// CONTAINER_DB_DIR: one that is works until the next swap, which starts it empty.
//
// `deploy.swap: 'startFirst'` asks for the overlap (`FJS-D1847`), and the
// release's own verdict decides it, the classifier Outpost runs (`FJS-D1838`),
// so one release swaps alike on both paths. Start-first publishes on a port
// Docker picks (`FJS-D1837`), so it needs this app's Caddy routes to follow it,
// and every swap after one re-points them: a stop-first back onto `apiPort`, or
// a put-back container that came up on a new port, leaves Caddy dialing nothing.
// `createSwap` calls `follow` at the moment each swap moves the live port.
//
// Answers `{ container, replaced, healthy, restored, untouched, none, unbound,
// reason, swap, swapReason, pivot, port }`; only a refusal before the running
// container is touched throws. `restored` is the previous container answering
// again, `untouched` a start-first refusal that never stopped it, `none` a first
// deploy with nothing to put back, and `port` where the live container answers.
// The caller decides what a failure means: for a deploy it is a rollback and for
// a revert it is a revert that could not land.
const pauseCore = () => import(new URL('file://' + global.fliRoot + '/core/pause.js'))

const swapContainer = async ($, { host, appId, container, image, apiPort, dbPath, envFile, secretsDir = null, serverPath = null, build, deployConf, configuration = {}, corsOrigins = [], healthPath, log, intervalS = HEALTH_INTERVAL_S, pivot = null, undoing = false }) => {
  const asked    = swapSetting(deployConf ?? {})
  const budgetS  = healthBudgetS(deployConf?.healthTimeout)
  const machine  = machineFor($, host)
  const replaced = `${container}_replaced`

  const user    = runAs(machine, appId, $.flag?.dry)
  const secrets = secretsDir ? secretNames(machine, secretsDir, log) : []
  if (secrets.length) {
    const inEnv = machine.capture(`for k in ${secrets.join(' ')}; do grep -qs "^$k=" ${envFile} && echo "$k"; done; true`)
    const both  = [...new Set([
      ...String(inEnv ?? '').split('\n').map(l => l.trim()).filter(k => secrets.includes(k)),
      ...secrets.filter(k => k in configuration),
    ])]
    if (both.length) throw new Error(
      `${both.join(', ')} ${both.length === 1 ? 'is' : 'are'} in ${secretsDir} and also in ${envFile} or deploy.configuration — ` +
      `the app refuses both at boot. Delete it from one of them -- ${both.map(k => `sed -i '/^${k}=/d' ${envFile}`).join('; ')} -- then deploy again`)
  }

  const argvFor = (name, publish) => [
    'run', '-d',
    '--name', name,
    '--restart', 'unless-stopped',
    ...user,
    '-p', publish,
    '--volume', `${dbPath}:${CONTAINER_DB_DIR}`,
    '--env-file', envFile,
    ...(secrets.length ? ['--volume', `${secretsDir}:${CONTAINER_SECRETS_DIR}:ro`] : []),
    ...secrets.flatMap(k => ['--env', `${k}_FILE=${CONTAINER_SECRETS_DIR}/${k}`]),
    // The Release's plain configuration values, AFTER --env-file so a declared
    // value beats a stale line in the operator's file. Nothing is written on the
    // target (FJS-D1186); secrets stay in that file and never travel this way,
    // because these show in docker inspect (FJS-D1029).
    ...Object.entries(configuration).flatMap(([k, v]) => ['--env', `${k}=${v}`]),
    // AFTER --env-file and the values above so it wins: the mapping above targets 3000 inside the
    // container, and junction binds FRONTIER_PORT_BE before anything else. A port
    // in .env.production otherwise leaves the container listening where nothing
    // forwards, which the health check then reports as a sick application.
    '--env', 'FRONTIER_PORT_BE=3000',
    '--env', 'NODE_ENV=production',
    // The proxy this deploy wrote into Caddy. Absent, every caller arrives from
    // the proxy's address and shares one rate-limit bucket, so one caller's
    // failed logins lock out the site (`FJS-1841`). A trustProxy the app
    // declares still wins.
    '--env', `FRONTIER_TRUST_PROXY=${EDGE_HOPS}`,
    // The web domain and a wrapped shell's schemes, which the API's cors and
    // csrf lists would otherwise each have to spell by hand (`FJS-D912`).
    ...(corsOrigins.length ? ['--env', `FRONTIER_CORS_ORIGINS=${corsOrigins.join(',')}`] : []),
    // The log cap and the stop grace, the same flags Outpost gives a release.
    ...runFlags(deployConf ?? {}),
    // What this process states on every response, so a browser holding the
    // previous build can tell (`FJS-D160`). The same value the web build was
    // stamped with — one deploy is one build on both sides of the wire.
    ...(build ? ['--env', `FRONTIER_BUILD=${build}`] : []),
    image,
  ]

  const run  = sshRunner(machine)
  const find = () => containersOf(run, container)

  // Every `$` and every nested quote below is the TARGET's — the script is piped
  // to its shell rather than interpolated into a command line, which is what
  // stops `$(curl …)` running here and polling the operator's own machine.
  // Without --max-time a health path that accepts and never answers holds the
  // loop, and a stop-first outage with it. The wait is a deadline, not a count
  // of polls: a hung one costs --max-time plus the interval, so a count ran
  // several budgets (`FJS-4029`). No poll starts at or after the deadline.
  const answers = (port) => {
    try {
      machine.run(`DEADLINE=$(( $(date +%s) + ${budgetS} ))
while :; do
  STATUS=$(curl -s -o /dev/null --max-time ${HEALTH_CHECK_TIMEOUT_S} -w "%{http_code}" http://localhost:${port}${healthPath} 2>/dev/null)
  if [ "$STATUS" = "${HEALTHY_STATUS}" ]; then
    echo "ok"
    exit 0
  fi
  sleep ${intervalS}
  [ "$(date +%s)" -lt "$DEADLINE" ] || break
done
echo "fail"
exit 1`)
      return true
    } catch { return false }
  }

  let unbound = []
  let previousAnswers = false
  const health = async ({ name, port, previous = false }) => {
    // A put-back container a start-first published comes up on a new port.
    if (previous) port = (await portOf(run, name).catch(() => null))?.port ?? port
    const url = `http://localhost:${port}${healthPath}`
    if (previous) {
      // `docker start` returns while the app is still migrating, so a put-back
      // release is restored when it ANSWERS — a slow machine made that a lie.
      previousAnswers = answers(port)
      if (previousAnswers) return { healthy: true }
      log.error(`The previous container was put back and does not answer ${healthPath} either`)
      showContainerTail(machine, name, log)
      return { healthy: false, reason: `${url} did not answer` }
    }
    log.info(`Waiting for ${healthPath} (up to ${budgetS}s)...`)
    if (!answers(port)) {
      // Name the URL. The most common cause is not a sick app but a health path
      // that omits the app's apiPrefix — health() registers through app.get(),
      // which moves with the prefix, so an app serving /api/health polls 404 here.
      log.error(`Health check failed after ${budgetS}s`)
      log.error(`  polled: ${url}`)
      log.info(`  if the API is healthy, check deploy.api.health includes your apiPrefix`)
      // An app that REFUSED to start says why in its own output, and a stopped
      // container still answers `docker logs` — the one that exited is the case
      // that matters most. Read before the put-back removes it.
      showContainerTail(machine, name, log)
      return { healthy: false, reason: `${url} did not answer ${HEALTHY_STATUS} in ${budgetS}s` }
    }
    const { openFilesScript, unboundDatabases } = await pauseCore()
    unbound = unboundDatabases({ output: machine.capture(openFilesScript(name)), volume: CONTAINER_DB_DIR })
    if (!unbound.length) return { healthy: true }
    log.error(`${name} answers ${healthPath} but has a database open outside ${CONTAINER_DB_DIR}, the one directory a swap keeps:`)
    for (const path of unbound) log.error(`  ${path}`)
    log.info(`  the next swap would start each one empty — point its path under ${CONTAINER_DB_DIR} (DATABASE_URL, AUDIT_PATH, caravan({ db }))`)
    return { healthy: false, reason: `it has ${unbound.join(', ')} open outside ${CONTAINER_DB_DIR}` }
  }

  const before    = await find()
  const portNow   = async () => before.live || before.replaced ? (await portOf(run, container).catch(() => null))?.port ?? null : null
  const priorPort = before.live ? await portNow() : null
  // Read only where a route can move: asked to overlap, or a live port that is not `apiPort`.
  const routes    = asked === 'startFirst' || (priorPort && priorPort !== apiPort)
    ? await routeMover($, machine, { appId, serverPath, deployConf })
    : { move: null, reason: null }
  const chosen    = await chooseSwap({ asked, routes, run, live: before.live, image, appId, pivot, undoing })
  const verdict   = { swap: chosen.swap, swapReason: chosen.reason, pivot: chosen.pivot }
  if (chosen.reason) log.info(`Swapping stop-first: ${chosen.reason}`)

  // Caddy re-pointed when a stop-first or a put-back moved the live port. Warned
  // rather than thrown: the container is settled by now, and `07b-edge` writes
  // them again.
  const follow = async (port) => {
    if (!routes.move || !port || port === priorPort) return
    try { await routes.move(port); log.info(`Routes moved to :${port}`) }
    catch (e) { log.warn(`${container} answers on :${port} and moving its routes there failed — ${e.message}; fli deploy:setup rewrites them`) }
  }

  const swap   = createSwap({ run, find, health })
  const routed = () => routeDialed(machine, appId)
  let port     = apiPort
  try {
    if (chosen.swap === 'start-first') {
      log.info(`Starting ${image} as ${container}_next beside the running one, the routes moving once it answers...`)
      port = (await swap.startFirst({ name: container, argv: argvFor(`${container}_next`, '127.0.0.1::3000'), path: healthPath, route: routes.move, routed })).port
    } else {
      log.info(`Starting ${image} as ${container}, the running one set aside as ${replaced}...`)
      await swap.stopFirst({ name: container, argv: argvFor(container, `127.0.0.1:${apiPort}:3000`), port: apiPort, path: healthPath, route: follow, routed,
                             pivot: undoing ? null : chosen.pivot, copies: { volume: dbPath, image } })
    }
  } catch (err) {
    // A throw with neither came after the route moved, or before anything was touched.
    if (!('restored' in err) && !err.untouched) throw err
    log.error(err.message)
    if (err.untouched) return { container, replaced, healthy: false, restored: !err.none, untouched: true, none: Boolean(err.none), stayedDown: false, unbound, reason: err.message, ...verdict, port: priorPort }
    const restored = err.restored && previousAnswers
    if (err.none) log.info(`${container} removed — this was its first deploy here, so there was no previous release to put back`)
    else if (restored) log.warn('Restored the previous container, and it answers')
    const back = restored ? await portNow() : null
    return { container, replaced, healthy: false, restored, untouched: false, none: Boolean(err.none), stayedDown: Boolean(err.stayedDown), unbound, reason: err.message, ...verdict, port: back }
  }
  log.success('Health check passed')
  return { container, replaced, healthy: true, restored: false, untouched: false, none: false, stayedDown: false, unbound, reason: null, ...verdict, port }
}

// ─── routeMover ───────────────────────────────────────────────────────────────
// This app's Caddy routes, re-pointed at a port. `move` is null, with the
// reason, when there are none to move: an app no route fronts is reached at
// `apiPort` itself, which only one container can hold. The routes are written
// over the pages already live, since `current/` is what Caddy serves until
// `08-release-web` moves it; `07b-edge` writes them again over the new ones.
const routeMover = async ($, machine, { appId, serverPath, deployConf }) => {
  const { holdsRoute, readConfigScript, parseConfigRead, EdgeError } = await import(new URL('file://' + global.fliRoot + '/core/edge.js'))
  if (!serverPath) return { move: null, reason: 'this caller names no server path to read its pages from' }
  let edge
  try { edge = edgeNamesOf(deployConf) }
  catch (e) {
    if (!(e instanceof EdgeError)) throw e
    return { move: null, reason: `its routes cannot be written — ${e.message}` }
  }
  let present = false
  try {
    const read = parseConfigRead(machine.capture(readConfigScript()))
    present = holdsRoute(read.config, appId)
  } catch (e) {
    if (!(e instanceof EdgeError)) throw e
  }
  if (!present) return { move: null, reason: 'Caddy holds no route for this app, so nothing would follow a port Docker picks — fli deploy:setup writes them' }

  const move = async (port) => {
    const html = machine.capture(`find ${serverPath}/current/ -name '*.html' -type f -exec cat {} + 2>/dev/null || true`)
    const widgets = widgetsFor(machine, deployConf, serverPath)
    const { routes, plain, error } = await edgeRoutesFor({ root: $.paths.root, appId, serverPath, apiPort: port, edge, html, widgets })
    const written = error ? { error } : await writeEdge(machine, { appId, routes, plain, ifPresent: true })
    if (written === 'absent') throw new Error(`Caddy no longer holds a route for ${appId}`)
    if (written?.error) throw new Error(written.error)
  }
  return { move, reason: null }
}

// ─── routeDialed ──────────────────────────────────────────────────────────────
// The loopback ports this app's Caddy routes dial, `[]` when Caddy holds none.
// A swap asks it before removing a leftover `_next`: one the route dials is the
// release serving, and removing it takes the app down.
const routeDialed = async (machine, appId) => {
  const { routeDials, parseConfigRead, readConfigScript, EdgeError } = await import(new URL('file://' + global.fliRoot + '/core/edge.js'))
  try {
    const { config } = parseConfigRead(machine.capture(readConfigScript()))
    return [...new Set(routeDials(config, appId).map(d => d.port))]
  } catch (e) {
    if (!(e instanceof EdgeError)) throw e
    return []
  }
}

// ─── chooseSwap ───────────────────────────────────────────────────────────────
// The swap this release runs. Outpost's verdict and its reading (`swapFor`), so
// a contract, an unknown and a classifier that did not run each swap stop-first
// with the reason; an app that did not ask is stop-first with none, as on
// Basecamp, and the classifier is not run.
//
// `pivot` is the verdict a deploy's transition already holds (`04c-journal`),
// `{ verdict, reason }`. Asked a second time here, the swap could run on an
// answer the journal never recorded; revert and rollback open no such
// transition, so they still ask. A stop-first release asks too: the verdict
// decides whether a failed release may be put back (`FJS-D2044`). An undoing
// swap's migrations are already recorded, so it asks only to pick a start-first.
const chooseSwap = async ({ asked, routes, run, live, image, appId, pivot = null, undoing = false }) => {
  const startFirst = asked === 'startFirst' && routes.move
  const verdict    = pivot ?? (startFirst || !undoing ? await livePivot({ run, live, image, tag: appId }) : { verdict: null })
  if (asked !== 'startFirst') return { swap: 'stop-first', reason: null, pivot: verdict.verdict }
  if (!routes.move) return { swap: 'stop-first', reason: `a start-first swap moves the port, and ${routes.reason}`, pivot: verdict.verdict }
  return { ...swapFor(verdict), pivot: verdict.verdict }
}

// ─── containersOf ─────────────────────────────────────────────────────────────
// The app's containers on the box, by role. One reading for the swap and for
// `transitionPivot`, so the verdict a journal records is asked of the same
// container the swap then replaces.
const containersOf = async (run, container) => {
  const replaced = `${container}_replaced`
  const listed = await run(['docker', 'ps', '-a', '--filter', `name=${container}`, '--format', '{{.Names}}'])
  if (listed.exitCode !== 0) throw new Error(`docker ps failed (exit ${listed.exitCode}): ${listed.stderr.trim()}`)
  // The filter matches a substring, so another app's `<container>-x` is listed too.
  const all = listed.stdout.split('\n').map(l => l.trim()).filter(n => [container, replaced, `${container}_next`].includes(n))
  const named = (n) => all.includes(n) ? n : null
  return { live: named(container), replaced: named(replaced), next: named(`${container}_next`), all }
}

// ─── transitionPivot ──────────────────────────────────────────────────────────
// Outpost's classifier, on the target, for the image this deploy built against
// the live container's own schema (`FJS-D1838`) — the verdict a transition
// records. `{ verdict: null }` with nothing live. Never throws: a box the
// lookup cannot read answers null with the reason, which reads as crossing.
const transitionPivot = async ($, { host, container, image, appId }) => {
  const run = sshRunner(machineFor($, host))
  try {
    const { live } = await containersOf(run, container)
    return await livePivot({ run, live, image, tag: appId })
  } catch (err) {
    return { verdict: null, reason: `the live container could not be read — ${err.message}` }
  }
}

// ─── livePort ─────────────────────────────────────────────────────────────────
// Where the app's container answers on the box. A start-first release is on a
// port Docker picked, so a command dialing `apiPort` after one reaches nothing;
// `apiPort` stands only when the daemon names none.
const livePort = async (machine, container, apiPort) =>
  (await portOf(sshRunner(machine), container).catch(() => null))?.port ?? apiPort

// ─── showContainerTail ────────────────────────────────────────────────────────
// Print the last lines a container wrote, when a health check has just failed.
//
// A revert whose health check fails is a target with no working release on
// it, which is the worst moment to be told only that a URL did not answer.
//
// Never throws. This runs on a path that is already failing, and a deploy that
// fell over because the log tail could not be read would be a worse bug than
// the one it was trying to explain.
const showContainerTail = (machine, container, log, lines = 40) => {
  let out = ''
  try {
    out = machine.capture(`docker logs --tail ${lines} ${container} 2>&1 || true`)
  } catch {
    return
  }
  const body = String(out ?? '').trimEnd()
  if (!body) {
    log.info(`  ${container} wrote nothing — it may have failed before the app started`)
    return
  }
  log.info('')
  log.info(`  last ${lines} lines from ${container} — the app's own words:`)
  for (const line of body.split('\n')) log.info(`  │ ${line}`)
  log.info('')
}

// ─── edgeRoutesFor / writeEdge ────────────────────────────────────────────────
// Two callers: `_steps-setup/05-caddy` writes the routes first, and
// `_steps-docker/07b-edge` rewrites them on every deploy, because the API's
// paths come off the app's surface snapshot and a service added since setup is
// a path the edge would hand the SPA.
//
// `{ routes, plain, paths }`, or `{ error }` for an EdgeError. `plain` is the
// :80 refusals for the API's paths. `widgets` is `widgetsFor`'s answer, or null for an
// app with no widget origin; a route written without it would drop the widget
// route, since `applyEdge` replaces every route the app owns. `paths` null means no
// snapshot, and the routes fall back to `/api/`. `html` is every page the route
// will serve, prerendered ones included, read off the target: its inline scripts
// and `style=` values are hashed into the CSP, and a page whose hash is missing
// has its theme and service worker, or that style, refused.
const edgeRoutesFor = async ({ root, appId, serverPath, apiPort, edge, html = '', widgets = null }) => {
  const { edgeRoutes, plainRoutes, apiPaths, inlineScriptHashes, inlineStyleHashes, EdgeError } = await import(new URL('file://' + global.fliRoot + '/core/edge.js'))
  const { readAppSnapshot } = await import(new URL('file://' + global.fliRoot + '/core/app-entry.js'))
  const paths   = apiPaths(readAppSnapshot(root))
  const scripts = inlineScriptHashes(html)
  const styles  = inlineStyleHashes(html)
  try {
    return {
      routes: edgeRoutes({ appId, serverPath, apiPort, web: edge.web, api: edge.api, widgets: edge.widgets.domain && widgets ? { ...edge.widgets, ...widgets } : null, paths, scripts, styles }),
      plain:  plainRoutes({ appId, web: edge.web, api: edge.api, paths }),
      paths,
    }
  }
  catch (e) { if (e instanceof EdgeError) return { error: e.message }; throw e }
}

// The widget origin's `{ path, files }` for `edgeRoutesFor`: where its releases
// live on the box, and the files of the release being served (or about to be, with
// `releaseDir`), whose names `cacheFor` is asked about. Null with no `deploy.widgets`.
const widgetsFor = (machine, deployConf, serverPath, releaseDir = null) => {
  if (!widgetsOn(deployConf)) return null
  const path = widgetsPathOf(deployConf, serverPath)
  const dir  = releaseDir ?? `${path}/current`
  return { path, files: parseReleaseFiles(machine.capture(releaseFilesScript(dir), { dry: false })) }
}

// `bun install` on the box against the GENERATED manifest, as the image does
// (02-ship extracted a fresh tree with no node_modules). Once per deploy: the
// web and widgets builds both need it, and the second finds it done.
const installOnBox = (machine, $, src, log) => {
  if ($.config.depsInstalled) return
  log.info('Installing dependencies on server...')
  machine.run(`rm -f bun.lock bun.lockb &&
  cp ${GENERATED_DIR}/app-manifest.json package.json &&
  (cp ${GENERATED_DIR}/bun.lock* ./ 2>/dev/null || true) &&
  if [ -f bun.lock ] || [ -f bun.lockb ]; then bun install --frozen-lockfile; else bun install; fi`, { cwd: src })
  $.config.depsInstalled = true
}

// The assets each of the previous `keep - 1` releases BUILT that this one lacks,
// copied in, then the releases past `keep` pruned. Content-hash names mean no
// collisions: new files always win, old-but-still-referenced ones survive. A page
// (or a widget on a stranger's site, whose entry is cached for minutes) keeps
// requesting the chunks it loaded before the swap.
//
// What a release built is listed in `.built-assets`, written before the merge.
// Copying a predecessor's whole assets/ would carry what IT merged, so release N
// would hold release 1's files and pruning release 1 would free none of them. A
// predecessor with no list (built before the list existed) is copied whole once.
//
// `$prev` and the quotes are the target's -- `machine.run` pipes the script to its
// shell. xargs -d and cp --parents are GNU's.
const mergeAndPrune = (machine, { releasesRoot, releaseDir, assetDir = 'assets', keep }) => {
  machine.run(`[ -d "${releaseDir}/${assetDir}" ] && (cd "${releaseDir}/${assetDir}" && find . -type f) > "${releaseDir}/.built-assets" || : > "${releaseDir}/.built-assets"
for prev in $(ls -1dt ${releasesRoot}/* 2>/dev/null | grep -vxF "${releaseDir}" | head -n ${keep - 1}); do
  [ -d "$prev/${assetDir}" ] || continue
  if [ -f "$prev/.built-assets" ]; then
    (cd "$prev/${assetDir}" && xargs -r -d '\\n' -a "$prev/.built-assets" cp -n --parents -t "${releaseDir}/${assetDir}/") 2>/dev/null || true
  else
    cp -rn "$prev/${assetDir}/." "${releaseDir}/${assetDir}/" 2>/dev/null || true
  fi
done`)
  machine.run(`ls -1dt ${releasesRoot}/* 2>/dev/null | tail -n +${keep + 1} | xargs rm -rf --`)
}

// Read, merge, write back with If-Match. Outpost writes to the same Caddy, so a
// write between the read and this one is a 412 and a second read, never a
// route of its lost. `ifPresent` leaves a machine whose routes setup never wrote
// alone, a Caddy that does not answer included — setup also writes the pause
// page the guard serves.
//
// Answers 'written' | 'unchanged' | 'absent', or `{ error }`.
const writeEdge = async (machine, { appId, routes, plain = [], ifPresent = false }) => {
  const { holdsRoute, applyEdge, readConfigScript, parseConfigRead, writeConfigScript, parseConfigWrite, EdgeError } =
    await import(new URL('file://' + global.fliRoot + '/core/edge.js'))
  for (let attempt = 1; attempt <= 3; attempt++) {
    let read, next
    try {
      read = parseConfigRead(machine.capture(readConfigScript()))
      if (ifPresent && !holdsRoute(read.config, appId)) return 'absent'
      next = applyEdge(read.config, { appId, routes, plain })
    } catch (e) {
      if (!(e instanceof EdgeError)) throw e
      return ifPresent ? 'absent' : { error: e.message }
    }
    if (JSON.stringify(next) === JSON.stringify(read.config)) return 'unchanged'

    const result = parseConfigWrite(machine.capture(writeConfigScript(next, read.etag)))
    if (result.ok) return 'written'
    if (!result.stale) return { error: result.error }
  }
  return { error: 'Caddy\'s config kept changing under the write — three reads, three 412s.' }
}

// ─── connectJournal ───────────────────────────────────────────────────────────
// Copy the runner to the target and hand back a client pointed at its journal.
// Two callers — the deploy that writes one and `deploy:journal` that reads it —
// because a reader that resolved the path or shipped the runner a second way is
// a reader that can be pointed at a different file than the writer.
//
// `bun` is what the far side needs and `deploy:setup` installs it. `bun:sqlite`
// is built in, so there is nothing to resolve on a checkout that has no
// node_modules — which a deploy target does not, since the build is in Docker.
const connectJournal = async ($, { host, serverPath, deployConf }) => {
  const { journalClient, machineIdentity, MACHINE_IDENTITY } = await import(new URL('file://' + global.fliRoot + '/core/journal.js'))
  const { readFileSync }  = await import('fs')

  const runnerLocal  = new URL('file://' + global.fliRoot + '/core/journal-runner.mjs').pathname
  const runnerRemote = `${serverPath}/.fli/journal-runner.mjs`
  const dbRemote     = deployConf?.journal?.path ?? `${serverPath}/.fli/deploy.db`

  const machine = machineFor($, host, serverPath)
  machine.run(`mkdir -p ${serverPath}/.fli`)
  machine.send(runnerLocal, runnerRemote)

  // The journal is claimed by the machine, not by `host`: an ssh alias and the
  // box's reserved IP are two destinations, and one of them read as a copied disk.
  // A target that prints neither is refused by `open()`, inside each caller's catch.
  const identity = machineIdentity(machine.capture(MACHINE_IDENTITY))

  // The runner reads one JSON object on stdin, so it cannot go through
  // `machine.run` — that channel is already carrying the script. `machine.pipe`
  // is the verb for it, which is what keeps the local backend working here.
  const ddl = readFileSync(new URL('file://' + global.fliRoot + '/db/ddl.snapshot.sql').pathname, 'utf8')

  return journalClient({
    db: dbRemote, ddl, machine: identity,
    exec: (stdin) => machine.pipe(`bun ${runnerRemote}`, stdin),
  })
}

// ─── noteForJournal ───────────────────────────────────────────────────────────
// One line a step leaves for the journal, keyed by the step's own name.
//
// Keyed rather than a single slot, because since `04c-journal` the build runs
// BEFORE the journal opens: there is no `afterStep` to read an unkeyed value and
// the note is simply lost — which is exactly what a revert reads to find a
// startable image. The bag is drained by whichever reader gets there: the
// journal's open, for the steps that already ran, and `afterStep` for the rest.
const noteForJournal = ($, step, value) => {
  $.config.journalNotes ??= {}
  $.config.journalNotes[step] = typeof value === 'string' ? value : JSON.stringify(value)
}

const takeNote = ($, step) => {
  const bag = $.config.journalNotes
  if (!bag || !(step in bag)) return null
  const v = bag[step]
  delete bag[step]
  return v
}

// ─── restoreStepNote ──────────────────────────────────────────────────────────
// Put a replayed step's recorded output back onto the run.
//
// A resume skips steps that already succeeded, so their side effects on
// `$.config` never happen — and one of those side effects is load-bearing:
// `04-build-api` records which bytes it built and `06-swap` starts them. A
// resumed deploy therefore ran `docker run … undefined`.
//
// The note is JSON (`04-build-api`, `_steps-revert/03-swap`). A row an older fli
// wrote is prose and restores nothing rather than being scraped — running the
// wrong bytes is worse than refusing, and `06-swap` falls back to the tag, which
// it already says out loud.
const restoreStepNote = ($, output) => {
  if (!output) return
  let note
  try { note = JSON.parse(output) } catch { return }
  if (!note || typeof note !== 'object') return
  if (note.image) {
    $.config.imageAddress  = note.image
    $.config.imageIdentity = note.scope ? { scope: note.scope } : null
  }
}

// ─── openDeployJournal ────────────────────────────────────────────────────────
// Phase 1e. Turns the plan 1d prints into rows on the TARGET, and hands the step
// runner a recorder so the existing `_steps-docker` list becomes journal rows
// with no step file learning to write one.
//
// Everything it needs on the far side is `bun`, which `deploy:setup` installs.
// `core/journal-runner.mjs` is copied over and given JSON on stdin; every rule
// about what a deploy may do lives in `core/journal.js` on THIS machine, where
// the tests are.
//
// It refuses rather than reconciles. A journal belonging to another app or
// another host, and a precondition that moved between planning and running, both
// stop the deploy by name — the two answers were produced by two intents and
// picking one is a guess about which person was right.
const openDeployJournal = async ($, flag, opts) => {
  const core = (name) => import(new URL('file://' + global.fliRoot + '/core/' + name))
  const { JournalError, preconditionVerdict, formatDrift, resumeDecision } = await core('journal.js')
  const { planTransition } = await core('deploy-plan.js')
  const { occurrenceKey } = await import('@frontierjs/toolbelt/history')

  const { host, serverPath, log } = opts
  const plan = await deployPlan($, flag, opts)
  if (plan.error) return { error: plan.error }

  const j = await connectJournal($, opts)

  try {
    await j.open({ app: plan.release.app, host })

    // What is actually serving, which is what the plan could only guess at.
    const state  = await j.state({ app: plan.release.app, environment: plan.release.environment })

    // ── `--resume` adopts what is open rather than recomputing it ────────────
    // The Release id carries the image digest, and a local image id is not a
    // content address: an unchanged tree rebuilt without a full cache hit mints a
    // different Release, so the attempt lookup — which keys on `releaseId` —
    // missed the row it was standing on and opened a second transition every
    // time. All the resume machinery below (skip a succeeded step, replay the
    // image it recorded) was therefore unreachable in the one case it exists for
    // (`FJS-595`). Only under the flag: an ordinary deploy of genuinely different
    // bytes must still open its own transition.
    const held = flag.resume
      ? await j.live({ kind: 'deploy', app: plan.release.app, environment: plan.release.environment })
      : null

    // The Release is adopted WITH the transition. Resuming the old transition
    // against the bytes this run just built is the two halves disagreeing, and
    // `06-swap` would start an image the journal never named.
    const release = held?.release ?? plan.release
    const intent = {
      kind: 'deploy', app: release.app, environment: release.environment,
      fromReleaseId: held?.transition.fromReleaseId ?? state.serving,
      releaseId: release.id,
    }
    const { attempt, resume } = await j.attempt(intent)

    // ── the pivot, asked once, on the target ────────────────────────────────
    // An adopted transition keeps the verdict it recorded: its swap has not run
    // yet, and asking again could swap it on an answer the journal never held.
    // A deploy with no API side moves no database, so it crosses nothing.
    const pivot = held
      ? { verdict: held.transition.pivot ?? null, reason: held.transition.pivotReason ?? null }
      : opts.doApi && opts.classify
        ? await opts.classify()
        : { verdict: null, reason: 'this deploy has no API side, so no migration runs' }

    // Rebuilt against the real serving state and attempt number — the two terms
    // `--plan` states as provisional.
    const real = planTransition({
      release, steps: plan.steps.map((s, i) => ({ ...s, ordinal: i + 1 })),
      fromReleaseId: intent.fromReleaseId, attempt,
      actor: release.createdBy,
      pivot: pivot.verdict, pivotReason: pivot.reason,
      ...(opts.doApi ? {} : { isCrossingPivot: false }),
    })

    const verdict = preconditionVerdict(
      { serving: state.serving },
      { serving: state.serving })
    if (!verdict.ok) return { error: formatDrift(verdict.drift) }

    const begun = await j.begin({
      release,
      configuration: {
        app: release.app, environment: release.environment,
        hash: release.configurationHash,
        values: plan.configuration.values, secretRefs: plan.configuration.secretRefs,
        createdBy: release.createdBy,
      },
      transition: real.transition,
      steps: real.steps,
    })

    const byName = new Map(begun.steps.map(r => [r.name, r]))
    const idFor  = (name) => occurrenceKey('deploy', real.transition.id, name)
    // What the row holds wins over what this run asked, for the same reason an
    // adopted transition's verdict does.
    const recorded = begun.recorded
      ? { verdict: begun.recorded.pivot ?? null, reason: begun.recorded.pivotReason ?? null, isCrossingPivot: !!begun.recorded.isCrossingPivot }
      : { ...pivot, isCrossingPivot: real.transition.isCrossingPivot }

    // The steps that already ran are marked done here, because the journal opens
    // AFTER the build now (`04c-journal`) and nothing else will ever claim them.
    // Left alone they sit `pending` forever, which reads as a pipeline that
    // stopped rather than one that had not started recording yet — the same
    // thing `_steps-revert/02-decide` does for the two steps ahead of it.
    //
    // Their PLANNED status is used rather than `succeeded`, so a step its own
    // predicate skipped is not recorded as having run.
    const self = real.steps.find(st => /journal/.test(st.name))?.ordinal ?? 0
    for (const st of real.steps) {
      if (st.ordinal >= self) continue
      // An adopted transition already recorded these steps, and its record wins
      // over what this run just did: `04-build-api` ran again before the journal
      // opened, and a rebuild that is not a full cache hit is another image.
      // Left on the run, `06-swap` started the rebuild while the transition named
      // the first build — so a revert-of-revert restored bytes that had never
      // served (`FJS-937`).
      if (byName.get(st.name)?.status !== 'pending') {
        const d = resumeDecision(byName.get(st.name))
        if (d.action === 'skip') { takeNote($, st.name); restoreStepNote($, d.output) }
        continue
      }
      // Their notes too — `04-build-api` records which bytes it built, and that
      // is what a revert reads to find a startable image.
      await j.finish({
        id:     idFor(st.name),
        status: st.status === 'skipped' ? 'skipped' : 'succeeded',
        output: takeNote($, st.name),
      })
    }

    return {
      journal: j,
      transition: real.transition,
      release,
      // A transition adopted by `--resume` IS a resume, whatever the insert did:
      // `begun.resumed` reads the OR IGNORE changes count, which is 0 for a row
      // that was already there and also 0 for nothing at all.
      resumed: begun.resumed || !!held,
      adopted: !!held && held.release.id !== plan.release.id,
      attempt,
      // `{ verdict, reason, isCrossingPivot }` — `06-swap` swaps on this rather
      // than asking the classifier a second time.
      pivot: recorded,
      serving: state.serving,
      // The recorder the step runner calls. It knows step NAMES, because that is
      // what the runner has — the ordinal it is handed is the file's position and
      // the id is derived from the name, which is stable when a step is inserted.
      recorder: {
        async beforeStep(name) {
          const d = resumeDecision(byName.get(name))
          if (d.action === 'skip') {
            // A replayed step's own contribution to `$.config` never
            // happens, so what it RECORDED has to be put back. The one such
            // contribution is the image `04-build-api` built, which `06-swap`
            // starts — without this a resumed deploy ran `docker run … undefined`
            // and died, which is the resume failing in the one case it is for.
            restoreStepNote($, d.output)
            return { run: false, note: d.note }
          }
          await j.claim({ id: idFor(name) })
          return { run: true, note: d.note }
        },
        async afterStep(name, _ordinal, { status, durationMs, output } = {}) {
          // A step may leave one line for the journal, keyed by its own name.
          // Read here rather than passed through the runner, which knows nothing
          // about deploys.
          await j.finish({ id: idFor(name), status, durationMs, output: output ?? takeNote($, name) })
        },
        // Called by 09-cleanup on both paths. A deploy that aborted must leave a
        // `failed` transition and not a `running` one, or the next run reads it
        // as a crash and tries to resume something nobody started.
        async settle(status) {
          await j.settle({ id: real.transition.id, status })
        },
      },
    }
  } catch (err) {
    if (err instanceof JournalError) return { error: `deploy journal: ${err.message}` }
    throw err
  }
}

// ─── openPauseJournal ─────────────────────────────────────────────────────────
// Phase 3b. A pause is a transition, so it is recorded the way every other one
// is — and it is much smaller than a deploy's, because it mints nothing.
//
// A pause names the Release ALREADY SERVING. There are no bytes to build, no
// configuration to record and no pivot to classify: what moves is whether the bound
// Release is answering, which is the kind on the row and never a column. So
// `begin` is handed a null release and `isCrossingPivot` is stated false rather
// than derived, or a pause — which asks no classifier — would have its missing
// verdict read as a crossing that nothing crossed.
//
// It refuses on an empty journal rather than opening one. A pause with no
// history behind it cannot name a Release, and a transition with no Release is
// not a thing this schema can hold — which is the honest answer: an app that has
// never deployed through the journal has nothing to pause.
const openPauseJournal = async ($, flag, opts) => {
  const core = (name) => import(new URL('file://' + global.fliRoot + '/core/' + name))
  const { readdirSync, readFileSync } = await import('fs')
  const { JournalError, resumeDecision } = await core('journal.js')
  const { stepFilesIn, stepNameOf, planSteps, planTransition } = await core('deploy-plan.js')
  const { extractFrontmatter } = await core('compiler.js')
  const { occurrenceKey } = await import('@frontierjs/toolbelt/history')

  const { kind, host, serverPath, deployConf, target, stepsDir, log,
          edgeHasGuard, filePresent } = opts
  const { pauseRefusals } = await core('pause.js')
  const app = appIdOf(deployConf)

  const j = await connectJournal($, opts)

  try {
    const opened = await j.open({ app, host })
    if (opened.migrated)
      log.info(`  journal migrated ${opened.migrated.from} → ${opened.migrated.to}`)

    const state = await j.state({ app, environment: target })

    // Graded BEFORE a transition is opened. A refused pause that had already
    // written a row would settle `failed`, and a journal reading *four failed
    // pauses* for four people who each typed it twice is a history of the
    // command rather than of the app.
    const held = state.serving ? await j.live({ kind: 'deploy', app, environment: target }) : null
    const refused = pauseRefusals({
      want: kind, edgeHasGuard, journalOpen: !!state.serving,
      inFlight: held ? `${held.transition.id} is still open — fli deploy --resume finishes it` : null,
      journalPaused: state.paused, filePresent,
    })
    if (refused.length) return { refused, state }

    const release = await j.release(state.serving)
    if (!release)
      return { error: `the journal names ${state.serving} as serving and holds no Release row for it` }

    // The steps, off disk, with the runner's own filter and sort — the same rule
    // `deployPlan` follows, so a pause cannot describe a pipeline that has moved.
    const dir   = new URL('file://' + global.fliRoot + '/commands/deploy/' + stepsDir).pathname
    const metas = stepFilesIn(readdirSync(dir)).map(f => {
      const fm = extractFrontmatter(readFileSync(`${dir}/${f}`, 'utf8')) ?? {}
      return { name: stepNameOf(f), title: fm.title, skip: fm.skip, runOnAbort: fm.runOnAbort }
    })
    const steps = planSteps(metas, { flag, $: $.config })

    const intent = {
      kind, app, environment: target,
      fromReleaseId: state.serving, releaseId: state.serving,
    }
    const { attempt } = await j.attempt(intent)

    const real = planTransition({
      kind, release, steps,
      fromReleaseId: intent.fromReleaseId,
      attempt,
      isCrossingPivot:  false,
      actor:         $.git.user?.() ?? null,
    })

    const begun = await j.begin({ release: null, configuration: null, transition: real.transition, steps: real.steps })
    const byName = new Map(begun.steps.map(r => [r.name, r]))
    const idFor  = (name) => occurrenceKey(kind, real.transition.id, name)

    return {
      journal: j,
      transition: real.transition,
      state,
      attempt,
      recorder: {
        async beforeStep(name) {
          const d = resumeDecision(byName.get(name))
          if (d.action === 'skip') return { run: false, note: d.note }
          await j.claim({ id: idFor(name) })
          return { run: true, note: d.note }
        },
        async afterStep(name, _ordinal, { status, durationMs, output } = {}) {
          await j.finish({ id: idFor(name), status, durationMs, output: output ?? null })
        },
        async settle(status) {
          await j.settle({ id: real.transition.id, status })
        },
      },
    }
  } catch (err) {
    if (err instanceof JournalError) return { error: `deploy journal: ${err.message}` }
    throw err
  }
}
</script>

## Overview

The `deploy:` commands deploy FrontierJS apps to a Linux server using SSH,
Docker, and Caddy. Configuration lives in `frontier.config.js` — no external
platform required.

The server is named by `deploy.server`, or per run by `--server`, which takes an
alias from `~/.ssh/config` or `user@host` and replaces every configured server
and user. With no `user`, ssh is handed the bare name, so the alias's own User,
Port and IdentityFile apply. `--domain` is the same for `deploy.web.domain`: one
run's hostname, the config left as it is.

Caddy is the edge, run as the `caddy-api` unit and configured through its admin
API — the same front door a fleet machine has (`FJS-D564`), so the box that
Basecamp is installed on can also be enrolled. Routes carry `@id`s starting
`fli-`, and a hostname another route already names is refused.

```
fli make:deploy         ← scaffold Dockerfile, deploy config, and health endpoint

fli deploy:local        ← build + run + health check locally (no server needed)

fli deploy              ← deploy to dev (or auto-detected from branch)
fli deploy --production ← deploy to production
fli deploy --stage      ← deploy to staging
fli deploy --api        ← API only  (see § Splitting, below)
fli deploy --web        ← web only

fli deploy:pause        ← take the app down on purpose (the edge refuses; the app keeps running)
fli deploy:unpause      ← serve again
fli deploy:status       ← check what's running on the server
fli deploy:logs         ← stream or show API container logs
fli deploy:run <cmd>    ← run a one-off command inside the running container
fli deploy:rollback     ← roll back to the previous release
fli deploy:setup        ← first-time server setup walkthrough
fli deploy:retire       ← take the app off its server — routes, Outpost, container, images, files
fli deploy:move --to=basecamp|ssh  ← move the install to the other door, its database and ENCRYPTION_KEY with it
```

An app Basecamp runs is released with `fli basecamp:deploy --app <id>` instead.

## Getting started

If this is a new project, run `fli make:deploy` first. It scaffolds the
Dockerfile, `.dockerignore`, and `deploy` block in `frontier.config.js`, and
walks you through what still needs to be done:

```
fli make:deploy
fli make:deploy --server myapp.com --domain myapp.com
```

Then test the container locally before touching a server:

```
fli deploy:local
```

Once that passes, set up the server and deploy:

```
fli deploy:setup
fli deploy
```

## Prerequisites

**On your machine:**
- SSH access to the server (`ssh <server>` must work without a password prompt)
- Docker (for `fli deploy:local`)
- A `frontier.config.js` with a `deploy` block in your project root

**On the server:**
- Ubuntu 20.04+ (or any Debian-based Linux)
- Docker, Caddy (the `caddy-api` unit), git, Bun — nothing else on 80/443

Run `fli deploy:setup` to check and install what's missing.

### Build once, promote a digest

`deploy.builder` names the machine the image is BUILT on. Absent, it is the api
target — dev, stage and production each build their own bytes, and no two of them
can be shown to be one artefact:

```
deploy: {
  server: 'prod.your-app.com',
  builder: { server: 'build.your-app.com', path: '/apps/shop' },
}
```

Declared, the image is built there once and shipped with
`docker save | gzip | docker load`, which preserves the image ID — so the digest the
Release names is the digest that starts. No registry; `IDEAS/deploy-plane.md`
keeps three distribution strategies open and this is the one that needs no
infrastructure.

**The digest is a term of the Release id**, so an unchanged redeploy is the same
Release and a changed one is a different Release. That is what `fli deploy:revert`
reads to tell two deploys apart.

### The machine can be this one

Every command a deploy runs goes through `core/machine.js`, which pipes the
script to `sh -s` — with an `ssh <host>` in front of it, or without. So a
`server` of `localhost` (or `local`, `127.0.0.1`, `::1`) runs the same pipeline
against this machine: same scripts, same Docker daemon, same journal. It is not
a dry run and it is not a simulation; the only thing it does not exercise is ssh.

That is what CI uses to run `fli deploy` at all. `transport: 'ssh'` in the deploy
block overrides the inference, for testing sshd on your own box.

## frontier.config.js

The `deploy` block is the single source of truth for all deploy commands:

<!-- Illustrative config, not command code — a ```js fence is compiled INTO the
     command body, and an `export default` there is a syntax error. Every other
     fence in this file is a plain one for the same reason. -->

```
export default {
  deploy: {
    server: 'myapp.com',
    user:   'deploy',          // absent: the bare server, so ~/.ssh/config's User applies
    path:   '/apps/myapp',
    app_id: 'myapp',           // required: names the container and the Release

    api: {
      port:       3000,        // default: 3000
      health:     '/health',    // must match the app: health() serves
                                // `{apiPrefix}/health`, and Junction's default
                                // apiPrefix is '' — so this is '/health' unless
                                // the app sets one. make:deploy reads it for you.
      dockerfile: 'deploy/Dockerfile',   // the path make:deploy writes
      env:        '/apps/myapp/.env.production',

      // Validate server env against the app's defineEnv spec (.env.example
      // without one) before deploying; aborts listing the missing keys
      envCheck:   true,        // default: false
    },

    web: {
      domain:        'myapp.com',
      keep_releases: 3,        // default: 3
      // No ssl key: Caddy fetches the certificate for every domain it routes.
    },

    db: {
      path:         '/apps/myapp/db',   // default: {path}/db
      file:         'production.db',    // default: production.db
      keep_backups: 5,                  // default: 5
    },

    // What the container does with its own stdout. Omit it and the log is
    // capped at 10m x 5 — Docker's own default caps nothing at all. Set
    // `logs: false` where the daemon is already pointed at a shipper, or name
    // a driver to hand over the whole decision.
    logs: {
      max_size:  '10m',               // default: 10m
      max_files: 5,                   // default: 5
      // driver:  'journald',         // instead of the two above
      // options: { 'loki-url': '…' },// a named driver's own options
    },

    // Seconds a stopping container gets before docker kills it, also handed to
    // Junction as FRONTIER_STOP_GRACE so its drain fits inside. Whole, at least 2.
    stopGrace: 50,                    // default: 50

    // Seconds the new release has to answer api.health before the previous one
    // is put back. Migrations run on boot inside it, so an app whose expand runs
    // longer states its own. Stop-first is down for as long as it waits;
    // start-first keeps the old release serving. Whole, 5 to 600.
    healthTimeout: 30,                // default: 30

    // 'startFirst' runs the new release beside the old one and moves the routes
    // once it answers, for a release whose schema change the old one survives
    // (an expand). A contract, an unknown verdict or an app no Caddy route
    // fronts still swaps stop-first, and the deploy prints why.
    swap: 'stopFirst',                // default: stopFirst

    // Per-target overrides — server/user/path only
    production: { server: 'prod.myapp.com' },
    stage:      { server: 'stg.myapp.com'  },
  },
}
```

### The API on a domain of its own

`widgets: { domain, keep_releases }` (or `false`) adds a third origin for `widgets/`: static
files on a host of their own, built by `sierra widgets --out-dir`, released under
`<path>/widgets/releases` with their own `current`, and routed with no CSP and no SPA
fallback -- the CORS and cache headers are Sierra's `widget-headers.js`. The web build
bakes it as `FRONTIER_PUBLIC_WIDGETS_URL`, the widgets build bakes the API origin. It
rides with `--web` (and a full deploy and rollback); `deploy:revert` is API-only.

`api.domain` gives the API its own origin — `api.myapp.com` beside `web.domain`. Unset, the
web domain proxies the API's paths and `/ws` and the page and the API share an origin. The
paths are read off `app.snapshot.md`; with no `apiPrefix`, a request asking for HTML is
served the page and anything else the API. Every deploy rewrites the routes when they moved.

```
    web: { domain: 'app.myapp.com' },
    api: { domain: 'api.myapp.com', port: 3000 },
```

`fli deploy:setup` writes two Caddy routes, each with the pause guard, and `fli deploy`
builds the web surface with `FRONTIER_PUBLIC_API_URL=https://api.myapp.com` — refusing when the bundle
does not contain it, which is what a `sierra.config.js` that never reads the variable
produces. Sign-in with a Bearer token works across the two names with the scaffold's CORS
default. A cookie session across them needs the web origin in the API's cors and csrf lists, which the
deploy hands the container as `FRONTIER_CORS_ORIGINS`: `https://<web.domain>` under two origins, plus
`tauri://localhost` and `http://tauri.localhost` when the app has a `desktop/` surface, and
`chrome-extension://*` and `moz-extension://*` (every origin of each scheme, `FJS-D2310`) when it
has an `extension/` one. The API
merges it into whatever `junction.config.js` declares; `cors.credentials` stays the app's to set.

### Splitting the API and the web onto different machines

`api` and `web` may each carry their own `server` / `user` / `path`. A side that
says nothing inherits the shared value, so the config above keeps behaving
exactly as it did — the split is opt-in per side.

```
export default {
  deploy: {
    server: 'myapp.com',            // still the default for anything unstated
    path:   '/apps/myapp',

    api: {
      server: 'api.myapp.com',      // ← the API lives on its own box
      path:   '/apps/myapp-api',
      port:   3000,
      health: '/health',
    },

    web: {
      domain: 'myapp.com',          // web stays on the shared server above
    },

    production: {
      api: { server: 'api-prod.myapp.com' },   // per target AND per side
    },
  },
}
```

Resolution, most specific first:

```
deploy[target][side]  →  deploy[side]  →  deploy[target]  →  deploy
```

Splitting is the ordinary shape once the API has its own origin, and nothing in
the transport assumes co-location: the browser client takes an absolute `url`,
and `/ws` is registered beneath the router so it never carries `apiPrefix`. What
a split *does* need is CORS — Junction's default is `origins: []`, deliberately —
and the WebSocket upgrade is an HTTP request, so it needs the same allowance.

Deploy one side at a time:

```
fli deploy              → both halves
fli deploy --api        → API only
fli deploy --web        → web only
fli deploy --api --production
```

The same `--web` / `--api` filters `deploy:rollback` has always had.

**Each machine gets its own lock, keyed by host AND path**, so two apps sharing a
server are two locks and one app split across two servers is two. A run that
cannot take the second lock releases the first rather than stranding it. Both
hosts are SSH-checked before anything moves, and **a split whose hosts are on
different commits is refused** — shipping two versions under one release name is
the failure this is most likely to cause.

## How a deploy works

```
01-preflight   → SSH check, deploy lock, Litestream detection
01b-env-check  → validate server env against the defineEnv spec, else .env.example (if envCheck: true)
02-ship        → stageRelease: git archive of HEAD at the app's directory, vendored deps when the Dockerfile installs from them → <path>/src
03-build-web   → bun build on server, create versioned release
03b-build-widgets → `sierra widgets --out-dir` on server, its own releases/ (deploy.widgets)
04-build-api   → docker build on server (no registry needed)
05-backup      → hot backup of the database before any changes
06-swap        → stop old container, start new (migrations run in entrypoint), poll deploy.api.health — puts the previous container back on failure; deploy.swap startFirst on an expand starts it beside the old one and moves the routes
07b-edge      → rewrite this app's Caddy routes for the API's current paths, then probe /.well-known/oauth-authorization-server on the public origin (App with an OAuth server only) and warn, never abort, when it does not answer JSON naming that origin
08-release-web → atomic symlink swap; Caddy reads the root per request
08a-release-widgets → the same swap for the widget origin's own current
08b-outpost    → enroll the API's box in the app's fleet (if outpost: true; --no-outpost skips)
08c-site       → production only: build site/ against a copy of the db and publish it, once its Worker has a deployment
09-cleanup     → prune images, release deploy lock
```

Migrations run inside the new container's entrypoint before it starts serving
traffic. If migrations fail, the container exits non-zero, the health check
fails, and the previous container is automatically restored.

## Deploy targets

```
fli deploy                    → dev (default)
fli deploy --stage            → stage (or if branch is 'stage'/'staging')
fli deploy --production       → production
```

Without a `deploy` block in `frontier.config.js`, `fli deploy` refuses.

## Logs and one-off commands

```
fli deploy:logs                     → last 50 lines from the API container
fli deploy:logs --follow            → stream live (Ctrl+C to stop)
fli deploy:logs --tail 200 --production

fli deploy:run "bun run db:seed"           → run a command in the container
fli deploy:run --production "bun repl"     → interactive (tty forwarded)
```

## Testing locally

Before deploying to a server, validate the Docker image locally:

```
fli deploy:local           → build, run, health check on :3001
fli deploy:local --clean   → stop any existing test container first
```

`deploy:local` uses the same Dockerfile and runs the same entrypoint
(migrations → server start) as a real deploy. If the health check passes
locally, `fli deploy` will pass on the server.

## Rollback

```
fli deploy:rollback            → roll back both web and API
fli deploy:rollback --web      → web only (previous release symlink)
fli deploy:rollback --api      → API only (restore _replaced container)
fli deploy:rollback --production
```

Web rollback points the `current` symlink at the second-most-recent release.
API rollback restores the `_replaced` container if present, otherwise prompts
to select from available image tags.

## Litestream

If Litestream is running on the server, `fli deploy` detects it and notes it in
the preflight step. Do not stop Litestream during a deploy — it runs throughout
and checkpoints the WAL naturally when the old container stops. The deploy
pipeline is designed around this: old container stops cleanly, Litestream
checkpoints, new container starts and runs migrations, Litestream continues.

```
fli deploy:status   → shows Litestream pid and replica URL
```
