/*
 * query.d.ts — the kit's types, hand-written.
 *
 * This package is plain JS with no build step, and every other kit is imported
 * from a package whose tsconfig sets `allowJs` (which is what `@frontierjs/config`
 * gives an app). This one is reached from `@frontierjs/junction/client`, whose
 * public type surface an app may compile under its OWN options — so a kit with
 * no declaration is a TS7016 in somebody else's build.
 */

/** A structured query: filter keys to scalars, arrays, or operator objects. */
export type Query = Record<string, unknown>

export const LIMITS: Readonly<{ depth: number; keys: number; items: number }>

/** Thrown, in both directions, past a limit. Carries `status` 400. */
export class QueryLimitError extends RangeError {
  readonly status: 400
}

/** Does this text survive `String(Number(v)) === v`? The whole number rule. */
export function isNumericLiteral(v: unknown): boolean

/** One text value → what the caller meant. A non-string passes through. */
export function parseValue(v: unknown): unknown

/** Raw `key → text` pairs → the structured, typed query. */
export function parseParams(
  params: Record<string, unknown> | Iterable<[string, unknown]> | null | undefined,
): Query

/** A URL's search string, with or without the `?` → the structured, typed query. */
export function parseQueryString(search: string | null | undefined): Query

/** The structured query → flat `key → text` pairs. The inverse of parseParams. */
export function encodePairs(query: Query | null | undefined): Array<[string, string]>

/** The structured query → a search string, `?` included, or `''`. */
export function encodeQueryString(query: Query | null | undefined): string

/** The three spellings of `$orderBy`, or an already-normalized list. */
export type SortParam =
  | string
  | Record<string, unknown>
  | (string | Record<string, unknown>)[]

export type OrderBy = Record<string, unknown>[]

export type SelectParam = string | string[]

/** The three spellings → `[{ field: 'asc' | 'desc' }]`. A structured value travels untouched. */
export function normalizeOrderBy(sort: SortParam): OrderBy

/** `'id,name'` or `['id', 'name']` → `{ id: true, name: true }`. */
export function normalizeSelect(select: SelectParam): Record<string, boolean>

/** A Litestone `include` tree: a relation is its whole row (`true`) or a node. */
export type IncludeTree = { [relation: string]: boolean | IncludeNode }
export type IncludeNode = { select?: Record<string, boolean | { where: Record<string, unknown> }>; include?: IncludeTree }

/** `$populate`'s `'words.lemma:root'` grammar → Litestone's `include` tree; a middle hop nests as `include`. */
export function parsePopulate(populate: string | string[]): IncludeTree

/** A Litestone object-form select: a column is `true`, a relation `true` or `{ select }`. */
export type SelectTree = { [field: string]: boolean | { select: SelectTree } }

/** A `select` list → Litestone's object form (`FJS-D2332`); every hop nests as `select` and names are not checked. */
export function parseSelectPaths(list: string[]): SelectTree

/** One value against another, in SQLite's storage-class order. */
export function compareValues(a: unknown, b: unknown, collation?: string): number

/**
 * A comparator for an `orderBy`, or `null` for *leave the list alone*.
 * `collations` maps a column to its `@collate` (`x-collate`), or to `numeric` for a
 * `@big` one, whose digits travel as text; an unnamed column is BINARY.
 */
export function comparatorFor(
  sort: SortParam | undefined | null,
  collations?: Record<string, string>,
): ((a: Record<string, unknown>, b: Record<string, unknown>) => number) | null

/** The filter value asking whether a column holds anything; `blank` counts `''` as empty too. */
export function emptyTest(asks: 'empty' | 'filled', opts?: { blank?: boolean }): Record<string, unknown>

/** Which empty test a filter value is, or `undefined`. A bare `null` is `'empty'`. */
export function emptyTestOf(v: unknown): 'empty' | 'filled' | undefined

/** A relative day's offset from today — `'@today-7'` → -7 — or `undefined`. */
export function readDayToken(v: unknown): number | undefined

/** The token for a day `offset` days from today — `-7` → `'@today-7'`. */
export function dayToken(offset: number): string

/** The query with every `@today±N` resolved on the columns `kinds` names; `timeZone` is asked for by an instant column. */
export function resolveDayTokens(
  query: Record<string, unknown>,
  at: { today: string; timeZone?: string; kinds: Record<string, 'date' | 'instant'> },
): Record<string, unknown>
