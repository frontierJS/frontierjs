// core/field-errors.ts
//
// A thrown value carrying one message per place in the request.
//
// `fieldError()` is the one place a list of issues becomes an error object
// (Invariant 4): junction's validator throws through it, and so does a
// hand-written business rule, so both render under the right control.
//
// ─── Which one to reach for ───────────────────────────────────────────────
//
// `validateFields(fn)` unless there is a reason not to: a recorded issue
// cannot be forgotten, because the throw is the end of the call. A builder held
// by hand can be written to and never thrown, which reads as validation and
// does nothing.
//
// `fieldErrors()` is for checks spread across helpers, where one function
// records and another decides. Then the throw is yours.

import { BadRequest, type FrameworkError, type Issue } from './errors.ts'

const placeOf = (issue: Issue) => 'parameter' in issue ? issue.parameter : issue.path.join('.')

/**
 * A list of issues → the thrown value.
 *
 * `.errors` is the list, answered as `errors` with each path a pointer, and
 * `.message` is the same content joined, because a caller that is not a form
 * (a job, a log line, a curl) still has to be told something true.
 *
 * 400 and not 422: a schema violation and a refused business rule render the
 * same, and a client told to tell them apart has a distinction it cannot use.
 * `status` is for an app that wants the difference on the wire anyway.
 */
export function fieldError(
  issues:   readonly Issue[],
  message?: string,
  status:   number = 400,
): FrameworkError {
  const err = new BadRequest(
    message ?? issues.map(e => placeOf(e) ? `${placeOf(e)}: ${e.message}` : e.message).join(', ')
  )
  err.errors = [...issues]
  err.status = status
  return err
}

export interface FieldErrorBuilder {
  /**
   * Record a message against a field. A name is one key, dots included; a
   * nested place is a path, as `['lines', 0, 'qty']`.
   */
  invalid(field: string | readonly (string | number)[], message: string): FieldErrorBuilder
  /**
   * Record a message against the payload rather than a field — "an order needs
   * at least one line". Its path is empty, which a form renders as its one
   * overall message.
   */
  payload(message: string): FieldErrorBuilder
  /** Has anything been recorded? */
  readonly any: boolean
  /** What has been recorded, in the order it was recorded. */
  list(): Issue[]
  /**
   * Throw if anything was recorded, otherwise return.
   *
   * A no-op when nothing was recorded, so it is safe to call unconditionally —
   * which is how it should be called.
   */
  throwIfAny(message?: string): void
}

/**
 * A builder to record field errors into.
 *
 * Nothing ambient: it holds its own state and the caller holds it. That is
 * deliberate — `$` is the call you are inside and the whole of what makes it
 * safe is that no one can keep state on it (see core/context.ts), and an
 * accumulator is state.
 */
export function fieldErrors(): FieldErrorBuilder {
  const errors: Issue[] = []

  const builder: FieldErrorBuilder = {
    invalid(field, message) {
      // Both are required and neither is checked at a type boundary a plain-JS
      // app crosses, so an empty one is refused here rather than becoming a
      // blank message under a control.
      const path = typeof field === 'string' ? [field] : Array.isArray(field) ? [...field] : null
      if (!path || !path.length || path.some(s => typeof s !== 'number' && (typeof s !== 'string' || !s.trim())))
        throw new TypeError(`[Junction] invalid() needs a field name, got ${JSON.stringify(field)}`)
      if (typeof message !== 'string' || !message.trim())
        throw new TypeError(`[Junction] invalid('${path.join('.')}') needs a message, got ${JSON.stringify(message)}`)
      errors.push({ path, message })
      return builder
    },

    payload(message) {
      if (typeof message !== 'string' || !message.trim())
        throw new TypeError(`[Junction] payload() needs a message, got ${JSON.stringify(message)}`)
      errors.push({ path: [], message })
      return builder
    },

    get any() { return errors.length > 0 },

    list() { return [...errors] },

    throwIfAny(message) {
      if (errors.length) throw fieldError(errors, message)
    },
  }

  return builder
}

/**
 * Run the checks, and throw everything they found at once.
 *
 * The form to reach for, because the throw is the end of the call rather than a
 * line to remember. `fn` may be async — a rule that has to ask the database is
 * an ordinary rule.
 *
 *   await validateFields(e => {
 *     if (!inStock)      e.invalid('items', 'Out of stock')
 *     if (card.expired)  e.invalid('card',  'This card has expired')
 *     if (!lines.length) e.payload('An order needs at least one line')
 *   })
 */
export async function validateFields(
  fn: (e: FieldErrorBuilder) => void | Promise<void>,
  message?: string,
): Promise<void> {
  const e = fieldErrors()
  await fn(e)
  e.throwIfAny(message)
}
