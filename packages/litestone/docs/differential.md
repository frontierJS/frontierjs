# The differential run

`differential/` builds random schemas, principals and operation lists, runs each
against litestone and against a reference model written from these docs, and
compares every answer, every row left in the tables and every event. It is not
shipped (`package.json` `files`) and reaches litestone through its public API alone.

`harness.mjs` is the loop over a case, the comparisons, the shrinker, the shards
and the report, and it takes a DOOR: the way a case reaches the code under test.
`run.mjs` is litestone's door, and Junction's is `packages/junction/differential/`
(`packages/junction/docs/differential.md`), which sends each operation as a
request. `Model.predictEach` and `Model.atGate` exist for that door: a write of
many there is a loop of single writes. A change to `harness.mjs` is proved by
the fixed run printing what it printed before, line for line.

## Rules a change must keep

- **`model.mjs` is written from `docs/`, never from `src/`** (`FJS-597`). A rule whose only source is litestone's own answer joins § Observed only below, which is the weak part of the oracle: a defect planted there is graded against the behavior it changed from.
- **A disagreement has three ends.** The model was wrong: fix it and its source row here. The docs do not say: the generator stops producing the case and it joins § Not generated. Litestone is wrong: `fli file` it, and add an excuse under `KNOWN` in `model.mjs` naming the id only where the run cannot see past it.
- **An excuse goes when its row closes.** A fix for a row in § Open disagreements deletes that `KNOWN` branch in the same change, so the run grades the fixed behavior from then on.
- **A new rule family joins `self-check.mjs` with a planted defect.** The first clean zero this harness printed came from a generator that produced nothing the defect could touch. A defect marked `weak` says why the run is not expected to catch it; its miss is printed and does not fail the check.
- **A clean fixed run is not a clean sweep.** A disagreement here turned up about once in 3,000 cases, so a change to the model or to a write path gets several `--shards 4 --seconds 60` runs from fresh seeds before it is called clean.
- **A `src/` line a planted defect names moves with its anchor.** `test` runs `self-check.mjs --anchors` and fails by defect name when one no longer finds its line.
- **The `--cells` number in the `test` script is what the fixed seeds decide.** A generator or model change that moves it is restated there: raised to the new count, lowered only with the reason in the commit.

## Running it

```bash
bun run differential                    # 40 seconds from a fresh seed; add --shards 4
bun differential/run.mjs --seed 7 --cases 1          # replay one case exactly
bun differential/run.mjs --src /path/to/a/package    # grade another copy of litestone
bun run differential:self-check         # plant every defect in a copy of src/, about four minutes
```

`test` ends with the fixed run: four shards of 250 cases from seed 1, every
case run to its end whatever the clock says. `--cases` counts per shard.

**A failure prints its own replay line** and a script of the shrunk case: the
schema, the calls in order, what the docs say and what litestone answered.
`DIFFERENTIAL_KNOWN=off` grades the open disagreements again, and their seeds
replay only with it. `DIFFERENTIAL_FAMILIES=nested,field,relation` names the
rule families a schema may carry; drop one to grade without it.

## How a coverage cell counts

A cell is an operation on a model against a rule key (`doc.updateMany ×
doc.update`). It counts only when the rule DECIDED that case: `predict(op, i,
key)` runs the model again with that one rule switched off, and the cell counts
when the answer, the events or the tables come out different. A rule that is in
the schema and changes nothing counts for nothing.

The shape of a decided case is read off the rows the rule acted on: one row,
several rows, several parents, the insert or the conflict half of an upsert, a
value the caller forged or the engine stamped. `mapped`/`unmapped` and `via
path`/`via check`/`via quantifier` are claimed only when EVERY rule of that
operation carries the form, so the decision went through it. The plan of cells,
the shapes asked of each and the exclusions with their reasons are in `gen.mjs`
(`plannedCells`, `wantedShapes`, `EXCLUDED`); the full report prints all three.

## Open disagreements

Each is excused under `KNOWN` in `model.mjs` at the line that names its id.

| Row | Litestone | The docs |
| --- | --- | --- |
| `FJS-5032` | holds a soft-deleted parent to `@minItems` on `update`, `delete`, a child's write and a commit that follows an `upsertMany` conflict, and not on `updateMany` | *a parent that no longer exists is held to nothing* (`schema.md`) |
| `FJS-5033` | admits a row that closes its own parent outside a transaction and refuses it inside one; grades a batch against the tables as the statement found them, and a nested create's children one at a time | *a parent you can read once your row exists* (`FJS-D576`) |
| `FJS-5034` | refuses `asSystem()` carrying a stale version with 409; never generated | *`asSystem()` writes skip the check* (`schema.md`) |
| `FJS-5035` | answers a bare create of a bounded parent with `ValidationError` ahead of the gate | *rejected before any SQL runs* (`access-control.md`) |
| `FJS-5036` | stamps `@updatedBy` on an `upsertMany` insert, where `create` leaves it null | no sentence either way |
| `FJS-5037` | refuses a row that opens its own parent when the key arrives by `connect`, and admits it by the plain key | *the `{ team: { connect: … } }` spelling* is the same write (`access-control.md`) |

