---
id: in-app-agent
status: proposed
dated: 2026-11-29
---

# The in-app agent — a chat beside an app's pages whose model calls the app's services as the person

**Status: PROPOSED.** Dated 2026-11-29. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`.

kos has one: **Koba**, the companion in its right-hand sidebar
(`KOBAMI/kos/docs/companion.md`). One thread follows the person from page to
page, every message carries the page it was sent from, the model reads and
drafts through kos's own services as the signed-in person, and anything that
costs money waits on an Approve card. It is about 2,700 lines of app code, and
none of the loop is the framework's.

Paylode (`fjs-prototypes/paylode/`) wants the same thing. `FJS-D2328` ruled that
an agent inside an app is a framework feature with its own paper and kos as the
prior art. This is that paper, and Paylode is its second caller.

"Agent" means an AI caller (`FJS-D29`). In this paper, **the agent** is the model
plus its loop, and **the panel** is the chat a person sees. The package is
**Lackey** (`@frontierjs/lackey`, `FJS-D2436`), a Rig. Each app names its own
agent on screen, as kos calls its own Koba.

## Siblings

- `IDEAS/claude-calls.md` — job D in its five-jobs table is this paper. Its
  Phase 6 owns the Messages API call (`conduit-anthropic`), and its step 6.3 (kos
  onto the connector) owes the same resend this paper's 1.2 needs. Build it once.
- `IDEAS/claude-chat.md` — one transcript for the screens that talk to the local
  `claude` program. The panel here draws with the same `@frontierjs/ui` pieces.
  If that paper's Phase 2 ships a shared component, the panel uses it.
- `IDEAS/agent-surface.md` — the MCP projection this agent's tools come from.

## What is already built

Probed 2026-11-29.

| Koba's part | kos file | Framework owner today |
| --- | --- | --- |
| Messages API call, stream reader, retry | `companion/llm.ts` | `conduit-anthropic`: `streamMessage`, `assemble`, `runToolLoop` (`src/index.ts:183`). No resend, and `runToolLoop` has no approval step. |
| Price table | `companion/pricing.ts` | `conduit-anthropic/src/prices.ts`: `pricedUsage`, `costOf`, with cache and 100k rows (claude-calls 6.1) |
| Fake Messages API for tests | `test/helpers/fakeAnthropic.ts` | `conduit-anthropic/sink.ts`: `startAnthropicSink()`, kos's scripts already run against it (claude-calls 6.2) |
| Which methods are tools, run as the person, audited | `ai/aiTools.ts` on `projectTools` | `@frontierjs/mcp`: projection by method, `@@gate`, `gate:`, scopes, `narrow`. `app.mcp.answer(request, user)` (`src/plugin.ts:156`) runs a call with `transport: 'mcp'` and writes `$audit`. |
| read / draft / assign / spend / never | `POLICY` in `ai/aiTools.ts` (858 lines with the guard) | **None.** mcp has no class and no approval gate. |
| Turn loop, history as rows, approvals, tasks | `companion/engine.ts` (954) | **None.** |
| Five tables | `CompanionThread`/`Message`/`Task`/`Approval`/`Usage` | **None.** |
| Panel | `web/src/components/companion/` | `@frontierjs/ui`: `Window` (docked, `FJS-D1036`), `Transcript`, `Message`, `Markdown`, `ToolCalls` (`FJS-D1658`), `Composer` (`FJS-D1676`). No approval card. |
| Page context | `web/src/lib/companionContext.js` | **None.** |

So the work is the loop, the tables, the tool classes and the panel. The model
call, the prices, the fake and running as the person are already owned.

## The shape

- **The database is the history.** Every block sent to or received from the
  model is a row, and each request is rebuilt from the rows. A reload, a second
  tab or a restart sees the same thread. Live events are progress only.
- **The agent reaches the app only through the person's own call.** Every tool
  call goes through `app.mcp.answer` as the signed-in person, so the schema's
  gates and row policies decide, and every call writes an audit row (Invariant
  6). The agent's only other writes are its own rows.
- **A tool class says what the agent may do without asking.** Proposed classes:
  **read** runs; **draft** runs and makes a row that sends nothing; **approve**
  waits for the person's Approve card; **never** is not offered. The defaults
  come from the method: `find`/`get` read, `create`/`patch` approve, `remove`
  never. A custom method is never until it is declared (kos's default-deny). Q4
  is where the declaration lives.
- **The page goes with each message.** The panel sends the path, title and the
  record on screen. The loop puts it in a system message after the user's
  message, so the cached prefix stays byte-identical (kos measured a 48.8k-token
  prefix at about a cent a request, cached).
- **Cost is shown, not capped.** Each answer, thread and month is priced from
  `pricedUsage`, as kos does.

## Open questions

- ~~**Q1 — How does Paylode get a Koba-style assistant?**~~ **Answered 2026-11-29 (`FJS-D2427`): A — write this paper, then build the loop as a framework package on `conduit-anthropic` and `@frontierjs/mcp`. Paylode is the second caller, and kos moves onto it later.**
  - **A** — write this paper, then build the loop as a framework package on
    `conduit-anthropic` and `@frontierjs/mcp`. Paylode is the second caller, and
    kos moves onto it later.
  - **B** — a thin read-only Paylode chat now, with this paper alongside.
  - **C** — copy kos's companion into Paylode.
  - **Recommend A.** C adds a fifth price table and a second loop beside kos's
    (Invariant 4). B grows into C tool by tool. `FJS-D2328` already put the loop
    in the framework.
- ~~**Q2 — What does the agent do in Paylode?**~~ **Answered 2026-11-29 (`FJS-D2428`): A — all four: answer about the owner's data, coach the setup, draft posts, and do things behind an Approve card.**
  - **A** — all four: answer about the owner's data, coach the setup, draft
    posts, and do things behind an Approve card.
  - **B** — read only: answer about the data and coach the setup.
  - **Recommend B.** Phase 4 drafts were held until the owner said drafting was
    the slow part, and read-only needs no approval UI.
- ~~**Q3 — The package's noun.**~~ **Answered 2026-11-29 (`FJS-D2436`): D — `lackey` (`@frontierjs/lackey`), the owner's name. Each app still names its own (Koba).** It is a Rig (`FJS-D630`): a model part (the five
  tables), a `service/` part that is a Plugin (the loop and its service), and a
  `resource/` part (the panel), shaped like `notifications`. A Rig is its own
  package. `@frontierjs/claude`, like caravan and conduit, is a battery with no
  screen a person uses.
  - **A** — `companion` (`@frontierjs/companion`), kos's code word, which
    `FJS-D1036` already uses for tpm's panel. Each app names its own (Koba).
  - **B** — `assistant`.
  - **D** — `lackey` (`@frontierjs/lackey`), the owner's name. Each app still
    names its own (Koba).
  - **C** — no package of its own: a subpath of `@frontierjs/claude`
    (`@frontierjs/claude/companion`), with junction, mcp and ui as optional peers.
    One home for everything Claude. It reverses `FJS-D2321`–`D2325`'s scope (the
    local program only, never the Messages API). Ten importers (cli, Basecamp,
    Workbench, Haven, six prototypes) would resolve a package that names the app
    stack.
  - **Recommend A.** It is the word two apps already use, and *AI takes
    personified nouns* (`FJS-D29`). The companion depends on `@frontierjs/claude`
    for its dev door (`FJS-D2435`), which runs the right way. C would turn a leaf
    package that the CLI imports into one that knows about services and tables.
- ~~**Q4 — Where is a method's tool class declared?**~~ **Answered 2026-11-29 (`FJS-D2433`): A — beside `gate:` on the service method (`ai: 'draft'`), read by mcp's projection, with the defaults above so most methods declare nothing.**
  - **A** — beside `gate:` on the service method (`ai: 'draft'`), read by mcp's
    projection, with the defaults above so most methods declare nothing.
  - **B** — a schema attribute on the model.
  - **C** — an app-side table, as kos's `POLICY` is.
  - **Recommend A.** The class is about a method, and a method's `gate:` is
    already declared there. C is the 858-line table this paper exists to stop
    copying. B cannot speak for a custom method.
- ~~**Q5 — How does an app get the five tables?**~~ **Answered 2026-11-29 (`FJS-D2437`): A — the Rig's model part: `db/lackey.lite` in the package, which `fli lackey:install` appends to the app's `db/schema.lite`, as `fli notifications:install` does with `db/notification.lite`.**
  - **A** — the Rig's model part: `db/lackey.lite` in the package, which
    `fli lackey:install` appends to the app's `db/schema.lite`, as
    `fli notifications:install` does with `db/notification.lite`.
  - **B** — schema traits the app names, as `@@trait(AuditTrail)` does.
  - **C** — the app copies five models from the README.
  - **Recommend A.** Lackey is a Rig (`FJS-D630`): tables, a Plugin and a
    panel, with notifications as the precedent. B would need a probe that a
    trait carries relations and row policy, and C is the copy that drifts.
- ~~**Q6 — Background tasks in the first version?**~~ **Answered 2026-11-29 (`FJS-D2434`): A — no. Main turns and approvals only, and tasks arrive when kos moves (Phase 5).**
  - **A** — no. Main turns and approvals only, and tasks arrive when kos moves
    (Phase 5).
  - **B** — yes, from the start.
  - **Recommend A.** Paylode has no long work, and tasks are a third of
    `engine.ts`.
- ~~**Q7 — The agent in dev, without a deployed key.**~~ **Answered 2026-11-29 (`FJS-D2435`): B — `claude -p` pointed at the app's `/api/mcp`, as Charter's `agent.ts` does.** Paylode's Q4 ruled the
  key when deployed and `claude -p` in dev, for one-shot drafts.
  - **A** — the agent needs a key in dev too, and tests use the sink.
  - **B** — `claude -p` pointed at the app's `/api/mcp`, as Charter's `agent.ts`
    does.
  - **Recommend A.** B is a second loop with other events, approvals and costs,
    and it would never prove the deployed path.
- ~~**Q8 — Does the task table ship before Phase 5?**~~ **Answered 2026-11-29 (`FJS-D2438`): B — yes. All five now, with `LackeyTask` unused until Phase 5.** Found by 0.2. `FJS-D2434`
  defers tasks, so until Phase 5 `LackeyTask` and every `taskId` column are empty.
  - **A** — no. Four tables now. `LackeyTask` and `taskId` arrive with the Phase 5
    engine, and `FJS-D2437`'s count changes to four.
  - **B** — yes. All five now, with `LackeyTask` unused until Phase 5.
  - **Recommend A.** The task shape comes from `enqueue`/`runTask`, which is Phase 5
    code. Shipping B means guessing the shape early, and every app that installs
    Lackey carries an empty table. A costs Paylode one migration, which is cheap
    pre-alpha.
- ~~**Q9 — How does the audit tell the agent from an outside MCP client?**~~ **Answered 2026-11-29 (`FJS-D2439`): A — the caller names itself: `app.mcp.answer(request, user, { via })`. It is an in-process argument and is never read off the wire, so no client can claim it. It is informational, and the transport stays `'mcp'`.** Found by
  0.2. `app.mcp.answer` stamps every call `transport: 'mcp'`
  (`packages/mcp/src/plugin.ts:673`). kos tags its calls `via: 'companion'`.
  - **A** — the caller names itself: `app.mcp.answer(request, user, { via })`. It is
    an in-process argument and is never read off the wire, so no client can
    claim it. It is informational, and the transport stays `'mcp'`.
  - **B** — a new transport, `'agent'`.
  - **C** — no tag. The thread rows are the record.
  - **Recommend A.** B is a fifth `TRANSPORTS` value that every *is this call from
    inside* check would have to learn, which is the cost `FJS-D609` rejected. With
    C, the audit row alone cannot say who acted. Step 1.4 probes which audit field
    carries the tag, and a new column goes back to the owner.
- ~~**Q10 — Is Lackey TypeScript or JavaScript?**~~ **Answered 2026-11-29 (`FJS-D2440`): A — TypeScript, with `lackey` added to the list in the root `CLAUDE.md` and in `.claude/rules/code-style.md`. The second list also gains `claude` and `conduit-*`, which the first already names.** Found by 0.3. House style lists
  the TS packages and makes every other package plain JS, and the list does not
  name Lackey. Everything it sits on is TS: notifications (its shape),
  `conduit-anthropic`, mcp, `@frontierjs/claude`, and the `engine.ts` it ports.
  - **A** — TypeScript, with `lackey` added to the list in the root `CLAUDE.md`
    and in `.claude/rules/code-style.md`. The second list also gains `claude` and
    `conduit-*`, which the first already names.
  - **B** — plain JavaScript, as the list reads today.
  - **Recommend A.** Under B the stream block, usage and tool types are restated
    as JSDoc or cast at each seam, so a mismatch with the connector shows up in a
    billed turn and not at typecheck. A keeps the kos port a move, not a rewrite.
    `FJS-D890` made connectors TS for the same reason: they follow the package
    they are modelled on.
- ~~**Q11 — Does the dev door write message rows?**~~ **Answered 2026-11-29 (`FJS-D2441`): A — yes. `Session` gains an Observer (`FJS-D06` §1) of the raw `assistant` and `user` content, and Lackey writes the same `LackeyMessage` rows as the deployed loop. Lackey strips the `mcp__<server>__` prefix, because `claude` never learns a product's names. Rows in dev never rebuild a request.** Found by 0.4
  (`packages/lackey/docs/dev-door.md`). In dev the model's memory is Claude Code's
  own transcript (`--resume`), so rows are only the panel's record. `Session` passes
  on one-line summaries, and the full blocks are only in the raw frames.
  - **A** — yes. `Session` gains an Observer (`FJS-D06` §1) of the raw `assistant`
    and `user` content, and Lackey writes the same `LackeyMessage` rows as the
    deployed loop. Lackey strips the `mcp__<server>__` prefix, because `claude`
    never learns a product's names. Rows in dev never rebuild a request.
  - **B** — no. The thread row keeps the Claude session id, the panel shows live
    events, and a reload shows nothing until the next turn.
  - **C** — no rows; on reload the panel reads Claude Code's transcript file
    through `readMessages`.
  - **Recommend A.** The panel reads rows on reload (3.4) and Phase 1 is done when a
    thread reloads from rows. A keeps one shape for the panel, and the cost is one
    observer on `Session`. B is a panel that forgets in dev only. C is a second read
    path, and it reads `~/.claude` from the app server.
- ~~**Q12 — Who may talk to the agent by default?**~~ **Answered 2026-11-29 (`FJS-D2444`): C — USER (4), which is what kos uses.** Found by 1.6. Every method of
  Lackey's service takes one `gate`, and a turn spends the app's Anthropic money.
  Built as B on 2026-11-29, so the stricter default holds until this is ruled.
  - **A** — VISITOR: any signed-in person, including a sign-up that never
    verified its address.
  - **B** — CREATOR (3): verified and activated. An app whose agent is for staff
    passes `gate: LEVELS.USER`.
  - **C** — USER (4), which is what kos uses.
  - **Recommend B.** An unverified sign-up grades VISITOR, so A lets anyone with
    a throwaway address spend. C would lock Paylode's owners out unless each has
    a role. The tools stay graded by the schema either way (Invariant 6).
- ~~**Q13 — Who joins a socket to `lackey:user:<id>`?**~~ **Answered 2026-11-29 (`FJS-D2445`): A — the plugin, in `boot()`, from the socket's own session.** Found by 1.6. Built as A.
  - **A** — the plugin, in `boot()`, from the socket's own session.
  - **B** — the app's channels file, as notifications does.
  - **Recommend A.** The channel is sent ungraded, so its name is the boundary.
    With B a forgotten join shows as a panel with no progress and no error.
- ~~**Q14 — An app with tenants.**~~ **Answered 2026-11-29 (`FJS-D2446`): A — out of scope for the first version. `boot()` refuses an app under `tenancy { strategy database }` by name, and `PROJECT_STATE.md` names the limit. Row tenancy read from the principal's claims is probed, not promised.** Found by 1.4. A turn's tool calls go through
  `app.mcp.answer` with a request that has no host and no headers, and Lackey
  writes its rows through one `opts.db`. Nothing is built or tested for tenancy.
  - **A** — out of scope for the first version. `boot()` refuses an app under
    `tenancy { strategy database }` by name, and `PROJECT_STATE.md` names the
    limit. Row tenancy read from the principal's claims is probed, not promised.
  - **B** — `send` stores the tenant key on the thread, and the turn runs inside
    that tenant's scope.
  - **C** — forward the headers of the `send` call to each tool call.
  - **Recommend A.** Paylode and kos have no tenants. C reads transport input a
    second time. B is the way back in when an app with tenants wants Lackey.
- ~~**Q15 — The options `lackey()` takes.**~~ **Answered 2026-11-29 (`FJS-D2447`): A — as built.** Found by 1.3–1.6. Built: `db`, `name`
  (default "Assistant"), `about`, `model` (default `claude-sonnet-5-5`),
  `timeZone` (default UTC), `routes` (`{ invoice: '/invoices/{id}/' }`),
  `services` (rename or `false`) and `gate`. Effort is fixed at `medium`, and the
  limits (12 steps a turn, 8,000 characters a message, 16,000 output tokens) are
  not options.
  - **A** — as built.
  - **B** — name the ones to drop or add.
  - **Recommend A.** Each has one owner and none restates something the schema or
    the connector already says. kos passes all of them today.
- ~~**Q16 — Does a method's tool class bind every MCP client, or only Lackey?**~~ **Answered 2026-11-29 (`FJS-D2448`): A — only Lackey. The class is published on each tool, and an outside MCP client (Claude Desktop with a person's key) is offered what it is today.**
  Found before 2.1. `FJS-D2433` puts `ai:` beside `gate:` and makes a custom
  method `never` until it is declared.
  - **A** — only Lackey. The class is published on each tool, and an outside
    MCP client (Claude Desktop with a person's key) is offered what it is today.
  - **B** — every MCP client. `remove` and every undeclared custom method leave
    the MCP surface of every app.
  - **Recommend A.** Under B example and Basecamp lose most of their MCP tools
    until each method is declared, for a rule about an agent with no human
    approving each call. An outside host already asks its own person.
- ~~**Q17 — Who refuses and records a call the agent was not offered?**~~ **Answered 2026-11-29 (`FJS-D2449`): A — mcp. Lackey passes the classes it accepts, `app.mcp.answer(request, user, { via, accept: ['read', 'draft'] })`, and mcp withholds the others from the list, refuses a call to one, and writes the refused row. It is an in-process argument, as `via` is (`FJS-D2439`).** Found
  before 2.3, which wants an audit row for a forged call. Today Lackey refuses it
  before mcp sees it, so nothing is recorded, and a call above the person's gate
  is the SDK's unknown-tool answer with no row.
  - **A** — mcp. Lackey passes the classes it accepts,
    `app.mcp.answer(request, user, { via, accept: ['read', 'draft'] })`, and mcp
    withholds the others from the list, refuses a call to one, and writes the
    refused row. It is an in-process argument, as `via` is (`FJS-D2439`).
  - **B** — Lackey writes its own audit row.
  - **Recommend A.** mcp's `recordCall` is the one writer of those rows
    (Invariant 4). `via` stays informational, because the refusal reads
    `accept`, never `via`.
- ~~**Q18 — Approval statuses.**~~ **Answered 2026-11-29 (`FJS-D2450`): A — add `failed`: an approved call that then errors.** Found by 1.1. The fragment has `pending`,
  `approved`, `declined` and `expired`.
  - **A** — add `failed`: an approved call that then errors.
  - **B** — add `failed` and `withdrawn` (a card dropped by Stop, or by the dev
    door's process ending).
  - **C** — as it is, with the error in `outcome`.
  - **Recommend A.** Without `failed` a call that errored still reads Approved.
    `withdrawn` waits for 2.2, where Stop meets a pending card.
- ~~**Q19 — A count of unpriced answers on the day row?**~~ **Answered 2026-11-29 (`FJS-D2451`): A — no column. `usageSummary` counts them from the message rows.** Found by 1.5. An answer
  from a model with no price row stores no cost. Built as A.
  - **A** — no column. `usageSummary` counts them from the message rows.
  - **B** — an `unpriced` column on `LackeyUsage`.
  - **Recommend A.** The count is derivable, and a column is a second copy.
- ~~**Q20 — The default class of the verbs the paper does not name.**~~ **Answered 2026-11-29 (`FJS-D2452`): A — `aggregate` is `read`. `update`, `restore` and `upsert` are `approve`. A transition is `never` until declared, and so is a custom method junction knows as a read (`read: true`).** Found by
  2.1. The paper gives find and get `read`, create and patch `approve`, remove
  `never`, and a custom method `never` until declared. Built as A.
  - **A** — `aggregate` is `read`. `update`, `restore` and `upsert` are
    `approve`. A transition is `never` until declared, and so is a custom method
    junction knows as a read (`read: true`).
  - **B** — a transition defaults to `approve`, since the schema already gates it.
  - **C** — a `read: true` custom method defaults to `read`.
  - **Recommend A.** It is kos's default-deny. `read: true` only promises the
    answer is not kept, and the method body could still send something.
- ~~**Q21 — How `claude` reaches the app's tools in development.**~~ **Answered 2026-11-29 (`FJS-D2453`): A — Lackey mounts a route of its own, `<prefix>/lackey-dev/mcp`, outside production only. It answers one random token per turn, in process, as that turn's person, with the same `via` and `accept` a deployed turn passes. The token is in `Session`'s 0600 config file and dies with the turn.** Found by 1.7.
  Step 0.4 wrote that `claude` calls the app's `/mcp` with a key of the
  person's. Lackey holds no such key. Built as A.
  - **A** — Lackey mounts a route of its own, `<prefix>/lackey-dev/mcp`, outside
    production only. It answers one random token per turn, in process, as that
    turn's person, with the same `via` and `accept` a deployed turn passes. The
    token is in `Session`'s 0600 config file and dies with the turn.
  - **B** — the app's `/mcp` with a key minted for the person per turn. The trail
    row then has no `via`, and every class is offered.
  - **Recommend A.** Gates, classes and the trail read the same in both doors.
- ~~**Q22 — What "no key set" means.**~~ **Answered 2026-11-29 (`FJS-D2454`): A — `NODE_ENV` is not `production`, `@frontierjs/claude` is installed, and `app.conduit` is absent or holds no Anthropic target. An app registers the target only where it has the key.** Found by 1.7. Built as A.
  - **A** — `NODE_ENV` is not `production`, `@frontierjs/claude` is installed,
    and `app.conduit` is absent or holds no Anthropic target. An app registers
    the target only where it has the key.
  - **B** — A, and a registered target whose key is missing also opens it.
  - **C** — an option, `lackey({ dev: true })`, and nothing is detected.
  - **Recommend A.** It needs no option. Its cost: a staging box that leaves
    `NODE_ENV` unset and has `claude` installed runs turns on that machine's
    login. C closes that.
- ~~**Q23 — The words on an Approve card.**~~ **Answered 2026-11-29 (`FJS-D2459`): A now, B when Paylode's 4.5 needs a cost note.** Found by 2.2. The card's summary is
  the progress line of the call ("Creating notes"), which does not read as a
  question, and there is no cost note. kos writes both per tool (`describeSpend`).
  - **A** — Lackey writes an imperative line from the verb and the model's name
    ("Create a note"), and the card shows the args under it.
  - **B** — a method declares its card text beside `ai:`, in the service.
  - **C** — an option, `lackey({ describe(name, args) })`.
  - **Recommend A now, B when Paylode's 4.5 needs a cost note.** A needs no new
    surface. B puts the text where the class is declared.
- ~~**Q24 — Where the approval card lives.**~~ **Answered 2026-11-29 (`FJS-D2455`): B — in `packages/lackey/resource/`, built from ui's parts, and lifted to ui when a second approval flow exists.** Step 3.2 says `@frontierjs/ui`.
  - **A** — as written: a new ui component, with a name to choose.
  - **B** — in `packages/lackey/resource/`, built from ui's parts, and lifted to
    ui when a second approval flow exists.
  - **Recommend B.** Nothing but Lackey's panel would use it yet, and
    notifications ships its bell the same way. Phase 3 is built this way.
- ~~**Q25 — How a component holding only a service proxy hears a reconnect.**~~ **Answered 2026-11-29 (`FJS-D2457`): B. Built as B.**
  Found by 3.4. The panel must read the thread again after the socket comes
  back, and `reconnected` is the client's event, not the proxy's.
  - **A** — the panel reads the proxy's private `_client`. A rename in junction
    turns the re-read off with nothing thrown.
  - **B** — junction's `ServiceProxy` gains `onReconnected(fn)`. A method and
    not an event, since `on()` carries frame types an app names.
  - **C** — the panel takes a second prop, the client.
  - **Recommend B. Built as B**: `packages/junction/src/client/index.ts`, two
    tests in `test/reconnected.test.ts`, and the panel's re-read is spread over
    2 s. Sierra's `onReconnected: fn => client.on('reconnected', fn)`
    (`resource.js`) still reads the client and can move to it.
- ~~**Q26 — A waiting step and an interrupted step in `ToolCalls`.**~~ **Answered 2026-11-29 (`FJS-D2456`): B — `ToolCalls` gains `waiting` and `interrupted`.** Found by
  3.1. ui's `ToolCalls` draws running, failed and done. A call parked for the
  person is drawn running, with "(waiting for you)" after its name, so its dot
  pulses while nothing runs. An interrupted call is drawn failed.
  - **A** — as built, in Lackey's adapter (`toCall` in `resource/thread.js`).
  - **B** — `ToolCalls` gains `waiting` and `interrupted`.
  - **Recommend B.** The two states are true of any agent's tool list, and the
    adapter's wording is a workaround. It is a change to `@frontierjs/ui`, so
    it was not made.
- ~~**Q27 — How a page says which record it shows.**~~ **Answered 2026-11-29 (`FJS-D2458`): B. Built as B.** Step 3.3 says the page
  registers it.
  - **A** — as written: a registry a page writes to and the panel reads.
  - **B** — the panel's `context` prop, a function the app passes, answering
    `{ path, title, entity? }` at each send. Unstated, it is the path and the
    title.
  - **Recommend B. Built as B.** One app-level function reads the app's own
    router, and a registry is a second store to keep in step with it. Reopen
    when Paylode's pages show B asks too much of each page.

## Built one way, cheap to change

None of these was asked. Say which to reopen.

- The tool list is cached per principal for 60 s.
- `createMessage` stays one attempt. Only `streamMessage` and the door resend
  (`FJS-D2326`), and an overload that arrives as the first stream event is not
  resent.
- A tool result is framed as data by the prompt and the `tool_result` block,
  as kos does, with no extra delimiter.
- A turn that crosses midnight splits its cost across two day rows.
- A turn cut off by a crash shows the call as interrupted and writes no note.
- `checkRequest` does not check `fallbacks` against `betas`. The API and the
  sink refuse it.
- `ARCHITECT.md` names auth, notifications and orion as Rigs, and Lackey is
  not added there yet.
- A thread begun through one door is refused by the other with a sentence. It
  is not restarted silently.
- A dev turn stores no cost. Its tokens count, and the answer reads unpriced.
- Stop kills the dev turn's `claude` process, and does not interrupt it.
- `claude` runs in `~/.cache/frontierjs/lackey/<hash of the app's folder>`.
- With no Anthropic connection, Approve and Decline are both refused before
  anything changes, because the loop could not resume.
