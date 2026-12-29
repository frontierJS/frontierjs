// db/seed.js — example data for local work.
//
//   bun run db:seed            seed once; a second run is a no-op
//   bun run db:seed --force    re-seed from scratch (deletes the database file)
//
// This is development data, not a fixture the tests depend on: the test suite
// builds its own throwaway databases (db/test/schema.test.ts). What it is for
// is having something on screen — a fleet with servers in several states,
// deployments that half-succeeded, jobs that failed — because an empty list
// looks identical to a broken query.
//
// Three things this file is careful about:
//
//   1. **Passwords go through @frontierjs/auth**, never straight into the
//      table. A password lives in a `Credential` row as a bcrypt hash; a user
//      seeded without one cannot log in, which makes the whole exercise
//      pointless. auth.createUser() is the only thing that knows the shape.
//   2. **Everything runs as system.** Seeding is not a request: there is no
//      caller to scope to, and `Secret.data` is @encrypted, which is a
//      system-context write.
//   3. **The RNG is seeded**, so two runs on two machines produce the same
//      fleet. Deterministic data is what makes "the list changed" a signal.
//
// Every value below is a real column from db/schema.lite. Nothing is invented:
// if a field is not in the schema it is not here, and a wrong enum value fails
// the CHECK constraint at insert rather than sliding through.

import { rmSync } from 'node:fs'
import { Factory, Seeder, runSeeder } from '@frontierjs/litestone'
import { apply } from '@frontierjs/litestone/migrations'
import { createLitestoneAuth } from '@frontierjs/auth'
import { slug as slugify } from '@frontierjs/toolbelt/inflect'

import { createBasecampDb } from '../api/src/core/db.ts'
import { openSqlite }       from '../api/src/core/sqlite.ts'
import { readBundled, syncCatalog } from '../api/src/domain/blueprint/bundled-catalog.ts'
import { env } from '../api/src/core/env.ts'
import { grantsFor } from '../api/src/core/capabilities.ts'
import { placeHub, HOST_SLUG } from '../api/src/domain/host/host-machine.ts'

const PASSWORD = 'test1234'
const RNG_SEED = 42

// Identity that has to be UNIQUE comes from here, never from the factory's
// `seq`. With .seed(n) set, seq is not 1,2,3: buildOne() offsets it by a draw
// from the RNG (litestone src/seeder.js ~131) so that different seeds produce
// different values. That makes it deterministic but NOT sequential, and a name
// derived from `seq % 3` collides — `UNIQUE constraint failed: secret.workspaceId,
// secret.name` on the first run of this file. The RNG is for flavor (status,
// region, durations); identity is the caller's job.
let nth = 0
const uid = () => ++nth

// ─── Factories ────────────────────────────────────────────────────────────────
// A factory owns the shape of one model. Callers supply only what makes a row
// belong somewhere — the workspace, the environment — so a seeder reads as a
// story rather than as column soup.

class ProjectFactory extends Factory {
  model = 'Project'
  definition() {
    const n    = uid()
    const name = ['Website', 'Platform API', 'Data pipeline', 'Marketing site'][n % 4]
    return {
      name,
      slug:        `${slugify(name)}-${n}`,
      description: `${name} — seeded example`,
      status:      'active',
      tags:        ['seed'],
    }
  }
}

class EnvironmentFactory extends Factory {
  model = 'Environment'
  // tier values come from `enum EnvironmentTier` — development test preview
  // staging production. A value outside that list is refused by the CHECK
  // constraint the migration generated, which is the point of declaring it.
  // `tier` is identity here — slug is unique per project — so the seeder
  // supplies it per row rather than deriving it from seq.
  definition() {
    return { name: 'Development', slug: 'development', tier: 'development',
             isProtected: false }
  }
  tier(tier) {
    return this.state({
      name:        tier[0].toUpperCase() + tier.slice(1),
      slug:        tier,
      tier,
      isProtected: tier === 'production',
    })
  }
}

// A page that pulls its libraries off a CDN is a whole app and needs no build,
// which is the reason `inline` exists. Seeded rather than described because a
// source kind with no row in the database is a screen nobody has looked at.
const PASTED_PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Signup counter</title>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/react/18.3.1/umd/react.production.min.js"></scr` + `ipt>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/react-dom/18.3.1/umd/react-dom.production.min.js"></scr` + `ipt>
  </head>
  <body>
    <div id="root"></div>
    <script>
      const { useState, createElement: h } = React
      function Counter() {
        const [n, set] = useState(0)
        return h('main', null,
          h('h1', null, 'Signups today'),
          h('p', null, String(n)),
          h('button', { onClick: () => set(n + 1) }, 'One more'))
      }
      ReactDOM.createRoot(document.getElementById('root')).render(h(Counter))
    </scr` + `ipt>
  </body>
