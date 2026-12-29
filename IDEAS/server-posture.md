---
id: server-posture
status: proposed
dated: 2026-10-05
---

# Idea — Server posture: Basecamp grades the machine, not only the app on it

**Status: IDEA.** Probed against the tree 2026-10-05, the Security route and
Basecamp's own host 2026-10-12 (`VERIFYING.md`). Do not cite this file as behavior.
Filed: [`FJS-2712`](../ISSUES_ARCHIVE.md#fjs-2712) (harden at install) ·
[`FJS-2713`](../ISSUES_ARCHIVE.md#fjs-2713) (readings, grader, screens) ·
[`FJS-2714`](../ISSUES_ARCHIVE.md#fjs-2714) (Basecamp's own host) ·
[`FJS-2715`](../ISSUES_ARCHIVE.md#fjs-2715) (a vulnerable dependency notifies nobody).

Prompted by the owner: *creating an app is no big deal; it is once it is live —
updates to the server, db pushes, backups — that it gets tricky.* This record is
the first half of that, the machine. The update flow it ends on is the hinge to
the second half.

**Posture** is the word the repo already uses for *standing against known risk*
(`ci.mjs`'s dependency posture, `IDEAS/tooling-decisions.md` 5). This is the same
question asked of a machine instead of a lockfile.

---

## What exists (probed)

| Piece | Where | Reused as |
| --- | --- | --- |
| The install, one script both ways a machine gets it | `basecamp/api/src/providers/compute/enrollment.ts` `installScript()` | **where hardening goes**: docker, caddy, bun, the cert, enrollment, `outpost.service`. Nothing else is configured |
| The one place a command runs on the box, injectable runner | `outpost/src/docker.js` `createInspector` | **where the readings go**, beside `disk()` and `volumes()` |
| Outbound reports on their own clocks, one signed POST | `outpost/src/report.js` | a fourth report, `posture`, on a slow clock |
| A report becoming a row and a screen | `/cleanup report` → `DiskUsage` → `CleanupRun` | **the shape to copy**: reading, then a run that acts and records what it did |
| A pure grader, no db and no clock, `no-data` ≠ fine | `basecamp/api/src/domain/alert/alerting.ts` | **the shape of `gradePosture`** |
| Drain / undrain on a server | `ServerStatus.draining`, `servers` service | the step before a patch that restarts docker |
| Delivery | `NotificationChannel`, `notifyPeople`, the metric store + `AlertRule` | posture failures, unchanged |
| The outside view | `IDEAS/uptime-monitoring.md` probes from the Basecamp process | the same vantage for the port probe |

**What is absent:** no firewall, no unattended upgrades, no sshd settings, no
provider cloud firewall at provision, and no reading of any of it. The heartbeat
carries `outpost_version` and nothing about the OS.

### Found while probing

- **Docker gets around a host firewall.** A published port is DNAT'd in
  PREROUTING and forwarded through Docker's own chains. ufw's INPUT rules never
  see it. `docker.js` publishes an app with no hostname on every interface
  (`FJS-D565`, deliberately, until `FJS-D930` lands), so adding ufw alone would leave that port open while
  `ufw status` reads closed. Filtering belongs on the forward hook, or at the provider.
- **`outpost.service` runs as root with no sandboxing**: no `User=`, no
  `ProtectSystem`, no `NoNewPrivileges`. Docker access is root-equivalent anyway,
  so the gain is in narrowing what a compromised Outpost can write, not in the user.
  [`FJS-1761`](../ISSUES_ARCHIVE.md#fjs-1761).
- ~~**The install is unpinned**~~ — closed, [`FJS-1762`](../ISSUES_ARCHIVE.md#fjs-1762).
- ~~**Nothing installs or checks time sync**~~ — closed: the install sets up
  `chrony`, [`FJS-1763`](../ISSUES_ARCHIVE.md#fjs-1763). `time.synced` still grades it.

---

## Prior art

| Who | Model | What transfers |
| --- | --- | --- |
| [Laravel Forge](https://laravel.com/forge/docs/servers/security.md) | hardens at provision | ufw deny-all + 22/80/443, key-only SSH, fail2ban, weekly `unattended-upgrades`. The default floor |
| [Coolify server patching](https://coolify.io/docs/core/infrastructure/servers/server-patching) | checks, a person applies | weekly check + notify, update per package or all. Warns that a docker update restarts every app |
| [dev-sec](https://github.com/dev-sec/ansible-collection-hardening) (`devsec.hardening` + InSpec `linux-baseline`/`ssh-baseline`) | hardening paired with a check | **every hardening step has a control that grades it** — the pairing this design keeps |
| [CIS / Ubuntu USG](https://ubuntu.com/security/certifications/docs/cis) | hundreds of rules, L1/L2 | a catalog to draw controls from, not the product; USG needs Ubuntu Pro |
| Lynis | agentless, a hardening index | a cheap second opinion run on demand |
| [Wazuh SCA](https://documentation.wazuh.com/current/user-manual/capabilities/index.html), osquery + Fleet | agent reports, server grades | **the split Outpost/Basecamp already have** |
| docker-bench-security, Trivy | Docker CIS checks; image CVEs | containers are surface too; later phase |
| [Vigil](https://github.com/VigilOSS/Vigil) (Apache-2.0, read 2026-10-12) | AI pentest harness: specialist agents in a Kali container, each finding verified by a second agent | **an attacker's view, not a posture check** — run by hand, under authorization, against Basecamp's own surface. Never a dependency: it needs a cyber-cleared model and a person approving each exploit |

---

## Design

### Outpost reads, Basecamp grades

The Outpost reports **facts** and never a verdict. What a machine *should* look
like is derived from Basecamp's rows — which apps it runs, which have a
hostname, where Basecamp itself is — so a grader on the box would be a second
owner of that, and a stale one until the Outpost is upgraded.

**`inspector.posture()`** in `docker.js`, every command an argv array:

| Group | Reading | Source |
| --- | --- | --- |
| os | id, version, codename | `/etc/os-release` |
| patching | running vs newest installed kernel, reboot-required (+ since when), pending updates and how many are security | `uname -r`, `/var/run/reboot-required`, `apt-get -s upgrade` |
| patching | unattended-upgrades enabled, last run | `apt-config dump`, its log |
| versions | docker, caddy, bun | `--version` |
| network | listening sockets with address and process | `ss -tlnpH` |
| network | published container ports with host ip | `docker ps --format` |
| network | firewall ruleset, the forward drop and its exposed set | `nft -j list ruleset` |
| ssh | effective config subset: `passwordauthentication`, `permitrootlogin`, `pubkeyauthentication`, `maxauthtries` | `sshd -T` |
| ssh | authorized key fingerprints per user | `ssh-keygen -lf` |
| accounts | uid-0 users, `NOPASSWD` sudo rules | `/etc/passwd`, `/etc/sudoers.d` |
| runtime | time sync active, offset | `timedatectl show` |
| runtime | outpost unit exposure score | `systemd-analyze security outpost --json=short` |
| runtime | privileged containers, `docker.sock` mounts | `docker inspect` |
| files | `/etc/basecamp` modes, cert expiry | `stat`, `openssl x509 -enddate` |

A reading whose command fails is **`unknown`**, not absent and not passing. That is
`alerting.ts`'s *no-data ≠ resolved*, for the same reason.

**Reported** by `report.js` as `post('/posture', 'report', …)` on a slow clock
(6h, plus once at start) and on demand through a signed `POST /posture` for the
screen's *check now*.

### `domain/host/posture.ts` — the one grader

`gradePosture(readings, declared) → Control[]`, each
`{ id, group, ok: true|false|'unknown', severity, message }`. It is pure and
exported, and it is where the tests go.

**`declared` is derived, never typed in:**

- **Expected listening set** = 22 (or `Server.sshPort`), 80, 443, 8180 (8181 when
  the static origin is on), plus the port of each app on this server that **declares raw-port
  exposure** (`FJS-D930`). Every other app must be on loopback only. Anything else listening on a public address is a finding by name.
- **The command port's allowed source** = Basecamp's own egress address.
- **Authorized keys** = every public key in the `sshKey` `Secret` that
  `Server.sshKeyId` names: its public key lines, and the public half of an
  OpenSSH private key. A key on the box Basecamp does not know is a finding. A
  box several people reach holds each person's public key line in that Secret.

Controls start as a short list, each a line in the code with its CIS or dev-sec id
in a comment:

`ssh.password-off` · `ssh.root-key-only` · `ssh.unknown-key` ·
`net.firewall-default-deny` · `net.unexpected-listener` ·
`net.container-public` (published on `0.0.0.0`, undeclared, and not dropped
on the forward hook) · `net.caddy-admin-loopback` · `patch.security-pending` ·
`patch.auto-updates-on` · `patch.reboot-pending` (graded on age) · `os.eol` ·
`time.synced` · `outpost.sandbox` · `outpost.cert-expiry` ·
`accounts.extra-uid0` · `accounts.docker-group` (CIS Docker 1.2.2) · `docker.privileged`.

### The outside view

The box can misreport, and Docker can make it misreport innocently. Basecamp
also **connects from outside** to the server's public address on a fixed list of
ports (the expected set plus common leaks: 2019, 2375, 3000–3999, 5432, 6379,
8000–8999), on the uptime monitor's vantage. Where the server has a provider
(`providerKind` hetzner/digitalocean), it also **reads the cloud firewall** through
the existing Conduit target.

A port that answers from outside and is not in the expected set is the strongest
finding this design produces. `net.reachable-unexpected` is graded from this probe
and never from the box's own readings.

### Storage and delivery

- **`ServerPosture`** — one row per report: `serverId`, `at`, `readings Json`,
  `controls Json`, `failing Int`. Pruned by `retention.job.ts` like `MetricPoint`.
- A control changing state writes a **`ServerEvent`**, `posture_failed` or
  `posture_restored`, naming the control. That is the history that answers *when
  did this stop holding*. No new event model.
- `server.posture.failing{serverId}` goes into the metric store, so an `AlertRule`
  covers thresholds unchanged. A new notification kind `posture_failed` follows
  `server_unreachable`'s two addressees.
- **A failing control never refuses a deploy.** It is a warning on the server row
  and a notification. Refusing deploys on an sshd setting would turn a hygiene
  finding into an outage (*ergonomics vs. strictness*: strictness follows what the
  mistake destroys).

### Where it is seen — the Security route

A Posture tab on one server page answers *is this box sound*. Nothing answers
*which of my boxes is not*. **`/security/`** does, and it covers a workspace's machines
and its code together, because an operator asking whether they are exposed means both:

- **Machines, worst first** — one row per server: failing controls, `unknown`
  controls, and the age of the last report. A report older than twice its interval
  reads **stale**, never clean. Findings from the outside probe sort above
  everything the box reported about itself, because they are the strongest evidence.
  A row opens the server's Posture tab, where *Check now*, *Harden* and the patch run
  live. This screen reads; acting stays on the server page, at the gate the action
  already has.
- **Code** — the `vulnerable` count from `Dependency`, linking to `/dependencies/`
  filtered to it. The advisories are already there, and the push is the
  `dependency_vulnerable` notification kind, sent when an installed version
  first gains an advisory and not again each day
  ([`FJS-2715`](../ISSUES_ARCHIVE.md#fjs-2715)).

The route reads `ServerPosture` and `Dependency` at the caller's level. Both are
workspace-scoped, so the tenancy block keeps a workspace to its own rows without
the screen doing anything.

### Basecamp's own host

**The box most worth grading is the one this design never reaches.** Ring 0
(`fli deploy`) installs Basecamp, and no Outpost runs there, so nothing ever
reads that box ([`FJS-2714`](../ISSUES_ARCHIVE.md#fjs-2714)). It is also the box with
`ENCRYPTION_KEY`, every workspace's `Secret` rows and the command key for the whole
fleet. The API runs in a container, which cannot see the host's `sshd -T` or its
nftables ruleset, so the readings must come from outside the container.

**The host's fleet Outpost carries the readings** ([`FJS-D1241`](../DECISIONS.md#fjs-d1241)).
`fli deploy` enrolls the box as the `basecamp-host` Server row (`FJS-D1191`), and
`08b-outpost` writes `OUTPOST_HOST_DB_PATH` and `OUTPOST_HOST_ENV_PATH` into its
`outpost.env` on every deploy, restarting the Outpost only when a line changed.
Its posture report then carries `host_files` beside the fleet readings. One reader
per box. The cost is that the hub's reading depends on that row, so under
`--no-outpost`, or before the installation has exactly one workspace, nothing
reads the box and `/hub/security/` says so.

**Some controls only the host has:** `hub.backup-recent` (the newest `Backup`
row, graded on age, in process) · `hub.key-escrowed` (a person's attestation
that a copy of `ENCRYPTION_KEY` is kept off the box, bound to the key by
digest, in process — `FJS-D1497`) · `hub.db-mode` and `hub.env-mode` (the database
volume and the file holding `ENCRYPTION_KEY` are not world-readable, from the
reading) · `hub.app-url`, `hub.api-url` and `hub.mailer` (the env the install
is reached at and mails through: a localhost URL under production, an http API
URL enrollment refuses, no mailer or a `MAIL_FROM` at `@localhost`, in process).
A setting that already refuses itself under production is not graded
again: `localMachineRefusal`, devtools with no gate, and a missing `ENCRYPTION_KEY`
each stop the boot, so a control for them could never fail.

**The outside probe needs a vantage that is not on the box.** Basecamp probing its
own public address goes out and comes straight back to the same machine, so it
proves nothing. An enrolled fleet Outpost probes the host instead. With no fleet
machine, `net.reachable-unexpected` is `unknown` and the screen says why.

**The host is graded and never acted on through ring 2.** *Harden* and the patch run
are refused on it: draining the plane drains the thing running the drain, and
*the plane never upgrades itself through ring 2* (`IDEAS/deploy-plane.md`). Its fixes go
through ring 0. The screen shows the `fli deploy` command to run. A *remedy*
(`FJS-D2094`), safe to repeat and restarting no app, is the one exception: it runs on the host too.

**`/hub/security/`** shows the host's controls under the same grading and states as
`/security/`, behind `isSystemAdmin` like every other `/hub/` screen. It is a second
route, not a section of `/security/` ([`FJS-D924`](../DECISIONS.md#fjs-d924)). It
draws the `basecamp-host` row's own grade with the `hub.*` controls, graded on read
from the same report, ahead of it.

### Harden at install, each step paired with a control

Added to `installScript()`:

| Step | Control it satisfies |
| --- | --- |
| `unattended-upgrades`, security origin only, **`Automatic-Reboot "false"`** | `patch.auto-updates-on` |
| sshd drop-in `/etc/ssh/sshd_config.d/10-basecamp.conf`: password off, root `prohibit-password`, `MaxAuthTries 3` | `ssh.*` |
| nftables ([`FJS-D928`](../DECISIONS.md#fjs-d928)): input default drop, allow the expected set, 8180 from Basecamp only; a forward chain in the same table dropping a DNAT'd connection whose host port is not in its `exposed` set | `net.*` |
| `chrony` | `time.synced` |
| `outpost.service`: `NoNewPrivileges`, `ProtectSystem=strict` with `ReadWritePaths` for its own dirs, `PrivateTmp` | `outpost.sandbox` |
| provider cloud firewall, created by `server-provision.job.ts` with the server | `net.reachable-unexpected` |
| Docker and Caddy pinned to a major by apt preference; the versions beside `BUN_VERSION` in `enrollment.ts`, installed versions reported in the heartbeat ([`FJS-D931`](../DECISIONS.md#fjs-d931)) | — |
| No fail2ban ([`FJS-D929`](../DECISIONS.md#fjs-d929)) | — |

**The pairing is a test**: every control marked `hardenedAtInstall` names a marker
the install script contains, and `installScript()` contains no hardening marker
without a control. Without that test, the script and the grader are two
statements of one setting and drift apart.

An imported machine, or one enrolled before this lands, gets a **Harden** action
on its server page. It runs the same steps through the Outpost, shows the diff of
findings before and after, and is never automatic. Basecamp did not build that box.

### Patching: automatic for security, by hand for anything that restarts

- **Security updates apply themselves** (unattended-upgrades, as Forge does). They
  do not reboot and they hold back docker.
- **Everything else is shown, then applied on a click**, as Coolify does. That
  covers a kernel, a pending reboot, docker, caddy and the release upgrade.
  `patch.reboot-pending` turns from `low` to `high` severity after a set number of
  days.
- **The click is a run**, a `MaintenanceRun` of kind patch (`FJS-D825`): `server-patch.job.ts` drains the
  server, has the Outpost run `apt-get upgrade` (a signed `POST /system/upgrade`, the
  argv owned by the Outpost and not a caller string), reboots if required, waits for
  the heartbeat, re-reads posture, undrains, and records **what was upgraded,
  from what version to what**. That record is a row because *what changed on this box
  last Tuesday* is the question the next incident asks.
- **One server running an app means draining takes it down.** The screen says that
  before the click, with the apps that will be down.

---

## The nine

1. **Origin.** The expected state is derived from rows Basecamp already holds. The
   one second statement is install step vs. control, and the pairing test closes it.
2. **Concept.** One noun, *posture*, already in the repo with this meaning. The
   readings are a *report* (the Outpost's word) and the patch is a *run* (the
   cleanup word). The patch run widens `CleanupRun` into `MaintenanceRun`
   (`FJS-D825`).
3. **Complexity.** It belongs to the problem: CIS, dev-sec and Wazuh SCA all
   converged on *an agent reports, a server grades, each control pairs with a fix*.
4. **Predictability.** It copies the disk report's path and the alerting grader's
   purity. Nothing here behaves unlike its sibling.
5. **Derived.** The listening set, the allowed source and the known keys are derived.
   The controls are code, not a table, because each one is a reading plus a rule.
6. **Owner.** Commands → `createInspector` (exists). Grading → `domain/host/posture.ts`
   (new, beside `alerting.ts`). Delivery, metrics, events → existing owners.
7. **Boundary.** One signed report and two signed routes, snake_case on the wire like
   the others. The upgrade argv is the Outpost's, so no caller text reaches a shell.
8. **Failure.** It warns and never refuses. An unknown reading is distinct from a
   pass. The patch run is the only destructive step and it is gated (`@gate(5)`,
   drain's level) and confirmed with a named list of affected apps.
9. **Silence.** *What must stay true:* a machine that stopped reporting posture never
   reads as clean. *What fails when it stops:* the grader marks every control
   `unknown` past twice the interval, with a test, and the server row shows the age.
   *Install and grader agreeing:* the pairing test. *The box lying:* the outside
   probe, which needs nothing on the box.

Adjudications in tension: *ergonomics vs. strictness* (warn, not refuse; above),
and *batteries vs. smallness*. The Outpost grows a read-only inspector method and
two routes, which stays severable inside the one file that already runs commands.

**Tier:** Assessment. Every question is ruled; nothing blocks a phase.

---

## Phases

### Phase 0 — Read the box before writing the reader

Goal: every reading's real output, captured, and the tree re-checked against
§ What exists.
Done when: `packages/outpost/test/fixtures/posture/` holds one capture per row of
the readings table, from a fresh enrollment image, with the commands that need
root or fail marked.

- [ ] 0.1 Run each readings command on a fresh box from `server-provision.job.ts`
  (a droplet-hour, the owner's call) and on the dev host; save the outputs as
  fixtures and note which ones exit non-zero, because those grade `unknown`.
  - Dev-host half captured 2026-10-13: `packages/outpost/test/fixtures/posture/dev-host.json`
    by `capture.mjs` beside it, Ubuntu 22.04, systemd 249, as uid 1000. The
    fresh-image half, as root on 24.04, is still owed.
  - **A missing binary THROWS.** `Bun.spawn` raises ENOENT (caddy and chronyc here)
    rather than exiting 127, and `spawnRun` does not catch it, so 1.2 catches it
    and grades `unknown` or one absent tool fails the whole report.
  - **Everything that grades the box's defenses needs root**: `nft`, `iptables`,
    `sshd -T` ("no hostkeys available"), `/root/.ssh` and `/etc/sudoers` all
    refuse uid 1000. The Outpost is root today; if 4.4's sandbox ever adds `User=`,
    those controls go `unknown` together.
  - **`systemd-analyze security --json` needs systemd 250.** The fleet image is
    24.04 (255); an imported 22.04 box refuses the flag, so `outpost.sandbox` is
    `unknown` there unless 1.2 parses the text table.
  - **`docker ps` reports ports as a human string**, `0.0.0.0:8090->80/tcp,
    [::]:8090->80/tcp`, and the same app is public on IPv6 as well. `DOCKER-USER`
    is an IPv4 chain, which is why 4.3's drop is an `inet` forward chain: one
    rule covers both families.
  - **`/var/run/reboot-required` can name a kernel that will never boot**: it
    lists `linux-image-5.15` while 6.8 HWE runs. Graded on age alone,
    `patch.reboot-pending` would rise to `high` and stay there, so it compares the
    package against the running kernel's series.
  - `timedatectl show` has `NTPSynchronized` but no offset; the offset is
    `chronyc -c tracking`, which the install provides. `apt-get -s` works
    unprivileged with `Debug::NoLocking=1`.
- [x] 0.2 Re-probe the tree for the rows this plan leans on.
  - `CleanupRun` is still `CleanupRun`: `FJS-D825`'s `MaintenanceRun` is ruled and
    unbuilt, so it is step 5.1.
  - `Dependency` has no vulnerable column. The count is derived from
    `advisories`, keyed by installed version, which is what 1.9 reads.
  - `Server.sshKeyId` names one `ssh_key` `Secret`, as `declared` assumes.
  - Outpost has no posture code and Basecamp has none outside the word.

### Phase 1 — Readings, grader and screens, read-only

Goal: every fleet machine reports posture and `/security/` ranks the workspace's
machines and code ([`FJS-2713`](../ISSUES_ARCHIVE.md#fjs-2713), [`FJS-2715`](../ISSUES_ARCHIVE.md#fjs-2715)).
Done when: a fresh DigitalOcean box enrolled today shows `net.firewall-default-deny`
and `ssh.password-off` failing (or `ssh.password-off` passing, if the image already
ships it that way — that is worth knowing too), and it sorts to the top of
`/security/`.

- [x] 1.1 The raw-port exposure declaration on `App` (`FJS-D930`), the half the
  grader reads. An app with no hostname that does not declare it is an
  unexpected listener, which until 3.1 is the truth.
- [x] 1.2 `inspector.posture()` in `docker.js`: the readings table, every command
  an argv array, a failing command `unknown`; tested against the 0.1 fixtures.
- [x] 1.3 The `posture` report in `report.js` (6h, plus once at start) and the
  signed `POST /posture` for *check now*.
- [x] 1.4 `domain/host/posture.ts`: `gradePosture` and the derived `declared`, with the
  test that a report older than twice its interval grades every control `unknown`.
- [x] 1.5 `ServerPosture`, the report endpoint, `posture_failed`/`posture_restored`
  `ServerEvent`s, the `server.posture.failing` metric and its retention.
- [x] 1.6 The `posture_failed` notification kind, with `server_unreachable`'s two
  addressees.
- [x] 1.7 The Posture tab on the server page.
- [x] 1.8 `/security/`: machines worst first, outside findings above the box's own,
  stale never clean, plus the vulnerable count linking to `/dependencies/`.
  - Built under `FJS-2713`. `App.exposesPort` is the declaration; the card on the
    server page is a section, not a tab, because the page has none. Outside
    findings have nothing to sort above until 3.2. `ssh.unknown-key` reads a
    public key out of the `sshKeyId` Secret's data, so a Secret holding only a
    private key grades it `unknown`. The `--json=short` overall score is
    unconfirmed on 255; 1.2 falls back to the text form's exposure line.
- [ ] 1.9 The `dependency_vulnerable` notification, sent once when an installed
  version first gains an advisory.

### Phase 2 — Basecamp's own host

Goal: the box holding `ENCRYPTION_KEY` is graded ([`FJS-2714`](../ISSUES_ARCHIVE.md#fjs-2714)).
Done when: `/hub/security/` draws the `basecamp-host` row's report with the `hub.*`
controls beside its fleet ones and `hub.backup-recent` fails on an installation
with no backup (`api/test/posture.test.ts`), and a `fli deploy` with
`outpost: true` shows a real box's `hub.db-mode` and `hub.env-mode` graded. The
`bun run image:up` stack runs no Outpost, so it cannot be the proof.

- [x] 2.1 ~~The Outpost's report-only mode~~ — built, then deleted by 2.2 (`FJS-D1241`).
- [x] 2.2 Fold the host readings into the fleet Outpost (`FJS-D1241`): `08b-outpost`
  passes `OUTPOST_HOST_DB_PATH`/`OUTPOST_HOST_ENV_PATH` into the `basecamp-host`
  install, `/hub/security/` grades that row with the `hub.*` controls, and 2.1's
  report-only mode, `hostReportKey`, the `outpost-host` principal and 2.3's
  nullable `serverId` are deleted.
- [x] 2.3 ~~`ServerPosture` rows with `serverId` null~~ — built, then deleted by 2.2.
- [x] 2.4 `hub.backup-recent`, `hub.db-mode` and `hub.env-mode`.
- [x] 2.5 `/hub/security/` behind `isSystemAdmin` (`FJS-D924`), refusing *Harden*
  and the patch run and showing the `fli deploy` command instead.

The 2.2 detail and Phase 2's four answered questions moved verbatim to
[`docs/plan-done.md`](../docs/plan-done.md#ideasserver-posturemd). The real-box half of
*Done when* is not recorded as run; its blocker cleared when `OUTPOST_VERSION` in
`enrollment.ts` reached 0.1.6.

### Phase 3 — The outside view

Goal: what answers from outside is graded from outside.
Done when: an app declaring raw-port exposure is reported reachable on its port
from outside and one that does not is refused, and the host is probed from a
fleet Outpost rather than from itself.

- [ ] 3.1 Every published port binds `127.0.0.1` and a declared raw port is
  published on every interface (`FJS-D930`, amending `FJS-D565`), with
  `verify-docker.mjs` asserting both.
- [ ] 3.2 The port probe from the uptime monitor's vantage, grading
  `net.reachable-unexpected`.
- [ ] 3.3 A fleet Outpost probes Basecamp's own host; with no fleet machine the
  control is `unknown` and the screen says why.
- [ ] 3.4 The provider cloud firewall read through the existing Conduit target.

### Phase 4 — Harden at install, and the Harden action

Goal: a box Basecamp builds grades clean, and one it did not can be brought there
on a click ([`FJS-2712`](../ISSUES_ARCHIVE.md#fjs-2712)).
Done when: the phase-1 box after *Harden* grades clean, and the outside probe agrees.

- [x] 4.1 `unattended-upgrades`, security origin only, no automatic reboot.
- [x] 4.2 The sshd drop-in.
  - Written only where an `authorized_keys` holds a key, so a pasted install
    cannot lock a password-only box's owner out; that box grades `ssh.*` failing.
- [x] 4.3 The nftables ruleset and the forward drop (`FJS-D928`).
  - Its own `inet basecamp` table, loaded by `basecamp-firewall.service`. The
    forward chain (`FJS-2772`) runs at priority -1, before Docker's, and drops
    a DNAT'd connection unless `ct original proto-dst` is in the `exposed` set,
    because after DNAT the destination port is the container's. That set is
    the Outpost's: `/deploy` carries `exposes_port`, the container is labeled
    `fjs.exposed-port`, and every `/deploy`, `/stop` and Outpost start refills
    the set from the labels. A firewall unit restarted alone empties the set
    until the next of those.
- [ ] 4.4 The `outpost.service` sandbox ([`FJS-1761`](../ISSUES_ARCHIVE.md#fjs-1761)).
- [ ] 4.5 Docker and Caddy pinned to a major, the versions in `enrollment.ts`,
  installed versions in the heartbeat (`FJS-D931`).
- [ ] 4.6 The provider cloud firewall, created by `server-provision.job.ts`.
- [x] 4.7 The pairing test: every `hardenedAtInstall` control names a marker in
  `installScript()`, and no marker is without a control.
- [ ] 4.8 The *Harden* action through the Outpost, showing findings before and
  after, never automatic.
  - The `basecamp-host` row is a fleet machine now (`FJS-D1241`), so the action
    refuses that row by `HOST_SLUG` or it acts on the plane through ring 2.
- [ ] 4.9 Remedies (Q14): a `remedy` id on a control, the Outpost's signed
  `POST /system/remedy/:id` with the argv in its own table, and a *Fix* button
  on `/security/` and `/hub/security/` that confirms, runs, and re-reads posture.
  - The Outpost lists its remedy ids in the posture reading; Fix shows only for a
    listed id, so an older Outpost keeps the prose rather than a 404 button.
  - The body is empty: no path or argument comes from the request; `hub.*-mode`
    paths come from the Outpost's own `hostFiles`. A test sends one and it is ignored.
  - Each argv runs through `/exec`'s `systemd-run` path (`FJS-D602`), not a
    second spawn; the click is announced and audited through the existing owner.
  - One test pins the table: ids match `posture.ts` both ways, no argv holds
    `sshd`, `nft`, `docker`, `reboot` or `apt-get upgrade`, each runs twice clean.
  Done when: a box with chrony stopped grades `time.synced` failing, one click
  turns it passing, and an id outside the table is refused by the Outpost.

### Phase 5 — The patch run

Goal: anything that restarts is applied by a person and recorded.
Done when: a box with `reboot-required` is drained, upgraded, rebooted, back online,
undrained, and the run row lists the packages.

- [x] 5.1 Widen `CleanupRun` into `MaintenanceRun` with a `kind` (`FJS-D825`); a patch run's payload is `upgrades`, `[{ package, from, to }]`.
- [x] 5.2 The Outpost's signed `POST /system/upgrade`, its argv the Outpost's own, and `POST /system/reboot`, scheduled a few seconds after it answers. Both refuse on Basecamp's own machine and from a non-root Outpost.
- [x] 5.3 `server-patch.job.ts`: drain, upgrade, reboot if required, wait for the
  heartbeat, re-read posture, undrain, record each package from and to.
- [x] 5.4 The screen: what is pending, the apps a drain takes down, and
  `patch.reboot-pending` rising to `high` with age.

### Phase 6 — Second opinions, on demand

Goal: a check this design did not write.
Done when: each runs from the server page and its result is stored beside the
posture report.

- [ ] 6.1 Lynis hardening index.
- [ ] 6.2 docker-bench-security.
- [ ] 6.3 Trivy over the images in use.
- [ ] 6.4 An authorized Vigil engagement against Basecamp itself, run by hand.

### Phase 7 — Advisories against the stack's own components

Goal: a published advisory against Bun, Docker, runc, containerd, Caddy or
Litestream at the version a machine runs fails a posture control on that machine.
Done when: a box held at an old Bun and an old Caddy grades
`patch.component-advisories` false and names the advisory ids, and a lookup that
did not answer grades `unknown`.

Scope is the stack, not app runtimes: no Node, no PHP. A Bun inside an app
container counts, because that Bun is what the app runs, its `bun:sqlite`
included. Host findings stay posture: `Dependency` and the Code card remain
codebase npm only (§ Where it is seen). Trivy (6.3) answers the same question
with a scanner per box; this phase hand-maps four names to OSV and two to GitHub
repository advisories instead, and the mapping table is the part that has to
stay true.

Probed 2026-10-27 against `api.osv.dev/v1/query`: Go `caddyserver/caddy/v2`@2.6.0
24, `docker/docker`@24.0.0+incompatible 16, `opencontainers/runc`@1.1.0 20,
`benbjohnson/litestream` 0. npm `bun` 2, but that package is the installer
wrapper and not the runtime; GitHub's `oven-sh/bun` repo advisories returned 3
(Q8). SQLite has no upstream OSV ecosystem; NVD's CPE `sqlite:sqlite`@3.45.1
returned 7 (Q9).

- [x] 7.1 The component table, one typed module: component → (source, package,
  which `versions` key carries it), in `domain/host/components.ts`. Docker comes
  from moby's repository advisories (Q10), not OSV. `verify:advisories` asks each
  row of its live source at a known-old version; `posture.test.ts` holds the
  range reading.
  - **Repository advisory ranges are hand-written.** Comma is AND or OR, a list
    of `<=` bounds is one per release line, and `>= 1.12` closes only in
    `patched_versions`, so the reading uses both fields. At 29.8.0 moby names
    GHSA-7cfq-22r6-qp73 and GHSA-6m9p-4h64-m6vh, fixed in 29.8.2; this dev host
    runs 29.8.0.
- [x] 7.2 Outpost readings: `versions` gains `runc` and `containerd` from
  `docker version`'s `Server.Components` (no new command), `litestream` from
  `litestreamBin`, and `sqlite` per distinct Bun from `select sqlite_version()`.
  Each app container's Bun is read from the binary, not the `oven/bun` tag,
  because a tag can float.
  - Done 2026-12-28 (`readVersions`, `readBunContainers` in `docker.js`). The
    app Buns arrive as `versions.bun_containers`, `[{ name, bun, sqlite }]`. A
    container's SQLite is asked of a throwaway container of its image, once per
    Bun version the box does not run, because a script under `docker exec` counts
    against the app's memory limit. Reaches a machine with the next Outpost release.
- [x] 7.3 Widen `checkNames` in `core/dependencies.ts` to take an ecosystem, so
  OSV has one caller. The lookup runs at ingest, keyed by (component, version),
  so fifty machines on one Bun ask once.
  - Done 2026-12-28. `osvRecords` is the one OSV caller, under `checkNames` and
    `checkComponents` both; GitHub is `provider:github-advisories`
    (`GITHUB_ADVISORIES_URL`). An answer is held an hour in memory, a failure five
    minutes, and a report waits at most 8 s before it is stored `unknown`.
- [x] 7.4 `patch.component-advisories` in `posture.ts`, beside
  `patch.security-pending`: false names the ids; an unanswered or unmapped lookup
  is `unknown`, never ok. It fires through `posture_failed`, not a new kind.
  - Done 2026-12-28 (`component-advisories.test.ts`). An Outpost older than 7.2
    is graded on its three versions and the message names what it did not report.
    A version the machine could not read is `unknown`. Each finding carries its
    own severity and fixed release; the control is `medium`, raised to `high` by
    a high or critical one.
    A control that lists findings fires again when it names one the last known
    grade did not (`postureChanges`): a flip alone would tell nobody about a
    second advisory on a machine nobody has patched yet.
- [x] 7.5 The Posture tab lists each component's version with its advisory ids,
  and the `/security/` machine row counts them.
  - Done 2026-12-28. The rows are the control's own `components`, stored with it,
    so no column was added and 8.2 has its place.

### Phase 8 — Known exploited, beside severity

Goal: an advisory being exploited in the wild reads differently from one that
is only severe, on both the codebase and the machine side.
Done when: a `Dependency` at a version whose advisory aliases a CVE in CISA's
Known Exploited Vulnerabilities catalog shows it as exploited on
`/dependencies/`, and its notification says so in the subject.

Severity and exploitation are two signals, and the OSV check carries only the
first (prompted by Cloudflare's Zero Wire, 2026-11-03, which grades briefings
on both). KEV is a free JSON feed of CVE ids, so this is a join against the
`aliases` each stored `Advisory` already carries (`core/dependencies.ts`), not a
new scanner. Zero Wire itself has no API, so it is a source to link to, never
one to read.

**`exploited` is `true`, `false` or `unknown`**, and `unknown` whenever the KEV
list has never answered or the advisory has no CVE alias (a GHSA-only id, or a
7.1 source that carries none). A missed exploit is a missed urgent patch, so a
gap reads `unknown` — the same guard `advisoriesUnknown` keeps for OSV.

- [ ] 8.0 Probe the KEV feed's shape (`vulnerabilities[].cveID`, `dateAdded`)
  and size.
- [ ] 8.1 A `provider:kev` row in `dependencyTargets()` and a daily fetch beside
  the OSV check. The last good list is kept in one named row with its
  `checkedAt`, so a failed fetch serves it and says how old it is.
- [ ] 8.2 Each stored advisory gains `exploited` and KEV's `dateAdded`, on
  `Dependency.advisories` and on 7.4's component findings alike, after 7.3
  gives OSV one caller. Stored rather than derived on read because it is the
  snapshot 8.3's before/after diff compares, as `advisories` is today.
- [ ] 8.3 A known advisory turning exploited notifies once more, through the
  diff in `refreshDependencies` and the existing `DependencyVulnerable`, since
  that change is the one a person acts on.
- [ ] 8.4 What fails when it stops: a unit test (`unknown` on a KEV outage,
  `true` on an alias hit, a re-notify only on false → true) and a live shape
  check beside 7.1's `verify:advisories`.

### Phase 9 — Posture from a terminal

Goal: a person reads a box's grade, its pending updates included, from the CLI,
and a box on an old Outpost fails a control.
Done when: `fli basecamp:posture` against yuma's Basecamp prints yuma's
controls with the report's age, a server with no report prints `unknown`, and a
Server whose `outpostVersion` is below `OUTPOST_VERSION` grades
`outpost.version-behind` false.

The CLI prints the grade Basecamp stored and grades nothing itself, so
`posture.ts` stays the one grader. A flag on `deploy:doctor --remote` would
have been a second grader over ssh, and one on `fli top` would have mixed a
six-hour-old report with live `/proc` numbers. `decision-rules` 2026-11-03 ran
this at confidence 2. If a box ever cannot reach its Basecamp, a `--ssh`
fallback goes on the same command, not a new one.

- [x] 9.0 Find what moves a running Outpost to a new `OUTPOST_VERSION`: the
  unit's `ExecStart` pins it, and `fli outpost:install` answers an `online` row
  with nothing run. That path is the control's `fix:` line.
  - Done 2026-11-03: re-enrolling moves it. `issueEnrollment` takes any row,
    and the install it hands back rewrites the unit at the pinned version.
    The install ended in `enable --now`, which left a running Outpost on the
    old version holding the key Basecamp had just replaced (`FJS-3935`, fixed:
    `enable` then `restart`). No person could reach it for an enrolled box: the
    Servers page offered the command only while `outpostPublicKey` is null.
    `FJS-D1820` opens that door (9.0b).
- [x] 9.0b A *Re-enroll this machine* action on `servers/[id]/index.mesa` for
  every enrolled box (`FJS-D1820`): the same command block, its copy saying the
  command restarts the Outpost and replaces its key. A `verify:screens` step
  that an enrolled row shows it is what fails when it stops.
  - Done 2026-11-03: `#server-reenroll` in the actions row opens the block as
    `#reenroll`. Issuing changes nothing on the row, because the key is replaced
    only when the token is redeemed at `/enroll`. The drive enrolls a seeded box
    through that route, then checks Re-enroll hands over a fresh command. That
    run also fixed the drive's backup delete, which had picked the newest good
    backup that 2202d14ed now refuses.
- [x] 9.1 `outpost.version-behind` in `posture.ts`, beside `outpost.cert-expiry`.
  Its `fix:` names 9.0b's action.
  `declaredFor` takes the expected version (`OUTPOST_VERSION`, `enrollment.ts`)
  and the Server's stored `outpostVersion`. Behind is false and names both
  versions, equal or ahead is true, and no stored version is `unknown`. It fires
  through `posture_failed`, not a new kind.
  - Done 2026-11-03: severity medium, compared with `Bun.semver.order`. A fleet
    control may now carry `fix`, and the server screen's posture table shows it
    on a failing row, as `/hub/security/` does.
- [x] 9.2 `posture.test.ts` rows for behind, equal and missing.
- [x] 9.3 One posture reader in `packages/cli/core/basecamp.js`. It reads
  `serverPostures.latest` and `fleet` for fleet machines and `hub.hostPosture`
  for Basecamp's own box, which is not a `serverPostures` method (`FJS-D1751`).
  Check that a `BASECAMP_API_KEY` caller passes both gates.
  `IDEAS/deploy-posture.md` 4.2 reuses this reader.
  - Done 2026-11-03: `readPostures` and `readPosture`. A workspace admin's key
    reads `fleet` and `latest` and is answered 403 by `hub.hostPosture`; a
    system admin's key reads all three. The host's view replaces its fleet row,
    with `host: true` and the `hub.*` controls, only when the key reaches it.
    `posture.test.ts` asserts the gates over HTTP with a minted key.
- [x] 9.4 `fli basecamp:posture [server-id]`. With no id it prints one line per
  server with its failing count by severity. With an id it prints every control's
  state, message and fix. Both print the report's age, and a server with no
  report reads `unknown`, never ok. It takes `--url`, else `BASECAMP_URL`, as
  `basecamp:backup` and `basecamp:live` do, plus `--json`. Add the line to
  `commands/basecamp/_module.md`.
  - Done 2026-11-03: the argument takes an id or a name, and a name two
    Servers share is refused naming their ids, since `Server.name` is not
    unique. Exit 1 when any control fails, as `basecamp:live` does on `down`.
    An unreported box exits 0, so a new server's first minutes fail no script.
    The detail view prints the report's pending update count.
- [x] 9.5 What fails when it stops: a cli test that an unreported server prints
  `unknown`, plus 9.2's rows.
  - Done 2026-11-03: `test/basecamp-posture.test.js`, against a stand-in
    answering the three methods, also covers a stale report, the host merge,
    a shared name and the exit code.
- [ ] 9.6 Drive it against yuma's Basecamp once 4.2 in `IDEAS/box-layout.md`
  has reinstalled it.
  - Read side proved 2026-11-03 with the key already in `~/.config/fli/.env`.
    The list prints `✗ Basecamp host ⛺  2 high · 1 medium  report 1h ago` and
    exits 1. The detail view merges the `hub.*` controls, so the key is a system
    admin's, and prints 14 pending updates, 5 of them security. `--json` answers
    the rows. The `unknown` clause is not live: this Basecamp has one Server,
    so the cli test is its proof.
  - Owed: `outpost.version-behind` is absent live. The serving container was
    built at 20:43 UTC, before 5099012ad added the control. yuma runs Outpost
    0.1.9, the same as `OUTPOST_VERSION`, so after a redeploy that row grades
    true. Only 9.2's test rows prove the behind case.

## Open questions (owner)

- ~~**Q1 — Host firewall: nftables directly, or ufw?**~~ **Answered 2026-10-12 (`FJS-D928`): A — nftables directly: one ruleset written by `installScript()`, read by the Outpost as `nft -j list ruleset`.** **Recommend nftables**: one ruleset
  the Outpost reads as JSON, and `DOCKER-USER` is plain iptables-nft anyway. ufw is
  more familiar but adds a layer the grader would have to see through.
  - **A** — nftables directly: one ruleset written by `installScript()`, read by the
    Outpost as `nft -j list ruleset`.
  - **B** — ufw, whose rules the grader reads through `ufw status` and the
    iptables-nft tables beneath it.
  - **Recommend A** — the grader reads one layer, not two, and `DOCKER-USER` is
    plain iptables-nft whichever is chosen, so ufw adds a translation the pairing
    test would have to grade as well.
- ~~**Q2 — `PatchRun` model, or widen `CleanupRun` into a maintenance run?**~~ **Answered 2026-10-09 (`FJS-D825`): B — Widen `CleanupRun` into a `MaintenanceRun` with a `kind` and both payloads.**
  **Recommend its own model**: a cleanup records bytes freed and a patch records
  package versions, so one row type would carry two half-empty shapes.
  - **A** — Its own `PatchRun` model, shaped like `CleanupRun` and recording
    package, from-version and to-version.
  - **B** — Widen `CleanupRun` into a `MaintenanceRun` with a `kind` and both
    payloads.
  - **Recommend A** — a cleanup records bytes freed and a patch records versions, so
    B is one row type with two half-empty shapes and a `kind` every reader has to
    branch on. `RunStatus` is already shared, which is the part that is common.
- ~~**Q3 — fail2ban?**~~ **Answered 2026-10-12 (`FJS-D929`): A — No fail2ban: password auth off, `MaxAuthTries 3`, and the provider firewall.** **Recommend no**: with password auth off, brute force cannot
  succeed, and `MaxAuthTries` plus the provider firewall cover the noise. One fewer
  daemon to grade.
  - **A** — No fail2ban: password auth off, `MaxAuthTries 3`, and the provider
    firewall.
  - **B** — fail2ban on the sshd jail, installed by `installScript()` and graded as
    a control.
  - **Recommend A** — with password auth off, a brute force cannot succeed, so B
    adds a daemon to install, grade and keep running against noise rather than risk.
- ~~**Q4 — A no-hostname app on `0.0.0.0` (`FJS-D565`).**~~ **Answered 2026-10-12 (`FJS-D930`): B — Every published port binds `127.0.0.1`, and exposure on a raw port is an explicit per-app declaration on `App` that the grader reads.** Keep it and let the firewall
  allow its declared port, or publish everything on loopback and make exposure an
  explicit per-app declaration? **Recommend the second**: exposure becomes a stated
  fact the grader reads, not a side effect of having no domain.
  - **A** — Keep `FJS-D565` as ruled: an app with no hostname publishes its port on
    every interface, and the firewall allows that declared port.
  - **B** — Every published port binds `127.0.0.1`, and exposure on a raw port is an
    explicit per-app declaration on `App` that the grader reads.
  - **Recommend B** — exposure becomes a stated fact rather than a side effect of
    having no domain, and an app reachable around Caddy is exactly what `FJS-D565`
    exists to stop. It amends that ruling's no-hostname clause, so it lands as a
    ruling naming it.
- ~~**Q5 — Pin the installs?**~~ **Answered 2026-10-12 (`FJS-D931`): B — Also pin a major for Docker and Caddy with an apt preference, keep every version beside `BUN_VERSION`, and report the installed versions in the heartbeat.** Docker and Caddy from their apt repos with a pinned
  major, and Bun by version. **Recommend yes**, with the versions in `config.js` and
  reported, so the screen can say which machines are behind.
  - **A** — As built: Bun and the Outpost pinned in `enrollment.ts`
    (`BUN_VERSION`, `OUTPOST_VERSION`), Docker and Caddy whatever their signed apt
    repositories serve on the day.
  - **B** — Also pin a major for Docker and Caddy with an apt preference, keep every
    version beside `BUN_VERSION`, and report the installed versions in the heartbeat.
  - **C** — Pin exact versions for all four.
  - **Recommend B** — two machines enrolled a month apart should differ only by
    patches, and the heartbeat report is what lets the screen say which are behind.
    The versions belong in `enrollment.ts`, where the install script is and where
    the two pinned today already live, not in the Outpost's `config.js`. C makes
    every security patch a code change.

- ~~**Q6 — One Security route, or one per tier?**~~ **Answered 2026-10-12 (`FJS-D924`): B — Two routes on the existing tier split: `/security/` for a workspace's machines and code, `/hub/security/` for the installation's host and its `hub.*` controls.**
  - **A** — One `/security/`: the workspace's machines and code, plus a section for
    Basecamp's own host that renders for `isSystemAdmin` alone.
  - **B** — Two routes on the existing tier split: `/security/` for a workspace's
    machines and code, `/hub/security/` for the installation's host and its `hub.*`
    controls.
  - **Recommend B** — every installation-level screen is under `/hub/` behind one
    guard, and the host's rows are hub-read at the Data boundary. A puts two
    audiences on one page, and a workspace admin who is not a system admin would get a
    section that is present for one person and absent for the next. A matches the ask
    word for word. B is two routes for the same reason the hub is a tier.
- ~~**Q7 — How does the host's readings leave the box?**~~ **Answered 2026-10-12 (`FJS-D925`): A — The Outpost, installed by `fli deploy` with its command listener off, reporting over loopback.** Full text in [`docs/plan-done.md`](../docs/plan-done.md#ideasserver-posturemd).
- ~~**FJS-D944 — What does the report-only host Outpost sign its posture report with?**~~ **Answered 2026-10-15 (`FJS-D944`): B — Derived from `ENCRYPTION_KEY` as an HMAC over a fixed label: `fli deploy` writes only the derived value into the host Outpost's config, and the API derives the same value at boot. There is no new variable to generate, lose or rotate.** Full text in [`docs/plan-done.md`](../docs/plan-done.md#ideasserver-posturemd).
- ~~**FJS-D1023 — How does `fli deploy` know to install the report-only host Outpost, and what does it install from?**~~ **Answered 2026-10-16 (`FJS-D1023`): A — A deploy config key the app states, `deploy.hostOutpost: true` in basecamp's `frontier.config.js`. `deploy:setup` installs the Outpost from the pushed checkout's `packages/outpost` (it is in the build context already) as `outpost-host.service`, sandboxed like the fleet unit, and writes the key it derives from the server's `.env.production`, the loopback API URL and the two paths fli itself laid out (the deploy root's env file and the `/db` volume's host directory).** Full text in [`docs/plan-done.md`](../docs/plan-done.md#ideasserver-posturemd).
- ~~**FJS-D1241 — Now that `fli deploy` enrolls Basecamp's host as a fleet machine, does it still install the second, report-only host Outpost?**~~ **Answered 2026-10-18 (`FJS-D1241`): B — Fold the host readings into the fleet Outpost. `08b-outpost` passes `OUTPOST_HOST_DB_PATH`/`OUTPOST_HOST_ENV_PATH` into the `basecamp-host` install, and `/hub/security/` grades the `basecamp-host` row (`HOST_SLUG`) with the `hub.*` controls. Report-only mode, `hostReportKey`, the `outpost-host` principal and the nullable `serverId` are deleted. One reader per box, but the hub tier's reading depends on a workspace's Server row and goes dark under `--no-outpost`. `FJS-D924`/`FJS-D925`/`FJS-D944` are struck in part.** Full text in [`docs/plan-done.md`](../docs/plan-done.md#ideasserver-posturemd).
- ~~**Q8 — Where do Bun's advisories come from?**~~ **Answered 2026-10-27 (`FJS-D1548`): A — GitHub's `oven-sh/bun` repository advisories.** (Phase 7)
  - **A** — GitHub's repository advisories for `oven-sh/bun`, through a new
    conduit target. Keyless at 60 requests an hour, which one lookup per Bun
    version fits. These are the runtime's own advisories.
  - **B** — OSV npm `bun`. Same path as everything else, but that package is the
    installer wrapper, so a runtime advisory filed only against the repo is
    missed and reads as clean.
  - **Recommend A** — B's silence is exactly the "no answer read as no advisory"
    that 7.4 refuses.
- ~~**Q9 — SQLite: show the version, or grade it?**~~ **Answered 2026-10-27 (`FJS-D1545`): A — Show only.** (Phase 7)
  - **A** — Show only. The Posture tab prints each Bun's SQLite version and no
    control grades it. NVD's backlog leaves recent CVEs without CPE data, and
    most SQLite CVEs hit the CLI or extensions, not `bun:sqlite`.
  - **B** — Grade against NVD's CPE `sqlite:sqlite`, a new provider at 5
    requests per 30s without a key.
  - **Recommend A** — SQLite moves with Bun, so a Bun upgrade is the remedy
    either way. NVD is the reopen path if a SQLite CVE ever reaches
    `bun:sqlite` before Bun ships the fix.
- ~~**Q10 — Where do Docker's advisories come from?**~~ **Answered 2026-10-27 (`FJS-D1546`): A — GitHub's `moby/moby` repository advisories, graded from each advisory's Docker Engine row.** (Phase 7, 7.1.) OSV's `github.com/docker/docker` froze at 28.x and read 6 never-fixed advisories against every 29.x.
- ~~**Q11 — How does a person move an enrolled Outpost to `OUTPOST_VERSION`?**~~ **Answered 2026-11-03 (`FJS-D1820`): A — A *Re-enroll this machine* action on the Servers page for every enrolled box. It is the same block, behind `issueEnrollment`'s administrator gate, and its copy says the command restarts the Outpost and replaces its key. The `fix:` line names it.** (Phase 9, 9.0.)
  Re-enrolling does it: the install rewrites the unit at the pinned version and
  restarts it (`FJS-3935`). But the Servers page offers the install command only
  while `outpostPublicKey` is null, and `fli outpost:install` refuses an `online`
  row, so an enrolled box has no door to it.
  - **A** — A *Re-enroll this machine* action on the Servers page for every
    enrolled box. It is the same block, behind `issueEnrollment`'s
    administrator gate, and its copy says the command restarts the Outpost and
    replaces its key. The `fix:` line names it.
  - **B** — `fli outpost:install <box> --again`, which issues an enrollment for
    an `online` row.
  - **C** — A signed upgrade command: the Outpost rewrites its own unit and
    restarts, with no shell on the box.
  - **D** — No door. The `fix:` line says to run `outpost-uninstall`, then enroll
    again.
  - **Recommend A** — `issueEnrollment` already takes any row, so the page offers
    what the service permits, with no new owner or channel. B is a second door to
    the same call, and it loosens the refusal that stops twin rows. C is a new
    channel by which a compromised Basecamp rewrites root units on every box. D
    is A with an extra uninstall step.
- ~~**Q12 — How does a person name the keys a machine is expected to hold?**~~ **Answered 2026-11-03 (`FJS-D1834`): A — `sshKeyId` on the edit form, bound by `@values(SshKeys)` to the workspace's `sshKey` Secrets. The grader also reads the public half an OpenSSH private key keeps in its unencrypted header, and the Secret may hold public key lines for each person who reaches the box.**
  `ssh.unknown-key` grades every key in `authorized_keys` against the
  `Server.sshKeyId` Secret, but nothing writes that column and the server's edit
  form leaves it out, so the control reads `unknown` on every box. An `sshKey`
  Secret holds a private key, and the grader reads public key lines only. On
  Basecamp's own box the keys present are the owner's, which Basecamp never issued.
  - **A** — `sshKeyId` on the edit form, bound by `@values(SshKeys)` to the
    workspace's `sshKey` Secrets. The grader also reads the public half an
    OpenSSH private key keeps in its unencrypted header, and the Secret may hold
    public key lines for each person who reaches the box.
  - **B** — An *Accept these keys* action that stores today's fingerprints in a
    new Server column, so a key added later fails.
  - **C** — No door yet. The `unknown` row's `fix:` says nothing sets it.
  - **Recommend A** — The column already names the keys and `servers.service`
    already refuses another workspace's Secret, so A adds no noun. B blesses
    whatever is on the box today, including a stranger's key, and changes the
    control from *keys Basecamp did not issue* to *keys changed since a click*.
- **Q13 — Should a person control a machine's automatic updates from Basecamp?** (Phase 5)
  `installScript()` writes the unattended-upgrades policy once (security origin,
  no reboot, the stock `apt-daily-upgrade.timer` at 06:00 plus up to 60 minutes),
  and nothing changes it afterwards; Basecamp only grades it. Raised 2026-11-09
  when yuma failed `patch.security-pending` for one package published after
  that morning's pass. The control counts what is pending, not how long it has
  waited, so every advisory that lands between passes fails it for up to a day.
  - **A** — No setting, as § Patching designs it. The Phase 5 patch run is the
    one door; a hand-edited `apt.conf.d` is graded by `patch.auto-updates-on`.
  - **B** — A per-machine update hour on `Server`, written as a timer drop-in.
    Reboot stays a click. A changed hour reaches an enrolled box by
    *Re-enroll this machine* (`FJS-D1820`), so it needs no new channel.
  - **C** — B plus an automatic-reboot window (`Automatic-Reboot-Time`). An
    unattended reboot cannot drain, so a box's only copy of an app goes down
    unannounced.
  - **D** — The full set: hour, reboot window, scope (security or everything),
    and off.
  - **Recommend A, and grade `patch.security-pending` on age** — Forge and
    Coolify (§ Prior art) expose no update hour either; Phase 5 is for what
    restarts and leaves the schedule alone. The age fixes the false alarm that
    raised this question without a setting, but `updates` is
    `{ pending, security }` with nothing to age from:
    - **A1** — The Outpost reports `updates.since`, when the security count
      last went from zero to non-zero, as `reboot.since` does; the control
      passes for 36 hours (one timer cycle plus jitter, a constant beside
      `REBOOT_GRACE_DAYS`) with *N pending, within grace*. An older Outpost
      reads `unknown` until re-enrolled.
    - **A2** — No Outpost change: fail only when `auto_updates.last_run` is
      over 26 hours old. A package held back by a pass that did run then
      passes until the next one, so a stuck upgrade hides for a day.
    - **Recommend A1** — it keeps a held-back package failing. Its cost is a
      fresh advisory unflagged for 36 hours, which is the window the box
      patches itself in anyway.

    B is the reopen path if owners want passes outside working hours. C undoes
    *by hand for anything that restarts*. D's *off* and *everything* turn a
    hardened control into a preference.

- ~~**Q14 — May a single control's fix run on a click, and on the host too?**~~ **Answered 2026-11-12 (`FJS-D2094`): A — A **remedy**: a control may name a `remedy` id; the Outpost's signed `POST /system/remedy/:id` runs the argv its own table holds for that id and refuses any other; Basecamp re-reads posture after. Behind `isSystemAdmin` and a confirm, on a fleet machine and on the host alike. The table holds only steps that are safe to repeat and restart no app; sshd, the firewall, a reboot and an upgrade are never remedies on the host, which keeps showing the `fli deploy` line.**
  Every `fix:` line is prose a person types on the box, and § Basecamp's own
  host refuses every action on the host through ring 2. Several fixes undo
  nothing and restart no app: `time.synced` (restart chrony), `hub.db-mode` and
  `hub.env-mode` (`chmod o-rwx` a path Basecamp names), `patch.auto-updates-on`
  (enable the apt timers), and the multipathd/fwupd disable. Ring 2's reason is
  a drain or upgrade of the box running the drain, which none of those is.
  - **A** — A **remedy**: a control may name a `remedy` id; the Outpost's signed
    `POST /system/remedy/:id` runs the argv its own table holds for that id and
    refuses any other; Basecamp re-reads posture after. Behind `isSystemAdmin`
    and a confirm, on a fleet machine and on the host alike. The table holds
    only steps that are safe to repeat and restart no app; sshd, the firewall, a reboot and an upgrade
    are never remedies on the host, which keeps showing the `fli deploy` line.
  - **B** — Remedies on fleet machines only; the host keeps every fix as prose.
  - **C** — A, plus the sshd and firewall fixes on the host behind a precheck
    (an `authorized_keys` holds a key). A wrong ruleset there cuts off the one
    box that must stay reachable.
  - **Recommend A** — ring 2's objection is to draining the plane, not to
    restarting chrony on it; the argv stays the Outpost's (§ The nine, 7), so
    no caller text reaches a shell, and the next posture read proves the click.

- ~~**FJS-D2498 — May a pending reboot be scheduled for a quiet hour?**~~ **Answered 2026-12-07 (`FJS-D2498`): A — No schedule. The Phase 5 patch run is the one door: drain, upgrade, reboot, heartbeat, undrain and record, started by a click that runs now. A person clicks at the quiet hour. A reboot left pending stays loud through `patch.reboot-pending` until someone does.** (Phase 5)
  `patch.reboot-pending` fails after `REBOOT_GRACE_DAYS` with *Reboot the
  machine at a quiet hour*, and nothing in Basecamp does that. Raised
  2026-12-07 when a machine reached 11 days. The server's Reboot button
  reboots nothing (`FJS-4760`), but that is Phase 5's to fix and is no reason to
  pick B or C. `Job` has no run-at: a `oneShot` runs now and a `scheduled` one
  takes a cron, and `MaintenanceRun` has no start time.
  - **A** — No schedule. The Phase 5 patch run is the one door: drain, upgrade,
    reboot, heartbeat, undrain and record, started by a click that runs now.
    A person clicks at the quiet hour. A reboot left pending stays loud through
    `patch.reboot-pending` until someone does.
  - **B** — The patch run takes an optional start time: a `startAt` on
    `MaintenanceRun`, a run left `pending` until then, attributed to whoever
    scheduled it, and cancellable. It needs the job clock to fire a one-shot at a
    time, and an overdue state on the Server screen for a run that never fired.
    Fleet machines only: rebooting `basecamp-host` stops the scheduler that is
    meant to finish the run (`FJS-D2094`), so the host stays by hand.
  - **C** — A standing maintenance window on `Server`. A reboot pending past
    grace starts the Phase 5 run inside the window by itself, as kured, Zincati's
    FleetLock and SSM maintenance windows do. It is the Phase 5 run, never
    `Automatic-Reboot-Time`, which cannot drain (Q13's C). It also needs a
    refusal for a drain that cannot finish inside the window. It is a layer on
    B, not an alternative to it.
  - **Recommend A** — Q13 asked the same thing about an update hour and
    recommends A with B as the reopen path. Forge and Coolify (§ Prior art)
    offer no reboot schedule, and A adds no column, status or second trigger
    beside the click. A quiet hour is a person's judgment that nothing Basecamp
    reads can derive. B is the reopen path if clicking at 3am turns out to be
    the real cost.

## See also

`IDEAS/production-grading.md` (the same *does what runs match what was declared*,
for the app) · `IDEAS/uptime-monitoring.md` (the outside vantage) ·
`IDEAS/deploy-plane.md` (the install rings) · `IDEAS/shipped/restore-verify.md` (the backup
half of the owner's question).
