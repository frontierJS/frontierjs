---
id: agent-sprint
status: proposed
dated: 2026-12-09
---

# Idea — Agent sprint: the large work agents can build without a ruling

**Status: PROPOSED 2026-12-09. Q1–Q3 and Q5–Q7 ruled, Q4 moot; data-split and mesa-split
deferred by the owner. Q8 and Q9 ruled. Phase 0 done on `sprint/groundwork`; Wave A starts once the owner has
merged it, with reactivity's port.**
Built from the 2026-12-09 audit (`fli next --json`, `fli plan` over `IDEAS/`, a debt scan).
Do not cite this file as behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-09): a plan for the large work agents can start now, reviewed
first, then run by many agents in parallel.

**What this plan is.** A schedule, not a spec. Each step is a *stream* whose detail lives in
its source — a plan in `IDEAS/` or a row in `ISSUES.md` — and an agent reads the source with
`fli plan <path>` or `fli find <id> --show` when it starts, never this file's summary of it.
This file owns only order, collisions and proof.

**Out of scope:** everything waiting on a ruling or a real machine (the schema-keyword rows
FJS-4658–4661, 4663, 4701, 4717, 4525; FJS-4350; teams-rig; app-peering; the 41
real-machine rows). Those go through `fli decide`, not agents.

## How a stream runs

- **The driver is a Fable session the owner starts; every run is its subagent** (Q7). The
  driver briefs, verifies and commits. It never implements a stream itself.
- **One implementer per worktree.** Each stream gets `isolation: "worktree"` on a branch
  `sprint/<stream>`, cut from `main` at the wave's start. Read-only helpers (an Explore
  hunt) may run beside it.
- **A run is about 40 tool calls.** An agent does the next open box or boxes in its source,
  reports what is done, what is left and what it ran, and stops. An XL stream is many runs,
  each one briefed fresh from `fli plan` — a run's own summary of what is next goes stale.
- **A brief names**: the stream's source and next box, the realm skill it touches
  (`data-hazards`, `api-hazards`, `ui-hazards`), the proof below, the files it must not
  touch, and the stop point. The brief hook appends the standing rules.
- **A fork comes back, it is not taken.** An agent that meets a judgment call reports the
  options with a recommendation and stops that line; the main thread runs `decision-rules`
  and asks the owner.
- **The main thread verifies every run** in the run's worktree: first
  `git diff --stat main...sprint/<stream>` against the untouchable list and the stream's
  `Touches`, then the stream's proof, then `fli done`. A run whose proof fails is
  re-briefed with the failure, once; a second failure goes to the owner. A run briefed on
  Sonnet that fails moves to Opus for its retry.
- **The main thread commits only inside a stream's worktree**, and never stashes or restores
  whole files in the shared checkout — other sessions work there.
- **Untouchable while this runs** — re-derived from `git status` at each wave's start, since
  these will have moved: the uncommitted work on `main` from other sessions. At 0.1
  (2026-12-09, `0156a12af`) `main` was clean, so the list was empty. A stream that needs
  a listed path stops and reports.

## Streams

Runs are an estimate of 40-call agent runs, so of cost; a run at this repo's context is
roughly 2–4M tokens, most of it cached. **Every stream runs on Opus** (Q3); the driver may
brief a mechanical run (a caller move, a test-file rewrite) on Sonnet.