</html>
`

class AppFactory extends Factory {
  model = 'App'
  definition(_seq, rng) {
    const n    = uid()
    const name = ['web', 'api', 'worker', 'scheduler', 'counter'][n % 5]

    // The pasted one. `static` is not decoration: an inline source has no image
    // and no container, and the service refuses the two words disagreeing.
    if (name === 'counter') return {
      name,
      slug:     `${name}-${n}`,
      kind:     'static',
      status:   'running',
      source:   { kind: 'inline', files: [{ path: 'index.html', content: PASTED_PAGE }] },
      port:     null,
    }

    return {
      name,
      slug:     `${name}-${n}`,
      kind:     name === 'worker' ? 'worker' : name === 'scheduler' ? 'cron' : 'container',
      status:   rng ? rng.pick(['running', 'running', 'running', 'stopped', 'error']) : 'running',
      source:   { kind: 'git', repo: `git@forgejo.local:acme/${name}.git`, branch: 'main' },
      port:     name === 'web' ? 3000 : null,
    }
  }
}

class ServerFactory extends Factory {
  model = 'Server'
  definition(_seq, rng) {
    const n      = uid()
    const role   = ['general', 'build', 'database', 'gateway', 'worker'][n % 5]
    const region = rng ? rng.pick(['nbg1', 'fsn1', 'hel1', 'ash']) : 'nbg1'
    return {
      name:         `${role}-${String(n).padStart(2, '0')}`,
      slug:         `${role}-${String(n).padStart(2, '0')}`,
      // A fleet where every machine is healthy teaches you nothing about the
      // UI. These are all real ServerStatus values.
      status:       rng ? rng.pick(['online', 'online', 'online', 'draining', 'unreachable']) : 'online',
      role,
      providerKind: 'hetzner',
      region,
      ipAddress:    `10.0.${n % 250}.${10 + (n % 40)}`,
      sshPort:      22,
      sshUser:      'root',
      outpostVersion: '0.4.1',
      plan:         { vcpu: 4, ramGb: 8, diskGb: 160 },
      labels:       { seeded: 'true' },
    }
  }
}

class DeploymentFactory extends Factory {
  model = 'Deployment'
  definition(_seq, rng) {
    const seq    = uid()
    const status = rng
      ? rng.pick(['success', 'success', 'success', 'failed', 'rolledBack', 'building'])
      : 'success'
    const sha = (rng ? rng.str(7) : 'abc1234')
    return {
      status,
      trigger:       rng && rng.bool(0.3) ? 'push' : 'button',
      commitSha:     sha,
      commitMessage: ['Bump dependencies', 'Fix null check on login', 'Add health endpoint',
                      'Cache the manifest', 'Revert "Cache the manifest"'][seq % 5],
      branch:        'main',
      commitAuthor:  'dev@knight.works',
      toImage:       `zot.local/acme/app:${sha}`,
      durationMs:    rng ? rng.int(20_000, 240_000) : 60_000,
      startedAt:     new Date(Date.now() - seq * 3_600_000).toISOString(),
      finishedAt:    status === 'building'
        ? null
        : new Date(Date.now() - seq * 3_600_000 + 90_000).toISOString(),
    }
  }
}

class JobFactory extends Factory {
  model = 'Job'
  definition(_seq, rng) {
    const seq       = uid()
    const scheduled = seq % 2 === 0
    return {
      name:           ['Nightly backup', 'Prune images', 'Rotate logs', 'Sync DNS'][seq % 4],
      kind:           scheduled ? 'scheduled' : 'oneShot',
      status:         rng ? rng.pick(['pending', 'pending', 'running', 'failed']) : 'pending',
      command:        ['/usr/local/bin/backup.sh', 'docker image prune -af',
                       'logrotate -f /etc/logrotate.conf', 'basecamp dns sync'][seq % 4],
      cronExpression: scheduled ? '0 3 * * *' : null,
      timeoutSeconds: 900,
    }
  }
}

class SecretFactory extends Factory {
  model = 'Secret'
  // `data` is @encrypted — the value below never appears in the database file
  // or in the audit trail, which db/test/schema.test.ts proves by planting a
  // key and grepping the raw file for it.
  definition() {
    const n     = uid()
    const kinds = ['sshKey', 'registryAuth', 'providerKey']
    const kind  = kinds[n % 3]
    // A provider key names the cloud it opens — the schema refuses one that
    // does not, because a key with no vendor cannot become a Conduit target.
    const providerKind = kind === 'providerKey' ? 'digitalocean' : null
    return {
      name:       ['deploy-key', 'registry-auth', 'digitalocean-token'][n % 3] + `-${n}`,
      kind,
      providerKind,
      // `token` is the field a provider descriptor's ref names. Seeded with a
      // value that is NOT a token, and left unverified for that reason: Verify
      // now asks the vendor, so a seeded key that claimed to be verified would
      // be the one thing the flag is no longer allowed to be — an assertion
      // nobody made.
      data:       kind === 'providerKey'
                    ? JSON.stringify({ token: 'seeded-example-not-a-real-token' })
                    : JSON.stringify({ note: 'seeded example — not a real credential', kind }),
      verifiedAt: kind === 'providerKey' ? null : new Date().toISOString(),
    }
  }
}

// A channel is half a delivery: the row says WHERE to send, and the credential
// it needs — a Slack webhook URL is a bearer token — lives in a Secret, with
// only the reference kept here. Same ruling as Domain's certificate material.
// Seeding one is what makes /channels/ and the alert screens show the chain
// this app actually has, rather than an empty table that reads as broken.
class NotificationChannelFactory extends Factory {
  model = 'NotificationChannel'
  definition() {
    const n     = uid()
    const specs = [
      { name: 'Ops — Slack',    kind: 'slack',   config: { channel: '#ops' } },
      { name: 'On-call — email', kind: 'email',   config: { to: 'oncall@example.com' } },
      { name: 'Status webhook',  kind: 'webhook', config: { url: 'https://example.com/hooks/status' } },
    ]
    const spec = specs[n % specs.length]
    return { ...spec, name: `${spec.name} ${n}`, isActive: true }
  }
}

class VolumeFactory extends Factory {
  model = 'Volume'
  // The only model here whose rows a person never authors — a volume exists
  // because an outpost reported it, so what this factory imitates is a report.
  // Sizes are BYTES, the column's own unit: seeding gigabytes would put a
  // number in the database that the screen then divides again.
  definition(_seq, rng) {
    const n     = uid()
    const names = ['pg-data', 'redis-data', 'uploads', 'build-cache', 'grafana-storage', 'orphan-tmp']
    const name  = `${names[n % names.length]}-${n}`
    const inUse = rng ? rng.bool(0.65) : true
    return {
      name,
      driver:     'local',
      mountPoint: `/var/lib/docker/volumes/${name}/_data`,
      sizeBytes:  rng ? rng.int(8 * 1024 ** 2, 12 * 1024 ** 3) : 512 * 1024 ** 2,
      isInUse: inUse,
      // Container NAMES, not App ids — mapping a container back to an App is a
      // guess, and a wrong join puts a volume under the wrong app.
      containers: inUse ? [`${names[n % names.length]}-svc`] : [],
      dockerCreatedAt: new Date(Date.now() - (n % 90) * 86_400_000).toISOString(),
      lastSeenAt:      new Date(Date.now() - 4 * 60_000).toISOString(),
    }
  }
}

class AlertRuleFactory extends Factory {
  model = 'AlertRule'
  definition() {
    const seq = uid()
    // EVERY metricName here is a series `metrics` really writes, so a
    // seeded fleet has rules the evaluator can actually read. The three that
    // were here named `disk.used_percent`, `mem.used_percent` and
    // `outpost.heartbeat` — none of which anything has ever written — and
    // carried `{ op: '>', value: 85 }`, a third spelling of a condition the
    // form wrote as `{operator, threshold}` and the screen read as `.operator`.
    // Columns took all three disagreements away at once.
    const specs = [
      { name: 'Memory above 512 MB', metricName: 'process.memoryMb',   severity: 'warning',
        operator: 'gt', threshold: 512, forMinutes: 5 },
      { name: 'Heap above 400 MB',   metricName: 'process.heapUsedMb', severity: 'warning',
        operator: 'gt', threshold: 400, forMinutes: 5 },
      // The staleness rule, and it needs no operator of its own: the scraper
      // writes `up` on every pass, so `up < 1` is *the readings stopped*.
      { name: 'Scrape stopped',      metricName: 'up',                 severity: 'critical',
        operator: 'lt', threshold: 1, forMinutes: 0 },
    ]
    const spec = specs[seq % specs.length]
    // No `channels` here. It was a `Json` array of ids for rows no model
    // declared, and it is now the `AlertRuleChannel` join — a rule reaches
    // nobody until somebody attaches a real NotificationChannel to it, which
    // is what the alerts screen says out loud.
    return { ...spec, isActive: true }
  }
}

// ─── Seeder ───────────────────────────────────────────────────────────────────

export class BasecampSeeder extends Seeder {
  async run(db) {
    const sys  = db.asSystem()
    const auth = createLitestoneAuth(db, { encryptionKey: env.ENCRYPTION_KEY })

    // once() records the key in _litestone_seeds, so a second `bun run db:seed`
    // does nothing rather than creating a second Acme with a colliding slug.
    await this.once(db, 'basecamp:example-fleet', async () => {
      const account = await sys.account.create({
        data: { kind: 'organization', status: 'active', slug: 'acme', displayName: 'Acme' },
      })

      // ── People ────────────────────────────────────────────────────────
      // auth.createUser() writes User + a bcrypt Credential. The Basecamp
      // columns it does not know about (accountId, status) are
      // patched after — every one of them is nullable or defaulted precisely
      // so this two-step works.
      const people = [
        { email: 'dev@knight.works', name: 'Dev Admin',     role: 'owner'     },
        { email: 'kim@example.com',  name: 'Kim Alvarez',  role: 'admin'     },
        { email: 'remy@example.com', name: 'Remy Fontaine', role: 'developer' },
        { email: 'jo@example.com',   name: 'Jo Barrett',   role: 'viewer'    },
      ]

      const users = []
      for (const person of people) {
        const session = await auth.createUser({
          email: person.email, name: person.name, password: PASSWORD,
        })
        const user = await sys.user.update({
          where: { id: session.id },
          data: {
            accountId:     account.id,
            status:        'active',
            isEmailVerified: true,
            // The hub tier, on the first person only — the same rule /setup
            // follows. A seeded fleet where everyone can suspend everyone else
            // would make the hub screens untestable by eye.
            isSystemAdmin: person.role === 'owner',
          },
        })
        users.push({ ...user, seedRole: person.role })
      }

      const owner = users[0]

      // ── A bot ─────────────────────────────────────────────────────────
      // No password Credential, so it cannot sign in; it exists to own an API
      // key. Written here because the seed is the only thing that writes every
      // model, and a `kind` the seed never produces is a column no screen is
      // ever seen with (`bun run db:seed` had drifted eleven models behind the
      // schema once already).
      const bot = await sys.user.create({
        data: {
          email: 'ci-deploy@bots.invalid', name: 'CI deploy',
          kind: 'bot', status: 'active', accountId: account.id, isEmailVerified: false,
        },
      })

      // ── Workspaces ────────────────────────────────────────────────────
      const workspaces = []
      for (const [name, slug] of [['Acme Platform', 'acme-platform'], ['Skunkworks', 'skunkworks']]) {
        const ws = await sys.workspace.create({
          data: { accountId: account.id, name, slug, kind: 'team' },
        })

        // Everyone is in the first workspace; only the owner and one admin are
        // in the second. That asymmetry is deliberate — it is what makes the
        // workspace switcher show different lists for different people.
        const members = slug === 'acme-platform' ? users : users.slice(0, 2)
        for (const user of members) {
          await sys.workspaceMember.create({
            data: {
              workspaceId: ws.id,
              userId:      user.id,
              role:        user.id === owner.id ? 'owner' : user.seedRole,
              // Stamped through the app's own table, so seeded data and a real
              // sign-up produce the same membership rather than two shapes that
              // only differ once a capability is checked.
              capabilities: grantsFor(user.id === owner.id ? 'owner' : user.seedRole),
              acceptedAt:  new Date().toISOString(),
            },
          })
        }

        // The bot is in the first workspace only, as a developer — the role a
        // pipeline needs and the highest a bot may hold anywhere near an owner
        // (the hub refuses `owner` outright: an owner cannot be removed and can
        // delete the tenant).
        if (slug === 'acme-platform') {
          await sys.workspaceMember.create({
            data: { workspaceId: ws.id, userId: bot.id, role: 'developer',
                    capabilities: grantsFor('developer'),
                    acceptedAt: new Date().toISOString() },
          })
        }
        workspaces.push(ws)
      }

      // The application audit trail, written explicitly.
      //
      // Seeding goes through the Litestone client, not through the services, so
      // the call trail (`auditPlugin`, api/src/app.ts) never fires — a
      // seeded database has a full fleet and an empty trail, which reads as a
      // broken audit screen rather than as "nothing has happened through the
      // API yet". These rows are synthetic and say so in their action names'
      // company: everything else in the trail is written by a real request.
      const auditFor = async (workspaceId, action, subjectType, subjectId) => {
        await sys.auditEvent.create({
          data: {
            workspaceId, actorId: owner.id, actorType: 'user',
            action, subjectType, subjectId,
            diff: { note: 'seeded example' },
          },
        })
      }

      // ── The fleet, per workspace ──────────────────────────────────────
      for (const [index, ws] of workspaces.entries()) {
        const scale = index === 0 ? 1 : 0.5   // Skunkworks is the smaller one

        const projects = await new ProjectFactory(sys)
          .seed(RNG_SEED + index)
          .create(Math.max(1, Math.round(3 * scale)), { workspaceId: ws.id })

        for (const project of projects) await auditFor(ws.id, 'projects.create', 'projects', project.id)

        const servers = await new ServerFactory(sys)
          .seed(RNG_SEED + index)
          .create(Math.max(2, Math.round(6 * scale)), { workspaceId: ws.id })

        for (const server of servers) await auditFor(ws.id, 'servers.create', 'servers', server.id)

        // Volumes hang off a server, never off the workspace — the model has no
        // workspaceId, and its scope is this join. Not every machine has disks:
        // a fleet where all of them do makes the per-server filter pointless.
        for (const server of servers.slice(0, Math.max(1, servers.length - 1))) {
          await new VolumeFactory(sys)
            .seed(RNG_SEED + servers.indexOf(server))
            .create(3, { serverId: server.id })
        }

        await new SecretFactory(sys)
          .seed(RNG_SEED + index)
          .create(3, { workspaceId: ws.id, createdBy: owner.id })

        const rules = await new AlertRuleFactory(sys)
          .seed(RNG_SEED + index)
          .create(3, { workspaceId: ws.id })

        // The credential a channel sends with, in the one place it may live.
        // `kind: 'notification'` is what core/credentials.ts resolves a
        // `secret:<id>` ref to at send time.
        const hookSecret = await sys.secret.create({
          data: {
            workspaceId: ws.id,
            name:        `slack-webhook-${index}`,
            kind:        'notification',
            data:        JSON.stringify({ url: 'https://hooks.example.com/seeded/not-a-real-webhook' }),
            verifiedAt:  new Date().toISOString(),
            createdBy:   owner.id,
          },
        })

        const channels = await new NotificationChannelFactory(sys)
          .seed(RNG_SEED + index)
          .create(2, { workspaceId: ws.id, createdBy: owner.id })

        // Only the Slack one carries the secret; the other is left without, on
        // purpose — a channel with no credential is the state the screen has to
        // render, and a seeded fleet where every row is complete never shows it.
        const slack = channels.find(c => c.kind === 'slack')
        if (slack) await sys.notificationChannel.update({
          where: { id: slack.id }, data: { secretId: hookSecret.id },
        })

        // The join Phase 5 replaced a Json array of ids with. One rule reaches
        // somebody; the others reach nobody, which is what the alerts screen
        // says out loud and could not demonstrate with no channels seeded.
        if (rules[0] && channels[0]) await sys.alertRuleChannel.create({
          data: { ruleId: rules[0].id, channelId: channels[0].id },
        })

        // A monitor, seeded PAUSED: the sweep probes whatever is not, and a dev
        // server that began requesting a third party's URL the moment it booted
        // is not what a seed is for. It pages `channels[0]`, so the monitor
        // screen has a delivery target to show.
        const monitor = await sys.monitor.create({
          data: { workspaceId: ws.id, name: 'Marketing site', url: 'https://example.com/' },
        })
        await sys.monitor.transition(monitor.id, 'pause')
        if (channels[0]) await sys.monitorChannel.create({
          data: { monitorId: monitor.id, channelId: channels[0].id },
        })

        // The automation an operator actually wants, and the one this app runs:
        // a failed release pages the workspace's ops channel. Same definition
        // `api/test/automation.test.ts` drives end to end, so the seeded row and
        // the tested one cannot drift into two different answers.
        //
        // Seeded ACTIVE, with `currentVersion` pointing at the version below —
        // a draft flow renders an automations screen that looks like the feature
        // was never installed, which is the state a seed exists to avoid. The
        // write order is the model's own rule: `currentVersion` is not writable
        // while a flow is active, so the version is stamped on the draft and the
        // status moves after.
        if (channels[0]) {
          const flow = await sys.flow.create({
            data: {
              workspaceId: ws.id,
              name:        'Page ops when a release fails',
              description: 'Every finished release is an update to status; only a failed one pages.',
              ownerId:     owner.id,
            },
          })
          await sys.flowVersion.create({
            data: {
              flowId:   flow.id,
              version:  1,
              authorId: owner.id,
              definition: {
                name:  'Page ops when a release fails',
                nodes: {
                  t: { id: 't', type: 'trigger.model', config: {
                    model: { type: 'literal', value: 'Deployment' },
                    on:    { type: 'literal', value: ['update'] },
                  } },
                  page: { id: 'page', type: 'basecamp.page', config: {
                    channelId: { type: 'literal', value: channels[0].id },
                    title:     { type: 'template', parts: [
                      { type: 'literal', value: 'Release failed: ' },
                      { type: 'ref', path: '$.trigger.record.toImage' },
                    ] },
                    severity: { type: 'literal', value: 'critical' },
                    dedupKey: { type: 'template', parts: [
                      { type: 'literal', value: 'basecamp:deploy:' },
                      { type: 'ref', path: '$.trigger.record.id' },
                    ] },
                  } },
                },
                edges: [{ id: 't-page', from: 't', to: 'page', condition: {
                  type: 'fn', name: 'eq',
                  args: [{ type: 'ref', path: '$.trigger.record.status' },
                         { type: 'literal', value: 'failed' }],
                } }],
              },
            },
          })
          await sys.flow.update({ where: { id: flow.id }, data: { currentVersion: 1 } })
          await sys.flow.update({ where: { id: flow.id }, data: { status: 'active' } })
        }

        // The credential a flow's `http.request` node sends with. Named the
        // SAME in every workspace on purpose: `FlowCredential.name` is
        // `@unique`, and the tenancy block scopes it to `(workspaceId, name)`
        // (`FJS-D310`) — so a seed that named it `crm-${index}` would pass
        // whether or not that scoping survived, and this one does not.
        await sys.flowCredential.create({
          data: {
            workspaceId: ws.id,
            name:        'crm',
            provider:    'example-crm',
            address:     'https://crm.example.test/api',
            auth:        'apiKey',
            header:      'X-Api-Key',
            secret:      `seeded-not-a-real-key-${index}`,
          },
        })

        // API keys are not a Factory. Each one needs a REAL credential from
        // auth — the row is only the operational half, and a key pointing at no
        // credential is refused by apiKeyGuard as "no record in Basecamp",
        // which would make the seeded fleet demonstrate the failure path.
        // The plaintext is dropped here on purpose: nothing can read it back,
        // which is the whole property, and a seed that printed one would be
        // teaching the opposite lesson.
        for (const [name, scopes, revoked] of [
          ['ci-bot production',   ['deployments:write', 'projects:read', 'servers:read'], false],
          ['read-only monitoring', ['servers:read', 'jobs:read'],                          false],
          ['old staging bot',      ['deployments:write'],                                  true],
        ]) {
          const { key, id } = await auth.createApiKey(owner.id, { name, scopes })
          await sys.apiKey.create({
            data: {
              workspaceId: ws.id, userId: owner.id, name, scopes,
              credentialId: revoked ? null : id,
              tokenHint:   `fjs_${key.replace(/^fjs_/, '').slice(0, 4)}…${key.slice(-4)}`,
              revokedAt:   revoked ? new Date(Date.now() - 14 * 86_400_000).toISOString() : null,
              lastUsedAt:  revoked ? null : new Date(Date.now() - 3 * 60_000).toISOString(),
              totalUses:   revoked ? 203 : 842,
              createdBy:   owner.id,
            },
          })
          if (revoked) await auth.revokeApiKey(id, { userId: owner.id })
        }

        for (const project of projects) {
          const environments = []
          for (const tier of ['development', 'staging', 'production']) {
            environments.push(await new EnvironmentFactory(sys)
              .tier(tier)
              .create({ projectId: project.id, workspaceId: ws.id }))
          }

          for (const environment of environments) {
            // One of each kind a release merges: environment-wide, a secret,
            // and an app's own that overrides the environment's of that key.
            const base = { workspaceId: ws.id, environmentId: environment.id }
            await sys.variable.create({ data: { ...base, key: 'LOG_LEVEL', value: environment.tier === 'production' ? 'warn' : 'debug' } })
            await sys.variable.create({ data: { ...base, key: 'DATABASE_URL', isSecret: true,
              secretValue: `postgres://app:seed@db.${environment.slug}.local/app` } })

            const apps = await new AppFactory(sys)
              .seed(RNG_SEED + environments.indexOf(environment))
              .create(2, { workspaceId: ws.id, environmentId: environment.id })
            if (apps[0])
              await sys.variable.create({ data: { ...base, appId: apps[0].id, key: 'LOG_LEVEL', value: 'info' } })
            // A production app whose crash pages a channel, so the App page has a pick to show.
            if (apps[0] && channels[0] && environment.tier === 'production')
              await sys.appChannel.create({ data: { appId: apps[0].id, channelId: channels[0].id } })

            for (const app of apps) {
              // Where it runs. A seeded app with no placement is an app whose
              // Deploy button answers 400 — the deploy job resolves an
              // executor from `AppServer` and refuses without one, so a fleet
              // demo that skipped this would look complete and deploy nothing.
              // Round-robin across the online machines, so the placement column
              // is not the same server on every row.
              const online = servers.filter(s => s.status === 'online')
              const host   = online[apps.indexOf(app) % online.length] ?? servers[0]
              if (host) {
                await sys.appServer.create({
                  data: { appId: app.id, serverId: host.id, replicaIndex: 0, status: 'running' },
                })
                // An archive already taken, so the list is not empty on a demo
                // fleet. The path is on the machine that took it.
                if (app === apps[0]) {
                  const at = new Date(Date.now() - 6 * 3_600_000)
                  await sys.appBackup.create({
                    data: {
                      appId: app.id, serverId: host.id, status: 'success', requestedBy: owner.id,
                      location: `/var/lib/outpost/backups/${app.id}-seeded.tar.gz`, sizeBytes: 2_400_000, fileCount: 3,
                      startedAt: at.toISOString(), finishedAt: new Date(at.getTime() + 4_000).toISOString(), durationMs: 4_000,
                    },
                  })
                  // A drill that passed, so the record of one is not empty either.
                  await sys.appDrill.create({
                    data: {
                      appId: app.id, serverId: host.id, kind: 'scheduled', status: 'success',
                      databases: [{ name: 'app', at: at.toISOString() }], report: { ok: true },
                      startedAt: at.toISOString(), finishedAt: new Date(at.getTime() + 9_000).toISOString(), durationMs: 9_000,
                    },
                  })
                }
              }

              // Deployment history, most recent first. Only production gets a
              // long tail; a development environment with 40 deploys in it
              // reads as noise rather than as history.
              const count = environment.tier === 'production' ? 4 : 2
              const deployments = await new DeploymentFactory(sys)
                .seed(RNG_SEED + apps.indexOf(app))
                .create(count, {
                  appId:       app.id,
                  workspaceId: ws.id,
                  triggeredBy: owner.id,
                })

              for (const deployment of deployments) await seedSteps(sys, deployment)

              // The newest release of a production environment's first app came
              // off a laptop (`fli basecamp:deploy`): nothing but the row's
              // trigger tells it from a push, and the overview's notice reads
              // that. Created last, so it is the newest by queuedAt.
              if (environment.tier === 'production' && app === apps[0]) {
                const sha = 'c0ffee5e1ec7ed0c0ffee5e1ec7ed0c0ffee5e1e'
                const at  = new Date(Date.now() - 1_800_000)
                const [laptop] = await new DeploymentFactory(sys).create(1, {
                  appId: app.id, workspaceId: ws.id, triggeredBy: owner.id,
                  status: 'success', trigger: 'laptop', commitSha: sha, branch: 'main', commitAuthor: 'dev@knight.works',
                  commitMessage: 'Try the new checkout flow', toImage: `fjs-${app.id}:${sha.slice(0, 12)}`,
                  builtImage: `sha256:${(sha + sha).slice(0, 64)}`, durationMs: 40_000,
                  startedAt: at.toISOString(), finishedAt: new Date(at.getTime() + 40_000).toISOString(),
                })
                await seedSteps(sys, laptop)
              }
            }

            // Jobs hang off the environment's first app, and each one has run
            // before — a job with no history cannot show whether it is healthy.
            const jobs = await new JobFactory(sys)
              .seed(RNG_SEED + environments.indexOf(environment))
              .create(2, {
                workspaceId: ws.id,
                appId:       apps[0].id,
              })

            for (const job of jobs) await seedRuns(sys, job)
          }
        }

        // ── A dashboard ───────────────────────────────────────────────
        // One board per workspace, holding a card of each SHAPE — a fleet grid
        // with no subject, a counter with a config source, and two cards
        // pointing at a real server and a real app. A seeded board of six
        // identical tiles would prove nothing about the subject rules.
        //
        // The app is read back rather than threaded down from the loop above:
        // it is created three environments deep, and carrying it out would mean
        // a variable that exists only to be seeded.
        const someApp = await sys.app.findFirst({ where: { workspaceId: ws.id } })
        const board = await sys.dashboard.create({
          data: {
            workspaceId: ws.id,
            name:        'Ops overview',
            slug:        'ops-overview',
            description: 'What is running, what shipped, what broke',
            icon:        '🏢',
            isPinned:    true,
            createdBy:   owner.id,
          },
        })

        const cards = [
          { kind: 'serverFleet',  cols: 3, config: {} },
          { kind: 'statCounter',  cols: 1, config: { source: 'servers', label: 'Servers' } },
          { kind: 'deployFeed',   cols: 2, config: {} },
          { kind: 'serverHealth', cols: 1, config: {}, serverId: servers[0]?.id ?? null },
          { kind: 'appStatus',    cols: 1, config: {}, appId: someApp?.id ?? null },
          { kind: 'jobHistory',   cols: 2, config: {} },
        ]
        for (const [position, card] of cards.entries()) {
          // A subject-required card with nothing to point at is left out rather
          // than seeded null: the service would refuse that payload, and a seed
          // that writes rows the API would not is a seed that hides a bug.
          if (card.kind === 'serverHealth' && !card.serverId) continue
          if (card.kind === 'appStatus'    && !card.appId)    continue
          await sys.dashboardTile.create({ data: { dashboardId: board.id, position, ...card } })
        }

        // ── Recipes, and what they did ────────────────────────────────
        // Three scripts and a history, because a recipe with no runs cannot
        // show the thing this screen is for: the run keeps the script it ran,
        // so an edited recipe and its old output disagree on purpose.
        const recipes = []
        for (const [name, description, script] of [
          ['Update system packages', 'apt-get update && apt-get upgrade on the target.',
           '#!/bin/bash\nset -e\napt-get update\napt-get upgrade -y\necho "Done."'],
          ['Restart Caddy', "Restarts the ingress; routes come back from Caddy's autosave.",
           '#!/bin/bash\nset -e\nsystemctl restart caddy-api\nsystemctl is-active caddy-api'],
          ['Check disk usage', 'df and du for / and /var.',
           '#!/bin/bash\ndf -h /\ndu -sh /var/* 2>/dev/null | sort -rh | head -10'],
        ]) {
          recipes.push(await sys.recipe.create({
            data: { workspaceId: ws.id, name, slug: slugify(name), description, script, createdBy: owner.id },
          }))
        }

        // Runs on real machines, one row per server — which is the shape a
        // fleet run has, and the reason a single status could not describe it.
        for (const [index, server] of servers.slice(0, 2).entries()) {
          const failed = index === 1
          const at     = Date.now() - (index + 1) * 3_600_000
          await sys.recipeRun.create({
            data: {
              recipeId:    recipes[2].id,
              serverId:    server.id,
              script:      recipes[2].script,
              status:      failed ? 'failed' : 'success',
              requestedBy: owner.id,
              exitCode:    failed ? 1 : 0,
              stdout:      failed ? null : 'Filesystem      Size  Used Avail Use%\n/dev/vda1        79G   42G   34G  55%',
              stderr:      failed ? 'du: cannot read directory /var/lib/docker: Permission denied' : null,
              error:       failed ? 'exited 1' : null,
              startedAt:   new Date(at).toISOString(),
              finishedAt:  new Date(at + 4_000).toISOString(),
              durationMs:  4_000,
            },
          })
        }
        await sys.recipe.update({
          where: { id: recipes[2].id },
          data:  { lastRunAt: new Date(Date.now() - 3_600_000).toISOString(), runCount: 2 },
        })

        // ── What the outposts said about the disks ──────────────────────
        // `docker system df`'s own figures, and only for the machines whose
        // outpost has reported: a fleet where every server has a picture makes
        // "never reported" — the state that means no outpost rather than no
        // rubbish — impossible to see on the screen.
        for (const [index, server] of servers.slice(0, Math.max(1, servers.length - 1)).entries()) {
          const heavy = index === 0        // one build runner, and it shows
          await sys.diskUsage.create({
            data: {
              serverId:                   server.id,
              imagesTotal:                heavy ? 58 : 24,
              imagesUnused:               heavy ? 9  : 3,
              imagesDangling:             heavy ? 22 : 8,
              imageBytes:                 heavy ? 18_400_000_000 : 4_200_000_000,
              imagesReclaimableBytes:     heavy ?  9_100_000_000 : 1_100_000_000,
              containersRunning:          heavy ? 1 : 6,
              containersStopped:          heavy ? 2 : 1,
              containersReclaimableBytes: heavy ? 42_000_000 : 8_000_000,
              buildCacheBytes:            heavy ? 8_200_000_000 : 1_100_000_000,
              buildCacheReclaimableBytes: heavy ? 8_000_000_000 : 900_000_000,
              reportedAt:                 new Date(Date.now() - 4 * 60_000).toISOString(),
            },
          })
        }

        // ── What the outposts said about their own security ─────────────
        // Graded by the app's own grader, so the controls are what a real
        // report would store. The first machine has drifted; the last has never
        // reported, the state /security/ must not read as clean.
        const { gradePosture, declaredFor } = await import('../api/src/domain/host/posture.ts')
        const { installedOf } = await import('../api/src/domain/host/components.ts')
        for (const [index, server] of servers.slice(0, Math.max(1, servers.length - 1)).entries()) {
          const drifted  = index === 0
          const at       = new Date(Date.now() - 2 * 3_600_000).toISOString()
          const readings = {
            os:           { id: 'ubuntu', version: '24.04', codename: 'noble' },
            kernel:       { running: '6.8.0-45-generic', installed: ['6.8.0-45-generic'] },
            reboot:       { required: false, since: null, pkgs: [] },
            updates:      { pending: drifted ? 14 : 2, security: drifted ? 5 : 0 },
            auto_updates: { enabled: !drifted, last_run: drifted ? null : at },
            versions:     drifted
              ? { docker: '29.9.3', runc: '1.5.3', containerd: '2.4.2', caddy: '2.11.9', litestream: '0.5.2', bun: '1.4.4', sqlite: '3.54.1', bun_containers: [] }
              // An Outpost from before Phase 7, which reads three versions.
              : { docker: '29.10.2', caddy: '2.11.9', bun: '1.4.5' },
            listening:    [
              { address: '0.0.0.0', port: 22, process: 'sshd' },
              { address: '0.0.0.0', port: 443, process: 'caddy' },
              { address: '0.0.0.0', port: 8180, process: 'bun' },
              ...(drifted ? [{ address: '0.0.0.0', port: 6379, process: 'redis-server' }] : []),
            ],
            containers:   [],
            firewall:     { input_policy: drifted ? 'accept' : 'drop', forward_drop: !drifted, exposed: [] },
            ssh:          { password_authentication: drifted ? 'yes' : 'no', permit_root_login: 'prohibit-password', pubkey_authentication: 'yes', max_auth_tries: 3 },
            ssh_keys:     null,
            uid0:         ['root'],
            nopasswd:     [],
            docker_group: [],
            time:         { synced: true, offset_s: 0.001 },
            outpost_unit: { exposure: 9.6, predicate: 'UNSAFE' },
            privileged:   [],
            files:        [],
            cert:         { expires_at: new Date(Date.now() + 300 * 86_400_000).toISOString() },
          }
          // The advisories published against those two versions, so a seed asks no network.
          const known = {
            'docker@29.9.3': { id: 'GHSA-vfmq-r373-x89f', severity: 'medium', fixedIn: '29.10.1' },
            'bun@1.4.4':     { id: 'GHSA-p268-p2w7-qr8x', severity: 'high',   fixedIn: '1.4.5' },
          }
          const { installed, ...gaps } = installedOf(readings.versions)
          const components = { ...gaps, checks: installed.map(({ component, version, where }) => {
            const hit = known[`${component.id}@${version}`]
            return { id: component.id, label: component.label, version, where, graded: !!component.source,
              advisories: hit ? [{ summary: null, aliases: [], ...hit }] : [], error: null }
          }) }
          const controls = gradePosture(readings, declaredFor({ sshPort: 22, apps: [] }), { at, now: Date.now(), components })
          await sys.serverPosture.create({ data: {
            serverId: server.id, at, readings, controls,
            failing:  controls.filter(c => c.ok === false).length,
            unknown:  controls.filter(c => c.ok === 'unknown').length,
          } })
        }

        // One sweep that already happened, so the history table and the
        // per-server "last swept" line have something true behind them.
        await sys.maintenanceRun.create({
          data: {
            serverId:    servers[0].id,
            kind:        'cleanup',
            status:      'success',
            targets:     ['dangling_images', 'stopped_containers', 'build_cache'],
            keepImages:  3,
            requestedBy: owner.id,
            freedBytes:  3_400_000_000,
            detail:      { removed: { images: 22, containers: 2, build_cache_bytes: 2_100_000_000 }, volumes: [] },
            startedAt:   new Date(Date.now() - 3 * 86_400_000).toISOString(),
            finishedAt:  new Date(Date.now() - 3 * 86_400_000 + 41_000).toISOString(),
            durationMs:  41_000,
          },
        })

        // One server left deliberately unhealthy per workspace, so the alert
        // and the drain paths have something real to point at. It is the last
        // ONLINE one, because `loseContact` is the only move into `unreachable`
        // and `asSystem()` makes only declared moves (`FJS-D502`). Never the
        // workspace's ONLY online one: a drive needs a machine that says online.
        const onlineServers = servers.filter(s => s.status === 'online')
        const quiet = servers.length > 2 && onlineServers.length > 1 ? onlineServers[onlineServers.length - 1] : null
        if (quiet) {
          await sys.server.update({
            where: { id: quiet.id },
            data:  { lastHeartbeatAt: new Date(Date.now() - 45 * 60_000).toISOString() },
          })
          await sys.server.transition(quiet.id, 'loseContact')
        }

        // ── The registry mirror ───────────────────────────────────────
        // Per workspace, because `RegistryImage` is the one new model that
        // carries a workspaceId. Two repositories, and the SHARED DIGEST is
        // the point: `latest` and the newest version tag are one image, which
        // the repositories aggregate has to charge for once. A per-tag sum
        // reports double the disk, and that is the number somebody uses to
        // decide what to delete.
        await seedRegistry(sys, ws.id, index)

        // ── The dependency mirror ─────────────────────────────────────
        // One project's push and the registry's answer to it, so every
        // verdict the screen draws has a row: an advisory, a deprecation, a
        // range that excludes latest, a patch a reinstall reaches, current.
        if (index === 0) await seedDependencies(sys, ws.id, projects[0].id)
      }

      // ── A site and the client who edits it ────────────────────────
      // A static site built from git, edited at /sites/ by a person who is a
      // member of no workspace (`FJS-D1230`); Kim, an admin, may publish it.
      // The repository is not real, so a draft opened here fails to clone.
      {
        const production = await sys.environment.findFirst({ where: { workspaceId: workspaces[0].id, tier: 'production' } })
        const site = await sys.app.create({ data: {
          workspaceId: workspaces[0].id, environmentId: production.id, name: 'Harbor Spa', slug: 'harbor-spa',
          kind: 'static', status: 'running',
          source: { kind: 'git', repo: 'git@forgejo.local:acme/harbor-spa.git', branch: 'main', path: 'site' },
        } })
        const client = await auth.createUser({ email: 'lee@example.com', name: 'Lee Carter', password: PASSWORD })
        await sys.user.update({ where: { id: client.id },
          data: { status: 'active', isEmailVerified: true } })
        await sys.appEditor.create({ data: { appId: site.id, userId: client.id, role: 'edit' } })
        await sys.appEditor.create({ data: { appId: site.id, userId: users[1].id, role: 'publish' } })
      }

      // ── The installation ──────────────────────────────────────────
      // Outside the workspace loop, because none of these belongs to a
      // tenant — all four models are `@@tenant(none)`. They are the rows
      // /hub, /blueprints and a person's own settings screen read.
      await seedInstallation(sys, owner, users)
    })
  }
}

