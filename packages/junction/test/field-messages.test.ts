// field-messages.test.ts — the server says the sentence the schema declared.
//
// Junction's autoValidate and Sierra's client-side rules derive from the SAME
// JSON Schema document. `@label("Customer")` arrives as `title` and
// `@required("…")` / `@length(3, 20, "…")` arrive as `x-messages`, so one
// string authored in db/schema.lite is what both realms say. If these two
// disagree the user gets one message before the request and a different one
// after it, which is worse than either alone.
//
// The sibling suite is packages/sierra/test/field-messages.test.js — same
// fixtures, same expectations, deliberately.

import { describe, it, expect } from 'bun:test'
import { jsonSchemaToJunctionSchema } from '../src/core/litestone.ts'
import { createSchema } from '../src/core/schema.ts'

const FULL_SCHEMA = {
  $defs: {
    OrderStatus: { type: 'string', enum: ['pending', 'paid'], title: 'OrderStatus' },
    Order: {
      type: 'object',
      properties: {
        reference: {
          type: 'string', minLength: 3, maxLength: 20,
          'x-messages': {
            length: 'A reference is 3 to 20 characters',
            minLength: 'A reference is 3 to 20 characters',
            maxLength: 'A reference is 3 to 20 characters',
          },
        },
        email: { type: 'string', format: 'email', 'x-messages': { email: 'Bad email', format: 'Bad email' } },
        total: { type: 'number', minimum: 0, 'x-messages': { gte: 'No negatives', minimum: 'No negatives' } },
        plain: { type: 'number', minimum: 0 },
        status: { $ref: '#/$defs/OrderStatus' },
        customerId: {
          type: 'integer',
          title: 'Customer',
          'x-messages': { required: 'Please select a customer from the list' },
        },
      },
      required: ['reference', 'customerId', 'status'],
    },
  },
}

const schema = () => createSchema(jsonSchemaToJunctionSchema('Order', FULL_SCHEMA as never))
const FULL = { reference: 'ORD-1', email: 'a@b.co', total: 1, plain: 1, status: 'pending', customerId: 1 }

const messageFor = (data: Record<string, unknown>, field: string) => {
  const result = schema().validate({ ...data })
  return result.errors.find(e => e.path[0] === field)?.message
}

describe('authored messages win over the generated sentence', () => {
  it('required', () => {
    expect(messageFor({ ...FULL, customerId: undefined }, 'customerId'))
      .toBe('Please select a customer from the list')
  })

  it('required, sent explicitly as null', () => {
    expect(messageFor({ ...FULL, customerId: null }, 'customerId'))
      .toBe('Please select a customer from the list')
  })

  it('minLength — looked up by the KEYWORD that failed', () => {
    expect(messageFor({ ...FULL, reference: 'ab' }, 'reference'))
      .toBe('A reference is 3 to 20 characters')
  })

  it('format', () => {
    expect(messageFor({ ...FULL, email: 'nope' }, 'email')).toBe('Bad email')
  })

  it('minimum', () => {
    expect(messageFor({ ...FULL, total: -1 }, 'total')).toBe('No negatives')
  })
})

describe('the generated sentence, when nothing is authored', () => {
  it('uses @label rather than the column name', () => {
    const noMsg = structuredClone(FULL_SCHEMA)
    delete (noMsg.$defs.Order.properties.customerId as Record<string, unknown>)['x-messages']
    const result = createSchema(jsonSchemaToJunctionSchema('Order', noMsg as never))
      .validate({ ...FULL, customerId: undefined })
    expect(result.errors.find(e => e.path[0] === 'customerId')?.message).toBe('Customer is required')
  })

  it('is unchanged for a field with neither label nor message', () => {
    expect(messageFor({ ...FULL, plain: -5 }, 'plain')).toBe('plain must be at least 0')
  })
})

