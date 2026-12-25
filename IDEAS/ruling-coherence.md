---
id: ruling-coherence
status: proposed
dated: 2026-12-22
---

# Idea — one current answer per subject

`DECISIONS.md` should hold what is true now, and why. Today it also holds answers
that were replaced, and most of those do not say so. This paper folds each subject
into one current ruling that keeps the useful reasoning from the old ones, deletes
the old ones, and stops the pile growing back.

[`IDEAS/ruling-enforcement.md`](ruling-enforcement.md) grades a ruling against the
code. This paper grades rulings against each other.

## Why not just drop the old rulings

Most rulings are not old. They are the only record of a rule still in force. The
replaced ones can go (`FJS-D2576` already says so), and pre-alpha is the cheapest
time to do it. Three things make it more than a delete:

1. **Nobody knows which ones they are.** Seven carry a retired status. The read below
   found about 50 more that are replaced, wholly or in part, and look current. An
   agent that finds one follows it.
2. **The reason has to survive.** 185 rulings went against the recommendation. A
   session that cannot see why B lost will recommend B again, because it looked best
   the first time too.
3. **Ids are cited.** Code and scripts cite 1,354 different rulings. A deleted id
   needs its citations moved to the ruling that replaced it.

So a fresh start is right, taken one subject at a time and not as a second file
written beside the first.

## Measured 2026-12-22

Agents read all 2,392 rulings once, in 20 groups. Three more tried to disprove the 90
strongest suspected conflicts inside a section. Seven more compared rulings across
sections and found 46 further pairs, which only their finders have checked.

| Of the 90 | Count |
| --- | --- |
| The later ruling wins and the earlier does not say so | 50 |
| Not a conflict once both are read | 25 |
| `PHILOSOPHY.md`, `CLAUDE.md` or an Invariant is out of date | 6 |
| Unclear | 5 |
| Both cannot be followed | 4 |

- 1,138 rulings cite no ruling and are cited by none, so nothing leads a reader from
  the old answer to the new one.
- By subject: 1,572 framework, 334 one product, 251 one app, 170 process, 65 one-off.
- `PHILOSOPHY.md` § VII already says the later date wins and the earlier is struck in
  place. Nothing checks it.

Working files, gitignored: `.cache/rulings/coherence/`. The one-line claim per ruling
is `out-*.jsonl`; the pairs are `p2/verified-*.jsonl` and `p2/cross-*.md`.

## The shape

A folded ruling is an ordinary ruling with one extra paragraph:

```md
### <a id="fjs-dNNNN"></a>DATE · `FJS-DNNNN` — the rule as it stands today

Why it is this way.

**Tried before:** `busy(el)` in ui (D590), dropped because `$async` already owns
"this call is in flight". Reopen if a busy element outside a `.mesa` file turns up.
```

**Tried before** carries only what would stop somebody proposing the old answer
again. An old ruling with nothing like that leaves no trace. Git keeps the text.

## Open questions

### The register

- ~~**Q1 — How does the list become fresh?**~~ **Answered 2026-12-22 (`FJS-D2580`): A — subject by subject, in `DECISIONS.md`: fold the rulings on one subject into one, move their citations, delete them. A ruling that is alone on its subject and still true is left as it is. An amended ruling is folded with what amended it, so this narrows `FJS-D2576`, which keeps those.**
  - **A** — subject by subject, in `DECISIONS.md`: fold the rulings on one subject
    into one, move their citations, delete them. A ruling that is alone on its subject
    and still true is left as it is. An amended ruling is folded with what amended it,
    so this narrows `FJS-D2576`, which keeps those.
  - **B** — a new file written from scratch, with the old one removed when it is done.
  - **C** — delete only the rulings already marked superseded, as `FJS-D2576` has it.
  - **Recommend A** — it ends where B does, and each fold is small enough to review.
    B restates 2,392 rules at once, and nothing would notice one it dropped or
    reworded. C leaves the unmarked ones. Confidence 3.

