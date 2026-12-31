# basecamp — layout

The file-by-file map of `@frontierjs/basecamp`, moved out of `CLAUDE.md` so a turn in this package does not pay for it. `CLAUDE.md` keeps the owners and the traps; hazards are `hazards.md`.

```
db/       schema.lite (43 models declared, 50 with the two imported fragments;
          32 enums declared, 34 resolved) · generate.js · migrations/ · seed.js ·
          litestone.config.js · test/ · README.md (the depth doc)
api/      index.ts (the entry — start() and nothing else) · config/
tests/    the app's own suites, spanning surfaces (audit-gate-parity-*); each surface keeps its own test/
api/src/  app.ts (builds the app, never starts it) · services/ ·
          jobs/ (*.job.ts) · notifications/ · providers/ · plugins/ · core/ · domain/
          notifications/ is one file per NotificationKind and the FILE NAME is
          the persisted type — so the directory, the enum and kinds.ts are
          three spellings of one vocabulary, held together by api/test/notify.test.ts
          domain/notification/notify.ts is the one owner of *does this person want it*
          domain/host/server-metrics.ts decides WHICH of a check-in is kept and what
          each reading is called; the heartbeat pushes through app.metrics.record
          domain/alert/alerting.ts is the alert comparison, pure — no db, no clock, no app
          domain/alert/deliver.ts pages an alert's channels and closes a rule's open
          alerts when it is deactivated or deleted; domain/monitor/resolve.ts is the
          same close for a down monitor that is paused or deleted
          domain/monitor/probe.ts is the monitor's two judgments, pure: `gradeProbe` (did
          this request count — accepted codes, invert) and `nextState` (what a
          failure does: down only past `retries`, page once, `resendEvery`).
          jobs/monitor-sweep.job.ts probes every due `Monitor` from this process,
          an outside view, and is the only writer of its `@system` columns; a
          monitor is `pending` until graded, and paused ones are never picked
          (`FJS-1557`)
          jobs/release-sweep.job.ts fails a release left pending or building with no
          job behind it, every minute and once at boot from app.ts (`FJS-3861`)
          domain/notification/delivery.ts is the ONE owner of how a NotificationChannel is
          reached; `notificationChannels.test`, the alert evaluator and the `basecamp.page`
          flow node are its callers
          plugins/automations.ts is what this app contributes to orion — one node,
          `basecamp.page`, which reads the channel as the FLOW'S OWNER and hands
          it to domain/notification/delivery.ts. A dry run answers which channel it would have
          reached and moves no `lastDeliveryAt`
          domain/release/app-source.ts is the ONE reader of `App.source` — `git`, `image`,
          `inline`, parsed and normalized, and the paste box's limits (the
          machine's are outpost's, and they win)
          domain/release/dockerfile-template.ts is the two seeds a git App's own
          Dockerfile starts from (`FJS-D1555`): the FrontierJS template that
          clones the framework and links its packages, and the repository's
          file read raw off a public GitHub or Bitbucket
          domain/site/ is the site editor's Basecamp half. The editor itself
          (the `drafts` service, its three jobs, git, the ask) is
          `@frontierjs/site-kit/server` (`FJS-D2597`), installed by
          domain/site/site-drafts.ts as `app.siteDrafts`; a change to what an
          owner may do, or to a draft, a merge or an ask, is made there.
          domain/site/sites.ts is its `Sites`: a site is a static git `App`,
          who may edit it is an `AppEditor` row and no workspace
          (`FJS-D1230`), a publish is a `Deployment` whose refusals are its
          steps, and `recordKey` writes the `ApiKey` row of a preview's sign-in.
          domain/site/site-release.ts is the builder: it BUILDS NOTHING, and
          sends `/site/preview` or `/site/publish` to the App's placement,
          where Outpost builds in throwaway containers (`FJS-D1251`).
          `releaseSite` there is a developer's Deploy of a static git App too,
          whose branch comes from `app.siteDrafts.siteBranch`: the editor owns
          the clone.
          domain/site/cloudflare.ts is the workspace's upload account, its id
          read off the zone (`FJS-D1252`), asked once a build.
          An ask runs on the workspace's Anthropic `providerKey` (`FJS-D2109`,
          `anthropicStream` in providers/model/anthropic.ts), as a stream
          conduit sends: no code here holds the key.
          `http.maxBodySize` is 10 MB in app.ts for an owner's photo.
          An API App's `site/` is not a static App: a git container release
          with a volume ends with `SITE_STEP` (`release-record.ts`), sent by
          `deployment-run`'s `runAppSiteStep`, whose failure leaves the release
          a success (`FJS-D1690`).
          domain/release/release-record.ts is the ONE writer of a release's run (start,
          step, finish), called by `deployments` at the caller's standing and
          by a publish as the app
          core/credentials.ts owns both conduit ref forms — `secret:<id>` and
          `env:<NAME>`; a target carries the ref, never the material
          domain/host/provision-host.ts and domain/host/host-record.ts are run by `fli
          basecamp:create` and `fli basecamp:dns` on a LAPTOP, never by the app:
          the droplet, and Basecamp's own A record under the fleet's mark,
          each through this app's connector over domain/host/bearer-send.ts, since
          no app is booted to hold a conduit registry
          domain/release/runtime.ts is the ONE reader of how a container starts —
          App's port, volume, health path and limits, each a `docker run` flag;
          a column added there and not applied by outpost is `FJS-1605` again
          domain/release/host-port.ts is which host ports a machine's Apps
          publish, and `allocatePort`, the one allocator: `placeApp` picks the
          port when a container App lands on a machine (`FJS-D1557`), past
          what the machine's posture report says is bound (`FJS-4082`); patch
          and place refuse a taken one (`FJS-3563`)
          domain/release/variables.ts is what a container's environment IS — the
          environment's `Variable` rows with the app's own on top, snapshotted
          when a release is made and a secret read only when it is sent
          core/session-auth.ts projects this app's OWN User columns onto the
          session and owns both doors suspension is refused at
          domain/local/local-ssh.ts is the operator's own ~/.ssh/config, read on THEIR
          laptop for the import form (`servers.localSshHosts`/`localSshProbe`). It
          is off unless LOCAL_MACHINE=1 (`bun run api` sets it) and refused under
          NODE_ENV=production whatever it says (`localMachineRefusal`), and nothing
          in domain/local/ runs unless the CALLER asked that first — no check grades
          a new file there for the gate. ssh is always handed `-F` with the file
          that was listed, because ssh finds ~ through passwd and Bun through $HOME.
          The rest of the operator's machine — Claude Code chats, the registers,
          Autopilot, local git checkouts — is `packages/workbench`, which this
          package imports nothing from (`IDEAS/workbench-package.md`).
          plugins/machine-stream.ts is `/ws/stream/{source}/{id}`: a machine's
          output as it is written, relayed from an Outpost `text/event-stream`
          route through `Executor.stream()`. One SOURCES row per stream (`logs`
          is `/logs/follow`), the row graded by `$readAs` under the caller's
          `workspaceClaim` (`FJS-D1550`).
          plugins/app-archive-upload.ts is `PUT /app-archive-upload/{appId}`: an
          archive a person uploads, streamed, behind a link `appBackups.upload`
          signed; domain/backup/app-archive-import.ts checks it and puts it in
          the app's bucket as a `found` row (`FJS-D1732`).
          plugins/app-crash.ts is `POST /hooks/crash/{appId}`: a deployed app's
          crash report, answered 202 at once and fanned out by jobs/app-crashed.job.ts
          to the people and the App's `AppChannel` picks, which the App page's
          components/CrashAlerts.mesa edits. No credential (`FJS-D2358`):
          release hands the app `BASECAMP_URL` and `BASECAMP_APP_ID`
          (`basecampIdentity` in domain/release/variables.ts), and a per-App limit caps it.
          domain/workbench/workbench-preview.ts is the Basecamp half of a Workbench
          preview: an Environment (tier preview, slug wb-<slug>), a static inline App,
          its Domain and `/route`, written through each row's own service. `freeze`
          publishes the built SPA to the machine ITSELF and releases that digest (the
          files never enter a row — a built SPA is up to 180 files and every row is
          trailed); `thaw` routes back to the port; `retire` removes the rows. Its
          caller is Workbench, over a signed peer call once plan phase 3.1 lands.
          `pages` is never an agent's or a key's: `NOT_FOR_AGENTS` and `OFF_LIMITS` in
          domain/api-key/scopes.ts, proved by verify:mcp
          jobs/ is what runs unattended — a file per job, autoloaded by
          caravan from beside the app root, and the default export is the dispatch handle
          jobs/{recipe,maintenance}-run are both ways this app acts on a MACHINE —
          one shape, opposite safeguards; domain/job/outpost-run.ts is their half
          domain/backup/backup-archives.ts is an archive once it exists — the one
          delete (retention's and backups.discard's, FJS-D1494), the prune
          backup-run calls after a success, and the rescans that write
          `found` rows — the hub's (FJS-D1493) and an app's, hashed before it
          restores (FJS-D1572, jobs/app-archive-rescan.job.ts); not a job, so
          caravan loads nothing from it
          domain/backup/archive-manifest.ts is an archive's `manifest.json` —
          the key fingerprint and each file's sha256 — and `archiveRefusals`, the
          check a restore runs on the staged directory, schema graded by litestone's
          `migrationStatus()` over each staged database's own migration history
          domain/backup/hub-restore.ts is `/setup`'s *Restore a hub*: the bucket
          listed and fetched over pre-signed URLs (no row exists to be a target),
          an upload received, `restore-staged/` written only after `archiveRefusals`
          passes, and `restoreStaged`, which app.ts runs before `openSqlite` — the
          swap is `litestone restore --from-backup --force`, refused beside an Account
          domain/backup/found-replicas.ts is what the bucket still holds after a hub
          restore: `reconcileFound` sets `replicaFoundAt`/`replicaSyncedAt` on each
          App (and HubConfig) whose replica lists, and sends one `ReplicaFound` per
          workspace; jobs/restore-reconcile.job.ts runs it once, queued by app.ts
          when `restoreStaged` answered `done`
          app.ts calls litestone's `copyBeforeMigrating` between `openSqlite` and
          `apply()`: `pre-migrate/<db>--<stamp>.db` beside the database, newest three
          kept, and a copy that fails stops the boot (FJS-3907)
          jobs/app-backup-run.job.ts is the one `/backup` caller (Invariant 4) —
          the schedule's `app-backup:run`, `app-backups.take` and a release's
          `Back up volume` step all take through `takeAppBackup`; `destinationFor`
          reads `App.backupDestinationId` at SYSTEM and refuses a crossed workspace
          providers/ is who the app SPEAKS to — `index.ts` is nine (eight
          self-hosted appliances, plus `cloudSpend`, somebody else's service
          reached with a token), executor.ts and
          outpost.ts are the fleet's own, and outpost-dev.ts is this laptop
          enrolled as one of them (`bun run dev:outpost`). One folder, because FJS-D06 rules
          Provider to mean a party outside the app and Infisical is one in the
          sense Hetzner is. `hosted` on the portal entry is what separates the
          two kinds, and it is there because *unconfigured* means different
          work for each: install it and set a URL, or open an account and hold
          a key. compute/, edge/ and source/ are the vendors held as a workspace
          ACCOUNT — a `providerKey` Secret that compute/accounts.ts registers
          as `provider:<kind>:<secretId>` through `accountConnectorFor`
          (`FJS-D558`). Each connector is basecamp's policy over a conduit
          package, whose sink is its stand-in: compute/digitalocean.ts and
          compute/hetzner.ts over `@frontierjs/conduit-digitalocean` and
          `@frontierjs/conduit-hetzner`, edge/cloudflare.ts and
          platform/cloudflare.ts over `@frontierjs/conduit-cloudflare`.
          source/github.ts writes an App's deploy key and push hook to its
          repository with a fine-grained token (`FJS-D1571`), each write
          repeatable, and reads its Dockerfile (`FJS-D1573`) — the token is
          used at connect and at that read, never at a push.
          storage/ is a bucket held as a workspace `BackupDestination` row —
          the dialect is `@frontierjs/conduit-s3` (`FJS-D2429`), and
          index.ts registers each row as `storage:s3:<id>` on
          write and at boot, a credential ref and never a key; the
          connector's sink is the SigV4-verifying stand-in the tests use.
          edge/ writes only records it MARKED, and the connector is where an
          unmarked set is refused (`FJS-D560`, `FJS-D562`), so no caller can
          skip the check by forgetting it
          services/edge/ reads an edge account's zones and records beside the
          workspace's `Domain` rows (the plan), and `sync` pushes one Domain
          and its App's ingress record (the apply) — `syncStep` is the same
          push from jobs/domain-dns.job.ts, which a Domain write, a release and
          a Server crossing `online` dispatch (the last through the one tap in
          app.ts, as the app), and skips what cannot be pushed YET — an App on
          no online machine keeps its record (`FJS-D567`); the ingress addresses are
          `servingAddresses` in domain/release/runtime.ts, which only the deploy job's
          `running` mark feeds. Reads at `Domain`'s read gate — the account
          lookup is `asSystem()` confined to the workspace, since a developer
          is below `Secret`'s 5; the portal's `edge` entry reads the same lookup
          services/hub/ is the ONLY service that takes no workspace
          services/pages/ is fli's own inventory (`runnables`, `children`
          from packages/cli/core) over the workspace this API runs in — the
          pages commands declare, and fli's tools — behind
          `localMachineRefusal` and off-limits to agents and keys. /pages/ opens a page as a
          blob, and a link between two pages is posted back to that tab
          services/infra/ takes one and has no MODEL — `graph`, `launch`
          and `summary`, projections assembled from several tables, where
          storing any would be a second answer that goes stale
          services/trash/ has no model either, and it only LISTS — a
          restore goes to the row's own service, whose `remove` knows what else
          the delete did; a service whose delete has a side effect overrides
          `restore` beside it (`restoreScoped`)
          services/invitations/ holds the only two UNAUTHENTICATED methods —
          `preview` and `accept`; the token is the credential and the service
          decides everything a token cannot (`FJS-032`)
          core/mailer.ts is the one answer to whether this app can mail at all;
          no provider is a supported state and every caller says so
          core/dependencies.ts is the dependency verdict (`statusOf`, pure)
          and the npm/OSV lookup over two keyless conduit targets.
          services/dependencies/ takes `fli ws:deps --push` (`ingest`, the
          whole truth for one Project) and jobs/dependency-check writes the
          `@system` registry columns — a mirror, so a hosted Basecamp needs
          no checkout
          core/account-mail.ts delivers auth's two links — password reset and
          email verification — to SPA screens; with no mailer it logs the link
          outside production, and it never throws (a failure would tell a
          stranger which addresses are accounts)
web/src/  App.mesa · main.js · session.js · notices.js (one leaf definition the
          shell and the home screen share) · routes/ · components/ ·
          resources/ (PascalCase singular, one Resource per file — Invariant 19)
          components/NoRecord.mesa is what a DETAIL screen renders instead of a
          record, and the reason: gone, signed out, or the read failed. Every
          `[id]/` screen ends in it. `error` is the banner over a page that
          still has its row; `loadError` is why this page has none (`FJS-968`)
web/test/ verify.mjs · verify-build.mjs + preview.mjs (the built output)
cli/      config/cli.config.js (name, tenant header, dev endpoint) · src/main.js ·
          src/routes/<service>/<method>.js — the hand-written commands; every other
          command is /mcp's tool list at the key's standing · test/verify-cli.mjs ·
          dist/bcamp — the binary, which carries the routes only when built by fli cli:build
docs/     screens.md — the mock inventory, 41 of 41 built (FJS-153, closed
          2026-08-30). Four of them are a screen with a skeleton where a third
          party's numbers go — what is owed there is adapters, not UI
          providers.md — that debt, per provider: every boundary declared,
          nothing behind any of them, what wiring one costs and which drive
          assertions flip when you do
          vision.md · provisioning.md
```

---