| Stream | Source | Size | Runs | Touches |
|---|---|---|---|---|
| reactivity | `IDEAS/mesa-declared-reactivity.md` — the port of `f7ac4fa24` (Q8), then 3.2, Phase 4, Phase 5 | XL | 7–11 | mesa's compiler, runtime and tests, sierra, every app's `.mesa` |
| compiler-tests | FJS-888 | XL | 4–6 | `packages/mesa/test` |
| ~~data-split~~ | FJS-1548, litestone and junction halves — **deferred** | XL | 6–10 | `litestone/src/core/{client,parser}.js`, `junction/src/core/litestone.ts` |
| connectors | FJS-4719 (ruled `FJS-D2429`) | L | 3–4 | `basecamp/api/src/providers`, `conduit-s3` |
| blueprints | `IDEAS/blueprint-catalog.md` 1.4 onward | XL | 4–6 | basecamp catalog |
| diagnostics | `IDEAS/mesa-diagnostics.md` 0.1 onward | L | 3–4 | mesa's four runtimes |
| virtual-list | FJS-4737, 4763, 4392, 4645, 1333 | L | 4–6 | mesa runtime, virtual-each |
| reuse | FJS-4721–4724, then 4720, 4725 | L | 3–5 | toolbelt, then callers across the tree |
| studio | `IDEAS/basecamp-studio.md` Phases 1–3 | L | 4–6 | litestone studio, outpost, junction |
| haven | `IDEAS/haven.md` 9.x, 12.x, 16.x | XL | 6–10 | `packages/haven` |
| ~~mesa-split~~ | FJS-1548, mesa half — **deferred** | XL | 6–10 | `mesa/src/{compiler,runtime}.js` |
| prototypes | FJS-3344, then reactivity 6.1 | XL | 6–10 | fjs-prototypes repos |

**Collisions decide the waves.** reactivity rewrites `.mesa` files in haven, basecamp and
workbench, so haven waits for it. The two mesa streams that edit the runtime (diagnostics,
virtual-list) wait for nothing but each other's files. prototypes link this tree's packages,
so they move once the framework stops moving. With the splits deferred, studio no longer
waits on litestone and starts in Wave A. reactivity's port rewrites what the compiler emits
and edits 20 mesa test files, `compiler.test.js` among them, so compiler-tests waits for
the port to be on `main` (Q9).

## Plan

### Phase 0 — Groundwork

Goal: every stream starts from a green, measured `main` with its next box confirmed.
Done when: `fli ci` is green on `main`, each stream's baseline is recorded below, and two
`example` drives ran side by side in two worktrees.

- [x] 0.1 CI green: the two `.gitignore` hygiene failures (confirm the `website/` paths are
  generated, then `generatedIgnored` in `scripts/ci-allowances.json` or a narrower rule),
  and the `shell-quote` override for the one critical advisory.
  2026-12-09, on `sprint/groundwork`: `main` had four failures by then, not two.
  Both `website/` paths are generated, so each has an allowance, the build output under a
  `/site/dist/` rule of its own in `website/.gitignore` so the root `dist/` rule stays
  unvouched. site-kit turning publishable put `happy-dom` and `ws` on the published
  runtime path: `happy-dom` is `^21.0.4`, `ws` `^8.23.0`, and `wrangler` `^4.171.0`,
  the first whose miniflare carries a fixed `ws`. `shell-quote` moved to 1.12.0 inside
  concurrently's own range, so it took no override. site-kit is in the website's
  `HELD_BACK` until it has a release. Proved by a full `bun run ci` (15 phases, 30
  suites) and `example`'s `verify:site`, 47 of 47.
- [x] 0.2 Baseline per stream: run each source's proof on `main` and record pass/fail and
  test counts here, so a pre-existing failure is never charged to a stream.
  2026-12-09: § Baselines, measured on `sprint/groundwork`. No stream inherits a red
  suite or a red drive. Three figures are the row's own and are not re-measured here.
- [x] 0.3 Confirm each source's next box with `fli plan` / `fli find --show`, and that
  nothing in it is waiting on an open `Q`. A stream whose next box is blocked drops to a
  later wave or out.
  2026-12-09: every plan's next box and every row is where the table says, with two
  exceptions. reactivity's Phases 0–3.1 are ticked in its plan and absent from `main`: the
  code was 161 uncommitted files in the worktree `../frontierjs-reactivity`, now the WIP
  commit `f7ac4fa24` on `mesa-declared-reactivity`, 34 commits behind `main` (Q8, Q9).
  diagnostics' Phase 0 closes only when its own Q1–Q5 are ruled, so that stream does 0.1
  and 0.2 and then waits on the owner.