- ~~**Q2 — Where do rulings about one product or app go?**~~ **Answered 2026-12-22 (`FJS-D2581`): D — Haven's move to a register of their own under `packages/haven/docs/`; every other one stays, marked with its scope, in a section at the end.**
  - **A** — out of `DECISIONS.md`, into a register in that product's or app's folder.
  - **B** — they stay, and each carries its scope so a reader can filter.
  - **C** — nothing changes.
  - **D** — Haven's move to a register of their own under `packages/haven/docs/`; every
    other one stays, marked with its scope, in a section at the end.
  - **Recommend B** — up to 585 rulings, and ids, `fli find` and the checks all read
    one file. A is worth it if filtering does not help. Confidence 2.

- ~~**Q3 — What stops it happening again?**~~ **Answered 2026-12-22 (`FJS-D2582`): A — by subject. A ruling names one main subject and any others it affects, from a fixed list based on `VOCABULARY.md`. The list is built one section at a time as Q1 folds, and a section not yet folded falls back to similar wording.** In every option `fli decide` lists the related
  rulings before it writes, asks of each whether it is replaced, narrowed or untouched,
  edits the old ruling in the same write and records the answers; `register:check`
  refuses a new ruling without them. The options differ in how a related ruling is found.
  - **A** — by subject. A ruling names one main subject and any others it affects, from a
    fixed list based on `VOCABULARY.md`. The list is built one section at a time as Q1
    folds, and a section not yet folded falls back to similar wording.
  - **B** — by subject, with the vocabulary finished before the first fold.
  - **C** — by similar wording only.
  - **Recommend A** — the measurement below: text finds 30 of the 50 at best in a list
    short enough to read. B settles words before anybody knows which ones rulings need.
    Confidence 2.

Q3 was measured on the 50 confirmed replacements: given the later ruling, does the method
list the earlier one?

| Method | Found |
| --- | --- |
| `neighbors` in `scripts/frame-loop.mjs`, five results | 3 |
| Either ruling cites the other | 12 |
| Similar wording (TF-IDF), ten results | 30 |
| A topic tag in common, from the audit's free tags | 31 |
| A `VOCABULARY.md` word in common | 45, in a list of about 1,970 |

The wording row had the audit's one-line claims to read, and one agent tagged both halves
of most pairs, so both are flattered. The audit invented 2,980 tags and used 1,931 of them
once, which is why the list is fixed. The subject line itself is not measured.

### Rulings that cannot both be followed

- **Q4 — Erasing a person: is a row about them kept or deleted?** `FJS-D663` keeps the
  row and nulls its `@personal` columns. `FJS-D880` deletes it when the delete gate
  admits SYSTEM. The walk is not built (`FJS-2099`).
  - **A** — kept and nulled; refused, naming the model, where SYSTEM cannot update it.
  - **B** — the gate decides, as `FJS-D880` has it.
  - **Recommend A** — a gate says who may delete, not that erasing one person should.
    Under B an ordinary gate removes messages and reports other people still read.
    Confidence 2.
  - Either way it has to say what happens at a child whose delete gate is 9, which no
    ORM call deletes. `FJS-D1281` now says so instead of telling an erasure to delete
    those children first.

- **Q5 — How does an enrolled Outpost move to a new version?** `FJS-D1820`: a person
  re-enrolls it. `FJS-D1650`, later: Basecamp rewrites the version in the unit over
  `/exec`. `upgradeOutpost` is not built.
  - **A** — re-enroll only.
  - **B** — Basecamp upgrades it, and re-enrolling stays for a box that is offline.
  - **Recommend B** — `FJS-D1820` refused a remote rewrite as a new way for a
    compromised Basecamp to change a box, but `/exec` already runs outside the
    Outpost's sandbox (`FJS-D602`). Confidence 2.