- An approval that expires by age does not resume the loop. The next message
  carries its result.
- While one approved call runs, deciding a second card in the same message is
  a Conflict. Nothing is queued.
- In development the approved call runs as the person whose turn it is, not as
  the request that pressed Approve. The row policy makes them the same person.
- A dev server restart loses a held card. Its approval reads expired.
- The panel takes the app's `lackey` service proxy as a prop. Lackey ships no
  browser store.
- A link in an answer is followed by the browser unless the app passes
  `onnavigate`. Step 3.1's "routed in place" is the app's one line.
- The panel ignores events until `send` answers with the new thread's id, then
  reads the thread. Claiming the first `turn.started` instead could take
  another tab's turn.
- The approval cards are drawn after the rows, not beside the step that asked.

## Phase 0 — Groundwork

Goal: rulings, and the line between what is kos's and what is generic.
Done when: Q3–Q7 are ruled and `docs/` in the new package holds the kos split table.

- [x] 0.1 Rule Q3–Q7 with the owner. Ruled 2026-11-29: `FJS-D2433`–`D2437`.
- [x] 0.2 Read kos's `engine.ts`, `llm.ts` and `prompt.ts` and sort each function as
  generic, kos-specific, or tasks-only. The generic column is Phase 1's list.
  - The table is `packages/lackey/docs/kos-split.md`. About 200 of `llm.ts`'s 234 lines are
    already the connector's (`streamMessage`, `assemble`, `translate`). About 700
    lines are generic, 230 are tasks and 90 are kos.
  - It found three forks. Two are ruled: the audit tag (`FJS-D2439`, Q9) and the
    task table (`FJS-D2438`, Q8). Where Approve card text lives is still open (2.1).