- [x] 0.4 Prove two worktrees can each run `example`'s `verify` at once (ports, db).
  If they cannot, streams whose proof is that drive take turns driving.
  2026-12-09: they can. Two worktrees (branch blocks 2 and 3, each its own db) ran
  `verify` at the same moment twice: 72 of 72 in both on the second pairing; on the first,
  one was 72 of 72 and the other failed `invoicesList.currency` alone, which then passed
  alone and paired (FJS-4766, a check that reads the first row twice). A stream that sees
  that one check fail reruns before it reports. `verify` starts its own servers on the
  worktree's block. For a drive that does not, what a brief has to say: copy `example/.env`
  in, export `FRONTIER_PORT_BE` for the API AND for `build:site` (the site bakes its API
  origin at build), and stop the API by pid — `bun run stop` kills any shell whose
  command line names `api/index.ts`, the driver's included.

### Baselines

Measured 2026-12-09 on `sprint/groundwork` (`main` at `0156a12af` plus 0.1). Suite
counts are what `bun run ci` logged in `.cache/ci-runs/`, so a later run compares like
with like; `~` marks a suite whose count CI reads from only some of its runners. A stream
in Wave B or C runs its own line again when its wave starts, since Wave A's merges move it.

| Stream | Proof | Today |
|---|---|---|
| reactivity | `bun run test` in mesa, sierra · `example`'s `verify` | ~2,931 · ~2,635 pass, 0 fail · 72 of 72 |
| reactivity | `WATCHED_CALLS` and `opaqueLocalCall` in `mesa/src/compiler.js` | 7 and 7 hits; the port takes both to 0 |
| compiler-tests | `grep -c 'toContain(' packages/mesa/test/compiler.test.js` · mesa's count | 446 of 888 `expect(` · ~2,931 |
| connectors | `bun run test` in basecamp, conduit · the four sink drives | ~1,459 · 556 pass · s3 14, digitalocean 13, hetzner 14, cloudflare 12 rows, all green |
| connectors | lines of `.ts` under `basecamp/api/src/providers` | 6,735 |
| blueprints | `bun run test` in basecamp | ~1,459 pass, 0 fail |
| studio | litestone's `verify:studio` · `bun run test` in litestone, outpost, junction | 6 drives, 229 assertions, all pass · ~8,917 (13 skip) · ~596 (7 skip) · 3,790 |
| diagnostics | `bun run test` in mesa | ~2,931 pass, 0 fail |
| virtual-list | `node test/browser/runtime/run.mjs virtual-each`, ten times | 10 of 10, 9 checks each |
| virtual-list | FJS-1333's heap figure (`bun run bench` in mesa) | the row's 2.4 MB; not re-measured |
| reuse | each row's count of hand-written copies | the rows' own (about 30, 14, 12, 11); no command names them |
| haven | `bun run test` · typecheck · `fli check` in haven | 737 pass, 0 fail · at its baseline · 1 baselined finding |
| prototypes | api tests across the linked repos | FJS-3344's 25 of 28 failing; not re-measured |

Whole tree: `bun run ci` green, 15 judged phases and 30 suites, with two perf ratios
reported over their ceilings on a shared machine (junction `get-1` 25.9x of 25x, litestone
`findUnique-pk` 6.1x of 6x) and `deploy --source npm` skipped by name (FJS-3774).

### Phase 1 — Wave A

Goal: the independent streams, three at a time (Q2): reactivity, studio and connectors
first, then blueprints as a slot frees, and compiler-tests once reactivity's port is on
`main` (Q9).
Done when: each stream's `Done when` below holds on its branch and the owner has merged it.