- **Q6 — May a column point at any model?** `FJS-D189` refuses a polymorphic relation,
  because an `include` through it cannot be graded honestly. `FJS-D2149` rules a
  `Reference` column whose `include` resolves through the target's gate. Not built.
  - **A** — `FJS-D2149` whole, answering `FJS-D189`'s objection first.
  - **B** — a `Reference` column that checks the model exists, with no `include`.
  - **C** — two plain columns, as `FJS-D189` has it.
  - **Recommend B** — it replaces the hand-kept pair and leaves out the one part
    `FJS-D189` objects to. Confidence 2.

- **Q7 — One version for every package, or one each?** `FJS-D948` rules one train.
  `FJS-D1728` and `FJS-D2084` describe releases that bump only what changed, which is
  what happens.
  - **A** — the train stands, and the other two hold until `IDEAS/upgrade.md` Phase 0
    builds it.
  - **B** — one each, and `IDEAS/upgrade.md` is reworked.
  - **Recommend A** — the upgrade plan is built on the train, so this is work not yet
    done. All three rulings should say so. Confidence 2.

- **Q8 — Whose Cloudflare account holds a converted ksite site?** `FJS-D2462` gives
  each client their own. `FJS-D2484` has Basecamp release all 99 with the credentials
  held once. `FJS-D2464` puts the deploy code in Mojo, and `FJS-D2474` keeps it there
  for sites built in Mojo.
  - **A** — Kobami's account, released by Basecamp; a site moves to the client's
    account when it moves into Mojo.
  - **B** — each client's own account from the day it converts.
  - **Recommend A** — 99 sites fit under the 500 cap, and B needs 99 accounts before
    the first cutover. Confidence 2.

- **Q9 — Is it `auditPlugin` or `audit`?** `FJS-D1077` makes a plugin a bare noun;
  `FJS-D873` names `auditPlugin`, which shipped.
  - **A** — rename it, moving every caller.
  - **B** — record it as an exception.
  - **Recommend A** — nothing has shipped to anybody, and the rule has no reason to
    bend here. Confidence 2.

The per-verb route options (`FJS-D2219` against `FJS-D1369`) are already `FJS-D2271`.

### Words the Access control list needs

Every other subject already has a `blessed` row, or a ruling that names it
(`FJS-D1950`). Counts are rulings filed under the word first, then rulings that also
touch it.

- ~~**Q14 — What is a column marked `@guarded`, `@secret`, `@encrypted` or `@hashed` called?**~~ **Answered 2026-12-22 (`FJS-D2583`): A — *protected field*: the columns Invariant 7 logs as `[redacted]`.** 10 and 11.
  - **A** — *protected field*: the columns Invariant 7 logs as `[redacted]`.
  - **B** — *secret*.
  - **C** — *guarded field*.
  - **Recommend A** — Invariant 7 and 112 files already say it. B is also one of the
    marks and a Basecamp model, and C reads as `@guarded` alone. Rails and Laravel
    each name hiding and encrypting separately, so neither offers one word. A ruling
    about `@system` is filed here without calling that column protected. Confidence 3.

- ~~**Q15 — What is a thing that proves who somebody is called?**~~ **Answered 2026-12-22 (`FJS-D2584`): A — *credential*, for the concept and for auth's `Credential` row.** A password, a TOTP
  secret, an API key, a one-time code. 12 and 8.
  - **A** — *credential*, for the concept and for auth's `Credential` row.
  - **B** — *authenticator* for the concept, and *credential* for the stored row.
  - **Recommend A** — the rulings all say it. B is NIST SP 800-63's split, where the
    authenticator is what a person holds and the credential is the record tying it to
    an account, but *authenticator* here already means the phone app, and two words
    could file two conflicting rulings apart. Confidence 2.

- ~~**Q16 — What is SQL an app writes by hand called?**~~ **Answered 2026-12-22 (`FJS-D2585`): A — *raw SQL*, the caller-limited kind and the `asSystem()` kind alike.** 6 and 1.
  - **A** — *raw SQL*, the caller-limited kind and the `asSystem()` kind alike.
  - **B** — *scoped SQL*.
  - **Recommend A** — 81 files say it, and *scoped SQL* appears in no code or document
    outside the registers and names only one of the two kinds. Confidence 3.

