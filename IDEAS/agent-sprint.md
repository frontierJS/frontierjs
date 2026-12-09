---
id: agent-sprint
status: proposed
dated: 2026-12-09
---

# Idea — Agent sprint: the large work agents can build without a ruling

**Status: PROPOSED 2026-12-09. Q1–Q3 and Q5–Q7 ruled, Q4 moot; data-split and mesa-split
deferred by the owner. 0.1 next.**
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
  these will have moved: the uncommitted work on `main` from other sessions, as of 0.1 —
  `packages/site-kit/**`, `packages/workbench/api/src/services/chat/**`,
  `packages/workbench/api/src/providers/chat/**`, `packages/workbench/web/src/lib/chat*.js`,
  `packages/workbench/web/src/components/chat/**`. A stream that needs one of them stops
  and reports.

## Streams

Runs are an estimate of 40-call agent runs, so of cost; a run at this repo's context is
roughly 2–4M tokens, most of it cached. **Every stream runs on Opus** (Q3); the driver may
brief a mechanical run (a caller move, a test-file rewrite) on Sonnet.

| Stream | Source | Size | Runs | Touches |
|---|---|---|---|---|
| reactivity | `IDEAS/mesa-declared-reactivity.md` 3.2, Phase 4, Phase 5 | XL | 6–10 | sierra, every app's `.mesa` |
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
waits on litestone and starts in Wave A.

## Plan

### Phase 0 — Groundwork

Goal: every stream starts from a green, measured `main` with its next box confirmed.
Done when: `fli ci` is green on `main`, each stream's baseline is recorded below, and two
`example` drives ran side by side in two worktrees.

- [ ] 0.1 CI green: the two `.gitignore` hygiene failures (confirm the `website/` paths are
  generated, then `generatedIgnored` in `scripts/ci-allowances.json` or a narrower rule),
  and the `shell-quote` override for the one critical advisory.
- [ ] 0.2 Baseline per stream: run each source's proof on `main` and record pass/fail and
  test counts here, so a pre-existing failure is never charged to a stream.
- [ ] 0.3 Confirm each source's next box with `fli plan` / `fli find --show`, and that
  nothing in it is waiting on an open `Q`. A stream whose next box is blocked drops to a
  later wave or out.
- [ ] 0.4 Prove two worktrees can each run `example`'s `verify` at once (ports, db).
  If they cannot, streams whose proof is that drive take turns driving.

### Phase 1 — Wave A

Goal: the independent streams, three at a time (Q2): reactivity, compiler-tests and studio
first, then connectors and blueprints as a slot frees.
Done when: each stream's `Done when` below holds on its branch and the owner has merged it.

- [ ] 1.1 reactivity — 3.2, then Phase 4 (4.1–4.7), then Phase 5.
  Done when: the plan's Phase 4 and 5 lines — Phase 0's diff empty, `fli done` clear,
  `doc-audit` clean — plus `bun run test` in sierra and `example`'s `verify`.
- [ ] 1.2 compiler-tests — rewrite the substring assertions on compiler output as behavior
  (mount, render, interact), one test file per run.
  Done when: the row's count of substring assertions is zero by its own `rg`, and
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
