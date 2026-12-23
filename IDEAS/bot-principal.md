---
id: bot-principal
status: proposed
dated: 2026-12-22
---

# A bot acts for a person — a call goes through only when both may make it

**Status: phases 1 and 2 are built, unreleased (2026-12-22).** What holds is in
`packages/litestone/docs/access-control.md`, junction's README and lackey's README.
A Lackey thread is held with one bot for good: history is replayed to the model,
so a bot joining later would read what the assistant was answered.

ELA wants a team of bots: each a `User` of `kind: bot` (`FJS-D1198`) with its
own job, voice and standing, talked to in the app's chat. The person asking and
the bot answering are two principals, and a call today is graded on one.

- **Run as the person** (Lackey now): the bot reaches whatever the person does.
- **Run as the bot**: a crew member asking an office-level bot reads what the
  crew member may not. A confused deputy.

The owner's rule, 2026-12-22: *both must allow, and if a bot can't, it refuses.*

## What is already built

Probed 2026-12-22.

| Part | Owner today |
| --- | --- |
| A bot as a row, with no login, filed as `actorType: bot` | auth's `User.kind`, `issueSession`, `toDataPrincipal` (`FJS-D1198`) |
| Creating one from an admin screen | Basecamp's `hub.createBot` (`FJS-D51`): address at `bots.invalid`, never an owner, never the hub tier |
| Acting as somebody, with both ids in the trail | support mode: `SessionContext.support`, `installLogContext`, `buildLogEntry` in litestone's `audit-log.js` (`actorId` the operator, `subjectId` the person) |
| Refusing a write that outlives the delegation | `refuseDelegated` (`FJS-D628`) |
| Withholding a tool from one caller | `app.mcp.answer(…, { narrow })`; Lackey's `narrow` |
| Grading a call on two standings | **None.** `GatePlugin._resolver` and `claimValue` read one `ctx.auth`. |
| More than one agent in an app | **None.** `LackeyState.agent` is one name and one `about`. |

`narrow` alone does not answer the rule. It hides a method, and says nothing of
rows, fields, or a model reached through another service's include.

## The shape

One scoped client carries **two standings under one id**: the person's
principal, and the bot's standing with **the person's id** on it.

- **The gate** takes the lower of the two levels.
- **A row or field policy** is evaluated for each, and both must pass: ANDed in
  the SQL for a read, both checked for a write.
- **The id is the person's in both**, so `ownerId == auth().id` keeps meaning
  the person's own rows. With the bot's id there, a bot could read none of them.
- **`auth().userType`** is `user` in the first and `bot` in the second, so a rule
  that says *people only* (`FJS-D2228`) refuses.
- **The trail** files the bot as actor and the person as subject, through the
  fields support mode already writes.
- **`refuseDelegated`** counts it as a delegation.

