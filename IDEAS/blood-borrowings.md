---
id: blood-borrowings
status: partial
dated: 2026-12-29
---

# Idea — Three things worth taking from Blood: a kept pass, declared effects, a checked state machine

**Do not cite as behavior — see `VERIFYING.md`.** Phase 1 is built; Phases 2 and
3 are not. Read from `anomalyco/blood` at `v0.0.25` on 2026-12-29, with its
release binary run offline in a container.

Blood is a native language with no garbage collector, about two weeks public.
Its goal is *seconds from edit to complete verdict*: types, ownership and the
tests the edit reaches. Nearly every part has prior art. The combination is what
is worth reading: a signature states what a function touches (`needs`), how it
fails (`fails`) and what it borrows, and one statement then pays for test fakes,
package permissions, repeatable concurrency tests and safe reuse of test results.

What was seen to hold: editing one function's body reran only that function's
test; a package without a permission was refused; a failing generated input
shrank to its smallest case. What did not: `f(v, g(mut v))` compiles and hands
`f` the changed `v` (their issue 917).

**What stays there.** The ownership checker answers a question JavaScript does
not ask, and a language for service bodies is refused in
`declared-method-contract.md`.

## Phase 1 — A drive that passed is not run again on the same tree

Goal: `fli prove` asked twice with nothing changed runs each drive once.
Done when: `packages/cli/test/prove.test.js` § a kept pass is green, and a second `fli prove` on a real drive lists it as kept.

Blood keys a test's result on every definition the test reaches, and never keeps
a failure. Go, Bazel and Turborepo do the same by file or by task.

**Measured over 928 session transcripts, 2026-11-14 to 2026-12-29.** Drives run
in the foreground took 55,468 s. Reruns of a drive that had already passed took
18,352 s of it. The two keys below would have answered this much. Both are upper
bounds, because an edit made through Bash is not counted:

| Key | Reruns answered | Time |
| --- | --- | --- |
| the whole tree | 91 of 152 | 11,431 s |
| the drive's package and what it declares | 116 of 152 | 15,397 s |

**The second key is unsafe here.** Five drives were traced with `strace`.
litestone's `verify:studio:models` opens files in example, junction, auth, orion
and mesa. litestone's manifest declares none of the five, so an edit there would
leave a stale pass standing. cli's codegraph drive reads the whole repository.

- [x] 1.1 Measure the reruns, and trace what drives open
- [x] 1.2 `core/kept-passes.js`: a pass keyed on HEAD, the tree, the app's `.env` and the runtime; 30 minutes; `--fresh`
- [ ] 1.3 Two weeks on, count kept against run in new transcripts
  - Most recorded drives were typed as `bun run verify…`, which never reaches
    `fli prove`: 549 against 37 calls. If that has not moved, the pass has to be
    kept where the drive runs, not where `fli prove` starts it.
- [ ] 1.4 Narrow the key to the files a drive opened, recorded by tracing it — only if 1.3 shows other sessions' edits ending most passes

## Phase 2 — A service method declares what it touches

Goal: mail, network, files and queues a method uses are stated once, and fakes, permissions and docs read that statement.
Done when: a method that sends mail without declaring it is refused by name, in a test.

`declared-method-contract.md` already proposes the contract (`reads`, `moves`,
`enqueues`) and owns its design. Blood adds two things to it. The outside world
belongs in the same list as the rows. And the declaration is transitive: a
caller must hold what its callee needs, so a permission cannot hide one call
down.

- [ ] 2.1 Count the outside calls custom methods make today, by kind, across example, basecamp and three client apps
- [ ] 2.2 Add the outside half to `declared-method-contract.md` § The proposal, from that count
- [ ] 2.3 Prove one kind end to end: mail, declared, refused when undeclared, faked in a test from the declaration alone

## Phase 3 — `@@transitions` is walked, not only enforced

Goal: a state nobody can reach, a state nobody can leave, and a bad combination of two machines are found before a user finds them, each with the shortest path to it.
Done when: a schema seeded with one of each fails, and the message prints the moves.

Blood's `verify` library explores every state of a finite model and prints the
shortest path to a broken rule. It reports *bounded* when it stopped early, so a
partial search is never read as a proof.

`@@transitions` is already such a model, and the boundary already refuses an
undeclared move. A single machine is a small graph, where the find is a dead or
trapped state. The harder find is two machines together, such as an order
refunded while its shipment is still going out, and that needs a rule somebody
states.

- [x] 3.1 Walk every machine for unreachable and trapped states, and read what it finds before building anything
  - 152 machines and 616 states, in 42 schemas across this repo, the prototypes
    and the client apps. **No unreachable state and no move that can never
    fire.** One loop with no way to an end, halofall's `Raid`, and it is a
    deliberate undo. A schema with each fault planted was caught.
  - 56 states can be left only by a `@system` move with no `@@commitment`
    behind it, so a row waits on a job. Followed into the code, basecamp's
    `Server.destroying` was a real dead end (`FJS-5089`, fixed); ELA's `Action.running` has a
    sweep, and serpgrid's `ScheduledPost.sending` rests on caravan reclaiming a
    dead worker's job.
- [~] 3.2 Put the single-machine walk in `fli check` or the parser — dropped: it would have found nothing in 152 machines
- [ ] 3.3 Decide whether the two-machine rule is worth its syntax, from one real bug it would have caught
  - `FJS-2920` and `FJS-D1060` come first for a machine declared with
    `declaredBy:`: its moves reach no derived surface yet.
- [ ] 3.4 Follow the rest of the 56 system-only states to the job that owns each, and count how many strand a row when its attempts run out
  - One in three so far is too few to build on. The schema cannot answer it
    alone, since the rescue is a sweep or a retry in a job.
  - ELA and the money half of Etsy read 2026-12-29: 12 of the 56 states, 5 of which strand a row. Etsy: `Payment.pending`, `Refund.sent`, `Payout.pending` (etsy-21 to etsy-23 in its `PLAN.md`), all reproduced. ELA: `Charge.pending` and `CardHold.pending`, both reproduced: past the 23-hour replay window staff were asked to release it and no method did. Fixed in the ELA prototype: `release`, an administrator's, takes a note and only a row already flagged for a look.
  - The walk cannot see the worst one. A payout that reaches `failed` has ended legally, and the seller's money is still gone: the machine is finished and the books are not.

## Open questions

- ~~**Q1 — Is the whole tree the right key for a kept pass?**~~ **Answered 2026-12-29 (`FJS-D2617`): A — the whole tree. It misses no tracked file, and in a shared checkout another session's edit ends every pass.** Phase 1.2 is built on A.
  - **A** — the whole tree. It misses no tracked file, and in a shared checkout
    another session's edit ends every pass.
  - **B** — the files each drive was seen to open. It keeps more, needs a tracer
    (Linux only as probed), and a drive that takes a new path reads a file
    nobody recorded.
  - **Recommend A** — a missed rerun costs a minute and a false pass costs the
    proof. Step 1.3 says whether B is worth its tracer.