- [ ] 1.1 reactivity — first the port (Q8): `f7ac4fa24` carried onto `sprint/reactivity`,
  its nine conflicts resolved (`compiler.js` the one that needs judgment), proved by
  `bun run test` in mesa and sierra, the plan's Phase 0 diff, and no `WATCHED_CALLS` left
  under `packages/mesa/src`; the owner merges that alone. Then 3.2, Phase 4 (4.1–4.7,
  of which the port already carries part of 4.1), then Phase 5.
  2026-12-09: the port is on `sprint/reactivity` (`a259f83f4`, `9dcdac83d`) and proved on
  mesa's and sierra's whole scripts and `example`'s `verify`; `FJS-D2510` gave the
  in-place-mutation warning one owner. The owner merges it now (Q10). Phase 4 then takes
  workbench and basecamp first, where the bindings Q10 counts are, before 3.2.
  Done when: the plan's Phase 4 and 5 lines — Phase 0's diff empty, `fli done` clear,
  `doc-audit` clean — plus `bun run test` in sierra and `example`'s `verify`.
- [ ] 1.2 compiler-tests — rewrite the substring assertions on compiler output as behavior
  (mount, render, interact), one test file per run.
  Done when: the count of substring assertions (0.2 names the command) is zero, and
  `bun run test` in mesa passes with no behavior dropped (the test count does not fall).
- [~] 1.3 data-split — deferred by the owner 2026-12-09; FJS-1548 stays open. First run proposes cut lines for `junction/src/core/litestone.ts`,
  `makeTable` in `litestone/src/core/client.js` (lines 396–5737, one closure) and
  `parser.js`, with the closure state each piece needs; the owner approves the lines (Q4)
  before code moves. Then junction first, parser second, `makeTable` last.
  Done when: no behavior change — `exports.snapshot.md` unchanged, `bun run test` in
  litestone and junction, `example`'s `verify`, `scripts/size-limits.json` not raised.
- [ ] 1.4 connectors — lift basecamp's S3 extras into `conduit-s3`, then swap all four
  connectors to imports, per `FJS-D2429`.
  Done when: `bun run test` in basecamp and conduit-s3, each connector's sink drive, and
  roughly 2.2k lines net removed from `basecamp/api/src/providers`.
- [ ] 1.5 blueprints — 1.4 onward, stopping at 1.8 (an owner step) and at any 3.x drive
  that needs a real deploy.
  Done when: the plan's own `Done when` for each phase reached.
- [ ] 1.6 studio — Phases 1–3, stopping at 1.5 (a release) and 4.2 (yuma).
  Done when: the plan's phase `Done when` lines.

### Phase 2 — Wave B

Goal: the streams that waited on a Wave A collision.
Done when: each stream's `Done when` holds on its branch and the owner has merged it.

- [ ] 2.1 diagnostics — 0.1 inventory, 0.2 code map, then the phases after.
  Done when: the plan's phase `Done when` lines, and `bun run test` in mesa.
- [ ] 2.2 virtual-list — FJS-4763 (the flaky check) first, then 4737, 4392, 4645, 1333.
  Done when: each row closed with its proof; FJS-1333's heap figure measured before and
  after; virtual-each's spec passes ten runs in a row.
- [ ] 2.3 reuse — add or confirm the toolbelt owners (escape, base64url/PKCE/JWT,
  constant-time compare, age label), then move callers one helper per run; then FJS-4720
  and 4725.
  Done when: each row's own count of hand-written copies is zero, `bun run test` in every
  package a run touched.
- [~] 2.4 studio — moved to 1.6: it waited only on data-split, now deferred.
- [ ] 2.5 haven — Phase 16, then the 9.x and 12.x boxes no open `Q` blocks (Q5). A box that
  turns on a world-building call comes back as a fork.
  Done when: Phase 16's line — `fli check` and `bun run typecheck` clean in haven,
  `bun run ci -- --only haven` passes — and each 9.x/12.x box taken meets its own line.

### Phase 3 — Wave C

Goal: the streams that move what every other stream stands on.
Done when: each stream's `Done when` holds and the owner has merged it.

- [~] 3.1 mesa-split — deferred by the owner 2026-12-09; FJS-1548 stays open. The same shape as 1.3: cut lines approved first, then
  `compiler.js` (13,293 lines) by phase, then `runtime.js` (7,520).
  Done when: Mesa output is byte-identical before and after on the corpus (Invariant 12),
  `bun run test` in mesa, `exports.snapshot.md` unchanged.