- ~~**Q17 — What is a page built ahead, the same for every visitor, called?**~~ **Answered 2026-12-22 (`FJS-D2586`): A — *prerender*; `publishes:` is a rule about it.** 8 and 0.
  - **A** — *prerender*; `publishes:` is a rule about it.
  - **B** — *publish*.
  - **C** — *static page*.
  - **Recommend A** — 191 files say it and SvelteKit uses it for the same idea. B
    already means an npm release and putting a client's site live. Confidence 3.

### Principles the rulings follow and the doctrine does not say

Nine candidates were graded against 760 rulings, 580 of them with no doctrine
recorded. Each ruling was graded by one agent, so the counts are rough. The commonest
unstated reason, one owner and no second copy, is already Axiom 3. Each question is
whether to write the principle where named; all four leave the nine questions as they
are.

- **Q10 — Wait for the caller** (decided 95), in § III Concept economy. *A mechanism is
  built when a real use or a measurement asks for it, and says what would reopen it.*
  - **A** — write it, with a limit: names and public shapes settle early, mechanisms
    wait.
  - **B** — write it with no limit.
  - **C** — leave it out.
  - **Recommend A** — `FJS-D2168` and `FJS-D2438` chose to build ahead, so B would call
    them wrong. The limit is a guess and fits neither one cleanly. Confidence 2.

- **Q11 — Claim only what was observed** (52), in § III A projection must be legible.
  *A status, record or guarantee never says more than the system knows.*
  - **A** — write it.
  - **B** — leave it to the ninth question, *can this be wrong without anything saying
    so*.
  - **Recommend A** — the ninth question asks whether a fault shows. This one is about
    a screen that says *healthy* when nobody looked. Confidence 2.

- **Q12 — Forgetting must be safe** (50), in § III Declaration is a contract. *A step
  each author has to remember is a defect; what happens when nobody says anything is
  the safe thing.*
  - **A** — write it, applying once an app has declared something in that area, so
    `FJS-D1212` stands.
  - **B** — write it everywhere and reopen `FJS-D1212`, which leaves a schema with no
    access rule open.
  - **C** — leave it out.
  - **Recommend A** — the section already says a schema that declares nothing is a
    plain ORM. Confidence 2.

- **Q13 — Authority only narrows** (46), a new implication from Axiom 3. *Lent or
  automated standing never exceeds its source, and destroying, spending or publishing
  is a person's act.*
  - **A** — write both halves.
  - **B** — write the first half only.
  - **C** — leave it out.
  - **Recommend A** — no guiding text says either. The second half decided only 16,
    but those are the ones that cannot be undone. Confidence 2.

## Phase 0 — Clear what blocks the first fold

Goal: the documents agree that a replaced ruling is deleted.
Done when: `fli register:check` is green, and `PHILOSOPHY.md` § VII, the
`DECISIONS.md` header and `FJS-D2576` say the same thing.

- [x] 0.1 Rule Q1 to Q3.
- [x] 0.2 Amend `PHILOSOPHY.md` § VII, `FJS-D1764`, `FJS-D196` and `VOCABULARY.md`'s
      Register row, which say a row is kept or never deleted, along with `IDEAS/ruling-enforcement.md` step 1.6.
- [x] 0.3 A test that a deleted id is never issued again.
- [x] 0.4 A check that fails when code or a document cites a ruling id no register
      holds. It is `dead-citation` in `register-check.js`, an error, and the tree
      had none on 2026-12-22.
- [x] 0.5 `fli find FJS-D37 --show` prints `FJS-D370` first; an exact id comes first.

## Phase 1 — Fold one section and measure

Goal: know what a fold costs and how much shorter the list gets.
Done when: the section's ruling count is recorded before and after, and
`fli register:check` finds no dead citation.

