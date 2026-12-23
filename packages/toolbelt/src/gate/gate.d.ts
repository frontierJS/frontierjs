/*
 * gate.d.ts — the kit's types, hand-written.
 *
 * This package is plain JS with no build step. Most kits are imported from a
 * package whose tsconfig sets `allowJs`, which is what `@frontierjs/config`
 * gives an app. This one is re-exported from `@frontierjs/junction`, whose
 * public type surface an app may compile under its OWN options — so a kit with
 * no declaration is a TS7016 in somebody else's build. Same reason as `/query`.
 */

/** The 0–9 ladder. 0–7 are rungs; 8 and 9 are sentinels. */
export const LEVELS: Readonly<{
  STRANGER:      0
  VISITOR:       1
  READER:        2
  CREATOR:       3
  USER:          4
  ADMINISTRATOR: 5
  OWNER:         6
  SYSADMIN:      7
  SYSTEM:        8
  LOCKED:        9
}>

/** The name a schema may write instead of a digit. Derived from `LEVELS`. */

/** `4 → 'USER'`, for a message somebody has to read. */
export function levelName(level: number): string

/**
 * Does a caller at `userLevel` pass a gate of `required`?
 * 9 refuses everything, 8 admits only 8, everything else is `>=`. A `required`
 * that is not an integer 0–9 refuses everyone.
 */
export function levelPasses(required: number, userLevel: number): boolean

/**
 * The session shape the ladder grades. Every field is optional, because absence
 * is a meaningful answer: it means the app does not model that stage.
 *
 * Structural, and with NO index signature. Both halves are load-bearing: it has
 * to be a supertype of Junction's `SessionContext` and of Litestone's
 * `LitestoneAuth` so one grader serves both without either package importing the
 * other's types — and a `[key: string]: unknown` here would defeat that, since
 * TypeScript gives an interface no implicit index signature and `SessionContext`
 * would stop being assignable.
 */
export interface GradableUser {
  id?:            unknown
  verifiedAt?:    Date | string | null
  activatedAt?:   Date | string | null
  isAdmin?:       boolean
  isOwner?:       boolean
  isSystemAdmin?: boolean
  role?:          string | null
}

/** Does this principal name somebody — does it carry an `id`? No identity grades STRANGER (`FJS-D515`). */
export function isIdentified(user?: GradableUser | null): boolean

/** Who is acting for a principal: their own id and kind, and their fields under the person's id. */
export interface Delegate {
  readonly id:       unknown
  readonly type:     string
  readonly standing: Readonly<{ id: unknown, type: string, [key: string]: unknown }>
}

/** Does this principal carry a delegate, well-formed or not? */
export function isDelegated(principal: unknown): boolean

/**
 * `person`, with `delegate` acting for them: a new principal every check grades
 * twice, and both must pass (`FJS-D2589`). Throws where either side has no id,
 * already carries a delegate, or is the application itself.
 */
export function delegated<P extends object>(person: P, delegate: object): P

/** Who is acting for this principal, or null when nobody is. A malformed entry throws. */
export function delegateOf(principal: unknown): Delegate | null

/** `[person, standing]`, the two ordinary principals to grade, or null when nobody is acting. */
export function standingsOf(principal: unknown): [Record<string, unknown>, Record<string, unknown>] | null

/** The principal fields `gradeStanding` reads beyond identity; Litestone admits `auth().<field>` for each. */
export const STANDING_FIELDS: readonly ['isSystemAdmin', 'isOwner', 'isAdmin', 'verifiedAt', 'activatedAt', 'role']

/** A caller's standing. Explicit standing first, then lifecycle, then `role`. */
export function gradeStanding(user?: GradableUser | null): number

/**
 * Would a caller at `level` clear this gate for this operation? An affordance,
 * not a boundary — unknown answers are permissive and the server enforces
 * regardless (Invariant 6). `operation` takes a gate position or a service
 * method name (`find`, `patch`, `remove`, `restore`, …).
 */
export function canAtLevel(
  gate:      { read?: number; create?: number; update?: number; delete?: number } | null,
  operation: string,
  level:     number,
): boolean
