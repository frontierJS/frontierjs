// A turn's failure, as a sentence the person reads and a kind the panel may
// branch on. The connector has already graded the HTTP answer
// (`AnthropicFailure.kind`); this only says it to a person, so a status is
// never read here a second time (Invariant 4).

import type { AnthropicFailure } from '@frontierjs/conduit-anthropic'
import { clean } from './prompt.ts'

export type LackeyErrorKind =
  | 'not_configured'   // no conduit, or no Anthropic target on it
  | 'auth'             // the key was refused (401) or not allowed (403)
  | 'rate_limited'     // 429 or 529, after the connector's one resend
  | 'bad_request'      // the vendor refused the request itself
  | 'unavailable'      // anything else the call ended on
  | 'aborted'          // the person stopped the turn
  | 'busy'             // a turn is already running in the thread
  | 'too_many'         // the person has as many turns running as one person may
  | 'refused'          // a bot this person may not ask, or a bot asking
  | 'conflict'         // an approval already decided or expired

export class LackeyError extends Error {
  constructor(message: string, readonly kind: LackeyErrorKind, readonly failure?: AnthropicFailure) {
    super(message)
    this.name = 'LackeyError'
  }
}

export const stopped = () => new LackeyError('Stopped.', 'aborted')

export const notConfigured = (name: string) => new LackeyError(
  `${name} isn't set up yet. Ask an admin to add the Anthropic key and register the Anthropic target on the app's conduit.`,
  'not_configured',
)

/** Trying again cannot help: the thread only grows. */
export const tooLong = (name: string, failure?: AnthropicFailure) => new LackeyError(
  `This conversation is too long for ${name} to continue. Start a new one.`, 'bad_request', failure)

/** The sentence for a failure the connector graded. */
export function errorOf(failure: AnthropicFailure, name: string): LackeyError {
  const status = failure.status === undefined ? '' : `, HTTP ${failure.status}`
  const detail = clean(failure.message, 200)
  switch (failure.kind) {
    case 'aborted':
      return new LackeyError('Stopped.', 'aborted', failure)
    case 'target_not_found':
      return new LackeyError(notConfigured(name).message, 'not_configured', failure)
    case 'auth_failed':
    case 'forbidden':
      return new LackeyError(`${name} couldn't sign in to Claude. Ask an admin to check the Anthropic key${status ? ` (${status.slice(2)})` : ''}.`, 'auth', failure)
    case 'rate_limited':
    case 'overloaded':
      return new LackeyError('Claude is busy right now (rate limited or overloaded). Give it a minute and try again.', 'rate_limited', failure)
    case 'too_long':
      return tooLong(name, failure)
    case 'refused':
    case 'model_gone':
    case 'client_error':
      return new LackeyError(`Claude refused the request${detail ? `: ${detail}` : ''}.`, 'bad_request', failure)
  }
  // A 529 the resend could not clear arrives as a retryable server_error
  // carrying the vendor's own word for it.
  if (failure.code === 'overloaded_error')
    return new LackeyError('Claude is busy right now (rate limited or overloaded). Give it a minute and try again.', 'rate_limited', failure)
  return new LackeyError(`Claude stopped with an error${status ? ` (${status.slice(2)})` : ''}. Try again in a moment.`, 'unavailable', failure)
}
