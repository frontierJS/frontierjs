# @frontierjs/outpost — the inside view

The process a fleet server runs. Basecamp sends it commands; it reports back.
Plain ESM JavaScript on Bun, one dependency (`@frontierjs/toolbelt`), no schema,
no ORM, no framework — see `README.md` for why it is not an FJS application.

## Layout

| File | What it owns |
| --- | --- |
| `src/config.js` | every environment variable, and the six that have no safe default |
| `src/layout.js` | **every path on a box** (`FJS-D1544`) — `/etc/outpost`, `/var/lib/outpost` and the `/frontier-outpost` links, from systemd's `$CONFIGURATION_DIRECTORY`/`$STATE_DIRECTORY` when set. Basecamp's `installScript()` imports it, so the unit's sandbox and this process name one place; `compute.test.ts` fails a path the install names outside its roots |
| `src/docker.js` | **the one place a command runs on the machine** — `createDocker` for containers, `createInspector` for volumes, disk and `posture()`: the box's defenses as facts, a failed or missing command `null` (unknown) per key, never a verdict. Its argv table is `test/fixtures/posture/capture.mjs`'s, and the replay test refuses one the capture lacks |
| `src/release-cache.js` | **the one-way copy of an app's last releases** (`FJS-D2178`) — `<state>/releases/<app>.json`, newest first, `{ release_id, digest, image, config, secret_refs, applied_at, rollback, hosts, paths, redirects, noindex }`, written by `/deploy` inside the app's chain after the swap. A key in `secret_refs` has its env value dropped before the write (`FJS-D2217`), so the file never holds a secret. Capped at `MAX_RECORDS`, and `inspector.prune` drops the records whose image its sweep took (`removed.releases`). `/deploy` with `rollback` and a `release_id` CHECKS it: another digest than the cache's, or an image not on disk, is a 409 by name before anything stops; no record answers `cache: 'absent'`. `revertPlan` is the pure Basecamp-down revert: secret values are copied only from a container whose recorded refs EQUAL the target's, else a refusal offering `with-todays-secrets`. `POST /revert` runs it inside the app's chain (`FJS-D2231`): the live container's release is its `fjs.release` label, which every `/deploy` writes, and its refs that record's; the default target is the newest record not live; the swap is `docker.deploy`'s stop-first rollback, and the revert is recorded with the refs it applied. The four route fields are what `/deploy` handed `ingress.route` (`FJS-D2232`), and `/revert` makes that same call with them, stating as `removing` what `ingress.dropping` finds live that the record leaves out, so the reverted release serves under its own routes (`routes: 'restored'`); a record written before them has no `hosts` key, and `/revert` keeps the live routes, which follow the port (`'kept'`) |
| `src/revert.js` | **`outpost revert <app> [release] [--with-todays-secrets]`** and `--list` — reads the unit's env file as `status` does, signs `POST /revert` with the box's own `OUTPOST_SIGNING_KEY` and sends it to the local command port, trusting only the box's certificate. It acts on no container itself, so a revert never races a `/deploy` outside the chain |
| `src/swap.js` | **the container swap for both deploy paths** (`FJS-D1866`) — `createSwap({ run, find, health })`: stop-first, start-first, the put-back and a dead run's `_next`/`_replaced`, and when each moves the route (`route(port)`: stop-first after the new one answers, start-first before the old one stops, a put-back onto the port it came back on, `FJS-4018`), so neither caller re-points beside it; a `_next` the route dials (`routed()`) is serving, so a swap names it into place before it removes any `_next` (`FJS-4020`); `runFlags` is the log cap and stop grace; `livePivot` and `swapFor` are the verdict that picks the swap (`FJS-D1884`), run on the box by both paths. `fli deploy` drives it over ssh, so `test/fixtures/swap-cases.js` is the one table both suites run |
| `src/server.js` | the inbound half: the route table, and the signature every route but `/health` requires — Basecamp's key on every route, and the box's own key on `POST /revert` alone (`BOX_SIGNED`). `/deploy-key` mints an app's key when Basecamp makes the App |
| `src/static.js` | **the other kind of release** — an app whose source is the FILES. Writes them under their own digest, swaps one symlink, and computes the digest itself. `activate` links the app's ID as a host label as well as its slug: a routed hostname reaches the ID, because a slug is a label any app on the machine may take over. An id or slug a hostname label cannot carry is refused at activation (`FJS-D2642`) |
| `src/serve.js` | the origin those files answer on. A SECOND listener, its own port, nothing signed — see below |
| `src/vitals.js` | what the machine feels like — cpu, memory, disk, load, read from `/proc` and `statfs`. It REMEMBERS: cpu is a delta |
| `src/report.js` | the outbound half: heartbeat, volume report, disk report — one signed POST, three callers. The heartbeat carries `replication`, Litestream's `/list` read off its control socket, `deploy_keys`, the public halves, and `runtime: { boot_id, containers, units }` -- each `null` when unread, none able to stop the beat |
| `src/ingress.js` | **the machine's front door** — Caddy's admin API: a route per app (`@id` `fjs-<app>`) PATCHed on deploy, on `/route` (`static: true` for an inline app) and on `/static/activate` (to the static origin, Host set to `<app_id>.localhost`), DELETEd on stop and `/static/retire`, the ingress server made on the first one. `routes()` reads it back (`POST /ingress`) for basecamp's Routes card, every writer's routes and every other http server. A `redirects: [{host, to}]` list is a SECOND route, `fjs-<app>-redirects`, a Caddy-answered 308 that needs no container; a target is an http(s) URL with no braces, because Caddy expands `{…}` in a header, and an origin-only target keeps the request's path. `paths: [{host, prefix}]` is how two apps share a hostname (`FJS-D1040`): one route per prefix, `fjs-<app>-path-<n>`, kept longest prefix first AHEAD of every whole-host route by a PATCH of the routes array after each write — Caddy answers the first match, so an appended path route would never be reached. Only the same host and prefix is refused; the prefix is kept, never stripped. A whole-host route also gets its access log (`FJS-1928`): the server's `logger_names` maps each host to the route's `@id`, and Caddy's `logging` writes `/var/log/caddy/<id>.access.log`, excluded from the default log — `edge.js`'s shape under `fjs-`. A path route's hosts are not mapped (one host, one logger), so a shared hostname logs under the app that owns the whole host. A push may drop only what it names (`FJS-D2045`): `route`, `withdraw` and `/deploy`'s `checkDrop` refuse a live host or path route of this app that the call leaves out unless `removing` (hostnames and `host + prefix` keys) states it, the App's own ingress name excepted; `/stop` and `/static/retire` are not pushes and call plain `unroute`. **Every read-modify-write goes through `guarded()`** (`FJS-4017`): the read's etag as `If-Match`, a 412 backs off and reads again, ten tries then a throw (`FJS-4030`). `fli deploy` writes this same Caddy, so a write built from an old read reverts its routes; `/load` ignores `If-Match`, which is why `reload()` and the access-log write POST `/config/`. Every config load swaps Caddy's admin listener, which resets a call now and then (`FJS-4025`): `caddy()` opens a connection per call and sends a reset one again where a repeat is harmless, so a bare POST is the one call that is not, and `put()` settles its reset by id. `loadCert`/`dropCert` (`POST /certs/load|drop`, `FJS-D1975`) hold the wildcard Basecamp minted as a `load_pem` entry `@id` `fjs-cert-<id>` through the same `guarded()`; ids share Caddy's one `/id/` namespace, so an app id may not start `cert-`. `routeCopy`/`repointCopy`/`unrouteCopy` hold a read-only copy's address (`FJS-D1996`) as `fjs-<app>-copy`, its own `@id` so the App and its copy share a machine and neither `route` nor `unroute` touches the other's; a host any other route holds is refused both ways. `hosts` (the App's own, `FJS-D2018`) is served beside the copy's address, and only that address answers `X-Robots-Tag: noindex` (`FJS-D2019`), while `/replica/route` moves the hostnames without a new container. And `checkRouteAppId` refuses an app id ending `-copy`. A host the call lists in `noindex` (Basecamp's ingress name, `FJS-D1952`) answers `X-Robots-Tag: noindex`, served (a `headers` subroute ahead of the proxy) or redirected; it is stated, never read off the host's shape, which marked an app `shop`'s `shop.example.com` |
| `src/analytics.js` | `POST /analytics` — a route's traffic in a window, counted off its Caddy access log and the rolled files beside it (`FJS-D1621`). The caller names the route id (`fjs-<app>` or `fli-<app>…`), checked as a name before it becomes a path; nothing is stored, every read re-parses |
| `src/replicate.js` | **Litestream's config** — `/replicate`'s list becomes `/etc/outpost/litestream.yml` and a restart; `status()` reads `/list` off the control socket. A list that would leave no target where the file holds some is refused unless the call states `clear: true` (`FJS-4109`): the hub sends that for a person's change, and a machine coming online or a release starts without it. A `host` entry is Basecamp's own database, at `OUTPOST_HOST_DB_PATH`, and every other machine skips it with a reason. `stage()` is `/replica/restore`'s download half |
| `src/cert.js` | the command port's self-signed certificate — made once, kept, and the argv the install script builds its own openssl line from |
| `src/deploy-key.js` | each app's deploy key (`FJS-D1555`) — `cert.js`'s rule: made once, kept, never sent; `build` clones with it via `GIT_SSH_COMMAND` |
| `src/dockerfile.js` | **which Dockerfile a build uses, whether it installs from `deploy/generated/`, and which port its last `EXPOSE` names** — the App's stored copy, `deploy/Dockerfile`, the root's; `fli basecamp:deploy` imports the same functions (`FJS-D1560`), so the laptop and the push choose alike, and Basecamp's `fromRepo` reads the seed's port with the one `build` reports. No `Bun` global at import: the cli loads it under node too. `writeUnlinked` is that folder for a clone that links nothing (`FJS-4066`): `build` writes it, and refuses only a manifest with a `link:` or `workspace:` dependency (`FJS-D942`); `vendor.js` writes the same half through it. `inCheckout(checkout, path)` refuses by name a path a clone's symlink leads outside the checkout: a clone is a stranger's code, so every host read or write under one goes through it, and a generated file is removed before it is written, never written through a link. The laptop names no checkout and is not checked |
| `src/doors.js` | **which deploy door wrote a Caddy route** — `fjs-` is this package's, `fli-` is `fli deploy`'s, a hand edit neither; `heldBy` and `doorRefusal` are the one probe both doors' preflights run (`FJS-D1967`): `/deploy` (before the build), `/route` and `/static/activate` refuse a hostname `fli deploy` routes, and the cli's `01-preflight` imports the same functions through `core/edge.js` |
| `src/status.js` | **`outpost status`** — one reading of the box printed as JSON, by the heartbeat's and reports' own readers plus the inspector's `units()` and `runtime()` (the heartbeat's containers, restart history included), a day of requests per route off `analytics.js`, and the newest `/backup` archive per app. No listener, no timer: it is run at a shell (`fli outpost:status` over ssh), never by the unit, and reads the unit's env file itself. `STATUS_SHAPE` is what fli checks before it renders |
| `src/lifecycle.js` | **the order of a start and a stop** — `settleBoot`: `reconcile`, then the exposed-port sync, then `repoint`, since a sync beside `reconcile` reads the box before a put-back and leaves that app's port dropped; `shutdown`: both listeners answer what is in flight, then the chains drain, each bounded by `DRAIN_MS`, before the exit |
| `src/index.js` | the process: serve, start the timers, stop them on a signal; `status` or `revert` as the first argument is `status.js` or `revert.js` instead. One of the timers is `docker.repoint`, at start after `reconcile()` and every heartbeat: a start-first container gets a new host port from every restart, and the pass moves its routes after it (`FJS-D1890`, `ingress.repoint`, `repointRoutes` in `swap.js`) |