- [x] 0.3 Read how `notifications` ships its Rig parts (`db/notification.lite`, its
  install command, `resource/`, the plugin) and copy that shape (Q5).
  - The table is `packages/lackey/docs/rig-shape.md`, and 1.1 builds from it. Lackey
    takes `src/` from orion, `requires: ['mcp']`, and throws at boot when a table
    is missing, where notifications skips the optional push service.
  - It found one fork, the language, ruled TypeScript (`FJS-D2440`, Q10). What the
    panel reads stays open for Phase 3.
- [x] 0.4 Shape the dev door (`FJS-D2435`): `claude -p` through `@frontierjs/claude`'s
  `Session`, pointed at the app's `/api/mcp` as the person. Probe whether its
  permission card can be the approve-class card. Then decide whether the thread
  rows come from its stream-json or only the deployed path stores blocks.
  - The write-up is `packages/lackey/docs/dev-door.md`. A real `Session` (haiku) ran
    against a fake app MCP. A tool left out of `--allowedTools` comes back as a
    permission card with its input and block id, and Approve and Decline both
    resume the turn. Lackey refuses Always allow on that card.
  - `Session` lacks two things. It has no `agent` option (MCP config file, strict,
    no built-in tools, no account settings, mode `default`), and it passes on only
    one-line summaries. Rows come from the raw frames (`FJS-D2441`, Q11).