- [x] 1.1 Write the subject list for Access control from `VOCABULARY.md`, the schema's
      own words and the one-line claims. The owner rules each word that is missing or
      `open`. Then give each of its rulings a subject. The list is `VOCABULARY.md`
      § Subjects, 25 words; 259 of the 325 rulings carry one.
- [ ] 1.2 Fold each subject with more than one ruling on the same question, carrying
      over every `*Lives in:*` and `*Enforced by:*` line. The owner reads every fold that
      changes what a rule says; one that only merges text needs no reading. The seven
      confirmed replacements are folded (§ What the first folds measured), and so are
      Policy (§ What the Policy folds measured), Gate (§ What the Gate folds measured),
      Authorized app (§ What the Authorized app folds measured), Tenant (§ What the
      Tenant folds measured), Capability (§ What the Capability folds measured),
      Transition (§ What the Transition folds measured), Claim (§ What the Claim folds
      measured), Principal (§ What the Principal folds measured), Bearer (§ What the
      Bearer folds measured) and Trail (§ What the Trail folds measured); the remaining
      subjects are open.
- [ ] 1.3 A second agent, given only the old rulings and the new one, lists any rule
      the fold lost. Done for the first seven, Policy, Gate, Authorized app,
      Tenant, Capability, Transition, Claim, Principal, Bearer
      and Trail; it runs again for each batch.
- [x] 1.4 Count how many of the section's seven confirmed replacements the subject line
      brings together. Six of seven.
- [ ] 1.5 Decide from the counts whether the other sections follow.

### What step 1.1 measured

One agent tagged all 325 from the one-line claims, 2026-12-22, not from the full text.
Step 1.2 reads the text and corrects a subject that is wrong.

- The largest subject is Policy, with 20 rulings and 7 more that touch it.
- Six of the seven confirmed replacements share a subject. The peer pair, now one ruling
  (`FJS-D2070`), did not: one half was about a Peer, the other about the gate on the row
  a Peer reads. This is step 1.4's count.
- 26 without a subject are Haven's and leave under `FJS-D2581`.
- 40 without a subject are about something other than access. The largest groups are
  ingress names and certificates (9), Oracle (4), box SSH keys (3) and `@@require`
  (3: `FJS-D1045`, `FJS-D1261`, `FJS-D2218`). They wait for the list of the section
  they belong to.

### What the first folds measured

The seven confirmed replacements were folded on 2026-12-22. Access control went from
325 rulings to 316: nine deleted, seven kept (`FJS-D361`, `FJS-D502`, `FJS-D1027`,
`FJS-D1133`, `FJS-D1212`, `FJS-D1946`, `FJS-D2070`).

- Citations moved in 81 files.
- The second agent found rules the first draft lost or invented: `FJS-D502` was
  missing a rejected option, `FJS-D2070` had a reopening condition nobody ruled, and
  two rulings outside the pairs (`FJS-D566`, `FJS-D2280`) still stated the one-hop
  bound. All were fixed before anything was deleted.
- Moving an id does not move the sentence around it. Six documents and comments, and
  two messages litestone prints, still gave the old answer. No check finds these;
  each fold needs its moved citations read in place.
- `register:check` cannot see a leftover citation when a question row keeps the
  deleted ruling's id, as three of the nine do. `git grep` finds them.

### What the Policy folds measured

Policy was folded on 2026-12-22. Access control went from 316 rulings to 308: nine
deleted, and `FJS-D295` moved in from API design. The survivors are `FJS-D295`,
`FJS-D303`, `FJS-D566`, `FJS-D576`, `FJS-D1006` and `FJS-D1027`. The other rulings on
the subject each answer their own question and stay.

- Citations moved in 37 files.
- The second agent found six losses or inventions in the drafts, among them the order
  a hidden parent is checked in, what an operation keeps when a role key omits it, and
  a claim about `fli advise` wider than the code. All were fixed before anything was
  deleted.
- `FJS-D296` had replaced part of `FJS-D295` in its own heading, and `FJS-D295` did not
  say so. That is an eighth replacement, one the list of seven missed.