## What bites here

- **The command port is TLS or nothing, and the certificate must not change.**
  Basecamp pins the one handed over at enrollment (`FJS-D557`), so a new
  certificate on 8180 fails every command until the machine enrolls again, and
  a restart that minted one would do exactly that. `ensureCert` reads before it
  makes. A plain-http `OUTPOST_PUBLIC_URL` is refused at start, because Basecamp
  would register no target for it and the machine would look healthy.

- **A signed request stamped before this process started is refused (409), not remembered** (`FJS-D1799`).
  The nonce store is in memory, so a restart reopened the 300 s replay window;
  the refusal says the request predates the restart and to send it again, and
  only a request that verified hears it. The hub signs afresh on every send, so a
  call in flight across a restart fails once with that sentence on the step and
  the next one passes. A hub clock a few seconds behind this one is refused the
  same way in the first seconds after a start. A hub clock AHEAD of this one is
  not covered: its commands replay across a restart for as long as the clocks
  differ, which the ruling accepts.
- **A hub-signed request names this machine or is refused** (`FJS-D2643`). Every
  box pins the one hub key, so `verifyRequest` is told `audience: config.serverId`
  and a command addressed to another machine, or to none, is a 401. A request
  signed by the box's own key (`/revert`) names nobody.

- **`/deploy` holds the app's chain for the build, the route and the swap**
  (`FJS-3849`): `docker.exclusive(appId, fn)` is the chain, `held: true` tells
  `deploy` it is already taken, and the inspector's data-directory removal joins
  it, as do `build`, `/route`, `/stop` with its unroute and the unused-image sweep. A new per-app operation either joins the chain or says why it need not.
  `/system/upgrade` and `/system/reboot` take the whole machine through `docker.hold` (`FJS-D2641`): 409 while any chain is busy, and new chain work answers 409 until the upgrade ends or the machine restarts.