## Phase 1 — The loop

Goal: a thread a test can talk to, through the app's services, with no browser.
Done when: a package test against `startAnthropicSink()` sends a message, sees the
model call a read tool as the person, and reloads the thread from rows with the
blocks unchanged.

- [x] 1.1 `packages/lackey/` scaffolded as a Rig, with `db/lackey.lite` and
  `fli lackey:install` (Q3, Q5). All five tables, with `LackeyTask` and `taskId`
  empty until Phase 5 (`FJS-D2438`).
  - Built 2026-11-29: the package, the fragment, a plugin that refuses a boot
    with a table missing, and the command, driven against a scratch app. The
    `resource/` export waits for Phase 3, since it would point at nothing.
- [x] 1.2 `conduit-anthropic` resends a stream once on a 429 or 529 when nothing has
  streamed (`FJS-D2326`). A 5xx or a dropped stream may have been billed, so it is
  not resent. kos resends both today and loses that when it moves. This is the
  same resend claude-calls 6.3 owes kos.
  - Built 2026-11-29. The rule is `src/resend.ts`, shared with the door. A wait
    over 30 s is handed back, and an abort during the wait sends nothing.
    `createMessage` stays one attempt.
- [x] 1.3 The turn loop over `streamMessage`: blocks stored, request rebuilt from rows,
  the page context as a mid-conversation system message, a step limit.
  - Built 2026-11-29 in `src/loop.ts`, `history.ts`, `prompt.ts` and `errors.ts`,
    with tools behind an internal seam for 1.4. `test/loop.test.ts` holds a
    rebuilt request to the first one byte for byte, across a restart too.