Merging the two into one principal first is smaller and wrong. A claim can
narrow as well as widen (ELA's `isField` marks the lower tier), and a policy may
negate one, so no merge of claims is the intersection for every schema.

### Where it does not reach

- **`asSystem()`** skips policy for a bot as it does for a person. A method that
  uses it is held by its own `gate:`, which grades both.
- **A database Litestone does not own.** ELA reads the old app's SQLite file
  behind a gate of 5. The app must say what each bot reads there.
- **What the model says.** A bot refused a figure can still guess one. The
  refusal has to reach it as a refusal.

## The nine

1. **Origin** — none new: the bot's standing is its `User` row, the person's is their session.
2. **Concept** — no new noun. *Bot* and *principal* exist.
3. **Complexity** — the problem's. Its older name is the confused deputy, and the
   fix is OAuth's *on behalf of*: the intersection of the user's and the client's rights.
4. **Predictability** — one sentence covers every model: *both must allow*.
5. **Derived** — the second standing is built from the bot's row by the app's own
   `getLevel` and `sessionFields`. Nothing is listed twice.
6. **Owner** — Litestone's scoped client for the check, junction's principal seam for
   carrying it. Both exist.
7. **Boundary** — typed on the session beside `support`, and graded where every other call is.
8. **Failure** — closed: a bot with no row, no standing or a removed row reaches nothing.
9. **Silence** — what must stay true: *no call a bot makes succeeds that its person, or the
   bot's own standing under that person's id, would be refused.* What fails when it stops:
   a property test over a schema's gates and policies (1.4). Until then, `none`.

§ IV: *ergonomics vs. strictness* — strictness follows cost, and the cost here is a
leak. Tier: Register.

## Open questions

- ~~**Q1 — When a person talks to a bot, whose permission decides?**~~ **Answered 2026-12-22 (`FJS-D2589`): A — both. The call goes through only when the person and the bot may each make it, and otherwise the bot refuses.**
  - **A** — both. The call goes through only when the person and the bot may each
    make it, and otherwise the bot refuses.
  - **B** — the person's alone, as Lackey runs now.
  - **C** — the bot's alone.
  - **Recommend A.** B gives every bot its person's whole reach; C lets a person
    read through a bot what they may not read.
- **Q2 — How are the two graded?**
  - **A** — two standings under the person's id, each graded, both must pass.
  - **B** — merged into one principal before Litestone sees it.
  - **C** — run as the person, with `narrow` per bot.
  - **Recommend A.** B is wrong wherever a claim narrows or a policy negates one.
    C holds no row and no field. Confidence 3.
- ~~**Q3 — What is a refused bot told?**~~ **Answered 2026-12-22 (`FJS-D2590`): A — which side refused: *you may not*, or *this bot may not*, and for the second, never what the record holds.**
  - **A** — which side refused: *you may not*, or *this bot may not*, and for the
    second, never what the record holds.
  - **B** — the one sentence Lackey gives now for any tool it does not offer.
  - **Recommend A.** The person may know what their own standing reaches, so
    naming the bot's limit tells them nothing new, and it lets them do it
    themselves. When the person is refused too, B's sentence stays. Confidence 2.
- ~~**Q4 — What does a bot say when a row policy hides rows from it but not from its person?**~~ **Answered 2026-12-22 (`FJS-D2591`): A — the answer carries a mark, and the bot says its view is limited.**
  - **A** — the answer carries a mark, and the bot says its view is limited.
  - **B** — nothing: rows are filtered, as for any caller.
  - **Recommend A.** Under B a count is wrong and nothing says so, which is the
    ninth question. Confidence 2: what the second count costs is unmeasured.
- ~~**Q5 — What does Approve run as?**~~ **Answered 2026-12-22 (`FJS-D2592`): A — both, the same as any call.**
  - **A** — both, the same as any call.
  - **B** — the person alone, since a person pressed it.
  - **Recommend A.** Under B a bot proposes what it may not do and one press
    carries it past its limit. The person can do it on the screen. Confidence 3.

## Phase 1 — Two standings on one client

Goal: Litestone and junction grade a delegated call on both.
Done when: the property test in 1.4 passes, and an access test on `example/`
shows a person reading a row their bot is refused, and a bot refused a row its
person is refused.

- [x] 1.1 The session names the bot beside `support`, set only in process.
- [x] 1.2 The gate takes the lower level, and a policy passes both, reads and
  writes, fields, `@@transitions` and nested includes.
- [x] 1.3 The trail files the bot as actor and the person as subject, and
  `refuseDelegated` refuses it.
- [x] 1.4 The property test: over generated principals and every model of
  `example/`, what the pair may do is a subset of what each may.
- [x] 1.5 Frames and channels: a live update to a bot's turn is graded the same.

## Phase 2 — Lackey answers as more than one agent

Goal: a thread is held with a bot, and its tools, words and limits are that bot's.
Done when: two bots in the browser drive answer in one app, and one refuses a
call the other runs.

- [x] 2.1 The agent is resolved per message rather than fixed at boot: name,
  `about`, `narrow`, and the bot's principal.
- [x] 2.2 Both doors, the API key's and the local `claude`'s, run the pair.
- [x] 2.3 The refusal says which side refused (Q3), and an answer over hidden rows
  is marked (Q4).
- [x] 2.4 The panel shows who answered, marked as a bot, and takes an `@name`.
- [x] 2.5 A card's Approve runs as both (Q5).

## Phase 3 — ELA is the first caller

`fjs-prototypes/ela/docs/plan/team.md`.
