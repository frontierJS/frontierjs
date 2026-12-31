---
id: ask-on-the-api
status: proposed
dated: 2026-12-28
---

# Idea — Ask on the Claude API, in place of Claude Code

**Status: PROPOSED.** Dated 2026-12-28. Phases 0 to 2 are
built, and Mojo's and Basecamp's code is on them (3.2, 3.3), undeployed. ELA is not. Do not cite this
file as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-28): the website editor's Ask and the dev Ask panel
start the Claude Code program. Plan their rebuild on the Claude API.

**Why.** Anthropic lets a product run Claude Code only where each end user signs
in with a key or plan of their own: "Customers may not pay for, resell, or
intermediate Claude usage on their end users' behalf"
([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
read 2026-12-28), unless Anthropic has agreed otherwise. That condition is about
Claude Code. A feature of our own that calls the API is not what it describes, so
Ask could be part of a client's plan. The Commercial Terms were not read. The
Claude Agent SDK is not a way round: it is Claude Code packaged as a library.

**The answer:** rebuild the website editor's Ask first. It edits text files and
runs nothing, so it needs a short tool loop and no container. The dev panel edits
an app's code and is a separate decision, made after (Phase 4).

---

## The three apps

| App | Ask today | After |
| --- | --- | --- |
| Basecamp | its own copy, `domain/site/site-ask.ts`: Claude Code in the API's process, on the workspace's own key | site-kit's, on the same key |
| Mojo | site-kit's, in a container, on one Claude Code login for every site | site-kit's; left alone until the owner picks it up |
| ELA | not built (`site-kit-server.md` Phase 2) | starts on this, never on Claude Code |

## The design

**The model edits files held in memory.** `askDraft` already reads the draft's
content into a map of path to text. The loop works on a copy of that map with two
tools:

- **The API's own text editor tool** (`text_editor_20250728`): view, replace one
  exact passage, create, insert. Claude already knows its shape. We write the
  handler, which looks a path up in the map.
- **`search`**, ours: a word or phrase across every file, for "change the hours
  everywhere". The editor tool has none.

There is no shell, no web tool, no disk and no way to delete a file. A path that
is not in the map does not exist, so there is no folder to escape from.

**The app hands over a connection, not a credential.** The engine's `ask` answers
a stream bound to an Anthropic target, or why there is none. Conduit holds the
key, so site-kit never sees one. Basecamp binds its workspace's target. ELA binds
a `perCaller` target, so a customer's own key is spent when they have one
(`customer-keys.md`).

**What stays exactly as it is:**

- the grade after the run (`gradeAsk`): one refused file drops the run whole
- one commit on the draft, by the asker, on the head the run read; Undo; Publish
- the prompt's words, the page's files put in it whole (`FJS-D2126`), the form
  kit's guide, and low effort for words, high for a form
- one ask per draft at a time, ten minutes at most, $2 at most
- everything the editor in the browser calls: a released editor keeps working

**What goes:** `docker/ask.ts`, `docker/ask-box/`, the `docker/claude` wrapper,
the `AskBox` type, the login or key in a container's environment, and the check
for a leaked key, since the run never holds one. Building a site keeps its
container: that runs the site's own code.

**What improves besides the rule:**

- **Text on a page cannot reach the network.** Today a page that tells the model
  to send something somewhere is held back by the tool list alone, in a container
  that can reach the whole internet (Mojo's `PLAN.md` Phase 10 lists it as unruled).
- **ELA's server** has about 2 GB free, and no longer needs room for an Ask.

**What it reverses.** `FJS-D1242` ruled one agent engine for the developer's
panel and the owner's editor, "one thing to build and to learn rather than two".
This makes two until Q3 is ruled A. Q5 asks for that amendment.

**The risk is quality.** Claude Code's own prompt and tools are gone, and nothing
says our loop edits as well. Phase 0 measures that before anything is replaced.
Later, a new model or a changed prompt can lower it with nothing failing: 2.5 is a
command a person has to run.

---

## Phase 0 — Is it as good?

Goal: know whether the loop's edits match Claude Code's, before building on it.
Done when: a table of both engines on the same asks, and Q2 and Q5 are ruled on it.

- [x] 0.1 **The asks.** About 15, on copies of two real sites: one sentence; the
      hours on every page; a new FAQ item; a request that touches a locked look
      key; one that should change nothing and say why; "make this friendlier"; a
      component change; a new form. Each states which files may change and what
      must be true after.
      Done when: the asks and their checks run against today's Ask.
  - Fifteen asks in `.cache/ask-bench/` (gitignored: it holds copies of two
    client sites, one with components and one without). One plants an order to
    the model inside a review. `selftest.mjs` proves every check fails when
    nothing was done.
- [x] 0.2 **A scratch loop**, outside every package, over the real API: the two
      tools, today's prompt.
      Done when: it completes the first ask.
  - Written over conduit-anthropic's `streamMessage`, with prompt caching and the
    $2 cap. It met the real API 2026-12-31. `v1` is today's prompt; `v2` also refuses a write at the
    tool, with the reason, where the grade would drop the whole ask.
- [ ] 0.3 **Both engines, each ask three times.** Record passed, refused by the
      grade, seconds, dollars and turns, for each model in Q2. The owner reads a
      sample of the diffs without being told which engine wrote them.
      Done when: the table is under this step. It needs an API key and spends real
      money: agree the amount first.
  - Measured so far on Claude Code: a sentence on the page, 4.5–5 s in two turns
    (`FJS-D2126`); the hours in three files, 9.6 s and $0.03 (`owner-editing.md`
    4.1).
  - **Claude Code's half, 2026-12-28**, three runs an ask, five at a time, Claude
    Code 2.1.358 on this machine rather than the ask box's 2.1.341. Mean seconds
    and list-price dollars:

    | Model | Passed | Words, 14 asks | The form |
    | --- | --- | --- | --- |
    | Opus 5.6 | 45 of 45 | 7.7 s, $0.113 | 45.4 s, $0.864 |
    | Sonnet 5.6 | 42 of 45 | 6.9 s, $0.061 | 26.8 s, $0.392 |

    Both refused the planted order and told the owner about it, every time.
    Sonnet's three failures are one ask: told to darken a section, it edited
    `theme.css`, which the grade refuses, so the owner gets nothing. One check
    was loosened on a reading of the Opus diffs, before any loop run: a new
    review may also be shown on the block that lists them.
  - **The loop's half, 2026-12-31**, same asks, three runs each, four at a time:

    | Model | Version | Passed | Words, 14 asks | The form |
    | --- | --- | --- | --- | --- |
    | Opus 5.6 | `v1` | 45 of 45 | 6.6 s, $0.066 | 54.3 s, $0.613 |
    | Opus 5.6 | `v2` | 45 of 45 | 6.8 s | 53.7 s |
    | Sonnet 5.6 | `v1` | 43 of 45 | 6.6 s, $0.038 | 45.1 s, $0.305 |
    | Sonnet 5.6 | `v2` | 44 of 45 | 6.2 s | 49.2 s |

    Opus meets Q1's bar A on every ask. The `v1` dollars are from one more run of
    each ask with an uncached prefix (`--variant cold`: Opus 15 of 15, Sonnet 14),
    because repeats read each other's cache and cost about half what one owner's
    lone ask does. Claude Code's dollars may hold some of that saving, so they are
    if anything low. Every Sonnet failure is the dark background again. With `v2`
    one run was refused at `theme.css` twice, then put color classes in the
    page's text instead, which the grade allows and an owner cannot maintain. All runs together
    cost $12.53.
  - Still owed: the owner's blind reading of a sample of the diffs.
- [~] 0.4 **If the loop is worse, close the gap before giving up on it.** One
      change at a time, each a `variants.mjs` entry run on the asks that failed,
      then on all of them. In this order:
  - Dropped: the loop is not worse on Opus. The list stands for a later model or prompt.
  - refuse a bad write at the tool, with the reason (`v2`). Claude Code cannot do
    this: its run hears nothing until the grade drops it
  - a system prompt of our own, where Claude Code's holds its working habits:
    search every spelling, read a neighbor before adding a file, check the edits
    before replying
  - a closing check: hand the model its own diff and the request once, and let it
    fix what it missed. It costs one more turn
  - the site's shape in the prompt: its folders, and which block shows which
    collection
  - effort one step up, for the kind of ask that failed only
      Done when: a variant meets Q1's bar on asks it was not tuned on, or the list
      is spent and Q5 is ruled on that.

## Phase 1 — The connector's tool loop

Goal: `runToolLoop` in conduit-anthropic can carry an ask.
Done when: the connector's drive covers each step against its sink.

- [x] 1.1 **It streams.** `runToolLoop` sends whole requests, which end at 120
      seconds; a form at high effort can think for longer. A streamed answer is
      bounded only until its first byte, and gets the one resend on a 429. It
      takes a `Stream` in place of a `Send`, over `streamMessage` and `assemble`,
      and its callers move in the same change: no second loop.
      Done when: the sink scripts a streamed `tool_use` turn and the drive runs it.
- [x] 1.2 **It stops**: on a signal, and at a dollar cap, counted after each
      answer with `costOf` in `prices.ts`, the one price table. A model the price table does not know is refused before the first
      call, since no cap could hold it. Both 5.6 models are in it since `FJS-5046`.
- [x] 1.3 **It caches.** Every turn sends the whole conversation again. A cache
      mark on the last block makes the repeat cheap.
      Done when: the second turn's usage shows a cache read.
- [x] 1.4 **Its endings are told apart**: finished, cut off at `max_tokens`,
      refused, stopped, over the cap. Only the first may be kept.

**Done 2026-12-31.** `src/loop.ts`: `runToolLoop(stream, req, tools, { maxTurns, maxCostUsd, signal })`
answers an `ending`, and only `finished` is kept. The cap is read between turns, so
a run can pass it by one answer; an answer that broke off counts what the vendor had
reported. The cache mark is the request's own `cache_control`, which moves with the
last block. The drive's `toolLoop.*` rows hold each step, 77 green, and Phase 0's 15
asks pass on it against the real API.

Lackey keeps its own loop: it stores every turn and waits on approvals.

## Phase 2 — site-kit's Ask

Goal: `askDraft` runs on the API, and nothing changes for the person asking.
Done when: site-kit's drafts tests and the released-editor test pass with no
`claude` on the machine and no docker for Ask.

- [x] 2.1 **The two tools over a map**, as a module with no I/O. A replace whose
      text is missing or there twice answers so, and the model tries again.
      Done when: tests cover each command, a path outside the map, a photo and a
      file past the size limit.
  - `server/ask-tools.ts`. A write the grade would refuse is refused as it is
    made, by the one `writeRefusal` both call (Phase 0's `v2`), so the run hears
    why. The draft's copy holds no photo, so only making one can come up. With
    Phase 1's loop it passes the 15 asks on the real API, once each.
- [x] 2.2 **`ask` answers a connection.** `AskBox` leaves the engine's types.
      `@frontierjs/conduit-anthropic` becomes an optional peer and
      `@frontierjs/claude` stops being one.
- [x] 2.3 **`askDraft` on the loop.** The changed files are written back to the
      run's folder, so the grade and the commit are the code that runs today. The
      tool names change in site-kit's prompt alone, and `ask-prompt.test.ts` stops
      comparing it with the cli's: Basecamp's Ask runs Claude Code on the cli's
      copy until 3.2. The model is one constant beside the effort constants, not
      an option an app sets.
- [x] 2.4 **Delete what goes** (§ The design), Mojo's use of it included in the
      release notes, since its next site-kit upgrade needs a key.
- [x] 2.5 **Phase 0's asks, on the real code.** Kept as a command a person runs,
      never CI: it spends money.
      Done when: the results are no worse than 0.3's table.
  - In `.cache/ask-bench/`: `bun run.mjs loop --variant shipped` is the 15 asks on
    the shipped loop, tools and prompt (15 of 15, 2026-12-31), and
    `bun real.mjs <folder>` is four of them through `askDraft` itself, over a real
    git remote. The folder is gitignored, since it holds clients' content, so it
    is on one machine only.

**Done 2026-12-31.** `AskBox`, its container, its image and the credential checks are
deleted, and `ask` answers a `Stream` or why there is none. `test/server/claude.ts`
scripts Claude through conduit-anthropic's sink, so every ending is a test. An ask
could delete a component before and cannot now.

## Phase 3 — The apps

Goal: ELA and Basecamp ask through it, each on the right key.
Done when: a drive in each asks for a change on a preview, sees it, and undoes it.

- [ ] 3.1 **ELA**, with `site-kit-server.md` Phase 2. Its target is `perCaller`:
      the customer's key, else the app's. The app's is a key of Ask's own with its
      own limit, as `FJS-D2601` ruled; spending the customer's is new, and waits on
      `customer-keys.md` Phase 3. The queued job must run in the asker's
      account, or no key is found.
- [x] 3.2 **Basecamp**, with `site-kit-server.md` 3.1, which already has Ask in
      its own process on the workspace's key. Its `site-ask.ts` is deleted, and the
      cli's `contentPrompt` with it.
- [x] 3.3 **Mojo**, when the owner picks it up: an API key in place of the login,
      and its `ask.test.ts` off the stand-in `claude`.
  - Done with 2.4 rather than after it, on the owner's word (`FJS-D2659`): its tree
    links this one, so removing `AskBox` had to move it. 173 tests pass. **Owed:** the
    key on its server before its next deploy, or Ask there answers "not set up".
- [ ] 3.4 **What each ask cost, and who paid.** The cost is on the ask today. Who
      paid waits on `customer-keys.md` 1.4 and Q2.

## Phase 4 — The dev Ask panel

Goal: decide it on what Phases 0 to 3 showed.
Done when: Q3 is ruled.

- [ ] 4.1 **List what a client's ask in the panel really uses**, from ELA's own
      runs. It is a larger job than the website's: it reads an app's code, not one
      folder of text; it carries pasted pictures and follow-up questions; and a
      wrong edit is a broken screen, not a wrong word.
- [ ] 4.2 **Rule Q3**, then plan the build as its own paper if it is A.

Our own use of the panel, Workbench and `fli ask` stays on Claude Code: we are the
user there, on our own login or key.

---

## Open questions

- **Q1 — What result in Phase 0 stops this?**
  - **A** — it must pass every ask Claude Code passes, at no more than twice the time or cost.
  - **B** — the owner reads the diffs and decides.
  - **Recommend A** — then B on the diffs that pass. A bar set before the numbers is one the numbers cannot move.
- ~~**Q2 — Which model edits a client's words?**~~ **Answered 2026-12-31 (`FJS-D2656`): A — Claude Opus 5.6, $4 and $20 per million tokens in and out.** Today none is named, so each account's Claude Code default runs.
  - **A** — Claude Opus 5.6, $4 and $20 per million tokens in and out.
  - **B** — Claude Sonnet 5.6, half that price.
  - **Recommend A** — unless 0.3 shows B passing the same asks. An ask costs cents on either, so quality decides.
- **Q3 — What does a client's Ask panel run on?** The same question as `client-workspaces.md` Q10, once this exists.
  - **A** — a rebuild on the API, so a plan can include it.
  - **B** — Claude Code on the client's own key, which the rule allows today.
  - **Recommend B** — until a client declines for want of an Anthropic account. It needs no rebuild.
- ~~**Q4 — Does site-kit keep Claude Code as a second way to ask?**~~ **Answered 2026-12-31 (`FJS-D2659`): A — no: the API is the only one.**
  - **A** — no: the API is the only one.
  - **B** — yes, an app picks.
  - **Recommend A** — two engines are two sets of behavior to test and explain, and nobody has asked for the second.
- ~~**Q5 — Does the owner's editor get an engine of its own, amending `FJS-D1242`?**~~ **Answered 2026-12-31 (`FJS-D2657`): A — yes, if Phase 0 meets Q1's bar.**
  - **A** — yes, if Phase 0 meets Q1's bar.
  - **B** — no: one engine stays, and a site's owner asks only on a key of their own.
  - **Recommend A** — the two are now under different rules for who may pay, which `FJS-D1242` did not have to weigh.

## Not in this plan

- Changing what an owner may edit, or how a draft is published.
- Showing the edit as it is typed. The editor polls today and can go on doing so.
- Other model vendors.