- [x] 1.4 Tools from mcp's projection, called through `app.mcp.answer` as the person;
  tool results framed as untrusted data. `answer()` takes `{ via: 'lackey' }` for the
  audit row (`FJS-D2439`). If no audit field can hold it, ask the owner before
  adding a column.
  - Built 2026-11-29 in `src/tools.ts`. The tag is `meta.via` on mcp's trail row,
    so no column was added, and nothing on the wire can set it
    (`packages/mcp/test/via.test.ts`). Until 2.1 the model is offered `find` and
    `get` alone, and a call to anything else is refused before `answer`. The turn
    carries the whole principal, because one rebuilt from an id loses the role
    the gate reads.
- [x] 1.5 Cost on each message and a per-person day row, from `pricedUsage`.
  - Built 2026-11-29 in `src/usage.ts`. The message and the day row land in one
    transaction, so two turns that finish together lose nothing. An unpriced
    model stores no cost, and `usageSummary` counts those answers beside the sum.
    The connector now types the mid-conversation system note and exports
    `FALLBACK_BETA`.
- [x] 1.6 The service (`send`, `stop`, `thread`, `threads`, rename/pin/archive/remove)
  and the per-person event channel.
  - Built 2026-11-29 in `src/service.ts`. The reads are the standard `find` and
    `get`, and rename, pin and archive are one `patch`. No method lists `mcp` in
    its transports, so the agent is never offered its own service. The plugin
    joins each signed-in socket to `lackey:user:<id>` itself.
