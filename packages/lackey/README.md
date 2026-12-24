# @frontierjs/lackey

The in-app agent for a FrontierJS app: a chat beside the app's pages whose model
calls the app's services as the signed-in person. Each app names its own agent on
screen. It is a Rig (`FJS-D630`): a model part, a Junction plugin, and later a panel.

**Status: the loop, its read tools and its cost, inside the package.** The five
tables, the install command, a plugin that checks for them, the turn loop, the
tools and the cost are built. Each answer stores its `costMicros` (null for a
model the connector does not price, never 0) and adds to the person's
`LackeyUsage` row for the app's day in the `timeZone` option; `usageSummary`
answers an answer's, a thread's, today's and the month's cost, with a count of
unpriced answers beside each sum. A thread's model is offered the tools mcp's projection
lists for the person, in the `read` and `draft` classes, and calls them through
`app.mcp.answer` as that person, recorded in the audit trail as `via: 'lackey'`.
A panel reaches it through the `lackey` service and hears its progress on the
person's own channel. Not built: the panel. The
plan is `IDEAS/in-app-agent.md`.

**An app lets the assistant use a method by declaring its class.** `find`, `get`
and `aggregate` are `read`. A method declared `ai: 'draft'` runs without asking:
`methods: [{ method: 'compose', gate: 4, ai: 'draft' }]`. `create`, `patch`,
`update` and `restore` are `approve`, and `remove`, a transition and any custom
method that declares no class are `never`; none of those is offered yet. A call
to a name outside the offer is answered as an unknown tool and leaves a refused
row in the audit trail.

## Install

```sh
bun add @frontierjs/lackey
fli lackey:install
```

`fli lackey:install` appends `db/lackey.lite` (five models: `LackeyThread`,
`LackeyMessage`, `LackeyApproval`, `LackeyUsage`, `LackeyTask`) to the app's
`db/schema.lite` under a marker line and pushes the schema. `--db <name>` puts
them in another database block, `--dry` shows what it would write, and
`--no-push` skips the push. A second run, or a schema that already declares any
of the five, appends nothing.

The models are copied rather than imported because they are the app's: relate
`userId` to your own `User`, add a tenant key. `fli check`'s
`package-model-drift` compares the copy against the shipped file. An app installed before bots adds
`botId String?` to its `LackeyThread`, last, and ships the migration.

## Wire it

```ts
import { mcp }    from '@frontierjs/mcp'
import { lackey } from '@frontierjs/lackey'
import { LEVELS } from '@frontierjs/junction'

app.configure(mcp({ name: 'shop' }))   // first: lackey requires mcp
app.configure(conduit())               // the loop streams through app.conduit
app.configure(lackey({
  db,
  name:     'Scout',                                 // what the person sees; default 'Assistant'
  about:    'the billing app of a small print shop', // one sentence the model reads first
  model:    'claude-sonnet-5-5',                     // the default
  timeZone: 'America/Chicago',                       // whose "today" the model is told; default 'UTC'
  routes:   { invoice: '/invoices/{id}/' },          // how the model links a record
  gate:     LEVELS.USER,                             // who may use it; default USER
  services: { lackey: 'assistant' },                 // rename the service, or false for none
  narrow:   tool => ['jobs', 'customers'].includes(tool.service), // what Lackey offers; default all
}))
```

**`narrow` is what Lackey offers, and only Lackey.** `narrow(tool, principal)`
answers `true` to keep a tool (`tool.name`, `tool.service`, `tool.method`,
`tool.model`, `tool.class`), anything else to withhold it, and may be async. An
app with dozens of services offers the model the few the assistant is for,
while its `/mcp` route still offers an outside client everything the person
may reach; `mcp({ narrow })` withholds from every caller. It is passed to mcp on
every answer Lackey asks for, in both doors, so a call to a tool it removed is
refused there and leaves a `refused` row with `meta.withheld: 'caller'`. It
only removes: a tool the person's standing does not reach is never offered.

**`mask` is what the model reads of an answer.** `mask(result, tool, principal)`
returns the result the model is handed, for text the person may read on screen
and Anthropic must not be sent, such as a card number typed into an email. It
runs on every result and refusal, in both doors, before the thread stores it;
one that throws withholds the answer. What the person types to the assistant is
sent as typed.