- Rulings beside a fold go stale too: `FJS-D296` described an Orion option since
  deleted, and `FJS-D1698` called two fixed defects open. Both now say what is true.
- Sibling repos cite deleted ids and no check here sees them. `fjs-prototypes` holds
  the ones found: `quo` and `chatwoot` from this batch, others from the first.

### What the Gate folds measured

Gate was folded on 2026-12-22. Access control went from 308 rulings to 304: four
deleted (who activates a flow and who reads it into `FJS-D295`, the code node's level into
`FJS-D272`, the locked-child warning into `FJS-D1281`). The other rulings on the subject
each answer their own question and stay.

- Citations moved in 11 files.
- One planned merge was dropped. `FJS-D845`, on cascading fields, looked like the same
  question as `FJS-D1281`, but the merged heading stated a rule about every cascade that
  nobody ruled.
- Reading a ruling against its code found three gaps: the locked-child warning ships at
  `info` where `warn` was ruled (`FJS-4922`), `signedIn()` still declares the gate
  `FJS-D536` dropped (`FJS-4923`), and a soft `remove()` deleted a locked child
  (`FJS-4924`, fixed 2026-12-22).

### What the Authorized app folds measured

Authorized app was folded on 2026-12-23. Access control went from 309 rulings to 306
(five were ruled since the Gate batch): three deleted (where a person signs in into
`FJS-D1934`, the fixed expiry and the refresh on a copy into `FJS-D1931`). The other
twelve each answer their own question and stay.

- Citations moved in 7 files besides `DECISIONS.md`.
- Few folds, because the subject came from one paper that asked one question per ruling.
  What the reading found was wrong text: `FJS-D1926` said a rotated `encryptionKey`
  leaves an authorized app able to refresh, and `FJS-D1927` said a null `token` is never
  matched. A probe disproved both. `FJS-D800` still put `publicUrl` in the `oauth` block.
- One gap between a ruling and its code: an App with no `encryptionKey` is not refused at
  construction (`FJS-4968`).
- The second agent found lost reasons and three additions not marked as such. All were
  fixed before anything was deleted.

### What the Tenant folds measured

Tenant was folded on 2026-12-23. Access control went from 306 rulings to 304: two
deleted (the per-method opt-out into `FJS-D2320`, the row whose every parent is null into
`FJS-D141`). The other twelve that were read each answer their own question and stay.

- Citations moved in 22 files besides `DECISIONS.md`.
- Again the reading found more wrong text than overlap. Six rulings were corrected in
  place. `FJS-D05` still deferred `FJS-282`, which is built, and gave `tenantFor` to both
  strategies. `FJS-D49` gave 404 as the hub's refusal where `FJS-D408` says 403, and a
  wrong reason for reading through `asSystem()`. `FJS-D310` said `upsertMany` could not
  name a scoped key. `FJS-D360`, `FJS-D1117` and `FJS-D1149` had stale tense or a
  reference to nothing.
- One defect found by a probe: a model scoped by its own `@@tenant(column:)` keeps an
  installation-wide `@unique` (`FJS-4972`).
- The second agent found lost reasons, one rule nobody made (that many cross-tenant reads
  belong to a separate service) and a test cited for something it does not prove. All
  were fixed before anything was deleted.

### What the Capability folds measured

Capability was folded on 2026-12-24. Access control went from 304 rulings to 303: one
deleted (`create` where a stranger is admitted into `FJS-D140`). The other fourteen of
the fifteen read each answer their own question, so thirteen stay under the subject.

- Citations moved in 5 files besides `DECISIONS.md`.
- `FJS-D2557`, on how wide a method's declared scope may be, was filed under
  Capability and is now under Policy. Its heading named options and not the answer.
- `FJS-D140` stays apart from `FJS-D146`, which amended only its closing deferral.
  The deferral is gone and `FJS-D140` states the AND in a sentence.
- Two rulings described syntax that is not built: `@@actions` (`FJS-4974`) and the
  `capabilities { }` label block (`FJS-4975`).