## What the model rests on

**Three grades of source.** *Docs* is a sentence in `docs/` or the
`data-hazards` skill. *Test* is an assertion in `test/`. *Observed* is litestone's
own answer to a probe, with no document behind it.

### Taken from the docs

| The model does | Sentence |
| --- | --- |
| `@@allow` holds on TRUE, `@@deny` fires on TRUE or UNKNOWN, an absent claim or a null column is UNKNOWN, `x == null` is a boolean | `access-control.md` § An absent claim is UNKNOWN |
| no `@@allow` for an operation is unrestricted; allows are ORed; deny wins | `access-control.md` § Row-level policies |
| the gate throws `AccessDeniedError` before anything, with the level required and held | `access-control.md` § Gates |
| levels: no id 0, `verifiedAt: null` 1, signed in 3, with a `role` 4, `isAdmin` 5, `isOwner` 6, `isSystemAdmin` 7, `asSystem()` 8 | `access-control.md` § Levels, § The default resolver; `warden.md` |
| a model with no gate and no rule is system-only once the schema has any access rule | `access-control.md` § Gates |
| a policy filters on read, update and delete and throws on create | `access-control.md` § Combining them |
| `postUpdate` grades the row as it would be, with the tables holding it, and rolls the write back | `access-control.md` § An `update` policy grades the row as it IS |
| `asSystem()` lifts the gate, the policies and `@guarded`, and keeps soft-delete, templates and `@minItems` | `warden.md` § `asSystem()` lifts the Warden; `schema.md` § `@minItems` |
| soft-delete: reads leave deleted rows out, `withDeleted`/`onlyDeleted`, `remove` stamps `now()`, cascade stamps live children with the parent's stamp, `restore` brings back the children carrying it | `soft-delete.md` |
| a soft-deleted row keeps its `@unique` value: `SoftDeletedUniqueError` 409 | `soft-delete.md` § `@unique` and a deleted row |
| templates: every read and write leaves them out without `withTemplates`/`onlyTemplates` | `schema.md` § Templates |
| `@version`: starts at 1; `update` requires it (400) and compares it (409); the bulk verbs and upserts need none; all of them bump | `schema.md` § `@version` |
| `@createdBy` overwrites what a signed-in caller sent; with no principal an explicit value is honored; `@updatedBy` is stamped on every update | `schema.md` § Lifecycle, § Authorship |
| `@minItems`/`@maxItems`: graded once at the outermost commit, a bare create of a bounded parent refused, a soft-deleted child and a template not counted | `schema.md` § `@minItems` / `@maxItems` on a relation |
| a foreign key is a read: a parent the caller cannot read (gate, soft delete, read policy) answers `ForeignKeyError`; the row lands and the parent is asked again; `asSystem()` needs only the row | `data-hazards` § Gates, policies and claims (`FJS-D576`) |
| include: the target's filters and read policy apply, its gate refuses the query | `access-control.md` § Reaching a model through `include` |
| field `@allow(read)`: the field is stripped when the predicate is not TRUE; `@allow(write)`: dropped from create and update data, the rest lands; `asSystem()` sees and writes all | `access-control.md` § Field-level policies |
| a `where` naming a read-ruled field is ANDed with its predicate | `access-control.md` § Field-level policies (*A `where` narrows*) |
| a field write rule is graded against the STORED row | `access-control.md` § Delegating (*graded against the STORED row, like any write predicate*) |
| `@guarded`: stripped from every read, refused on every write naming it (an explicit `null` too), refused in a `where`, unless `asSystem()` | `schema.md` § Visibility & security; `access-control.md` § Field-level policies |
| `box.column`: the parent's stored value; an absent parent is NULL; on create a parent the caller cannot read answers as missing; a hop does not skip a soft-deleted parent | `access-control.md` § `relation.column` |
| `docs.some/every/none(…)`: an EXISTS over the children by their key; a soft-deleted child is not one; `every` fails on a NULL condition; over no children `some` is false and the other two true, on create too | `access-control.md` § `relation.some(condition)` |
| `check(box[, op])`: the parent's row policy for the rule's operation or the named one, and nothing else (no gate); a parent with no policy for it admits | `access-control.md` § Delegating to another model |
| nested writes: `box: { create }` makes the parent first, `box: { connect: { id } }` uses an existing one, `docs: { create: [...] }` makes children after the parent | `relations.md` § Nested writes |
| a write matching no rows announces nothing; `scope` is `row` or `collection` | `internals.md` § Events and the audit trail |
| `$transaction` rolls back on any throw | `querying.md` § Transactions |
| aggregate over no rows: `_count` 0, the rest null; a bare array in a `where` is membership | `aggregation.md`; `hazards.md` |

### Taken from a test

| The model does | Where |
| --- | --- |
| `delete`/`deleteMany` reach a soft-deleted row unasked | `test/verbs-rules.test.ts` header |
| `upsert` over a row a template or a read rule hides answers `UniqueConflictError`; `upsertMany` over a template narrows, over a soft-deleted row refuses | `test/verbs-rules.test.ts` header and grid |
| the event of each verb | `test/write-events.test.ts` |
| a nested `connect` passes the TARGET model's update gate | `test/litestone.test.ts` § GatePlugin, named by `FJS-2770` (read through `fli find`, not opened) |

