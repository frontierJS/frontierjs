---
id: bug-hunt
status: partial
dated: 2026-12-30
---

# Idea — Bug Hunt: one deep read per package, and what is left to read

A hunt reads one package closely, proves each bug with a failing test, and fixes it.
This file says which packages have been hunted, what each hunt left behind, and which
package comes next. The bugs themselves are rows in `ISSUES.md`.

litestone has no hunt here because its differential run looks for bugs another way:
`packages/litestone/docs/differential.md`. The same run grades three paths of
junction: a request and its answer, the frames each socket is sent, and the list a
browser client holds (`packages/junction/docs/differential.md`). It grades what the
documents say of those paths, and a hunt reads the rest.

## Hunted so far

The first six ran on 2026-12-28 and 29, outpost on 2026-12-30. "Leads" are suspicions
nobody has proved, and some will be wrong.

| Package | Read | Bugs proved | Fixes | Leads left |
| --- | --- | --- | --- | --- |
| toolbelt | all but 3 files | 56 (5 high) | on main, `544db342a` | 299, `FJS-5055` |
| auth | whole package | 71 (3 high) | 70 on main, `6c962e30e`; `FJS-5064` open | 52, `FJS-5065` |
| mesa | whole package | 49 (9 high) | on main: `ec0f71244`, then the leads' fixes up to `bf966269e` | none unchecked. The 884 leads were run 2026-12-29: 745 real (24 high, 188 medium, 533 low), of which the 24 high and 188 medium are fixed and 515 low are open (`FJS-5145`), 72 fixed or not reproduced, 30 repeats, 20 wrong, 14 intended, 3 untestable, in `.cache/bug-hunt/mesa-884/REPORT.md` |
| junction, request path | 25 files, 22,035 lines | 50 (28 high) | on main, `ec0f71244`; `FJS-5085` half open | most of 733 raised, `FJS-5086` |
| junction, second half | 24,223 lines | 212 (26 high) | high on main, `4e210ef34`; medium on main, `f79d3511e`; 61 low open, `FJS-5170` | none |
| conduit | whole package, but see below | 33 (10 high) | on main, `32b34aba8` | 308, `FJS-5106` |
| caravan | 7 files, 5,013 lines | 48 (1 high) | on main, `4c30ce52f` | 180, `FJS-5098` |
| outpost | whole package, 8,571 lines | 76 (5 high) | 75 on main, `FJS-5117` to `FJS-5132`; 1 proved and open, `FJS-5133` | 11, `FJS-5134` |

Severity was set by each run, so the high counts do not compare across packages.

**conduit's second half was read and not tested.** Its 50 proofs went almost entirely to
the transports and `conduit.ts`. Nothing raised about the breaker, the Junction plugin,
mirroring, webhooks, credentials, stores, the router or the test helpers was tried.

**toolbelt's unread files** are `textbox.js`, `textedit.js` and `tty.js`.

## How a hunt runs

1. Readers go through every line twice, by two separate agents.
2. A prover gets only the claim and must write a test that fails on the unchanged code.
3. Every proof is rerun on a clean copy, failing without its fix and passing with it.
4. Fixes land with their tests, and related bugs share one closed `ISSUES.md` row.
5. What was not proved becomes one open row naming the count and where the list is.

What the hunts taught:

- **Share the proofs out by area, with no cap.** One prover takes one area. Conduit's
  cap of 50 broke ties in file order and left half of it untested. Outpost's 80 merged
  claims went to eight provers: all but two were decided, and those two need a real
  Docker daemon (`FJS-5134`). Rerun every proof on the frozen copy before any fix starts.
- **Keep the report.** A lead's row points at a list that is not in git. Copy the report
  into `.cache/bug-hunt/<package>-<date>/`; every hunt's is there.
- **File ids at the merge.** A worktree mints ids that main then uses for something else.
  It happened to both branches that waited (0.5, 0.6).

## The plan

### Phase 0 — The first six

Goal: every bug proved so far is fixed on main.
Done when: the last branch is merged and `fli register:check` is clean.

- [x] 0.1 toolbelt
- [x] 0.2 auth
- [x] 0.3 mesa
- [x] 0.4 junction, first half: the request path
- [x] 0.5 conduit: merged 2026-12-29, its rows refiled as `FJS-5100` to `FJS-5106`
- [x] 0.6 caravan: merged 2026-12-29; its clashing row `FJS-5089` is now `FJS-5099`, and its
  ruling `FJS-D2618` is `FJS-D2622`

**Done 2026-12-29.** All six hunts are on main. What they left open is in the last column
of § Hunted so far.

### Phase 1 — The next hunts, in order

Goal: the packages where a bug does the most damage, or that most others stand on, are
hunted and fixed.
Done when: each package has a row in § Hunted so far with its fixes on main.

Ranked 2026-12-29 from the package docs, the dependencies and a skim of the riskiest
files, not a full read. Line counts are approximate.

- [x] 1.1 outpost (8,600 lines): deploys, containers and routing, in one run. First
  because it runs commands on every server we deploy to.
  - Hunted 2026-12-30 and on main as `a72faea4b`. The eight proved bugs that waited on
    a ruling were ruled the same day (`FJS-D2638` to `FJS-D2643`) and are on main too. Report, proofs and leads: `.cache/bug-hunt/outpost-2026-12-30/`.
- [ ] 1.2 junction, second half (24,200): the browser client, app startup, plugins and
  mail. Every Junction app relies on it.
  - Read and proved 2026-12-30: 212 bugs (26 high). All the high ones and everything
    that waited on a ruling were fixed 2026-12-31 (`FJS-5164` to `FJS-5169`,
    `FJS-5177` to `FJS-5181`, `FJS-D2660` to `FJS-D2667`). The medium ones were
    fixed the same day but one, which is litestone's (`FJS-5184`). Left: 61, all low
    (`FJS-5170`). Report and proofs: `.cache/bug-hunt/junction2-2026-12-30/report.md`.
- [ ] 1.3 conduits, in part (6,000 to 8,000): sign-in (`conduit-oidc`), Stripe, and the
  connectors that check incoming webhooks. Separate from `conduit` itself, 0.5.
- [ ] 1.4 mcp and lackey (7,200): AI agents acting as a signed-in person.
- [ ] 1.5 site-kit (13,700): publishes sites, takes uploads, and has the thinnest tests
  of the published engines. Start with `server/`.
- [ ] 1.6 orion (9,400): automations that must survive a crash without repeating work.
- [ ] 1.7 sierra, data and routing (33,000 for the whole package)
- [ ] 1.8 sierra, the build
- [ ] 1.9 cli, deploy and release only (13,500); the other 67,000 lines are skipped.
- [ ] 1.10 basecamp, API only (12,500 in its domain folder). After outpost and orion,
  since it uses both.
- [ ] 1.11 notifications (3,000): a small, quick run.

## Left for later

ui, css, claude, workbench, haven, jetty, the smaller kits and the tooling. They are
mostly display code, local tools, or used by few other packages.
