# Traits

A `trait` is a reusable model fragment — a chunk of fields and model-level attributes that get spliced into a model via `@@trait(T)`. Traits are erased at parse time; nothing in the rest of the codebase needs to know they existed.

```lite
trait Dates {
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  @@index([createdAt])
}

trait SoftDelete {
  deletedAt DateTime?
  @@softDelete
}

model Post {
  id    Int @id
  title String

  @@trait(Dates)
  @@trait(SoftDelete)
}
```

The `Post` model ends up with `createdAt`, `updatedAt`, `deletedAt` fields, the `@@index([createdAt])`, and `@@softDelete` — exactly as if you'd written them inline.

## Why traits

Most apps end up with the same field clusters on every model: timestamps, soft-delete, audit, tenant-scoping, ownership. Without traits, you copy-paste them. Adding a fourth field to your audit cluster means editing 30 model declarations. With traits, you change one place.

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User { id Int @id  @@auth }

trait Audited {
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  @@createdBy
  @@updatedBy
  @@trail(audit)
}

model Order   { id Int @id  total  Int     @@trait(Audited) }
model Invoice { id Int @id  number String  @@trait(Audited) }
model Payment { id Int @id  amount Int     @@trait(Audited) }
```

Add a `deletedById` field to `Audited` and all three models pick it up on the next migration.

`@@createdBy` / `@@updatedBy` are the authorship half of that cluster — each
expands into a nullable FK plus a named relation to the `@@auth` model, stamped
from `ctx.auth`. Writing the four fields out by hand still works and is what the
attributes desugar to; see [schema.md](./schema.md#authorship). A trait carries
them like any other model attribute.

## Syntax

```lite fragment
trait <Name> {
  <field declarations>
  <model-level attributes>
}
```

Inside a trait you can put almost anything you'd put in a model: scalar fields with attributes, optional fields, arrays, relations, validators, transforms, encrypted fields, computed fields, `@from` derived fields, model-level policies (`@@allow` / `@@deny`), `@@gate`, `@@softDelete`, `@@trail`, `@@index`, `@@unique`, `@@noStrict`, even other traits.

What you **can't** put in a trait:

- `@id` on a field — the host model owns its primary key
- `@@id([...])` — same reason
- `@@map("table")` — the host model owns its table name
- `@@db(name)` — the host model owns its database routing
- `@@fts([...])` — only one FTS index per model; the host owns it

These are caught at parse time; an attempted use produces a clear error —
`Trait 'Identifiable' field 'id': @id is not allowed in a trait (the host model
owns its primary key)`.

## Use site — `@@trait(T)`

A model includes a trait by adding `@@trait(T)` to its model-level attributes. One per line, repeatable.

```lite
model User { id Int @id  @@auth }

trait Dates      { createdAt DateTime @default(now())  updatedAt DateTime @updatedAt }
trait SoftDelete { deletedAt DateTime?  @@softDelete }
trait Authored   { @@createdBy }

model Post {
  id    Int @id
  title String

  @@trait(Dates)
  @@trait(SoftDelete)
  @@trait(Authored)
}
```

The order of `@@trait` declarations matters for one specific case: model-level attributes that are list-evaluated (like `@@allow` and `@@deny`). Trait attributes are spliced in declaration order, then the host's own attributes follow last. So a host's `@@deny` always evaluates after any trait's `@@allow`.

For all other purposes, order doesn't matter.

## Conflict resolution

Three rules, in order:

**1. A host replaces a trait field only with `@override`.** A host model declaring a field a trait already supplies is refused unless the host's line says `@override`; with it, the host's whole line replaces the trait's (`FJS-D1276`). Useful for tightening a reference trait's default:

```lite
trait Dates {
  createdAt DateTime @default(now())
}

model Post {
  id        Int  @id
  createdAt DateTime @default(now()) @map("created_at") @override
  @@trait(Dates)
}
```

```lite throws
trait Dates { createdAt DateTime @default(now()) }

model Post {
  id        Int @id
  createdAt DateTime
  @@trait(Dates)
}
//  Error: Model 'Post': field 'createdAt' is declared by the model and by trait 'Dates' — mark it @override or remove one
```

`@override` on a field no trait supplies is refused too, so a trait that drops the field says so at the host. A trait field cannot carry it — a trait colliding with a nested trait is rule 2.

**2. Two traits → same field name → parse error.** No silent ordering-based winner, and the host declaring the field itself does not lift it — the two traits are still both providing `foo`:

```lite fragment
trait X { foo String }
trait Y { foo String }

model M { id Int @id  @@trait(X)  @@trait(Y) }
//        Error: Model 'M': field 'foo' provided by both @@trait(X) and @@trait(Y)
```

```lite fragment
trait X { foo String }
trait Y { foo String }

model M {
  id  Int @id
  foo String @override      // still refused — rule 1 is host against ONE trait
  @@trait(X)
  @@trait(Y)
}
```

The way out is to move the field out of one of the traits.

**3. Model-level attributes are additive.** If `Dates` adds `@@index([createdAt])` and `Audited` adds `@@trail(audit)`, the host gets both. If two traits both add `@@allow(read, X)`, the host gets both rows in its policy list — same effect as if you'd written them inline.

## Nested traits

A trait can itself include other traits:

```lite
database audit { path "./audit.db"  model AuditTrail }
model AuditTrail { id Int @id @default(autoincrement()); operation String; model String; createdAt DateTime @default(now()); @@db(audit); @@gate(8) }

model User { id Int @id  @@auth }