### Observed only

1. **A single-row write returns the row even when the caller's read rule hides it**, shaped by the field rules.
2. **`update` and `remove` are narrowed by their own rule alone, not by the read rule.**
3. **`upsert` branches on whether the caller can READ the row**; a readable row the update rule refuses answers `null`.
4. **`restore` is graded as an update**: the update gate and the update rule. It bumps no version and stamps nothing.
5. **`remove` and `restore` do not bump `@version` or stamp `@updatedBy`.**
6. **`updateMany` refuses the whole statement when one row fails `postUpdate`**, and when one `@unique` value is written to several rows.
7. **Error classes the docs do not name:** `UniqueConflictError`, `ForeignKeyError`, `ValidationError` for a broken bound, and `AccessDeniedError` for a `@guarded` column named in a write or a `where`. Only the name is compared. Status is compared for `SoftDeletedUniqueError` 409, `VersionRequiredError` 400, `VersionConflictError` 409.
8. **`restore` announces `update/restore/row` once per row**; an `upsert` announces as the `create` or `update` it became.
9. **A rolled-back transaction announces nothing.**
10. **An included to-one parent the caller cannot read is `null`.**
11. **A hard delete of a parent with children is `ForeignKeyError` without `onDelete: Cascade`, and takes every child with it**, whatever the caller may do to the children. A soft cascade stamps every live child likewise.
12. **An `update` moving a row to a parent the caller cannot read is refused** like a create.
13. **A removed parent is not graded for its bound when the remove itself is the write.**
14. **A stripped field is an absent key, not `null`.**
15. **A `where` naming a `@guarded` column is refused ahead of the gate.**
16. **A nested write is the plain writes it stands for**: each row meets its own model's gate, create rule, stamps and unique checks; the call returns the top row; `connect` to a missing or unreadable parent is `ForeignKeyError`.
17. **A quantifier and a path read every row the relation holds**, not only the ones the caller's read rule admits (the generator keeps read rules and templates off the child under a quantifier, so this is untested either way).

### Where two refusals apply at once

The docs give the order gate, then policy, then execute, and say the phase order
is private. So after the gate the model accepts any refusal that applies to the
row (create rule, unique, foreign key, a `@guarded` column), and in a batch any
refusing row's; a `batchIndex` must be a row that refuses with that class. A
broken bound is expected only when nothing else refuses. An `update` on an
unreachable row with no version accepts `null` or `VersionRequiredError`. A
create rule reading a parent the caller cannot read accepts the rule's refusal
or the foreign key's.

### Not generated

| Case | Why |
| --- | --- |
| a defaulted column left out of a create payload that a create rule names | *"answered against the data as written"* does not say whether the default is in it; observed to be |
| a create rule naming a `@createdBy` column, with the payload omitting it | graded as sent or as stamped is not said; the caller sends the stamp's own value |
| a nested create under a parent its creator cannot read | `FJS-D576` and the nested-write docs do not meet |
| `asSystem()` connecting to a soft-deleted or template parent; a child naming a template parent | whether a template or a system `connect` is a read is not said |
| `upsert`/`upsertMany` by a caller who clears one of the create and update gates | observed per-branch for one and update-always for the other; no document |
| `upsertMany` row that conflicts and whose payload the create rule refuses, names an unreadable parent, a `@unique` value or a field-ruled column | *"policed by both rules"* does not say how |
| `@updatedBy` named in a create payload, or `@createdBy` in an update payload, by a signed-in caller | *cannot forge* does not say refused or overwritten |
| a stamp from a principal that carries claims and no `id` | not said |
| `asSystem()` carrying a version | `FJS-5034` |
| a create rule delegating by `check()` to a parent rule that holds only once the new row is counted among the parent's children | the second look is described for a parent the row OPENED; litestone grades before the row lands |
| a create rule whose verdict on the parent its row opens turns on how that parent is read: as missing, as it stood before the row, or counting the row | `FJS-5159`: *answers as missing* and *graded again* are all the docs say; litestone reads it as it stood before the row |
| `restore` of a soft-deleted template; a quantifier over a template child; `check()` through a soft-deleted or template parent | not said |
| a field write rule that reads the row, on a create | there is no stored row and the docs say the predicate is never asked of the payload |
| a negated `check()` | documented for a `@@deny` and a field rule only |
| an `update` restating the foreign key it already holds, under an unreadable parent | observed admitted; only a move is graded |
| a bare create of a bounded parent inside a transaction | `FJS-5028` settled it as refused at the commit; the model does not predict it yet |
| bounds on a parent with plain `@@softDelete` or `@@hasTemplates`; a gate at 9; `write`/`all` as a rule's operation; a principal `id` whose type differs from the column's | left out |

### Not built

Two-hop paths and `this.col` (a third model), many-to-many `connect`/`disconnect`/`set`, `connectOrCreate`, nested `update`/`delete`, `include: { _count }`, `@from`, `select`, `orderBy` on a field-ruled column, `@omit`, `@encrypted`.