- **The unit is sandboxed and `/exec` is not** (`FJS-1761`, `FJS-D602`).
  `installScript()`'s unit writes only `/var/lib/outpost` and `/etc/outpost`
  (its code is installed once into `/usr/local/lib/outpost`, `FJS-D1826`), and `exec` runs its command as `systemd-run --pipe --wait`,
  a transient unit outside that namespace — `--user` when the Outpost is not
  root, since the system manager refuses that caller through polkit (`FJS-3353`). A new write path in this package
  goes in `layout.js` under one of its roots, or it fails on a machine and in no test.
  Killing the systemd-run client does not stop its unit, so the timeout is
  `RuntimeMaxSec` on the unit. Never run on a machine (`IDEAS/zero-to-live.md` 0.3).
  Litestream is the install's `basecamp-litestream.service`, outside the sandbox
  because it writes into every app's volume, reading `/etc/outpost/litestream.yml`,
  which this process may write.
- **The route bodies are basecamp's wire contract and they are snake_case.**
  `app_id`, `timeout_s`, `keep_images`, `server_id`. Inside is camelCase. A route
  that passes a body straight through addresses an app called `undefined`,
  which exists on no machine and reports healthy nowhere — the first test
  written here caught exactly that.
- **A container is found by its `fjs.app=<appId>` label, never by name.** The
  name, `fjs--<project>-<env>-<app>-<first 8 of the id>`, is for `docker ps`;
  `/deploy` takes `project`, `environment` and `app_slug` to spell it and
  refuses without them. Caddy route ids stay `fjs-<app>`.