- [ ] 3.2 prototypes — FJS-3344's drift, then reactivity 6.1, one repo per run.
  Done when: each repo's api tests pass against this tree; the row's 25 of 28 is 0.

### Phase 4 — Close

Goal: the sprint leaves nothing stale behind.
Done when: `fli done` clear on `main`, `fli ci` green, every source plan's boxes match.

- [ ] 4.1 Tick each source plan and close each row with its proof.
- [ ] 4.2 Lower `scripts/typecheck-baselines.json` and `scripts/size-limits.json` where a
  stream improved them (Invariant 14).
- [ ] 4.3 Update the memory notes this sprint made stale.

## Open questions

- ~~**Q1 — Commits.**~~ **Answered 2026-12-09 (`FJS-D2502`): A — the main thread commits each verified run on `sprint/<stream>` and the owner merges each stream to `main`.**
  - **A** — the main thread commits each verified run on `sprint/<stream>` and the owner
    merges each stream to `main`.
  - **B** — the main thread merges to `main` too.
  - **C** — nothing is committed; the owner commits from each worktree.
  - **Recommend A** — the owner sees one reviewable branch per stream, and a run is never
    lost to a cleaned worktree.
- ~~**Q2 — How many implementers at once.**~~ **Answered 2026-12-09 (`FJS-D2503`): A — 3: reactivity, compiler-tests and studio first, then connectors and blueprints as a slot frees.**
  - **A** — 3: reactivity, compiler-tests and studio first, then connectors and blueprints
    as a slot frees.
  - **B** — 5 (all of Wave A).
  - **Recommend A** — five Wave A streams in parallel is 25–35 runs landing at once, more
    than one main thread verifies well, and branch port blocks cap at five (`FJS-D2362`),
    so five worktrees would leave the owner's checkout and any peer lane no port.
- ~~**Q3 — Model per stream.**~~ **Answered 2026-12-09 (`FJS-D2504`): B — Opus everywhere (the fix-loop ladder).**
  - **A** — Sonnet default, Opus for the two splits.
  - **B** — Opus everywhere (the fix-loop ladder).
  - **Recommend A** — the delegation rule reserves Opus for a cross-package seam or schema
    design, and only the splits carry closure-threading risk across hundreds of call sites.
- ~~**Q4 — Cut lines before code moves.**~~ **Moot 2026-12-09: both splits (1.3, 3.1) are
  deferred.** Reopen with them: the first run of each split proposes the lines and stops,
  or the agent cuts by its own judgment.
- ~~**Q5 — Haven in this sprint.**~~ **Answered 2026-12-09 (`FJS-D2505`): B — Phase 16 plus the 9.x and 12.x boxes no open `Q` blocks.**
  - **A** — Phase 16 only.
  - **B** — Phase 16 plus the 9.x and 12.x boxes no open `Q` blocks.
  - **C** — out; it is a product with its own priorities.
  - **Recommend A** — Phase 16 is CI hygiene with no taste in it; 9.x and 12.x are
    world-building calls.
- ~~**Q6 — App test coverage**~~ **Answered 2026-12-09 (`FJS-D2506`): A — out of this sprint.** (workbench 26 test files to 265 source, basecamp 69 to 390).
  - **A** — out of this sprint.
  - **B** — a stream in Wave C.
  - **Recommend A** — workbench chat is mid-change on `main`, and new test files wait until
    a design settles.
- ~~**Q7 — How the agents are driven.**~~ **Answered 2026-12-09 (`FJS-D2507`): A — the main thread spawns each run with the Agent tool, verifies, and spawns the next.**
  - **A** — the main thread spawns each run with the Agent tool, verifies, and spawns the
    next.
  - **B** — a Workflow script per wave that chains runs and verification.
  - **Recommend A** — every run ends in a verification and sometimes a fork for the owner,
    and a script cannot ask; B fits Phase 3.2's one-repo-per-run loop once its shape is
    proven.