/**
 * What no workspace owns — the catalog, the settings, an archive, and one
 * person's answer about notifications.
 */
async function seedInstallation(sys, owner, users) {
  // ── The catalog ───────────────────────────────────────────────────
  // The bundled files, written the way `db:catalog-sync` writes them.
  await syncCatalog(sys, readBundled())

  // One withdrawn entry, because *deprecated* is a state the list has to hide
  // and the detail page has to still resolve — and a catalog where every row
  // is live cannot show either.
  const ghost = await sys.blueprint.findFirst({ where: { slug: 'ghost' } })
  await sys.blueprint.update({
    where: { id: ghost.id },
    // `revision` is `@version`: every update carries the revision it read, the
    // seed included.
    data:  { deprecatedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(), revision: ghost.revision },
  })

  // ── Where the archives go ───────────────────────────────────────────
  // A bucket at Backblaze B2, the first live vendor (`IDEAS/backups.md` 0.7).
  // The credential is a Secret the row points at and never carries; the
  // seeded one opens nothing, so a seeded `backup:run` lands locally. The
  // destination is workspace-owned (`FJS-D1491`), so it hangs off a tenant.
  const acme = await sys.workspace.findFirst({ where: { slug: 'acme-platform' } })
  const offBoxKey = await sys.secret.create({
    data: { workspaceId: acme.id, name: 'backup-backblaze-b2', kind: 'backup', data: 'seeded-key-id:seeded-application-key', createdBy: owner.id },
  })
  const offBox = await sys.backupDestination.create({
    data: {
      workspaceId: acme.id,
      name:     'Backblaze B2',
      endpoint: 'https://s3.us-west-000.backblazeb2.com',
      region:   'us-west-000',
      bucket:   'frontier-basecamp',
      prefix:   'basecamp-',
      secretId: offBoxKey.id,
    },
  })

  // ── The settings, and the hub as an App ─────────────────────────────
  // The id is the constant the model defaults to, stated so the row this
  // writes is the row `hubConfig.current` reads. The hub App, its Project and
  // its Environment are `placeHub`'s, the function `useHost` calls
  // (`FJS-D1603`, `FJS-D1628`), so the seeded hub is the shape an install makes.
  await sys.hubConfig.create({ data: { id: 'hub' } })
  const hostBox = await sys.server.create({ data: {
    workspaceId: acme.id, name: 'Basecamp host', slug: HOST_SLUG, role: 'general', region: 'self',
  } })
  const hubApp = await placeHub(sys, hostBox)
  // Its schedule and destination are the hub App's (`FJS-D1606`); the fire
  // takes the hub archive, never the app-volume one.
  await sys.app.update({ where: { id: hubApp.id }, data: { backupCron: '0 2 * * *', backupDestinationId: offBox.id } })

  // ── One archive that already happened ───────────────────────────────
  // Scheduled rather than manual, and with no `requestedBy`, because that is
  // what the cron leaves behind: nobody asked, so the app owns it.
  const took = new Date(Date.now() - 9 * 3_600_000)
  await sys.appBackup.create({
    data: {
      appId: hubApp.id, serverId: hostBox.id,
      kind: 'scheduled', status: 'success', destinationId: null,
      sizeBytes: 14_900_000, fileCount: 4,
      // Named the way the job names one, or the screen's Delete refuses it as
      // a path this installation never wrote (`FJS-D1494`).
      location:  `./db/backups/basecamp-${took.toISOString().replace(/[:.]/g, '-')}`,
      startedAt:  took.toISOString(),
      finishedAt: new Date(took.getTime() + 3_100).toISOString(),
      durationMs: 3_100,
    },
  })

  // ── An app archive the bucket held and no row named ─────────────────
  // What a rescan leaves (`FJS-D1572`): no machine, and the sha256 the hub
  // read, so the App screen's Backups tab has a row it can offer Restore on.
  const onDisk = (await sys.appBackup.findMany({ include: { app: true } }))
    .find(b => b.appId !== hubApp.id && b.app?.workspaceId === acme.id)
  if (onDisk) {
    // An app with no volume path offers no Backups tab.
    await sys.app.update({ where: { id: onDisk.appId }, data: { backupDestinationId: offBox.id, volumePath: '/data' } })
    const found = new Date(Date.now() - 30 * 3_600_000)
    await sys.appBackup.create({
      data: {
        appId: onDisk.appId, serverId: null, destinationId: offBox.id,
        kind: 'found', status: 'success', sizeBytes: 2_100_000,
        location: `${offBox.prefix}/${onDisk.appId}-${found.toISOString().replace(/[:.]/g, '-')}.tar.gz`,
        sha256:   'a'.repeat(64),
        finishedAt: found.toISOString(),
      },
    })

    // A read-only copy is served from the app's replica, so this app gets a
    // bucket of its own to replicate to and the one copy the seed has. An app
    // with neither offers no switch to turn one on.
    const replicaTo = await sys.backupDestination.create({
      data: {
        workspaceId: acme.id, name: 'Replica bucket', endpoint: offBox.endpoint, region: offBox.region,
        bucket: 'frontier-replicas', prefix: 'apps/', secretId: offBoxKey.id,
      },
    })
    await sys.app.update({ where: { id: onDisk.appId }, data: { replicaDestinationId: replicaTo.id } })
    const host = await sys.appServer.findFirst({ where: { appId: onDisk.appId } })
    const asOf = new Date(Date.now() - 13 * 3_600_000)
    if (host && !(await sys.appCopy.findFirst({ where: { appId: onDisk.appId } })))
      await sys.appCopy.create({
        data: {
          appId: onDisk.appId, serverId: host.serverId, cron: '0 3 * * *', status: 'success',
          asOf: asOf.toISOString(), refreshedAt: new Date(asOf.getTime() + 60_000).toISOString(),
        },
      })
  }

  // ── One person who has chosen ───────────────────────────────────────
  // Two rows, not fourteen. A preference exists only where somebody has said
  // something, and `find` merges what is stored over the kind's default — so
  // seeding everybody would erase the distinction the screen renders
  // (*chosen* against *default*), which is the one thing that would go
  // unnoticed.
  await sys.notificationPreference.create({
    data: { userId: owner.id, kind: 'WeeklyDigest', email: false, inApp: false },
  })
  await sys.notificationPreference.create({
    data: { userId: owner.id, kind: 'DeploySuccess', email: true, inApp: true },
  })

  // ── One reminder still to come ──────────────────────────────────────
  // A week out, so a dev server's sweep does not send it on the first minute.
  const rebootHost = await sys.server.findFirst({ where: { workspaceId: acme.id, slug: HOST_SLUG } })
  await sys.reminder.create({
    data: {
      workspaceId: acme.id, userId: owner.id, note: 'Reboot the Basecamp host at a quiet hour',
      at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      ...(rebootHost ? { subjectType: 'Server', subjectId: rebootHost.id } : {}),
    },
  })
}