describe('the label never comes from a $ref target', () => {
  it('an enum field is not named after its type', () => {
    // Litestone titles every enum $def with the type name, so a deref'd title
    // would make `status OrderStatus` report itself as "OrderStatus".
    expect(messageFor({ ...FULL, status: 'gold' }, 'status')).toContain('status must be one of')
    expect(messageFor({ ...FULL, status: 'gold' }, 'status')).not.toContain('OrderStatus must be')
  })
})

describe('the error still keys on the real field name', () => {
  it('so a form can find the control, whatever the field is called', () => {
    const result = schema().validate({ ...FULL, customerId: undefined })
    expect(result.errors.map(e => e.path[0])).toContain('customerId')
    expect(result.errors.map(e => e.path[0])).not.toContain('Customer')
  })
})

describe('a minimum length of one', () => {
  // FJS-2104 -- `@trim @length(1, 100)` is how a schema says not blank, and a
  // plural on one reads as a typo.
  const named = () => createSchema({ name: { type: 'string', trim: true, minLength: 1, maxLength: 100 } } as never)

  it('says "1 character", not "1 characters"', () => {
    const result = named().validate({ name: '   ' })
    expect(result.errors.find(e => e.path[0] === 'name')?.message).toBe('name must be at least 1 character')
  })

  it('keeps the plural above one', () => {
    const result = createSchema({ code: { type: 'string', minLength: 3 } } as never).validate({ code: 'ab' })
    expect(result.errors[0]?.message).toBe('code must be at least 3 characters')
  })
})

describe('a declared transform runs before the format it sits beside', () => {
  // FJS-4680 -- `@email @trim @lower` listed x-transforms beside format email,
  // and the email branch checked the raw value, so a padded address was a 400.
  const padded = (prop: Record<string, unknown>) =>
    createSchema(jsonSchemaToJunctionSchema('T', { $defs: { T: { type: 'object', properties: { v: { type: 'string', ...prop } }, required: ['v'] } } } as never))

  it('@email @trim @lower accepts a padded, capitalised address and stores it cleaned', () => {
    const result = padded({ format: 'email', 'x-transforms': ['lower', 'trim'] }).validate({ v: ' PROBE-B@Example.test ' })
    expect(result.errors).toEqual([])
    expect(result.data.v).toBe('probe-b@example.test')
  })

  it('@url @trim accepts a padded URL', () => {
    const result = padded({ format: 'uri', 'x-transforms': ['trim'] }).validate({ v: '  https://example.test/a  ' })
    expect(result.errors).toEqual([])
    expect(result.data.v).toBe('https://example.test/a')
  })

  it('@uuid @trim accepts a padded uuid', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000'
    const result = padded({ format: 'uuid', 'x-transforms': ['trim'] }).validate({ v: ` ${id} ` })
    expect(result.errors).toEqual([])
    expect(result.data.v).toBe(id)
  })

  // FJS-4684 -- the email branch lowercased every address it passed, so a column
  // declaring no @lower stored one value through a service and another through db.
  it('@email with no @lower keeps the address as typed', () => {
    const result = padded({ format: 'email' }).validate({ v: 'Pat.Lee@Example.test' })
    expect(result.errors).toEqual([])
    expect(result.data.v).toBe('Pat.Lee@Example.test')
  })

  it('a hand-written email field takes trim and lowercase, and only when it says so', () => {
    const run = (def: Record<string, unknown>, v: string) =>
      createSchema({ v: { type: 'email', ...def } } as never).validate({ v })
    expect(run({}, 'Pat@Example.test').data.v).toBe('Pat@Example.test')
    const cleaned = run({ trim: true, lowercase: true }, ' Pat@Example.test ')
    expect(cleaned.errors).toEqual([])
    expect(cleaned.data.v).toBe('pat@example.test')
  })

  it('a padded address with no @trim is still refused', () => {
    const result = padded({ format: 'email' }).validate({ v: ' a@b.co ' })
    expect(result.errors.map(e => e.path[0])).toEqual(['v'])
  })
})