- `FJS-D139` still listed four questions as open that had been settled, `FJS-D146`
  asked for a check that exists, `FJS-D148` still promised a migration its own
  amendment had replaced, and `FJS-D149` still owed a probe.
- `FJS-D139` put bundles in a `Role` row where `FJS-D1671` later ruled a `Group` and no
  `Role`. `FJS-D139` now says so.
- The second agent found one lost reason and a subject word, both restored.

### What the Transition folds measured

Transition was folded on 2026-12-24. Access control stays at 303 rulings: one deleted
(how a button list learns what the caller holds, into `FJS-D2283`), and `FJS-D2283` moved
in from API design. The register went from 2,391 to 2,390. The other six each answer
their own question and stay; `FJS-D511`, `FJS-D470` and `FJS-D502` needed no change.

- Citations moved in 3 files besides `DECISIONS.md`.
- `FJS-D1025` contradicted its own amendment on whether `x-transitions` changes, and is
  now one text. `FJS-D432` left out `@allow`, which the code grades with the rest.
  `FJS-D150` listed three of the five reasons a move is refused.
- Probing the answer `FJS-D2283` gives found it wrong both ways: `transitions()` offers a
  move to a caller below the model's update level (`FJS-4977`), and refuses one the write
  admits where the policy reads a column hidden from the caller (`FJS-4979`). The generated
  spec leaves out one of the five reasons (`FJS-4978`). All three are fixed.
- The two reviewers found three claims wider than the code in the draft, and lost
  reasons. All were fixed before anything was deleted.

### What the Claim folds measured

Claim was folded on 2026-12-24. Access control went from 303 rulings to 302, and the
register from 2,391 to 2,390: one deleted (a policy may name only a declared claim, into
`FJS-D359`). The other five each answer their own question and stay; `FJS-D1279` needed
no change.

- Citations moved in 8 files besides `DECISIONS.md`.
- The deleted ruling and the documents that copied it counted the framework's claims
  wrong. There are ten, and the documents now say so.
- `FJS-D514` left out the two refusals: 401 for a guest and 403 for a signed-in caller.
  `FJS-D1013` described the system claim as one an app must remember, and `createApp`
  stamps it. `FJS-D1134` read as though the rule graded a claim it never grades.
- Probing the sentence on a claim the caller does not hold found it false for `in`: a
  missing list read as an empty one, so a deny over it let the row through
  (`FJS-4983`, fixed the same day).
- The second agent found a heading wider than the code and a reason that was lost. Both
  were fixed before anything was deleted.

### What the Principal folds measured

Principal was folded on 2026-12-24. Access control went from 302 rulings to 301, and the
register from 2,391 to 2,389: two deleted (an agent step's standing, into `FJS-D276`; a
kiosk clock-in, into `FJS-D490`), and `FJS-D490` moved in from API design. The other
seven each answer their own question and stay.

- Citations moved in 2 files besides `DECISIONS.md`.
- The deleted kiosk ruling named the device as the principal and said the trail was
  right without an attester. The person is the principal, and a write with no attester
  is filed under the person alone. `FJS-D490` gave `runAs`'s arguments in the wrong order.
- The deleted agent-step ruling cited `FJS-D283`, which is about run limits, for *every
  node runs as the owner*.
- Not every node does. A `store` node, and the credential an `http.request` node uses,
  are read as the system, and no ruling said so. `FJS-D276` now does.
- `FJS-D290` left out that Orion's own jobs are refused. `FJS-D1430` and `FJS-D2547` now
  say they are not built.
- The second agent found three sentences wider than the code and two lost reasons. All
  were fixed before anything was deleted.

### What the Bearer folds measured

Bearer was read on 2026-12-24 and nothing was deleted. Access control stays at 301 rulings
and the register at the count it had: each ruling on the subject answers its own question.
Ten were corrected in place. `FJS-D1134`, `FJS-D1133`, `FJS-D515` and `FJS-D1430` were
read and needed nothing.