/** Two repositories of tags, one of which is addressed by two names. */
async function seedRegistry(sys, workspaceId, index) {
  const repos = index === 0
    ? [['acme/dashboard', 184_000_000], ['acme/api-gateway', 97_000_000]]
    : [['skunk/prototype', 61_000_000]]

  for (const [repository, size] of repos) {
    const head = `sha256:${repository.replace(/[^a-z0-9]/g, '').slice(0, 12)}head`
    const rows = [
      { tag: 'v2.14.1', digest: head, sizeBytes: size, isInUse: true,  ageDays: 0 },
      // The same bytes under a second name. Not a copy — the registry stores
      // these layers once, which is what the aggregate has to know.
      { tag: 'latest',  digest: head, sizeBytes: size, isInUse: false, ageDays: 0 },
      { tag: 'v2.14.0', digest: `${head}-1`, sizeBytes: size - 1_000_000, isInUse: false, ageDays: 1 },
      { tag: 'v2.13.9', digest: `${head}-2`, sizeBytes: size - 3_000_000, isInUse: false, ageDays: 3 },
      { tag: 'dev',     digest: `${head}-d`, sizeBytes: size + 6_000_000, isInUse: true,  ageDays: 0 },
    ]

    for (const r of rows) {
      await sys.registryImage.create({
        data: {
          workspaceId, repository, tag: r.tag, digest: r.digest,
          sizeBytes: r.sizeBytes, isInUse: r.isInUse,
          pushedAt:   new Date(Date.now() - r.ageDays * 86_400_000 - 840_000).toISOString(),
          pushedBy:   r.tag === 'dev' ? 'remy' : 'ci-bot',
          // The whole mirror was seen at once, which is what a sync is. A
          // per-row time here would make the staleness figure meaningless.
          observedAt: new Date(Date.now() - 900_000).toISOString(),
        },
      })
    }
  }
}