- [x] 1.7 The dev door from 0.4. With no key set, a turn runs through `claude -p`,
  and the panel sees the same events. `Session` gains the `agent` option and a raw
  content Observer. Lackey writes the same `LackeyMessage` rows with the prefix
  stripped, and keeps the Claude session id on the thread for `--resume`
  (`FJS-D2441`). Tests: a fake `claude` replays a tool call and the Observer sees
  the whole `tool_use` and `tool_result`; the rows match the deployed shape; a dev
  thread's rows never rebuild a request.
  - Built 2026-11-29: `packages/claude` (`Session({ agent, onMessage })`) and
    `packages/lackey/src/dev.ts`, proved against a fake `claude` in
    `test/dev-door.test.ts`. The real `claude` was never run against it: the
    owner's first dev turn is the proof that its frames match the fake's. Built
    on Q21 A and Q22 A, both unruled.

## Phase 2 — Tool classes and approvals

Goal: the agent can propose a write and the person decides.
Done when: a test sees an approve-class call park as a pending Approval, run on
Approve with the loop resuming, and a never-class method that the model names
anyway refused and audited.

- [x] 2.1 The class declaration (Q4) and its defaults in mcp's projection.
  - Built 2026-11-29 on Q16 A and Q17 A, both unruled. Junction reads `ai:` on a
    method and reports it as `describe().methodClasses`. mcp sets each tool's
    class and lists it as `_meta['frontierjs/class']`. An outside client is
    offered what it was. `app.mcp.answer` takes `accept`, and a call to a tool
    withheld by level, scope, `narrow` or `accept` leaves a `refused` trail row
    (`packages/mcp/test/via.test.ts`). `example`'s `verify:mcp` is owed.