- **Nothing interpolates caller text into a shell string.** Every command is an
  argv array handed to the runner, so a volume name with a space in it is one
  argument. `/exec` is the deliberate exception and it is what it says it is.
- **`/deploy` answers once the release is HEALTHY, and puts the old one back
  when it is not** (`FJS-1765`). The live container waits as
  `<its name>_replaced`, stopped, because a SQLite volume takes one writer. A
  `_replaced` with nothing live beside it is the last good container of an
  unfinished swap, so `deploy` keeps it and only `/stop` removes it. A release
  whose verdict is `contract` or `unknown` that started and failed health is the
  exception (`FJS-D2044`): it restores each database's copy taken after the old container
  stopped, from every `pre-migrate/` folder in every volume the app mounts (`FJS-D2638`), or stays down with `_replaced` stopped, and `<apps>/<id>/stayed-down`
  keeps `reconcile` and every later release that fails from starting it, until a release serves. A `rollback: true` deploy brings no
  migration and is put back as ever. The wait
  is the release's `healthTimeout` (30 s default, 600 s at most, `FJS-4015`),
  twice when the old one is put back, so a caller sending `/deploy` at a 10s
  timeout reads a working release as a failed one. A failed `/deploy` or `/revert` also puts the app's routes back as
  they were before it (`ingress.restore`), unless the new container is the one serving or a `/route` push landed meanwhile.
