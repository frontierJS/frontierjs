// test/error-boundary.test.ts
//
// toFrameworkError is the single point where a thrown value becomes an HTTP
// status. It used to recognize only Junction's own classes plus two Litestone
// names, so every other package's errors became a 500 — a closed world inside
// an open plugin system. It hit @frontierjs/auth (wrong password → 500) and
// @frontierjs/caravan (unauthorized admin request → 500) independently, and
// each worked around it locally in a different way.
//
// Recognition order under test:
//   1. instanceof FrameworkError
//   2. a registered ErrorMapper
//   3. a numeric HTTP status — status / statusCode / code
//   4. err.name matching an error class
//   5. GeneralError (500)

import { describe, it, expect, beforeEach } from 'bun:test'
import {
  toFrameworkError, BadRequest, Unauthorized, Forbidden, NotFound,
  Conflict, PaymentRequired, GeneralError, type ErrorMapper,
} from '../src/core/errors.ts'
import { createApp, type App } from '../src/core/app.ts'
import { createTestApp, request } from '../src/testing/index.ts'
import { createService } from '../src/core/service.ts'

// Mappers belong to an app; each test declares them on its own.
let mapped: App
beforeEach(() => { mapped = createApp() })
const useMapper = (fn: ErrorMapper) => mapped.errorMapper(fn)

// ─── 1. FrameworkError passes through ─────────────────────────────────────

describe('a FrameworkError is already precise', () => {
  it('is returned unchanged, same instance', () => {
    const err = new NotFound('gone')
    expect(toFrameworkError(err)).toBe(err)
  })
})

// ─── 2. registered mappers ────────────────────────────────────────────────

describe('registered mappers', () => {
  class StripeCardError extends Error {}

  it('map an error the boundary could not otherwise recognize', () => {
    useMapper(e => e instanceof StripeCardError ? new PaymentRequired(e.message) : null)

    const fe = toFrameworkError(new StripeCardError('card declined'), mapped)

    expect(fe).toBeInstanceOf(PaymentRequired)
    expect(fe.status).toBe(402)
    expect(fe.message).toBe('card declined')
  })

  it('returning null declines and lets the next rule apply', () => {
    useMapper(() => null)
    expect(toFrameworkError(new StripeCardError('x'), mapped).status).toBe(500)
  })

  it('the most recently registered mapper wins, so an app can override a library', () => {
    useMapper(e => e instanceof StripeCardError ? new PaymentRequired('lib') : null)
    useMapper(e => e instanceof StripeCardError ? new Forbidden('app') : null)

    const fe = toFrameworkError(new StripeCardError('x'), mapped)
    expect(fe).toBeInstanceOf(Forbidden)
    expect(fe.message).toBe('app')
  })

  // A mapper is third-party code running inside error handling. If it throws,
  // the original error must still be reported rather than replaced by the
  // mapper's own failure.
  it('a mapper that throws is skipped, not fatal', () => {
    useMapper(() => { throw new Error('mapper is broken') })

    const fe = toFrameworkError(new StripeCardError('original'), mapped)

    expect(fe.status).toBe(500)
    expect(fe.message).toBe('original')
  })

  it('unregistering stops it applying', () => {
    const off = useMapper(e => e instanceof StripeCardError ? new PaymentRequired('x') : null)
    expect(toFrameworkError(new StripeCardError('x'), mapped).status).toBe(402)

    off()
    expect(toFrameworkError(new StripeCardError('x'), mapped).status).toBe(500)
  })
})

// ─── 3. numeric status on the error ───────────────────────────────────────