- `FJS-D832` said a session beside any grant is refused. A probe over a real port showed
  that only a grant in a header of its own is. Seven documents and comments repeated the
  wider sentence. The first correction was wrong too: it said a key in `Authorization` is
  passed over, and beside a session cookie the key wins. That probe had used a cookie name
  the app did not read. The owner then ruled both sources, and the redeem now refuses a
  signed-in caller.
- `session: 'merge'` on a cookie grant is accepted and did nothing (`FJS-4987`). It now refuses to start.
- Who the trail's actor is was spread over `FJS-D342`, `FJS-D832` and `FJS-D1133`.
  `FJS-D342` now holds the whole order.
- `FJS-D1132` called the resolver a pure read where `FJS-D1140` has it stamp a time.
  `FJS-D1140` left cookies open and they are built. `FJS-D344` named a callback since
  renamed. `FJS-D341` is not built and did not say so.
- `FJS-D1100` is now under Tenant. `FJS-D2205`, on group chat, is a product choice and
  has no subject.
- The two reviewers found four additions not marked as built rather than ruled, a sentence
  that let any grant merge, and three test citations that proved less than they claimed.
  All were fixed before the register was written.

### What the Trail folds measured

Trail was read on 2026-12-24. Two rulings were deleted and one moved in, so Access control
went from 301 rulings to 302 and the register lost two.

- The tenant-column ruling folded into `FJS-D1727`, which holds both where a fleet's trail lives and what
  its `tenant` column says. The ruling that `$audit()` throws
  folded into `FJS-D1740`, which holds everything
  `$audit()` does that a write line does not. `FJS-D1744` moved in from another section.
- Two rulings described things that are not built and did not say so: reads logged inside a
  support episode (`FJS-D834`, `FJS-4990`) and `history(id)` (`FJS-D1055`, `FJS-4991`).
- Probing the claims found three defects. On a SQLite trail, a rolled-back transaction takes
  the `$audit()`, `denied` and read entries made inside it (`FJS-4992`). Two system verbs
  skip the entry or the throw when `@@require` refuses them (`FJS-4993`). A read that does
  not select the tenant column loses the tenant (`FJS-4994`).
- `FJS-4992` stayed hidden because the rollback test for `$audit()` runs only the parked
  driver, and the one for `denied` awaits nothing between the refusal and the throw.
- The rulings were not narrowed to match the code. Each states the limit and cites its id.
  `FJS-4992` was fixed the same day, and the fix turned up `FJS-4995`: a write landing after
  its own transaction ended joined the next caller's.
- `FJS-D1707`, `FJS-D2218`, `FJS-D1745`, `FJS-D1158` and `FJS-D1288` were corrected in place.

## Phase 2 — The answers land

Goal: Q4 to Q13 are ruled, and the losing text is folded.
Done when: none of them is open, and each kept principle is in `PHILOSOPHY.md`.

- [ ] 2.1 Rule Q4 to Q9 and fold each pair.
- [ ] 2.2 Rule Q10 to Q13 and write the ones kept.
- [ ] 2.3 Re-check the 46 cross-section pairs, then fold the ones that hold.
- [ ] 2.4 File the code that follows both sides: the half-done `CLOUDFLARE_TOKEN`
      rename (`FJS-D1473`), and the hub services that answer 404 where `FJS-D408` says
      403.

## Phase 3 — Keep it fresh

Goal: a new ruling cannot quietly replace an old one.
Done when: ruling a question whose answer is already ruled shows the older ruling
before anything is written.

- [ ] 3.1 Build Q3's answer in `fli decide`.
- [ ] 3.2 Fold the remaining sections, if 1.5 says so.
- [ ] 3.3 Mark product and app rulings with their scope, from the audit's `scope`, and
      move them to a section at the end.
- [ ] 3.4 Move Haven's rulings to their own register. `fli find`, `register:check` and id
      minting read both files, so a Haven id is never issued twice.