/** A codebase's push, already checked — one package per verdict. */
async function seedDependencies(sys, workspaceId, projectId) {
  const checkedAt  = new Date(Date.now() - 3_600_000).toISOString()
  const observedAt = new Date(Date.now() - 7_200_000).toISOString()
  const rows = [
    { name: 'lodash',     latest: '4.17.21', installed: '4.17.15', declared: '^4.17.0', member: 'dashboard-api',
      advisories: { '4.17.15': [{ id: 'GHSA-p6mc-m468-83gw', summary: 'Prototype Pollution in lodash', severity: 'HIGH', aliases: ['CVE-2020-8203'] }] } },
    { name: 'request',    latest: '2.88.2',  installed: '2.88.2',  declared: '^2.88.0', member: 'dashboard-api',
      deprecated: 'request has been deprecated, see https://github.com/request/request/issues/3142' },
    { name: 'typescript', latest: '7.0.2',   installed: '5.9.3',   declared: '^5.9.3',  member: 'dashboard-web', kind: 'dev' },
    { name: 'vite',       latest: '8.3.4',   installed: '8.3.2',   declared: '^8.3.2',  member: 'dashboard-web', kind: 'dev' },
    { name: 'zod',        latest: '4.1.0',   installed: '4.1.0',   declared: '^4.1.0',  member: 'dashboard-api' },
  ]
  for (const r of rows) {
    const dep = await sys.dependency.create({ data: {
      workspaceId, name: r.name, latest: r.latest, deprecation: r.deprecated ?? null,
      advisories: r.advisories ?? {}, checkedAt,
    } })
    await sys.dependencyUse.create({ data: {
      workspaceId, projectId, dependencyId: dep.id, member: r.member, memberPath: r.member.replace('dashboard-', ''),
      isPublished: true, kind: r.kind ?? 'dependency', declared: r.declared, installed: r.installed, observedAt,
    } })
  }
}

