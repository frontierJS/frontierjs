# oracle — package map

**`@frontierjs/oracle`** — the step before `db/schema.lite`. A model reads a
person's words and writes an ANSWER: which catalog entries the domain already
contains, what each adds, who reaches each row, how each thing moves. This
package grades the answer and writes the schema. **No model runs here**
(`FJS-D601`): whatever runs the model calls this module, so CI runs all of it
and the same answer is graded and emitted the same way twice.

`bun run test` — one suite, `test/oracle.test.js`, bun. It parses every
emitted schema with litestone and runs one emitted app on a real client.

---

## Layout

```
src/catalog.js   THE ORIGIN. 32 entities with typed fields, usual links and
                 named lifecycles; 8 actors and what each may do; 18 patterns;
                 5 modifiers. Lifted from the old React mockup, where the same
                 collapses were stated as data and again in prompt text
src/types.js     the words an answer types a field with, and the column each
                 one is. `date` is `String @date`, `money` is `Int @money(<the
                 answer's currency>)`
src/answer.js    checkAnswer(answer) → { ok, refusals, findings, plan }. RULES
                 is the list of what it refuses, and brief.js renders it
src/emit.js      emit(answer, { scaffold }) → { ok, text, models, document,
                 onRegistered, … }. Grades first and writes nothing from a
                 refused answer. onRegistered is the signup hook for a
                 container `system` creates (FJS-D886), null when none needs one
src/brief.js     brief() → markdown for a model: the contract, the types, the
                 actors, RULES and the catalog, all rendered from the data
```

## Traps

- **A delegation may only name an op the parent holds a POLICY for.**
  litestone compiles `check(parent, 'update')` against a parent held only by a
  gate as *no restriction at all*. `accessTable` computes parents first and
  falls back to `read`; a membership that delegated to `update` on a container
  with no update policy let any signed-in caller join any container.
- **`check(parent)` carries the parent's PUBLIC clause.** Under a parent read
  at gate 0 a child delegates to `check(parent, 'update')`, or to nothing when
  the parent holds no update policy; `check(shop)` let every signed-in caller
  read and add to the orders of a published shop (`FJS-1789`).
  A child's own `publicWhen` is ANDed with `check(via)` under such a parent,
  or an active listing in a draft shop is public (`FJS-1881`).
- **A create is an AND.** The caller is the owner/author the row names AND may
  read the parent. Either alone files a row under somebody else's name or
  under a parent the caller cannot see.
- **The owner stamp needs a principal.** `@default(auth().id)` is written only
  where the create gate is above 0; under a public create a visitor has no id,
  and a required stamped column answered every anonymous create with a 500
  (`FJS-1793`).
- **`via` must be a REQUIRED link.** `check()` over a null key allows, so an
  optional parent link admits every row that names no parent.
- **An op nobody holds is gate 8, never a signed-in level with no policy.**
  That shape is what read every tenant's rows in the freehand run
  (fjs-prototypes/charter, Phase 1). `shared` and `public` are the only ways to
  ask for it, and each is a finding.
- **A role is one relation hop then `.some`, and it replaces a delegation.**
  `roles: { update, delete }` on an entity `via` its membership container,
  and `by: <role>` on a move, emit `<via>.<list>.some(userId == auth().id &&
  role == '…')` (`FJS-D1006`); Oracle writes one hop though litestone allows two
  (`FJS-D1027`), so a `via` that reaches the container through another entity
  is refused. A role list
  takes the place of `check(via, 'update')` for that op and sits beside the
  owner/author terms; the op it does not name still delegates, so a
  container no role administers leaves that op to every member who reads it
  (a finding says so). A move is never a `roles` key: its role is `by`.
- **A membership's writes name the administering roles directly** rather than
  delegating to the container's update (`FJS-4144`), so a child that widens
  its own writes does not widen who is in the container.
- **The catalog's `links` are advice.** The emitter never adds one the answer
  did not declare; `brief()` shows them as *usual links*.
- **`User` and `Notification` are reserved** — every scaffolded app declares
  both. The emitter never edits `User` and gives a link to it no back-relation.
- **An answer's switches are litestone words under their own names.**
  `softDelete`, `fts` and `extensible` on an entity, `currency` on the answer.
  Each writes its column (`deletedAt`, `customFields`, `currency`), so a field
  of that name is refused as a collision. Custom fields declared under the
  same `via` parent as their entity are that parent's (`scope:`); otherwise a
  key is the whole installation's.
- **`inferred` is a word check.** It refuses `why`/`cost`/`escape` that say
  *inferred* or *not stated*, which also catches a sentence documenting an
  omission; the rule text tells a model to put omissions in `open`.

## What proves a change

`bun run test` first. A change to what is emitted is proved by
`fjs-prototypes/charter`'s corpus run (`bun builder/run.ts --condition oracle`),
which emits 21 apps, grades each with `parseFile` + `fli advise` + `fli check`,
boots it, and runs an access drive reading every model as a stranger and as a
second tenant.