- [x] 2.2 Approval rows: park, approve, decline, expire after 24 h, with the outcome
  written back.
  - Built 2026-11-29 for the deployed door (`packages/lackey/src/approvals.ts`,
    `test/approvals.test.ts`), on Q18 A, unruled. The loop offers approve-class
    tools and parks a call to one as a pending `LackeyApproval`. The service's
    `approve` and `decline` run or refuse it as the deciding person, with the
    stored args, and the loop resumes. A call nobody approved still reaches mcp
    with `read` and `draft` only, so mcp refuses it too. A new message expires
    a pending card.
- [x] 2.3 The refusal test: a forged tool call to a never-class method, and to a
  method above the person's gate, each refused with an audit row.
  - Built 2026-11-29 in `packages/lackey/test/tools.test.ts`. Lackey passes
    `accept: ['read', 'draft']` and sends every name to mcp, so mcp refuses and
    writes the row. The model reads one sentence for a withheld name and for a
    name no tool has. 2.2 adds `approve` to the list.
- [x] 2.4 Approvals through the dev door: an approve-class call arrives as
  `claude`'s permission card, is held as a pending `LackeyApproval`, and Approve
  or Decline answers the card. The dev route runs an approve-class call only when
  its name and args match an approved card of that turn.
  - Built 2026-11-29 in `packages/lackey/src/dev.ts`, proved against the fake
    `claude` (`test/dev-door.test.ts` 12–19). Not proved against the real one:
    that it waits on a card without a timeout, and that it calls with exactly
    the args the card showed. A different arg is refused by the route and reads
    `Failed:`.

## Phase 3 — The panel

Goal: a person can use the agent at phone width.
Done when: a browser drive in a fixture app opens the panel, asks a question, sees
the tool steps and the answer, and approves a proposed write.