## Bots

An app can offer bots beside its own assistant: each a `User` of `kind: bot`,
with its own name, job and standing.

```ts
app.configure(lackey({
  db,
  bots: async person => person.isAdmin
    ? [{ id: books.id, name: 'Penny', about: 'You keep the books.', narrow: tool => tool.service === 'invoices' }]
    : [],
}))
```

`bots(person)` answers the bots that person may ask, and is asked again on every
send and every decision. `id` is the bot's `User` id, `about` takes the place of
the app's own in the model's prompt, and `narrow` removes tools from that bot
after the app's `narrow` has run. The app's `mask` holds for a bot too. An app
that states no `bots` is unchanged.

**A call a bot makes goes through only where the person and the bot may each
make it** (`app.withDelegate`). An approved call is held to the same rule. The
audit trail names the bot as the actor and the person as the subject.

**A conversation is held with one bot for good.** `send` takes `botId` when it
starts one; the thread keeps it, and a later message naming another is refused,
because the history is replayed to the model. Where the bot is gone, or no longer
offered to this person, the conversation can be read and takes no message.

**A refusal says whose limit it is.** A tool or a record the person may read and
the bot may not is answered to the model as the bot's limit, and says that the
person can do it themselves. To tell, a refused read is asked once more as the
person, and only whether it succeeded is kept. A write is never repeated, so a
refused one names no side.

**A partial view is marked.** Where the same read answers the person with more
records than the bot, in its rows, its total, an include or a sum, the result
the model gets opens with a note that some are hidden, with no number. That
costs a bot a second query for each read; the app's own assistant pays none.

What it does not hold:

- A method declared `ai: 'read'` runs twice for a bot, so it must only read.
- A service method that reads through `asSystem()`, or a database Litestone does
  not own, answers a bot and its person alike. Its `gate` is its only limit.
- A figure that moves between the two reads marks an answer partial that is not.
- A model that logs its reads files the second one under the person.
- A service of your own over the Lackey models lets a bot read the person's
  other conversations. Lackey's own service refuses a bot.
- A bot is sent the page's path and the record's type and id, never the page's
  title, the record's name or the filters. A path that spells a name carries it.

## The service

