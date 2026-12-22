# @frontierjs/testing — package map

**The Testing realm's environment, above Junction.** One `createTestEnv` across
Data and API. Litestone's version owns the Data half; this owns the half that
needs a Junction app, which Litestone may not import (Invariant 1).

`bun run test` (bun). `bun run typecheck` — baseline 0.

---

## Layout

```
src/index.ts          createTestEnv, sessionContext, the principal binding, the `listen` port
src/parity.ts         verifyTransportParity — HTTP vs WS, over a real socket
src/drive.ts          drive() — @frontierjs/testing/drive: the servers, the checks
                      and the exit code around @frontierjs/mesa/drive's page
src/doubles.ts         createTestMailer — the one stand-in this realm was actually
                       missing; cache and storage already have one apiece elsewhere
test/testing.test.ts  the vertical, against a real client and a real app
test/parity.test.ts   the runner, and the ways it can be worthless
test/doubles.test.ts  the mailer double, held to the real send path's own guards
test/drive.test.ts    drive()'s refusals and group stop — every case fails before
                      Chrome would open, so the suite stays hermetic
test/doc-examples.test.ts  every `js` fence in README.md and docs/guide/ runs, against the `lite` fence above it
test/fixtures/schema.lite
docs/guide/           the Testing guide, served at /docs/testing/; README.md is the page order
```

`index.ts` is one file on purpose — a composition of two packages' testing
surfaces plus a principal binder, where splitting would be three files of
re-exports. `parity.ts` is separate because it is the only thing here that binds
a port, opens a socket and owns a comparison.

---

## What it owns

- **`api:`** — an `App`, or a factory handed `{ db, system, factories, schema, path, dir }`.
  The factory is the usual shape, because an app is built over a client and the
  client does not exist until `createTestEnv` is called.
- **`env.as(user)`** — the principal bound into every service call.
- **`env.announced()`** — the announcement buffer, cleared when `act` begins.
- **`sessionContext()`** — a `SessionContext` from the fields a test states.
- **`listen: true`** — a real port, `env.url` and `env.port`. Off by default.
- **`env.verifyTransportParity()`** — the same call down HTTP and WS, compared.

It deliberately owns **no HTTP helper**. `env.http` IS `request(app)` from
`@frontierjs/junction/testing`.

---

## What bites here

- **The app runs nothing on its own clock** (`FJS-4584`): `_startOnce()`, so no
  scheduler is armed and no plugin's `work()` runs — a real app's cron fired at
  a wall-clock boundary inside a test. A test that wants the queue calls
  `env.app.jobs.start()` itself.
- **The queue is a file in the env's directory** (`FJS-4654`), over any path
  `junction.config.js` names: the scaffold names it from `DATABASE_URL`, which an
  env never sets, so a suite queued into the running dev server's file and its
  worker ran those jobs. `caravan({ db })` in code still wins, and a test that
  boots with `_startForTest()` itself gets the app's own path.
- **`_startOnce()` is called eagerly, not lazily.** Junction's `request()`
  calls it on the first request; an internal `env.as(u).service('x')` call would
  otherwise meet a pipeline that had not compiled and plugins that had not
  registered — so a plugin's guard refuses nothing and the test passes.
- **Where `CallOptions` sits per method is Junction's, and is imported.**
  `CALL_OPTIONS_AT`, beside the `ServiceCaller` interface it describes, graded
  there against a real caller in both directions (`FJS-D258`). It was a hand copy
  here, with a comment naming Junction as the source — which is the shape of a
  copy that drifts, since the source can change without this file being opened.
  The runtime check stays and asks the other question: whether the INSTALLED
  Junction offers a method this table has never heard of, which is a version skew
  no test inside either package can see. There is no guessing fallback, because a
  call bound at the wrong argument runs anonymous and an empty result reads as a
  correct answer.
- **The announcement filter drops `app:*` and `junction.*`** — lifecycle and
  telemetry, not announcements. A new prefix on the bus lands in `announced()`
  until it is named here.
- **`env.close()` is async here and sync in the Data-realm env.** It stops the
  app first.
- **A test that never mounts an app gets Litestone's env back unchanged**, `app`
  undefined. That path has a test, because a silent partial env is worse than a
  missing one.
- **Parity against an app with no `channels()` compares HTTP against HTTP.** The
  browser client falls back when no socket is live, so it would agree on
  everything and certify a transport it never spoke to. The runner reports the
  unconnected socket as a row; do not make that row quiet.
- **`listen` runs the `listen` start phase on its own, not `app.start()`.**
  `start()` also loads config from the working directory, autoloads services from
  beside `Bun.main` — the test runner — and installs process signal handlers.
- **`close()` force-stops the server before `app.stop()`.** Bun's graceful stop
  never closes a WebSocket and one never drains on its own, so shutting down with
  a live socket waits the whole drain window (5s) and reads as a hang.
- **`drive()` is the server half and only that** (`FJS-D1224`). What the page
  can do — waiting, typing, failed responses — belongs to `@frontierjs/mesa/drive`,
  where mesa's own drives and ui's reach it too; a helper added here instead
  is a second owner of the browser. `mesa` is an OPTIONAL peer, so an app using
  `createTestEnv` alone installs no browser driver.
- **A server is killed as a GROUP.** `bun run web` is a launcher and its child
  holds the port; `process.kill(pid)` kills the wrapper and leaves the port
  held for the next run. `drive.test.ts` reds on that mutation.
- **The WS attempt is deliberately sandwiched between the two HTTP ones.** That is
  what makes the volatility calibration sound for anything moving with the clock;
  reordering it makes `deletedAt` a spurious mismatch roughly half the time.

---

## Proving a change

`bun run test`. Anything touching the principal binding also needs `basecamp`:
`bun run verify` — the largest gate ladder in the repo, and the only place a
standing resolves per workspace.