trait Dates {
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
}

trait Audited {
  createdById Int?
  createdBy   User?    @relation("created", fields: [createdById], references: [id])
  @@trail(audit)
  @@trait(Dates)        // includes Dates' fields and attributes
}

model Order {
  id Int @id
  @@trait(Audited)      // gets createdById, createdBy, createdAt, updatedAt, @@trail(audit)
}
```

Cycles are detected at parse time:

```lite fragment
trait A { @@trait(B) }
trait B { @@trait(A) }
//        Error: Trait cycle detected: A → B → A
```

## What gets spliced where

Inside a trait, fields and model-level attributes coexist. When the trait is spliced:

- **Fields** are added to the host model's field list, before the host's own fields. (So `createdAt` from `@@trait(Dates)` appears before the host's `id` in field-iteration order, but field-position has no semantic meaning at runtime.)
- **Model-level attributes** are added to the host's attribute list, before the host's own attributes. So host attributes "have the final say" in any list-evaluation pass (`@@allow` / `@@deny` are evaluated in order).

The `@@trait(T)` reference itself is removed from the final model — it's not exposed to the migration system, the client, or any tooling. After parsing, the model looks identical to one written without traits.

## TypeScript output

Trait-spliced fields appear directly in the model's TypeScript interface — there's no separate `Dates` interface. From a type perspective, traits are pure code reuse, not a runtime concept:

```ts fragment
// generated types
interface Post {
  createdAt: string
  updatedAt: string
  deletedAt: string | null
  id:        number
  title:     string
}
```

If you want a separate type for `Dates`, declare it in your application code.

## Migrations

Trait splicing is a parser-stage transformation. The migration system never sees traits — it sees a fully-resolved model with all the spliced fields. So:

- Adding a `@@trait(T)` adds the trait's fields as new columns. Standard column-add migration.
- Removing a `@@trait(T)` removes those columns. Standard column-drop migration.
- Changing a field within a trait propagates to every model using that trait — generates an `ALTER COLUMN` per host.

`migrate verify` and `litestone doctor` work normally; they see the post-splice schema.

## When to use traits vs separate models

Use a trait when the cluster of fields is **conceptually part of every model that has them** — timestamps belong to a Post, not somewhere else. Use a separate model + relation when the data has its own identity — addresses belong in their own table because addresses can exist without a Post.

A useful test: would you ever query the cluster on its own? "Find all addresses in Boston" makes sense — Address is a model. "Find all timestamps from yesterday" doesn't — Dates is a trait.

## Comparison to ZenStack `type` / `with`

ZenStack v3 has a similar feature called `type X / model M with X`. Litestone's `trait` is the same concept with two differences:

1. **Naming.** `trait` and `@@trait(T)` consistent with the cross-cutting-concern terminology familiar from Rust, Scala, Ruby (concerns), Sass (mixins). ZenStack reused the word `type` for both this case and JSON shape validation.
2. **Use site.** Litestone uses `@@trait(T)` as a model-level attribute — consistent with `@@index`, `@@allow`, etc. ZenStack uses `with` as a model-declaration-line keyword. Both work; the attribute form composes more cleanly with the rest of Litestone's schema language.

Litestone reserves the `type` keyword for typed JSON columns (`Json @type(Address)`) — a different feature, shipped separately. See [json-types.md](./json-types.md).

## `extend model` — the other direction

A trait is opted **into**, by the model. That requires the model's author to have known about it, which is exactly what is not true of a model a package shipped.

`@frontierjs/auth` ships `Credential`, `Session`, `Verification` and `OauthFlow`. It owns their columns. What it cannot know is where those rows sit in *your* schema: the relation back to your own `User`, whether you audit them, and — under row tenancy — that they span tenants rather than belonging to one. So an app imports the file and says the rest:

```lite fragment
import "@frontierjs/auth/db/auth.lite"

extend model Session {
  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
  @@tenant(none)
  @@trail(audit)
}
```

Before this the only way to say it was to paste the four models in and edit them, and a copy stops being the package's the first time either side moves. Basecamp's did: it carried `@guarded` where the package writes `@secret`, so every OAuth token it stored was in plain text — and its own test suite was green throughout, because nothing anywhere compares a copy to its original.

### The rules

An extend **adds**. Three things are refused by name rather than resolved, and each is a real mistake that otherwise looks like a working schema:

| Refused | Why |
| --- | --- |
| an extend naming no model | a misspelling, or an import that did not resolve, does nothing at all — forever, and silently |
| a field the model already declares | that is editing a package's column, which is the copy this feature removes |
| a second `@@gate`, `@@db`, `@@softDelete`… | a single-valued attribute twice is two answers, not a narrowing |

```lite
model User    { id Int @id  @@auth }
model Session { id Int @id  userId Int }

extend model Session {
  user User @relation(fields: [userId], references: [id], onDelete: Cascade)
}
```

`@@allow`, `@@deny`, `@@index`, `@@unique`, `@@check` and `@@trait` are repeatable and compose as they do anywhere else — an app adding an `@@allow` to an imported model widens it exactly as if the line had been written in the model's own body.

Order does not matter. Extends are collected across the whole import tree and applied once it is merged, so a file may extend a model it is imported *by*. They are applied **before** traits, so an extend may carry a `@@trait(T)` of its own.

## See also

- [schema.md](./schema.md) — full schema language reference
- [access-control.md](./access-control.md) — `@@allow` / `@@deny` policies
- [trail.md](./trail.md) — `@@trail` for audit trails