| Call | Over HTTP | Answers |
| --- | --- | --- |
| threads | `GET /lackey` (`?archived=true` for the archived ones) | the person's threads, pinned first, each with `busy` and `bot` (`{ id, name, about }`, `name` null for one no longer offered, or null for the app's assistant) |
| thread | `GET /lackey/{id}` | `{ thread, messages, approvals, busy, usage }`: tool rows folded into the steps of the answer before (a parked call's step is `waiting`), the thread's approvals pending first, and `usageSummary` |
| rename · pin · archive | `PATCH /lackey/{id}` with `title`, `isPinned`, `archivedAt` | the thread; an explicit `null` clears, so `{ archivedAt: null }` un-archives |
| remove | `DELETE /lackey/{id}` | stops its turn and deletes it with its messages |
| bots | `POST /lackey`, `x-service-method: bots` | the bots this person may ask: `[{ id, name, about }]` |
| send | `POST /lackey`, `x-service-method: send`, `{ threadId?, botId?, text, context? }` | `{ thread, message }` at once; the turn runs detached |
| stop | `POST /lackey`, `x-service-method: stop`, `{ threadId }` | `{ threadId, stopped }` |
| approve | `POST /lackey`, `x-service-method: approve`, `{ approvalId }` | the approval at once; the call runs as the person, then the turn resumes detached |
| decline | `POST /lackey`, `x-service-method: decline`, `{ approvalId }` | the approval at once; the call is answered as declined, then the turn resumes |

**A call the app marks `ai: 'approve'` waits for the person.** The model is
offered it; when it calls one, nothing runs: the turn ends `waiting` with a
pending approval (`{ id, threadId, toolUseId, toolName, args, summary, costNote,
status, outcome, createdAt, decidedAt }`). Approve runs it once, with the
arguments the card showed, as the person who pressed it; a call that errors ends
`failed`. Decline answers the model that the person said no. An approval left
24 hours, or a new message sent instead of deciding, expires it unrun. Deciding
another person's approval is a 404; deciding one twice, an expired one or one
in a busy thread is a 409. The card's `summary` is an order: "Create a note",
"Update note #12", "notes: publish #12".

In development with no key, the local `claude` asks before such a call, and the
same approval and events reach the panel while the turn stays open. Approve
lets exactly that call, with those arguments, run once; decline tells the model
no. A stop, or the dev server restarting, expires it.

Every call acts for the signed-in person: another person's thread is a 404, an
anonymous caller a 401, a busy thread a 409, a fourth turn at once a
429, a message over the limit a 400. No
method is offered to the model or over the app's MCP route.

**Progress goes to `lackey:user:<id>`** (`channelFor(id)`), as
`lackey <type>` frames: `turn.started`, `text.delta`, `message.added`,
`tool.started`, `tool.finished`, `approval.requested`, `approval.resolved`
(each `{ approval }`), `turn.finished` (`status` includes `waiting`), `turn.error`,
`thread.removed`. With `channels()` configured the plugin joins each signed-in
connection to its own; the app adds no line. The events are progress only: a
panel re-reads `GET /lackey/{id}` for the record. A turn a restart cut off
shows its last rows, not busy, with any unanswered call marked `interrupted`.

The app registers `anthropicTarget()` on its conduit. In production, a turn with
no conduit, or no target on it, fails with a sentence naming the Anthropic key.

**With no Anthropic target in development, a turn runs on your own Claude Code login.**
That is no conduit at all, or a conduit holding only other vendors' targets.
When `NODE_ENV` is not `production` and `@frontierjs/claude` is installed, the
turn spawns `claude -p` (no API key, no spend) pointed at the app's tools over
`<apiPrefix>/lackey-dev/mcp`, a route that answers only the running turn's
one-time token, as you. The panel sees the same events and the thread the same
rows; the price column stays empty. A conversation started this way continues
only in development, and one started on the key only on the key: either way
the panel says to start a new conversation. `claude` must be on `PATH`; without
it the turn says so. A conduit with no Anthropic target does not fall back.

## Mount the panel

The panel ships as Mesa components and needs `@frontierjs/mesa` and
`@frontierjs/ui`. Hand it the service proxy, not the client:

```html
<script>
  import { getClient } from '@frontierjs/sierra/resource'
  import LackeyPanel from '@frontierjs/lackey/resource/LackeyPanel.mesa'

  const lackey = getClient().service('lackey')
  // What the page is, sent with each message. A page showing one record adds it.
  const context = () => ({ path: location.pathname, title: document.title })
</script>

<LackeyPanel {lackey} {context} title="Scout" />
```

It is a `Window` docked right with a launcher button while shut.
`launcher={false}` draws no button, for an app whose own button opens the
panel: bind `open` and set it.

```html
<button onclick={() => { assistantOpen = true }}>Help</button>
<LackeyPanel {lackey} launcher={false} bind:open={assistantOpen} />
```

`context`
defaults to the path and the title; a record page returns
`{ path, title, entity: { type: 'Lead', id: 12, name: 'Acme' } }`.
`onnavigate(href, event)` hears a link clicked in a reply; unstated, the
browser follows it, and an app with a client router calls
`event.preventDefault()` and routes in place. `ApprovalCard.mesa` and
`ThreadList.mesa` are exported too, for an app that lays out its own panel.
A pending card shows every argument the call would run with, a labelled line
each and never cut short, so nobody approves words they have not seen.

Where the app offers bots, a row above the box shows who the conversation is
with, and picking another there starts a new conversation. A
message that opens with `@name` starts a new conversation with that bot, and
each of a bot's answers carries its name and a "bot" tag.

The boot refuses an app whose schema lacks any of the five models, naming each
missing one and `fli lackey:install`.

## Access

The package writes every row through `asSystem()`. A person reads only their
own rows and writes none directly (`@@gate(0.8.8.8)` with an own-rows read
policy on each model). `LackeyTask` and the `taskId` columns stay empty until
background tasks arrive (`FJS-D2438`).