// The six steps the deploy job actually runs (api/src/jobs/
// deployment-run.job.ts), so a seeded deployment and a real one look the same.
const STEPS = ['prepare', 'build', 'push', 'configure', 'release', 'verify']

async function seedSteps(db, deployment) {
  // A failed deployment stops where it failed — the later steps never ran, so
  // they are 'skipped', which is what `finishRun` leaves behind. A release still
  // building has them 'pending'.
  const failedAt = deployment.status === 'failed'   ? 2
                 : deployment.status === 'building' ? 3
                 : -1

  for (const [i, name] of STEPS.entries()) {
    const status = failedAt < 0            ? 'success'
                 : i <  failedAt           ? 'success'
                 : i === failedAt          ? (deployment.status === 'failed' ? 'failed' : 'running')
                 : deployment.status === 'failed' ? 'skipped' : 'pending'

    await db.deploymentStep.create({
      data: {
        deploymentId: deployment.id,
        position: i,
        name,
        status,
        output:     status === 'failed' ? 'exit status 1: build failed' : null,
        startedAt:  status === 'pending' || status === 'skipped' ? null : new Date(Date.now() - (6 - i) * 20_000).toISOString(),
        finishedAt: status === 'pending' || status === 'skipped' || status === 'running'
          ? null
          : new Date(Date.now() - (6 - i) * 20_000 + 15_000).toISOString(),
        durationMs: status === 'pending' || status === 'skipped' || status === 'running' ? null : 15_000,
      },
    })
  }
}