- ~~**Q8 — How reactivity starts.**~~ **Answered 2026-12-10 (`FJS-D2508`): A — the stream's first run ports the commit onto `sprint/reactivity` cut from `main`, then 3.2.** Its plan ticks Phases 0–3.1, and `main` has none of that
  code: it is the WIP commit `f7ac4fa24`, 34 commits behind. 145 of its 154 file diffs
  still apply to `main`; nine do not.
  - **A** — the stream's first run ports the commit onto `sprint/reactivity` cut from
    `main`, then 3.2.
  - **B** — the owner lands it on `main` first; reactivity waits and connectors takes its
    slot.
  - **C** — discard it, untick the plan, restart at Phase 1 on `main`.
  - **D** — reactivity leaves the sprint.
  - **Recommend A** — the plan's rulings stand, so the built work is the cheapest way to
    make `main` match its own ticked boxes, and a branch the owner merges is how every
    other stream lands.
- ~~**Q9 — When compiler-tests starts.**~~ **Answered 2026-12-10 (`FJS-D2509`): A — after the owner merges the port to `main`; Wave A opens with reactivity, studio and connectors. This amends `FJS-D2503`'s first three.** The port edits 55 lines of `compiler.test.js`, the
  file FJS-888 rewrites, and changes what the compiler emits.
  - **A** — after the owner merges the port to `main`; Wave A opens with reactivity,
    studio and connectors. This amends `FJS-D2503`'s first three.
  - **B** — stacked on `sprint/reactivity` once the port run is verified.
  - **C** — now, from `main`, as `FJS-D2503` says; the owner resolves the conflicts.
  - **Recommend A** — behavior tests written against the old rule would be rewritten
    twice, and a stacked branch fixes the owner's merge order.
- ~~**Q10 — Whether the port merges before Phase 4.**~~ **Answered 2026-12-10 (`FJS-D2511`): C — the owner merges the port now, as `FJS-D2509` says, and compiler-tests cuts from `main`. The workbench and basecamp bindings above are stale on `main` until Phase 4 lands; the compiler warns at each site.** The port is proved on mesa's and
  sierra's scripts and `example`'s `verify` (2026-12-09), and its corpus check still lists
  63 bindings that go static and 289 that lose a trigger until reactivity's Phase 4
  migrates them: 50 and 231 in workbench, 10 and 38 in basecamp.
  - **A** — reactivity stays on its branch through Phase 4 and merges then; compiler-tests
    cuts from the port commit on `sprint/reactivity` now. Amends `FJS-D2509`.
  - **B** — reactivity stays on its branch through Phase 4, and compiler-tests waits for
    that merge.
  - **C** — the owner merges the port now, as `FJS-D2509` says, and compiler-tests cuts from
    `main`. The workbench and basecamp bindings above are stale on `main` until Phase 4
    lands; the compiler warns at each site.
  - **Recommend A** — nothing on `main` goes stale, and what the compiler emits is settled
    by the port, so compiler-tests loses nothing by stacking.
- ~~**Q11 — Whether the port still merges before its CI is green.**~~ **Answered 2026-12-10 (`FJS-D2512`): B — the same, and compiler-tests waits for the green branch to be merged to `main`.** The whole of CI on the
  port (2026-12-10) fails where Q10 expected only stale screens: the reactivity hints count
  as compile findings, so `structure` fails on 52 unmigrated sites (workbench 24, basecamp
  23, orion 3, haven 2); a freshly scaffolded app fails its own `bun run check`, because
  fli's templates still write the old pattern, and `tutor` fails behind it; one unused
  variable fails `lint`.
  - **A** — the fixes land on `sprint/reactivity` first and the merge is offered when the
    whole of CI is green there; compiler-tests cuts from the port commit on that branch now.
  - **B** — the same, and compiler-tests waits for the green branch to be merged to `main`.
  - **C** — the port merges as it stands, as `FJS-D2511` says, and `main` is red until the
    fixes follow.
  - **Recommend A** — `main` stays green, and what the compiler emits is settled by the
    port, so compiler-tests loses nothing by stacking.
