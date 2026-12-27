// site/content/data/lead.js — the model Concepts is written around, and what
// the framework derives from it.
//
// LEAD is checked by running it: parsed, migrated into :memory: and driven
// through its gate, row policy, encrypted field and transitions. Every sample
// in DERIVED is that run's output, trimmed. Change a line of LEAD and run it
// again, or the page teaches syntax that does not parse and answers nobody gets.
//
// `lines` indexes into LEAD's own lines, zero-based: which of them that
// derived thing came from. The two move together.
//
// `lang` is what the sample is written in, for `@frontierjs/toolbelt/glow`.

export const LEAD = `enum LeadStatus { new  contacted  won  lost }

model Lead {
  id      Int        @id
  name    String     @length(1, 120)
  email   String     @email @unique @lower
  phone   String?    @encrypted
  status  LeadStatus @default(new)
  ownerId Int

  @@gate(2.4.4.5)
  @@allow(read, ownerId == auth().id)

  @@transitions(status,
    contact: new              -> contacted,
    win:     contacted        -> won,
    lose:    [new, contacted] -> lost)
}`

const FIELDS = [3, 4, 5, 6, 7, 8]

export const DERIVED = [
  // ── Data ──────────────────────────────────────────────────────────────────
  { id: 'table', lang: 'sql', realm: 'Data', label: 'The table', lines: [0, ...FIELDS],
    from: 'the fields and the enum',
    blurb: 'The schema is where migrations come from. Each one is the difference between this file and the database, so nobody writes the SQL by hand.',
    code: `CREATE TABLE "lead" (
  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  "name" TEXT NOT NULL,
  "email" TEXT NOT NULL UNIQUE,
  "phone" TEXT,
  "status" TEXT NOT NULL DEFAULT 'new',
  "ownerId" INTEGER NOT NULL,
  CHECK ("status" IN ('new', 'contacted', 'won', 'lost'))
) STRICT;` },

  { id: 'gates', lang: 'js', realm: 'Data', label: 'Gates', lines: [10],
    from: '@@gate(2.4.4.5)',
    blurb: 'One level per operation: read, create, update, delete. The check runs in the data layer, under every caller.',
    code: `await db.lead.findMany()                     // nobody signed in
// AccessDeniedError: "Lead.read" requires level 2, user has level 0` },

  { id: 'policies', lang: ['js', 'sql'], realm: 'Data', label: 'Row policies', lines: [11],
    from: '@@allow(read, ownerId == auth().id)',
    blurb: 'The policy is compiled into the query, so a caller cannot forget to apply it.',
    code: `const mine = db.$setAuth(user)
await mine.lead.findMany({ where: { status: 'new' } })

-- the SQL that ran:
SELECT * FROM "lead" WHERE ("status" = ?) AND ("ownerId" = ?)` },

  { id: 'encryption', lang: 'js', realm: 'Data', label: 'Encryption', lines: [6],
    from: '@encrypted on phone',
    blurb: 'Stored as ciphertext and left out of every ordinary read. Only the system sees the value.',
    code: `await mine.lead.findFirst({ where: { id: 1 } })
// { id: 1, name: 'Ada', email: 'ada@x.co', status: 'new', ownerId: 42 }

await db.asSystem().lead.findFirst({ where: { id: 1 } })
// { id: 1, name: 'Ada', email: 'ada@x.co', phone: '555', … }

// the column in the file: "v2.59514c9d.qAZ57wghiiO656SzhKQ…"` },

  { id: 'lifecycle', lang: 'js', realm: 'Data', label: 'The lifecycle', lines: [0, 7, 13, 14, 15, 16],
    from: '@@transitions(status, …)',
    blurb: 'A move that is not declared is refused, and two people making the same move cannot both win.',
    code: `await db.lead.transition(1, 'contact')       // new → contacted
await db.lead.transition(1, 'contact')       // again
// TransitionConflictError: the move has already been made —
// the row is at 'contacted'` },

  { id: 'types', lang: 'ts', realm: 'Data', label: 'TypeScript types', lines: [0, ...FIELDS],
    from: 'the fields, and which may be null',
    blurb: 'Separate shapes for reading, creating and updating, so a defaulted field is not required on a create.',
    code: `export type LeadStatus = 'new' | 'contacted' | 'won' | 'lost'

export interface Lead {
  id: number
  name: string
  email: string
  /** @encrypted */
  phone?: string | null
  status: LeadStatus
  ownerId: number
}

export interface LeadCreate { name: string; email: string; status?: LeadStatus; … }
export interface LeadUpdate { name?: string; email?: string; … }` },

  // ── API ───────────────────────────────────────────────────────────────────
  { id: 'endpoints', lang: 'js', realm: 'API', label: 'Endpoints', lines: [2],
    from: 'the model, through an empty service',
    blurb: 'The service file is empty and the whole surface answers, in one envelope.',
    code: `GET    /api/leads        find
GET    /api/leads/:id    get
POST   /api/leads        create
PATCH  /api/leads/:id    patch
DELETE /api/leads/:id    remove

GET /api/leads → 200
{ "kind": "list", "object": "leads", "total": 1, "limit": 20, "offset": 0,
  "hasMore": false,
  "data": [{ "id": 1, "name": "Ada", "email": "ada@x.co", "status": "new", "ownerId": 42 }], … }` },

  { id: 'validation', lang: 'js', realm: 'API', label: 'Validation', lines: [4, 5],
    from: '@length and @email',
    blurb: 'The rule is written once, on the field. The browser applies the same one before it sends anything.',
    code: `POST /api/leads
{ "name": "", "email": "not-an-email", "ownerId": 1 }

→ 400
{
  "title": "Bad Request",
  "status": 400,
  "kind": "invalid_request",
  "errors": [
    { "pointer": "/name",  "detail": "name must be at least 1 character" },
    { "pointer": "/email", "detail": "email must be a valid email address" }
  ], …
}` },

  { id: 'refusals', lang: 'js', realm: 'API', label: 'Refusals', lines: [10],
    from: 'the same @@gate, over HTTP',
    blurb: 'No guard in a handler. The data layer refuses, and one place turns that into a status.',
    code: `GET    /api/leads      signed out     → 401  "Authentication required"
POST   /api/leads      a USER         → 201
DELETE /api/leads/1    a USER         → 403  "Lead.delete" requires level 5,
                                             user has level 4` },

  // ── UI ────────────────────────────────────────────────────────────────────
  { id: 'jsonschema', lang: 'js', realm: 'UI', label: 'JSON Schema', lines: [0, ...FIELDS, 10, 13, 14, 15, 16],
    from: 'the whole model, projected',
    blurb: 'What the browser holds, so a screen knows the rules, the gate and the moves. An agent’s tools read the same projection.',
    code: `"Lead": {
  "properties": {
    "name":   { "type": "string", "minLength": 1, "maxLength": 120 },
    "email":  { "type": "string", "format": "email", "x-transforms": ["lower"] },
    "status": { "$ref": "#/$defs/LeadStatus", "default": "new" }, …
  },
  "required": ["name", "email", "ownerId"],
  "x-gate": { "read": 2, "create": 4, "update": 4, "delete": 5 },
  "x-transitions": { "status": { "contact": { "from": ["new"], "to": "contacted", … }, … } }
}` },

  { id: 'form', lang: 'mesa', realm: 'UI', label: 'A form', lines: [0, ...FIELDS],
    from: 'the fields and their rules',
    blurb: 'Every writable column in schema order, each with the control its type asks for and the rule its field declares.',
    code: `<Form resource={leads} />

<Form resource={leads} only={['name', 'email']} />` },
]