describe('a numeric HTTP status carried on the error', () => {
  const withProp = (key: string, value: unknown) =>
    Object.assign(new Error('nope'), { [key]: value })

  it('is honored from status or statusCode, and a numeric code is not a status', () => {
    expect(toFrameworkError(withProp('status', 401)).status).toBe(401)
    expect(toFrameworkError(withProp('statusCode', 404)).status).toBe(404)
    // bun:sqlite and node put their own `code` on an error, so it answers 500.
    expect(toFrameworkError(withProp('code', 409)).status).toBe(500)
  })

  it('produces the matching error class, not a generic one', () => {
    expect(toFrameworkError(withProp('status', 403))).toBeInstanceOf(Forbidden)
    expect(toFrameworkError(withProp('status', 409))).toBeInstanceOf(Conflict)
  })

  // The band is deliberately narrow so non-HTTP numeric codes stay out.
  it('ignores numbers outside 400–599', () => {
    expect(toFrameworkError(withProp('code', 200)).status).toBe(500)
    expect(toFrameworkError(withProp('code', 1032)).status).toBe(500)   // sqlite errno shape
    expect(toFrameworkError(withProp('status', 0)).status).toBe(500)
  })

  // bun:sqlite throws `code: 'SQLITE_CONSTRAINT_DATATYPE'`, Node `code: 'ENOENT'`.
  it('ignores string codes', () => {
    expect(toFrameworkError(withProp('code', 'SQLITE_CONSTRAINT_DATATYPE')).status).toBe(500)
    expect(toFrameworkError(withProp('code', 'ENOENT')).status).toBe(500)
  })

  it('ignores a non-integer status', () => {
    expect(toFrameworkError(withProp('status', 404.5)).status).toBe(500)
  })
})

// ─── 4. name-based recognition ────────────────────────────────────────────

describe('recognition by err.name', () => {
  const named = (name: string, message = 'x') =>
    Object.assign(new Error(message), { name })

  it('maps a name matching an error class', () => {
    expect(toFrameworkError(named('NotFound')).status).toBe(404)
    expect(toFrameworkError(named('Unauthorized')).status).toBe(401)
    expect(toFrameworkError(named('Conflict')).status).toBe(409)
  })

  // Litestone crosses a package boundary, so instanceof cannot see it.
  it('keeps the Litestone aliases working', () => {
    expect(toFrameworkError(named('AccessDeniedError'))).toBeInstanceOf(Forbidden)
    expect(toFrameworkError(named('ValidationError'))).toBeInstanceOf(BadRequest)
  })

  it('carries a ValidationError\'s field errors into data', () => {
    const err = Object.assign(new Error('invalid'), {
      name: 'ValidationError',
      errors: { email: 'required' },
    })
    expect(toFrameworkError(err).data).toEqual({ email: 'required' })
  })

  it('an unrecognized name is a 500', () => {
    expect(toFrameworkError(named('SomeRandomError'))).toBeInstanceOf(GeneralError)
  })
})

// ─── 5. fallback + context ────────────────────────────────────────────────

describe('fallback and preserved context', () => {
  it('a bare Error is a 500', () => {
    expect(toFrameworkError(new Error('boom')).status).toBe(500)
  })

  it('a non-Error thrown value is a 500 carrying its string form', () => {
    expect(toFrameworkError('just a string').status).toBe(500)
    expect(toFrameworkError('just a string').message).toBe('just a string')
  })

  it('keeps the original as cause and keeps its stack', () => {
    const original = Object.assign(new Error('inner'), { status: 404 })
    const fe = toFrameworkError(original)

    expect(fe.cause).toBe(original)
    expect(fe.stack).toBe(original.stack)
  })
})

// ─── end to end ───────────────────────────────────────────────────────────

describe('the boundary applies to service calls, not just routes', () => {
  // This is what the per-route workarounds could not do. auth mapped its errors
  // inside its own /auth/* handlers, so the same error raised from a SERVICE
  // still reached the client as a 500.
  class DomainError extends Error {
    readonly status = 409
    constructor() { super('already exists') }
  }

  it('a domain error with a status reaches the client with that status', async () => {
    const app = await createTestApp()
    app.services.register(createService({
      name: 'things',
      async create() { throw new DomainError() },
    }))

    const res = await request(app).post('/things').send({})

    expect(res.status).toBe(409)
    expect((res.body as { detail: string }).detail).toBe('already exists')
  })

  // Only the vocabulary the wire knows is copied onto the replacement, so a
  // class's own field is read from `cause`, by a direct caller and through a
  // second service alike.
  it('an in-process caller reads the thrown class and its fields from cause', async () => {
    class NotBookable extends Error {
      readonly status = 409
      constructor(message: string, readonly reason: string) { super(message) }
    }
    const app = await createTestApp()
    app.services.register(createService({
      name: 'bookings',
      async reschedule() { throw new NotBookable('taken', 'overlap') },
    }))
    app.services.register(createService({
      name: 'desk',
      async move() { return app.service('bookings').call('reschedule', 1, {}) },
    }))

    for (const [service, method] of [['bookings', 'reschedule'], ['desk', 'move']] as const) {
      const err = await app.service(service).call(method, 1, {}).then(() => null, (e: unknown) => e) as Conflict
      expect(err).toBeInstanceOf(Conflict)
      expect(err.message).toBe('taken')
      expect(err.cause).toBeInstanceOf(NotBookable)
      expect((err.cause as NotBookable).reason).toBe('overlap')
    }
  })

  it('a registered mapper also applies over the wire', async () => {
    class Weird extends Error {}
    const app = await createTestApp()
    app.errorMapper(e => e instanceof Weird ? new Unauthorized('nope') : null)
    app.services.register(createService({
      name: 'weird',
      async create() { throw new Weird('x') },
    }))

    expect((await request(app).post('/weird').send({})).status).toBe(401)
  })

  it('an unclassified error is still a 500 — nothing leaks a wrong status', async () => {
    const app = await createTestApp()
    app.services.register(createService({
      name: 'boom',
      async create() { throw new Error('kaboom') },
    }))

    expect((await request(app).post('/boom').send({})).status).toBe(500)
  })
})

