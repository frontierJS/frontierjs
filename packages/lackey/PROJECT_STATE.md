# Project state — @frontierjs/lackey

**The loop, its tools, its cost, the service, the channel, the dev door, approvals and the panel's components: steps 1.1, 1.3–1.7, 2.2, 2.4, and Phase 3 pass A of `IDEAS/in-app-agent.md` · unpublished.**

## What is real

- `db/lackey.lite`: `LackeyThread`, `LackeyMessage`, `LackeyApproval`,
  `LackeyUsage`, `LackeyTask`, parsed standalone by `test/schema-fragment.test.ts`.
- `fli lackey:install`: appends the fragment under a marker line, refuses a
  missing database block, and appends nothing when the marker or any of the five
  models is already there.
- `lackey()`: `requires: ['mcp']`, and a boot that names each missing model.
  `test/plugin.test.ts` runs it against a real Litestone client and Junction app.
- The turn loop (`src/loop.ts`): a person's message and every block sent or
  received are `LackeyMessage` rows; each request is rebuilt from them, with the
  page note after the latest user message; `turnIterations` ends a turn with a
  note; `stop` ends one with every `tool_use` answered; a connector failure is a
  `LackeyError` kind and a note. The assistant row carries the model, the raw
  token counts and `costMicros`, written with the person's `LackeyUsage` day row
  in one transaction (`src/usage.ts`). `test/loop.test.ts` runs it against `startAnthropicSink()` and a
  stub tool.
- The tools (`src/tools.ts`): a `tools/list` and a `tools/call` through
  `app.mcp.answer(request, user, { via: 'lackey' })` as the turn's whole
  principal. The list passes `LACKEY_OFFER` (`read`, `draft`, `approve`); a
  call passes `LACKEY_ACCEPT` (`read`, `draft`) unless it is the run after an
  Approve, so mcp refuses a call that skipped the park with an error
  `tool_result` and a `refused` trail row. The class rides on the listed tool
  and is stripped before the request. A result is mcp's text, capped at
  `toolResultChars`; a refusal adds the field list. The list is cached per
  principal for `toolCacheMs`. `test/tools.test.ts` runs it against a real
  Junction app, real mcp, a gated own-rows model and a scripted sink.
- Bounds on a turn: a tool call that never answers ends at a Stop or at
  `toolCallMs`; an approved call the process died in is answered as maybe run;
  one person runs at most `activeTurns` (3) turns at once per process, the rest
  a 429. `test/approvals.test.ts` 11–19.
- Cost (`src/usage.ts`, `test/usage.test.ts`): `costMicros` from the connector's `costOf`, an unpriced model is null and adds tokens only; `usageSummary(db, { userId, timeZone, threadId?, afterMessageId? })` returns today, month, thread and latest answer, each with `unpriced`. `test/usage.test.ts` runs it against the sink and a real client.
- The service (`src/service.ts`, 1.6): `find` (threads), `get` (thread: rendered
  rows, tool steps, `usageSummary`), `patch` (title, isPinned, archivedAt; null
  clears), `remove`, `send`, `stop`, at `lackey({ gate })` (default USER, `FJS-D2444`),
  over http, websocket and internal only. The channel `lackey:user:<id>`
  (`channelFor`), joined by the plugin. `test/service.test.ts` drives both over
  a real port and socket.
- Approvals (`src/approvals.ts`, 2.2): an approve-class call parks (a
  placeholder `tool_result` and a pending `LackeyApproval` in one transaction,
  `approval.requested`, the turn ends `waiting`); `approve`/`decline` decide it
  (Conflict when decided, expired past `approvalTtlMs` or busy), run it with
  the stored args as the deciding principal, fill the result, write `outcome`,
  and resume the loop once no placeholder stands; a failed run is `failed`; a
  new message expires the pending ones; `get` returns `approvals`.
  `test/approvals.test.ts` runs it over HTTP against real mcp and the sink.
- The dev door (`src/dev.ts`, 1.7): with no Anthropic target and `NODE_ENV` not
  `production`, a turn runs through `@frontierjs/claude`'s `Session` (imported
  lazily) against `<apiPrefix>/lackey-dev/mcp`, which answers a per-turn token
  as the turn's principal with `via: 'lackey'` and `accept`. The rows are the
  deployed shape from `onMessage`; `claudeSessionId` is kept and resumed. Each
  door refuses the other's thread. `test/dev-door.test.ts` runs it against a
  fake `claude`, a real app and real mcp, beside a keyed app on the sink.
- Dev approvals (2.4): `claude` is offered approve-class tools but not allowed
  them, so it asks; the card is held in `st.dev.held` behind a pending
  `LackeyApproval` (`messageId` null) and `approval.requested`. `decide` answers
  the held card (allow, never Always; deny with `DECLINED_RESULT`); the route
  passes `LACKEY_OFFER` to one `tools/call` that matches an approved card of
  the bearer's turn by name and args, once. The `tool_result` writes the
  outcome. A turn's end expires an undecided card; a pending dev approval with
  no held card is expired by `decide` (Conflict) and by `get`.
- The card's line is `cardSummary` (`src/render.ts`, `FJS-D2459`),
  in both doors: "Create a note", "Update note #12", "notes: publish #12".
- A dev card's assistant row is written when the card is held, and `get`
  renders its step `waiting`; an approval approved and then stopped before
  its call ran is `failed`, `Failed: stopped before it ran.`
  (`test/dev-door.test.ts` 12, 17b).
- The panel (`resource/`, Phase 3 pass A): `LackeyPanel.mesa` over the
  service proxy, `ApprovalCard.mesa` (Q24 B), `ThreadList.mesa`, and
  `thread.js`, the fold of `get` and every channel event.
  `test/resource-components.test.ts` compiles each component with the
  workspace compiler, parses the output, and folds scripted turns.
- The panel's browser drive (Phase 3 pass B), `bun run test:browser`:
  `test/browser/panel.mjs` over `fixture-server.ts` and `page.js`, at 390px.
  It asks, sees the tool step and the streamed answer, approves and declines a
  card with the row checked over HTTP, stops a held turn, switches threads,
  hands a Markdown link to `onnavigate`, and proves a reconnect re-reads `get`
  (through the proxy's `onReconnected`).
- Bots (`src/bots.ts`, Phase 2 of `IDEAS/bot-principal.md`): `lackey({ bots })`,
  `LackeyThread.botId`, the pair at both doors and at a decision, the refusal
  that names a side, the partial-view note, and the panel's picker, `@name` and
  tag. `test/bots.test.ts`, `test/dev-door.test.ts` 20–22, and two bots in the
  browser drive.
- Typecheck clean with no baseline.

## What is not

- A per-app card text (`describeSpend` in kos); the card is `cardSummary`.
- Page context per record (3.3) is the `context` prop alone; no page-record
  registry. The drive mounts the panel over sierra's client only, never inside a
  Sierra app's router, and never through the dev door.
- Nothing writes `LackeyTask` or a `taskId` until Phase 5 (`FJS-D2438`).
- No trimming of a long thread and no spending cap.
- No tenancy (`FJS-D2446`). `boot()` refuses a client under
  `tenancy { strategy database }` by name (`test/plugin.test.ts`); row tenancy
  read from the principal's claims is not tested.
