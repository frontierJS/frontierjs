# TypeScript

Litestone is written in JavaScript but ships full TypeScript support via generated declarations.

The examples on this page use this schema:

```lite
enum Role { admin member }

/// User account — represents a single company or individual.
model User {
  id        Int      @id
  /// Display name shown in the UI.
  email     String   @unique
  role      Role     @default(member)
  createdAt DateTime @default(now())
  deletedAt DateTime?
  @@softDelete
}

model Order {
  id     Int   @id
  amount Float
}
```

## Generate types


```bash
litestone types                        # writes <schema>.d.ts beside the schema — db/schema.d.ts
litestone types ./db/types.d.ts        # custom output path
litestone types --only=User,Post       # just these models — the MODEL name; an unknown one is refused
litestone types --audience=system      # include the fields a client never sees
litestone types --augment=junction     # add the module augmentation Junction's ServiceTypes reads
litestone types --stdout               # print, no banner
```

Or programmatically:

```js
import { writeFileSync } from 'node:fs'
import { generateTypeScript } from '@frontierjs/litestone'

const dts = generateTypeScript(db.$schema)
writeFileSync('./types.d.ts', dts)
```


## What gets generated

For every model, named for the model — `User`, never `Users`:

```ts
// Full row type — the model name itself
export interface User {
  id:         number
  /** Display name shown in the UI. */
  email:      string
  role:       Role
  createdAt:  string
  deletedAt?: string | null
}

// Create type — a field with an @id, a @default or a ? is optional; a
// @default(now()) stamp like createdAt is absent
export interface UserCreate {
  id?:    number
  /** Display name shown in the UI. */
  email:  string
  role?:  Role
}

// Update type — every writable field optional
export interface UserUpdate {
  id?:    number
  email?: string
  role?:  Role
}


// Where type — extends WhereBase (adds $raw); a bare value is equality
export interface UserWhere extends WhereBase {
  id?:        number | WhereOp<number> | null
  email?:     string | WhereOp<string> | null
  role?:      Role   | WhereOp<Role>   | null
  createdAt?: string | WhereOp<string> | null
  deletedAt?: string | WhereOp<string> | null
  AND?:       UserWhere[]
  OR?:        UserWhere[]
  NOT?:       UserWhere
}

// OrderBy type — one key, or a list of them
export type UserOrderBy =
  | { [K in keyof Omit<User, never>]?: OrderDir }
  | Array<{ [K in keyof Omit<User, never>]?: OrderDir }>

// Service name → row, for @frontierjs/junction's ServiceTypes registry
export interface ServiceTypes {
  users: User
}
```

The accessor on the client type is camelCase: `readonly user: TableClient<User, UserCreate, UserUpdate, UserWhere>`.

A `@system` column is left out of `UserCreate` and `UserUpdate` and sits in `UserSystem`, which the model's `TableClient` takes as a sixth parameter: a write names the column in `data` only where `system: ['col']` names it too, so the write the runtime would refuse does not typecheck.

`findMany({ recursive })` types each row with its `_depth`, and under `nested: true` with `children` of the same shape. Where the argument is a `boolean` variable the row is the plain one, since the call may not walk.

A `Bytes` column is emitted as `Uint8Array`, which is what the client hands back on every runtime; a `Buffer` is one, but a row read is not a `Buffer`.

`--augment=junction` appends `declare module '@frontierjs/junction/client' { interface ServiceTypes extends GeneratedServiceTypes {} }`, written only when asked for because a module augmentation names a package an app may not have installed. A schema with `type` declarations also gets `export interface SeedTypes { TrackingUpdate: TrackingUpdate }`, and with `--augment=junction` `declare module '@frontierjs/junction' { interface SeedTypes extends GeneratedSeedTypes {} }`: a method's `input:` is then checked against those names, and `defineMethod('TrackingUpdate', ctx => …)` types `ctx.data` as the interface. With `--audience=system` it appends `declare module '@frontierjs/junction' { interface AppDb extends GeneratedLitestoneClient {} }` instead of the `ServiceTypes` block, which is what types `app.db` and `$.db` in a service as the generated client. The browser's `ServiceTypes` comes from the client audience's file alone: an app's two files share one tsc program, and two registrations whose rows differ are TS2320 there (`FJS-4507`).


## The typed client

A file made with `--audience=system` registers its `LitestoneClient` with the package, so `createClient()` answers it with no type argument, and `db.employee` and `db.asSystem().employee` are both typed.

The client audience does not register: it strips `@guarded` and `@secret`, which the server's client returns. Two system files in one program declare two clients for one slot, which TypeScript refuses; without one, `createClient()` answers a client whose every model is `unknown`, and `createClient<Db>()` with `Db` imported from the generated file is the explicit spelling.

## Static declarations

`src/index.d.ts` ships with the package and covers the entire public API — `createClient`, all method signatures, `WindowSpec`, `RawClause`, `WhereBase`, `Factory`, `Seeder`, etc.

## WhereBase — $raw in all Where types

All generated `Where` types extend `WhereBase`:

```ts
export interface WhereBase {
  $raw?: RawClause
}
```

This means `$raw` is available in every model's `Where` type automatically.

## RawClause — typed sql tag

```ts
export interface RawClause {
  readonly _litestoneRaw: true
  readonly sql:    string
  readonly params: unknown[]
}

export declare function sql(strings: TemplateStringsArray, ...values: unknown[]): RawClause
```

Usage:

```ts
import { sql } from '@frontierjs/litestone'

const threshold = 100
const results = await db.order.findMany({
  where: { $raw: sql`amount > ${threshold}` }
})
```

## WindowSpec — typed window functions

```ts fragment
export interface WindowFnSpec {
  rowNumber?:   boolean
  rank?:        boolean
  denseRank?:   boolean
  lag?:         string
  lead?:        string
  sum?:         string
  avg?:         string
  // ... all window function options
  partitionBy?: string | string[]
  orderBy?:     Record<string, OrderDir | { dir: OrderDir; nulls?: 'first' | 'last' }>
  rows?:        [number | null, number | null]
  filter?:      RawClause | string
}

export type WindowSpec = Record<string, WindowFnSpec>
```

## Doc comments

`///` triple-slash comments in `.lite` files are emitted as JSDoc in the generated TypeScript — the `User` above comes out as

```ts
/**
 * User account — represents a single company or individual.
 */
export interface User {
  id:    number
  /** Display name shown in the UI. */
  email: string
  // …
}
```

## No TypeScript required

Litestone itself is JavaScript ESM — no TypeScript compilation needed at runtime. The generated `.d.ts` files are IDE-only. If you don't use TypeScript, simply don't run `litestone types`.