// ─── retryable, carried to the client ────────────────────────────────────────
//
// The status alone cannot say whether repeating the request could work. Litestone
// throws two different 409s and they want opposite words: VersionConflictError
// and TransitionConflictError are races (re-read and re-apply), while
// TransitionViolationError is a domain refusal whose own message is the right
// thing to show. A client that cannot tell them apart has to phrase both as the
// weaker of the two, which is how "this cannot ever be legal" becomes "try again".
//
// Sierra's isStaleWrite() reads it off the serialized body.

describe('retryable survives the boundary and the wire', () => {

  it('is adopted from the originating error', () => {
    const race   = Object.assign(new Error('row moved'), { status: 409, retryable: true })
    const refuse = Object.assign(new Error('illegal move'), { status: 409, retryable: false })

    expect(toFrameworkError(race).retryable).toBe(true)
    expect(toFrameworkError(refuse).retryable).toBe(false)
  })

  it('is on the wire whether or not the error declared one, read from the kind when it did not', () => {
    const race  = toFrameworkError(Object.assign(new Error('row moved'), { status: 409, retryable: true }))
    const plain = toFrameworkError(Object.assign(new Error('nope'), { status: 409 }))

    expect(race.toJSON()).toMatchObject({ status: 409, kind: 'contended', retryable: true })
    expect(plain.toJSON()).toMatchObject({ status: 409, kind: 'refused', retryable: false })
  })

  it('reaches the response body', async () => {
    const app = await createTestApp()
    app.services.register(createService({
      name: 'races',
      async create() { throw Object.assign(new Error('row moved'), { status: 409, retryable: true }) },
    }))

    const res = await request(app).post('/races').send({})
    expect(res.status).toBe(409)
    expect((res.body as { retryable: boolean }).retryable).toBe(true)
  })
})

// ─── a 401's challenge ────────────────────────────────────────────────────
//
// A connector reads `resource_metadata` off the header and nowhere else, so a
// header missing or misquoted is a client that silently shows "not signed in".

describe('a 401 carries WWW-Authenticate', () => {

  async function answer(err: Error) {
    const app = await createTestApp()
    app.services.register(createService({ name: 'gated', async find() { throw err } }))
    return request(app).get('/gated')
  }

  it('as a bare Bearer when no challenge is given', async () => {
    const res = await answer(new Unauthorized())
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
  })

  it('with each param quoted, and the body carries none of it', async () => {
    const res = await answer(new Unauthorized('Sign in', null, null, {
      resource_metadata: 'https://shop.test/api/.well-known/oauth-protected-resource/api/mcp',
      error:             'invalid_token',
    }))
    expect(res.headers['www-authenticate']).toBe(
      'Bearer resource_metadata="https://shop.test/api/.well-known/oauth-protected-resource/api/mcp", error="invalid_token"'
    )
    expect(JSON.stringify(res.body)).not.toContain('resource_metadata')
  })

  it('escapes a quote and a backslash in a value', async () => {
    const res = await answer(new Unauthorized(undefined, null, null, { realm: 'a "b" \\ c' }))
    expect(res.headers['www-authenticate']).toBe('Bearer realm="a \\"b\\" \\\\ c"')
  })

  it('refuses at the throw a value with a line break, or a name that is no token', () => {
    expect(() => new Unauthorized(undefined, null, null, { realm: 'a\r\nSet-Cookie: x=1' })).toThrow(/cannot be written in a header/)
    expect(() => new Unauthorized(undefined, null, null, { 'two words': 'x' })).toThrow(/not an auth-param name/)
  })

  // The control: a mapper that stamped the header on every error passes every
  // row above.
  it('is not written on a 403', async () => {
    const res = await answer(new Forbidden())
    expect(res.status).toBe(403)
    expect(res.headers['www-authenticate']).toBeUndefined()
  })
})

