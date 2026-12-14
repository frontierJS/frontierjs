/*
 * fault.spec.js
 *
 * A taxonomy is wrong in two silent ways, and both have happened to conduit's:
 *
 *   A KIND NOBODY DECIDED — a word added to the list with no answer beside it
 *                   reads exactly like a decided one. Every kind is therefore
 *                   stated here a second time, by hand, and the two must agree.
 *
 *   A KIND THAT ABSORBS ITS NEIGHBOR — one word for every refusal opened a
 *                   breaker on a target that had answered every request. Each
 *                   kind is asked beside the one it is most often mistaken for.
 */

import { FAULTS, FAULT_KINDS, isFaultKind, fault, faultOf } from '../../src/fault/fault.js'

// retryable · tripsBreaker · audience
const STATED = {
  invalid_request:   [false, false, 'caller'],
  unauthenticated:   [false, false, 'user'],
  forbidden:         [false, false, 'user'],
  not_found:         [false, false, 'caller'],
  contended:         [true,  false, 'caller'],
  duplicate:         [false, false, 'user'],
  refused:           [false, false, 'user'],
  rate_limited:      [true,  false, 'caller'],
  timeout:           [true,  true,  'caller'],
  unavailable:       [true,  true,  'caller'],
  not_implemented:   [false, false, 'caller'],
  internal:          [false, true,  'operator'],
  target_not_found:  [false, false, 'operator'],
  connection_failed: [true,  true,  'operator'],
  auth_failed:       [false, false, 'operator'],
  server_error:      [true,  true,  'operator'],
  stream_error:      [false, false, 'operator'],
  client_error:      [false, false, 'caller'],
  invalid_response:  [false, false, 'operator'],
  circuit_open:      [true,  false, 'caller'],
  overloaded:        [true,  false, 'caller'],
  redirected:        [false, false, 'operator'],
  aborted:           [true,  false, 'caller'],
}

test('fault: every kind has a stated answer, and nothing is stated for a kind that is gone', function () {
  assert.deepEqual([...FAULT_KINDS].sort(), Object.keys(STATED).sort())
  for (const kind of FAULT_KINDS) {
    const { retryable, tripsBreaker, audience } = FAULTS[kind]
    assert.deepEqual([retryable, tripsBreaker, audience], STATED[kind], kind)
  }
})

test('fault: the table cannot be written to', function () {
  assert.equal(Object.isFrozen(FAULTS), true)
  assert.equal(Object.isFrozen(FAULTS.timeout), true)
  assert.equal(Object.isFrozen(FAULT_KINDS), true)
})

// ─── each kind beside the one it is mistaken for ──────────────────────────────

test('fault: a race is retryable and the two refusals that share its status are not', function () {
  assert.equal(FAULTS.contended.retryable, true)
  assert.equal(FAULTS.duplicate.retryable, false)
  assert.equal(FAULTS.refused.retryable, false)
})

test('fault: being paced is not being unwell', function () {
  assert.equal(FAULTS.rate_limited.tripsBreaker, false)
  assert.equal(FAULTS.server_error.tripsBreaker, true)
  assert.equal(FAULTS.unavailable.tripsBreaker, true)
})

test('fault: a target that answered a refusal is healthy, and one that did not answer is not', function () {
  assert.equal(FAULTS.client_error.tripsBreaker, false)
  assert.equal(FAULTS.connection_failed.tripsBreaker, true)
  assert.equal(FAULTS.timeout.tripsBreaker, true)
})

test('fault: load shed before dispatch never counts against the target', function () {
  assert.equal(FAULTS.circuit_open.tripsBreaker, false)
  assert.equal(FAULTS.overloaded.tripsBreaker, false)
  assert.equal(FAULTS.aborted.tripsBreaker, false)
})

test('fault: a defect is the operator\'s, and a missing credential is the user\'s', function () {
  assert.equal(FAULTS.internal.audience, 'operator')
  assert.equal(FAULTS.auth_failed.audience, 'operator')
  assert.equal(FAULTS.unauthenticated.audience, 'user')
})

// ─── the names ────────────────────────────────────────────────────────────────

test('fault: a word is a kind only when the list holds it', function () {
  assert.equal(isFaultKind('contended'), true)
  assert.equal(isFaultKind('Contended'), false)
  assert.equal(isFaultKind('conflict'), false)
  assert.equal(isFaultKind('toString'), false)
  assert.equal(isFaultKind('__proto__'), false)
  assert.equal(isFaultKind(undefined), false)
  assert.equal(isFaultKind(409), false)
})

// ─── one failure ──────────────────────────────────────────────────────────────

test('fault: a fault takes its kind\'s answer, and one request may narrow it', function () {
  assert.deepEqual(fault('timeout'), { kind: 'timeout', retryable: true, indeterminate: false })
  assert.deepEqual(fault('timeout', { retryable: false }), { kind: 'timeout', retryable: false, indeterminate: false })
  assert.deepEqual(fault('refused'), { kind: 'refused', retryable: false, indeterminate: false })
})

test('fault: an unknown outcome is never retryable, whatever else is said', function () {
  assert.deepEqual(
    fault('timeout', { indeterminate: true, retryable: true }),
    { kind: 'timeout', retryable: false, indeterminate: true },
  )
})

test('fault: a wait is kept when it is a positive number and dropped otherwise', function () {
  assert.equal(fault('rate_limited', { retryAfterMs: 1500 }).retryAfterMs, 1500)
  for (const bad of [0, -1, NaN, Infinity, '1500', null]) {
    assert.equal('retryAfterMs' in fault('rate_limited', { retryAfterMs: bad }), false, String(bad))
  }
})

test('fault: a kind the list does not hold is refused at the throw', function () {
  assert.throws(() => fault('conflict'), /not a fault kind/)
  assert.throws(() => fault(undefined), /not a fault kind/)
})

test('fault: a thrown value is read for the fault it carries', function () {
  const thrown = Object.assign(new Error('moved'), { fault: { kind: 'contended' } })
  assert.deepEqual(faultOf(thrown), { kind: 'contended', retryable: true, indeterminate: false })

  const narrowed = { fault: { kind: 'server_error', indeterminate: true, retryAfterMs: 200 } }
  assert.deepEqual(faultOf(narrowed), { kind: 'server_error', retryable: false, indeterminate: true, retryAfterMs: 200 })
})

test('fault: a value carrying no fault, or an unknown kind, answers null', function () {
  assert.equal(faultOf(new Error('plain')), null)
  assert.equal(faultOf({ fault: { kind: 'conflict' } }), null)
  assert.equal(faultOf({ fault: 'timeout' }), null)
  assert.equal(faultOf({ kind: 'timeout' }), null)
  assert.equal(faultOf(null), null)
  assert.equal(faultOf('timeout'), null)
})