- **`swap: 'start-first'` is a request the release can turn down** (`FJS-D1846`).
  After the build, `docker.pivot` runs the NEW image's `bun x litestone release`
  against the live image's `db/schema.lite`, carried in a throwaway volume, with
  no network. Anything but `expand` or `unchanged` swaps stop-first and says why
  in `swap_reason`, so an image without the Litestone CLI never overlaps. A test
  image therefore needs both, which is why `verify:docker` builds its own.
- **`/site/preview` and `/site/publish` run a STRANGER's edit through the repository's code**
  (`FJS-D1251`): the branch is an owner's draft, so install, build and upload
  each run in a `docker run --rm` as this process's user over a fresh checkout,
  never here. The install is `installStep`, shared with the web build and run in the app's folder (`FJS-D2640`). The Cloudflare token reaches the upload alone (and an app site's `--deployed` probe), as `-e NAME` with
  the value in the docker client's environment: argv is readable off `ps`, and
  an `--env-file` is opened by the docker CLIENT, which a dev machine's docker
  refused (`permission denied`) for a 0600 file this process wrote. A failed
  upload answers wrangler's `[ERROR]` lines, never its last three, which are
  its bug-report footer.
  With `app` (an API App's `site/`), the App's variables reach the build
  container the same way, and its database arrives by `litestone backup`
  inside `fjs-<app>` then `docker cp`, which writes as this process's user:
  the data directory is the App's uid's 0700.
- **A failing command answers the machine's own words.** A generic 500 is how a
  deploy fails with nothing on screen but a red pill, which is the shape
  `FJS-257` was filed about.
- **The runner is injectable and that is not a testing convenience** — it is the
  only way this package is testable at all without a daemon, and a package that
  is only testable against a real machine is tested rarely and wrongly.
- **`docker system df` has no byte mode**, so its human sizes (`4.13GB`) are
  parsed. A screen reading 4.13 bytes is what a missed unit looks like.
- **A prune answers what it REMOVED, never what it was asked about.** Basecamp
  forgets exactly the rows named in the answer; a volume that failed to delete
  and was reported anyway is a full disk nothing can see.
- **The first heartbeat is the registration.** It carries `outpost_url`, and
  until it lands basecamp has no address for this machine and refuses every
  release for it.
- **A control plane that is down must not take the Outpost with it.** Every
  timer tick catches and logs; the machine still has containers to run.
- **The static origin is a SECOND listener and that is the whole of its safety**
  (`FJS-D345`). The pages it serves are written by whoever can edit an app —
  arbitrary script, out of a paste box — so anything they reach as same-origin
  is theirs. A port is an origin: one listener carrying both would put the
  signed fleet protocol inside every prototype, and Basecamp's session inside
  it one hop later. Same process, because it holds no state beyond the
  filesystem the command half writes. It binds `127.0.0.1` and the install's
  firewall does not open it: Caddy is the way in (`FJS-D1459`).
  `OUTPOST_STATIC_PORT=0` turns it off.
- **A publish writes the bytes; `activate` makes them live.** Two calls, because
  a publish interrupted by a dropped connection or a full disk would otherwise
  be halfway to being the thing the world sees. Files land in a staging
  directory and arrive by one `rename`, so a digest directory is never holding
  some of its own files — which `activate` would then serve forever as a
  release that passes every check it has.
- **A `/pull` that names a digest answers that digest or refuses** (`FJS-D2639`):
  it asks for `name@digest` first and pulls the tag only when the registry cannot
  address that digest, since a digest here may be a local image Id.
- **The digest is computed here and a caller states none.** Same rule `/deploy`
  already follows: a release records what RAN, and a claim about bytes somebody
  sent is not a reading of the bytes that landed. The path is hashed with a
  length prefix, or `{'a/b': x}` and `{'a': 'b'+x}` collide — and a collision is
  a rollback restoring the wrong bytes with nothing saying so.
- **A file path is an ALLOW-LIST, not a blocklist.** `..` has three spellings
  and the fourth writes outside the directory as whatever user this process is.
  `/exec` is the route everybody reads as dangerous; a publish is the same power
  with none of the warning signs.
- **Containment on the serve side is asserted TWICE, and the second one is the
  one that matters.** Prefix arithmetic over the path a caller named, then
  `realpath` over the file the kernel would open: a symlink planted inside a
  release passes the first and reads whatever it points at, through a 200, on a
  port with no authentication in front of it. Publish writes only regular files,
  so that is the case where something else put it there.
- **Outpost holds no copy of Caddy's routes, and must not grow one.** Caddy runs
  `--resume` (the package's `caddy-api` unit) and reloads what its admin API
  last saved, which is the whole answer to *Caddy restarted* (`FJS-D564`). A
  path Caddy has not made yet answers 400, not 404; an `@id` it has not seen
  answers 404 — `PATCH /id/…` falling back to `POST` rests on that. Only a refused connection is a machine with no Caddy; a timeout, a reset or a 5xx throws, never an empty route list.
- **Naming a hostname moves the port to loopback, for that app only**
  (`FJS-D565`). An app with no hostname keeps its port on every interface, or
  nothing reaches it; `verify:docker` connects on a non-loopback address to
  prove the other case refuses.
- **On a box the install built, a published port is dropped from outside unless
  the app declares it** (`FJS-D930`). The install's `inet basecamp` forward
  chain lets a DNAT'd connection through only when its host port is in the
  `exposed` set, and `syncExposed` refills that set from the `fjs.exposed-port`
  labels after every `/deploy` and `/stop` and at start. An `exposes_port` that
  never reaches `/deploy` is an app that starts healthy and answers nobody.
- **`/volume/restore` reads from ONE directory and extracts in a throwaway
  container** (`FJS-D943`). `path` is an allow-listed name under
  `OUTPOST_RESTORE_DIR`, then `realpath`'d, because a symlink in there points
  anywhere and a signed caller would read `/etc/shadow` into an app's data. The
  archive is bound with `--mount`, never `-v`: `-v` given a source the daemon
  cannot see (a snap docker and the host's `/tmp`) mounts an empty directory,
  and the restore extracts nothing and answers success. Overwrite EMPTIES the
  directory first — a `-wal` left beside a new database is replayed into it — and only after every byte of the archive was read (exit 6): busybox lists a truncated tar clean, so a listing is no check.
  A `run_id` writes `restore-began/<app>.json` before the container that empties the directory and keeps it after: `/volume/restore/began` `{app_id, run_id}` answers whether that run reached it, for a hub that died before the reply (`FJS-4116`, `FJS-D2039`).
  `per_file` (a wrapped `.db`, `FJS-D1724`) unpacks inside the container and
  runs the replica's per-file copy instead, so the volume's other databases stay.
  With `url` (`FJS-D1521`) the archive is fetched INTO that directory and its
  sha256 checked before `tar`. The digest comes from the capture container,
  because the archive is root's 0600 and a non-root Outpost cannot read it.
- **`/replica/restore` restores each database BY URL and replaces only the
  `.db` files.** Litestream 0.5's `restore -config` finds no database inside a
  `dir:` target, so each is `s3://<bucket>/<path>/<file>?endpoint=…`, the key in
  `LITESTREAM_*` env, never argv; Litestream cannot list a replica, so Basecamp
  names the files off a bucket listing. A replica carries databases alone, so
  the copy keeps everything else in the directory and removes only each file's
  own `-wal`/`-shm`. A running Litestream drops a database whose file is
  replaced (`ensure wal exists: disk I/O error`) and never picks up the new
  one, so the route restarts the unit after; the restored file is then
  snapshotted as the next txid.
- **`/replica/drill` mounts the staged copy at `/fjs-drill`, not the app's
  volumePath** — a mount there would hide the image's own `db/schema.lite`, the
  schema the verify grades by. The image must ship the litestone CLI
  (`bun x litestone`, offline); one that does not answers no report.
- **`/replica/serve` runs the copy on the `--internal` network `fjs-copy`
  (bridge `fjs-copy0`), labeled `fjs.copy`, never `fjs.app`** (`FJS-D1996`) —
  that label would make every release lookup take it for the App. Internal
  blocks the internet, not the host: the bridge's gateway address is the box,
  so the install's firewall drops all but replies arriving on `fjs-copy0`, and
  renaming the bridge reopens every host listener to the copy. It is answered only
  once its API sends `x-frontier-read-only`; an answer without it is an older
  framework running writable, refused and removed. Its as-of is the newest
  point the replica reached (`stage`'s `as_of`, `FJS-D1999`), never the clock:
  a box that stopped replicating would otherwise serve old data as current. A
  replica whose time cannot be read is refused, not stamped now.
  With `since` (the as-of Basecamp last saw this release serve) and a copy running, a replica no database of which moved past it restores nothing and answers `unchanged`, rewriting only the route: a restore lists ten levels per database, a Class C call each on B2 (`FJS-4424`).
  With `host` the copy is routed there (`fjs-<app>-copy`, dial `upstream`, reply `host`); without one a left-over copy route is removed, and a failed route write fails the call with the copy still up. A copy starts with a fixed `--ip` (the lowest address on `fjs-copy` no copy's `fjs.copy.ip` label holds, `FJS-4089`), so a restart cannot hand it another App's copy's address; for a copy started without one `docker.repoint` also reads every running copy's address off its container and calls `ingress.repointCopy`, with the port from the container's `fjs.copy.port` label and inside the copy's `<app>#copy` chain; the address `serve` answered is never kept. A machine that never built the release loads its image from the bucket
  (`FJS-D1914`): `/image/export` uploads a `docker save`, `/replica/serve` takes
  `image_url` + `image_sha256`, hashes the download BEFORE `docker load`, and
  tags it `fjs-copy-image:<sha256>`, never the release's own id (a containerd
  store's differs from the classic one). The App's own machine, holding the
  digest, downloads nothing.
- **An image with a non-root `USER` runs as the app's own uid** (`FJS-D1484`),
  handed out from `APP_UID_BASE` and recorded in `uids.json`, never reused. The
  data directory is made root's 0700, so a root one-shot chowns it after the
  old container stops (`FJS-D1616`). A root image is left as it is.
- **An app's data is a bind mount of `<OUTPOST_APPS_DIR>/<app_id>/data`**
  (`FJS-D1544`). Docker refuses a bind source that does not exist rather than
  making it, so every writer makes it first. A held directory is found with
  `docker ps -a --filter volume=<that path>`; filtering by the volumePath
  (`/db`) matches every app on the box. Snap docker cannot bind from `/tmp`
  or a dotdir, so a drive keeps it under `~/.cache`.
- **`/backup` is a tar of the live data directory, not a checkpointed copy**
  (`FJS-D679`). The container keeps running, so the SQLite file is archived
  with its `-wal` beside it and a restore replays that. The script lists every
  file's size and mtime before and after the tar and retakes it when they
  differ or the tar failed, five tries, then exits 4 (`FJS-3178`): a busy app's backup is
  refused, never a split database. The archive is written as `.partial` and
  renamed, so a dead tar never leaves a file that reads as a backup, and it
  stays on the machine. An `upload_url`, a pre-signed PUT Basecamp minted for
  one object (`FJS-D1485`), is the way it leaves: streamed from this process
  after the tar, since the capture container has no network, and a refused
  upload is ANSWERED (`uploaded: false`, `upload_error`), never thrown — the
  archive exists. No bucket key is on the machine; the URL expires.
  `/backup/send` and `/backup/remove` take a path held to `archiveOf`: a file
  named `<app_id>-<instant>.tar.gz` directly under `backupDir` after
  `realpath`, or a bare name taken there, since an uploaded row holds the
  object key. `/backups` lists every archive, an App the hub no longer knows
  included (`FJS-D2012`).
- **A path with no extension is served `index.html`.** An app using the History
  API 404s on every refresh otherwise. A request that names a file gets the
  truth — a fallback there hides a typo forever.

## Proving a change

`bun run test` — no Docker, no network. `bun run verify:docker` for anything
that runs a command or touches Caddy — it pulls `caddy:2`. Then `basecamp`'s own drive
(`bun run verify`), which stands up a sink speaking this protocol: if a shape
here changes, that is where it shows.