async function seedRuns(db, job) {
  for (let i = 0; i < 3; i++) {
    const failed = i === 0 && job.status === 'failed'
    await db.jobRun.create({
      data: {
        jobId:      job.id,
        status:     failed ? 'failed' : 'success',
        trigger:    job.kind === 'scheduled' ? 'schedule' : 'manual',
        startedAt:  new Date(Date.now() - (i + 1) * 86_400_000).toISOString(),
        finishedAt: new Date(Date.now() - (i + 1) * 86_400_000 + 12_000).toISOString(),
        durationMs: 12_000,
        exitCode:   failed ? 1 : 0,
        error:      failed ? 'command exited with status 1' : null,
        output:     { lines: 42 },
      },
    })
  }
}

// ─── Entry point ──────────────────────────────────────────────────────────────

if (import.meta.main) {
  // Migrations first: seeding a database with no tables fails with a driver
  // error that names a table, not the missing step. This is the same call
  // api/src/app.ts makes on boot, and it is litestone's runner for the
  // same reason — migrations live in `db/migrations/main/` because the schema
  // declares `database main`, and a runner that globs one level up finds
  // nothing and reports success.
  const migrationsDir = new URL('./migrations/main', import.meta.url).pathname

  // --force starts from no database. Deleting rows cannot do it: AuditEvent is
  // @@gate(5.8.9.9) and a locked child travels with its parent's Cascade
  // (FJS-D1281), so no Workspace that has a trail row can be deleted, asSystem()
  // included. The file is the one reset that is not a write through the gate.
  if (process.argv.includes('--force')) {
    const file = env.DATABASE_URL.replace(/^file:/, '')
    for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true })
    console.log('cleared previous data')
  }

  const raw = openSqlite(env.DATABASE_URL)
  const migrated = await apply(raw, migrationsDir)
  if (migrated.unmatched || migrated.error) throw new Error(`[seed] ${migrated.message ?? migrated.error} — db/migrations/main`)
  raw.close()

  const db = await createBasecampDb()

  // asSystem(), not the root client. Seeding is not a request — there is no
  // caller to scope to — and every model declares a @@gate, so the root client
  // grades STRANGER(0) and the first factory write is refused by the level it
  // needs. The header of this file already said everything runs as system; it
  // was the one line that did not.
  await runSeeder(db.asSystem(), BasecampSeeder)

  const sys = db.asSystem()
  const counts = {}
  for (const model of ['user', 'workspace', 'project', 'environment', 'app',
                       'server', 'volume', 'deployment', 'deploymentStep', 'job', 'jobRun',
                       'secret', 'apiKey', 'alertRule', 'notificationChannel',
                       'alertRuleChannel', 'appChannel', 'dashboard', 'dashboardTile',
                       'recipe', 'recipeRun', 'diskUsage', 'serverPosture', 'maintenanceRun',
                       'blueprint', 'blueprintParam', 'registryImage',
                       'dependency', 'dependencyUse', 'backupDestination', 'appBackup', 'hubConfig', 'notificationPreference', 'reminder',
                       'auditEvent']) {
    counts[model] = await sys[model].count()
  }

  console.log('\nseeded:')
  for (const [model, n] of Object.entries(counts)) console.log(`  ${String(n).padStart(4)}  ${model}`)
  console.log(`\nsign in as dev@knight.works, or kim@ remy@ jo@example.com — password ${PASSWORD}\n`)

  db.$close()
}