- [x] 3.1 The panel: `Window` docked, `Transcript`, `Message`, `Markdown`,
  `ToolCalls`, `Composer`, with in-app links routed in place.
  - Built 2026-11-29: `packages/lackey/resource/LackeyPanel.mesa` over
    `thread.js`. A link goes to the app's `onnavigate`.
- [x] 3.2 An approval card in `@frontierjs/ui` (summary, cost note, Approve/Decline).
  - Built 2026-11-29 as `packages/lackey/resource/ApprovalCard.mesa`, not in
    ui (Q24 B, unruled).
- [x] 3.3 Page context: a page that shows one record registers it, and other pages
  send path and title alone.
  - Built 2026-11-29 as the panel's `context` prop (Q27 B, unruled).
- [x] 3.4 Thread list, stop, reconnect re-reads the thread.
  - Built 2026-11-29: `ThreadList.mesa`; the reconnect is Q25 B.
  - Proof for the phase: `cd packages/lackey && bun run test:browser`, 23
    rows at 390px against the sink. Not driven: the dev door through the
    panel, the panel under a Sierra router, an interrupted step.

## Phase 4 — Paylode, the second caller

Goal: the four jobs from Q2 work in Paylode.
Done when: a Paylode drive at 390px against the sink takes each job through
end to end, and the owner does the same with a real key without asking anything.

- [x] 4.1 Mount the package, and declare classes on Paylode's custom methods.
- [x] 4.2 Answer about the data: the read tools over bets, signups, attribution and the
  ledger, and `products.report`.
- [x] 4.3 Coach the setup: the prompt explains Stripe webhooks, Plausible and UTM in
  plain words on the page the owner is on. A setup step still turns done only on
  its own proof.
- [x] 4.4 Draft posts within a community's rules (Paylode's Phase 4). Decide there
  whether a draft is a Post state or a row of its own.
- [x] 4.5 Do things behind Approve: create a bet, add a channel rule, log a post,
  classify a signup.
- [ ] 4.6 The owner's walk with a real key. First apply
  `20261129180546_lackey_drafts.sql` to Paylode's dev db (`bun run db:migrate`
  in `fjs-prototypes/paylode`). Then put a real `ANTHROPIC_API_KEY` in Paylode's
  `.env`, run `bun run dev`, and take all four jobs through without asking
  anything, including one Approve and one Log it.
- [ ] 4.7 One live turn through the dev door with the real `claude` (no key set),
  including an Approve card. The door is proved only against a fake `claude`
  (1.7, 2.4). This turn shows whether the real frames match the fake's.
  `packages/lackey/docs/dev-door.md` lists what to watch for.
- [ ] 4.8 Review and commit both trees. In the framework that means lackey, ui,
  junction, mcp, claude and conduit-anthropic. In Paylode the assistant work is
  unstaged, apart from the owner's 41 staged files.

**Built 2026-11-29, uncommitted in Paylode**, after the owner said to go ahead
with Q12–Q27 unruled. Proof: `bun run check` in Paylode (87 tests) and
`bun web/test/drive-assistant.js` (36 rows at 390px against the sink: each of
the four jobs, no horizontal scroll, a link routed in place). The Phase 1, 2
and 2a drives still pass. What was chosen:

- 4.1: `mcp({ name: 'paylode' })` then `lackey({ name: 'Assistant', about,
  routes })` in `api/src/app.ts`; `anthropicTarget` only with
  `ANTHROPIC_API_KEY` (`ANTHROPIC_ADDRESS` for the sink). Classes: read is
  `products.report`/`setup`/`guide`; draft is `drafts.create`/`patch`; approve
  is the CRUD default plus `signups.classify`, `bets.kill`/`finish`,
  `checkIns.decide`; never is `connectSignups`, `connectStripe`,
  `sendTestSignup`, `markRulesChecked` and every `remove`.
- 4.3: the coaching is data, not prompt. `products.guide({ topic })` is a read
  method over `shared/guide.ts`, which `Setup.mesa` now reads too, and `about`
  tells the model to call it. Lackey gained no `instructions` option
  (decision-rules: Paylode owns the facts beside the code they describe).
  Reopen when a second app needs an always-on rule.
- 4.4: `FJS-D2442`, a `Draft` model of its own. The community page lists drafts
  live, with Copy, Open community and Log it, and only Log it writes a `Post`.
- Lackey's fragment renamed `system_note`, `waiting_approval` and `pinned` to
  `systemNote`, `waitingApproval` and `isPinned`, which an installing app's
  `fli check` refused. The sink's body limit rose from 32 KiB to the real
  API's 32 MB, because Paylode's tool list alone is 64 KB.
- Not settled: `timeZone` is the default UTC. The page context sends no entity
  `name`, since Paylode's page titles are generic. `Draft.evidence` is
  shape-checked Json in the service. `Draft.communityId` carries the same
  `create-allow-blind-to-a-read-ruled-parent` advisory `Post` already has.

## Phase 5 — kos onto Lackey

Goal: one loop.
Done when: kos's `domain/companion/` is deleted and its companion tests pass on
Lackey. The owner picks when, since kos is live.

- [ ] 5.1 Background tasks in the package, if Q6 ruled A.
- [ ] 5.2 kos's `POLICY` becomes class declarations on its services.
- [ ] 5.3 kos moves, and `engine.ts`, `llm.ts` and `pricing.ts` are deleted.