// ─── a declared payload ───────────────────────────────────────────────────────
//
// An error class that sets `data` is declaring something for the client, which
// is the same meaning FrameworkError's own `data` already has. Litestone's
// `VersionConflictError` is the first to depend on it: the two revisions behind
// a race are the half neither the status nor `retryable` can carry, and without
// them a browser can say only that something moved.

describe('a declared `data` payload', () => {
  it('is carried onto the FrameworkError and onto the wire', () => {
    const err = Object.assign(new Error('Version conflict on Order'), {
      status: 409, retryable: true,
      data: { model: 'Order', field: 'version', expected: 3, actual: 4 },
    })
    expect(toFrameworkError(err).data).toEqual({ model: 'Order', field: 'version', expected: 3, actual: 4 })
    expect(toFrameworkError(err).toJSON()).toMatchObject({
      status: 409, retryable: true,
      data: { expected: 3, actual: 4 },
    })
  })

  it('does not overwrite a payload the FrameworkError already has', () => {
    const err = Object.assign(new Error('bad'), { status: 400, errors: [{ code: 'a', message: 'x' }], data: { other: 1 } })
    expect(toFrameworkError(err).data).toEqual([{ code: 'a', message: 'x' }])
  })

  // A class instance on `data` is a handle to something — a client, a socket, a
  // row — not a payload anyone agreed to publish. Serializing it is how an
  // internal object reaches a browser because someone named a field `data`.
  it('refuses anything that is not a plain object or an array', () => {
    class Handle { constructor(public secret = 'db-connection') {} }
    const withHandle = Object.assign(new Error('x'), { status: 500, data: new Handle() })
    expect(toFrameworkError(withHandle).data).toBeNull()

    const withString = Object.assign(new Error('x'), { status: 500, data: 'raw' })
    expect(toFrameworkError(withString).data).toBeNull()

    const withList = Object.assign(new Error('x'), { status: 422, data: [1, 2] })
    expect(toFrameworkError(withList).data).toEqual([1, 2])
  })
})

// ─── an error nobody owns (FJS-D2131) ────────────────────────────────────────
//
// A defect is a 500 and a log line, never a typed value: a status a client acts
// on (a 404, a 409) said about a TypeError hides the bug behind an answer the
// client believes. And the line is owed in development too, where the message
// reaches the caller but the operator's terminal is where a defect gets read.

describe('an error the boundary does not own', () => {
  const defects: [string, unknown][] = [
    ['TypeError',             new TypeError("Cannot read properties of undefined (reading 'id')")],
    ['RangeError',            new RangeError('Invalid array length')],
    ['ReferenceError',        new ReferenceError('row is not defined')],
    ['SyntaxError',           new SyntaxError('Unexpected token < in JSON')],
    ['a driver string code',  Object.assign(new Error('no such table: notes'), { code: 'SQLITE_ERROR' })],
    ['a non-HTTP number',     Object.assign(new Error('moved'), { status: 302 })],
    ['a thrown object',       { reason: 'not an Error' }],
  ]

  for (const [label, err] of defects) {
    it(`${label} is a GeneralError 500`, () => {
      const fe = toFrameworkError(err, mapped)
      expect(fe).toBeInstanceOf(GeneralError)
      expect(fe.status).toBe(500)
    })
  }

  it('over the wire in development it is a 500 and the operator gets a log line', async () => {
    const app = await createTestApp()
    app.services.register(createService({
      name: 'defect',
      async create() { return (undefined as unknown as { id: string }).id },
    }))

    const logged: string[] = []
    const logger = app.logger as unknown as { error: (m: string, meta?: unknown) => void }
    const original = logger.error
    logger.error = (m: string) => { logged.push(m) }
    let res
    try { res = await request(app).post('/defect').send({}) } finally { logger.error = original }

    expect(res.status).toBe(500)
    expect(logged.join('\n')).toContain('TypeError')
  })
})
