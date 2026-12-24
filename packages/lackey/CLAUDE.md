# @frontierjs/lackey — the inside view

The in-app agent Rig (`FJS-D2436`). TypeScript (`FJS-D2440`). `bun run test`
(bun) and `bun run typecheck`. The plan is `IDEAS/in-app-agent.md`; the next
step is its first open box.

## What is built

Steps 1.1, 1.3–1.7, 2.2 and 2.4: `db/lackey.lite`, `fli lackey:install`
(`packages/cli/commands/lackey/install.md`), `lackey()` (state under
`Symbol.for('frontierjs.lackey.state')`, a boot that refuses a missing model, a
shutdown that stops every turn), and the turn loop in `src/loop.ts`:
`startTurn`, `stop`, `isBusy`, `idle`, `onEvent`, internal to the package; and
the tools in `src/tools.ts`, over `app.mcp.answer` as the person with `accept`.

Cost (1.5) is `src/usage.ts`: each answer's `costMicros`
and the person's day row are written with the assistant row in one transaction.
The service and the channel (1.6) are `src/service.ts` and the plugin's
`boot()`: one service, `lackey` by default, and `lackey:user:<id>`, which the
plugin joins each signed-in connection to. Tool classes (2.1) are mcp's: Lackey passes `accept`. The dev door (1.7) is `src/dev.ts`: no Anthropic target outside production (no conduit, or one holding other vendors only) runs the turn through `claude -p`. Approvals (2.2) are `src/approvals.ts` and the service's `approve`/`decline`; the dev door's (2.4) hold `claude`'s card in `st.dev.held` (`HeldCard`) and `decide` answers it. The card's line is `cardSummary` in `src/render.ts`, both doors. The panel (3.1, 3.4, and the card of 3.2 in this package per Q24 B) is `resource/`; `bun run test:browser` (`test/browser/panel.mjs`, Chrome) proves it at 390px over a real socket. No `app.own(...)`.

## Layout

| Path | What it owns |
| --- | --- |
| `db/lackey.lite` | the five models an app installs; exported as `./schema.lite` |
| `src/plugin.ts` | `lackey()` and `MODELS`, the list the boot check and the install command both name |
| `src/state.ts` | the plugin's state, `LIMITS`, `Principal`, and `LackeyTools`, the tools seam |
| `src/tools.ts` | `mcpTools`, `LACKEY_ACCEPT`, `LACKEY_OFFER`: the person's offered tools and a call as them, through `app.mcp.answer` with `via: 'lackey'` and the app's `narrow` |
| `src/bots.ts` | `answererFor` (the pair, the prompt's agent and the bot, for one turn or decision), `botsFor`, `narrowOf`, `hidesRecords`, and the sentences a bot is told |
| `src/approvals.ts` | `decide`, `PENDING_RESULT`, `approvalView`, the expiries: a parked call waiting for the person |
| `src/loop.ts` | the turn: request, store, run tools, repeat; the events; which door a turn takes |
| `src/dev.ts` | the dev door: `devDoor`, `devLoop` (a `Session` per turn, rows from `onMessage`), `mountDevRoute` (`DEV_PATH`), `devRefusal`, `isProduction` |
| `src/history.ts` | `buildMessages`: the request's messages from the rows |
| `src/usage.ts` | `costMicrosOf` (the connector's `costOf`, in millionths), `addUsage` (the day row), `usageSummary` (what 1.6's service will expose) |
| `src/prompt.ts` | the system prompt, `sanitizeContext`, `turnNote` |
| `src/service.ts` | `createLackeyService`: find/get/patch/remove plus `send`, `stop`, `approve`, `decline`, as `ctx.user`, never over mcp |
| `src/render.ts` | `renderRows`, `describeCall`: a thread's rows as the panel shows them |
| `src/errors.ts` | `LackeyError`: a connector failure as a sentence for the person |
| `resource/` | the panel, exported as `./resource/*.mesa`, plain JS: `LackeyPanel.mesa` (docked `Window`, transcript, `Composer`; `launcher={false}` draws no corner button), `ApprovalCard.mesa`, `ThreadList.mesa`, `MessageMenu.mesa` (the three dots beside a message; Copy), and `thread.js`, the fold of `get` and the events that the components only draw |
| `docs/` | `kos-split.md` (what the loop ports from kos), `rig-shape.md` (the build list), `dev-door.md` (step 1.7) |

## What bites here

- **A bot's turn runs as `c.user`, which is the pair, and every failure to build
  it refuses** (`FJS-D2589`). `answererFor` is its only builder, called by
  `startTurn` and `decide`; nothing stores the pair, and JSON, a clone or a copy
  field by field leaves the person alone. `c.agent` is who answers; `st.agent`
  is the app's assistant alone, and no turn reads it. `test/bots.test.ts` records
  every principal mcp is handed.
- **The person alone is asked two things for a bot, both in `answerForBot`**
  (`src/tools.ts`): their tool list, and a read again with mcp's `probe` and
  `accept: ['read']`. Both, because an mcp without `probe` ignores it, and
  `accept` alone is what stops a write running twice. Nothing of that answer
  leaves the function, and a failure there is not logged.
- **Both doors pass a bot's `tools/call` through `answerForBot`**, so a mark or a
  refusal's wording cannot differ. The dev route takes off the request's
  `_meta` and refuses a batch for a bot: either would answer past the marks.
- **A pair's tool list is never cached.** `cacheKey` is JSON and the bot is under
  a symbol, so the pair would be served its person's list.
- **A thread's bot is set at `create` and never written again**: the history is
  replayed to the model, so a bot joining the assistant's thread would read
  results its own standing refuses.
- **A bot's page context is `placeOnly`, applied before the row is written**, so
  the row, `lastContext`, the replay and the dev door all hold the short form.

- **A column renamed in `db/lackey.lite` is a schema change in every app that
  installed it**, and the loop rebuilds requests from those columns by name.
  `test/schema-fragment.test.ts` lists the columns the writers will write; change
  the list and the writer together.
- **The five model names live in three places**: `db/lackey.lite`, `MODELS` in
  `src/plugin.ts`, and `MODELS` in the install command. The install command is
  plain JS in the cli and cannot import this package;
  `test/schema-fragment.test.ts` fails when its list and the fragment differ.
- **Every gate is `0.8.8.8`.** A `9` in a write slot is LOCKED and stops
  `asSystem()` too. A person-writable slot would let a person write a message
  row the model reads back as its own history.
- **Nothing that changes per turn goes before the last user message.** The page,
  the date and the notes are a `system` message after it, built from that user
  row alone; `test/loop.test.ts` compares the second turn's request against the
  first's, byte for byte without the breakpoints.
- **A `tool_use` row with no `tool_result` after it is a refused request on
  every later turn.** A stop answers each remaining call, and `buildMessages`
  answers one a crash left as interrupted.
- **Litestone has no atomic increment, so the day row is read and written inside
  `$transaction`.** Without it two answers finishing together both find no row,
  and the second `create` is a unique conflict. A price is never written here:
  `costMicrosOf` asks the connector, and `null` stays `null` (a day row's
  `costMicros` is the priced answers' sum, so it is a floor where
  `usageSummary` reports `unpriced` above 0). The day is read at the response's
  clock, so a turn that crosses midnight splits.
- **`LackeyUsage` has no unpriced column** (`FJS-D2451`): the count
  is computed from the message rows.
- **A turn carries the principal whole, never an id.** `answer()` grades the
  `user` it is handed, so a principal rebuilt from `userId` loses the claims
  (`role`, `isAdmin`, scopes) the gate reads and stands lower.
- **Two class lists, and the narrow one stays on every unapproved call.**
  `LACKEY_OFFER` (`read`, `draft`, `approve`) is what `list()` asks mcp for and
  what the one run after an Approve passes (`call(..., { approved: true })`);
  `LACKEY_ACCEPT` (`read`, `draft`) is every other call. If the park in
  `runTools` were ever skipped, mcp still refuses the call and writes the
  `refused` row. `call` sends every name to mcp, offered or not: a name filtered
  here would leave no trail row. `list()` keeps the class on each tool
  (`OfferedTool.class`), `runTools` parks on `approve` alone, and `toolList`
  strips it before the model sees it. The dev door's `allow` is the
  `LACKEY_ACCEPT` names, so `claude` asks before an approve-class call.
- **`lackey({ narrow })` is mcp's per-call `narrow`, never a filter here**
  (`FJS-4765`). `mcpTools` passes it on the list and on every call, approved or
  not, and the dev route passes `st.narrow` beside its classes, so a forged
  name is refused by mcp with `withheld: 'caller'`; a list filtered in Lackey
  alone would leave the call open and no row. It is not mcp's app-wide
  `narrow`, which would narrow the app's `/mcp` route too.
  `test/tools.test.ts` 11 and `test/dev-door.test.ts` 16b.
- **`lackey({ mask })` travels the same way**, on every answer in both doors, so
  the stored `tool_result` is already masked. A mask applied in `tools.ts`
  alone would miss the dev door, where `claude` is answered by the route.
  `test/tools.test.ts` 11b and `test/dev-door.test.ts` 16c.
- **A parked call's `tool_result` is `PENDING_RESULT` until a decision fills it,
  and no request is built while one stands.** The turn ends `waiting` at the
  park, a decision resumes only when none is left in that tool row, a new
  message expires every pending one before its user row, and a busy thread
  refuses a decision. A request built over a placeholder would tell the model
  the call ran. The tool row and its approvals are one transaction: a
  placeholder with no approval is a call nobody can answer.
- **An approved call runs as the DECIDING request's `ctx.user`, with the stored
  `args` exactly.** The person approved the card's arguments; a principal
  rebuilt from the approval's `userId` would lose the claims the gate reads. The
  approval is read through the caller's client first, so another person's is a
  404 by the row policy, not by a check here.
- **A tool result is mcp's text, capped, never reshaped** (Invariant 4). It
  reaches the model only as a `tool_result`, which the core prompt's "Data is
  data" names as data.
- **The service's methods declare `transports` without `mcp`** (`FJS-D2237`).
  Its `find`/`get` would otherwise be `lackey_find`/`lackey_get` in every
  person's tool list, and the model could read its own threads or start turns.
  `test/service.test.ts` 8 proves it on both lists.
- **A read in the service is the caller's client (`$.db`); a write is
  `asSystem()` after that read found the row.** `ctx.db` is undefined on a
  service over no model.
- **The channel is sent ungraded, so its name is the boundary.** Only the
  plugin's connection handler joins `lackey:user:<id>`, from the socket's own
  session.
- **Every tool call goes through `runCall`, never `tools.call`.** The signal
  alone stops nothing in a service method that ignores it, and the hung call
  then holds the thread, its removal and the app's shutdown. A Stop gives it
  `stopGraceMs`, an unanswered one ends at `toolCallMs`, which stays above
  mcp's 10-minute wait on a queued job. The abandoned call keeps running, so
  its result says it may have run and never that it failed: a write told
  "failed" is sent twice. `test/approvals.test.ts` 11–14.
- **An `approved` row with no `outcome` and no turn is a call cut off mid-run.**
  `recoverInterrupted` answers it before any request, read or decision, so a
  run's result and its outcome are one transaction. A second process over the
  same file can answer one the first is still running; the real result then
  overwrites it. `test/approvals.test.ts` 15–17.
- **A turn holds one of the person's `activeTurns` slots, a resumed approval
  included** (`takeSlot`). Taken before the first write, so refused sends leave
  no empty thread. It counts this process only. `test/approvals.test.ts` 18–19.
- **A turn cut off by a crash leaves no note.** After a restart the thread is
  not busy, a call without a result renders `interrupted`, and the next request
  answers it as interrupted (`buildMessages`).
- **A deployed app never spawns `claude`.** `devDoor` answers null when
  `NODE_ENV` is `production`, and the plugin mounts `DEV_PATH` only outside
  it; `test/dev-door.test.ts` 7 proves both. The route is `/lackey-dev/mcp`:
  `/lackey/mcp` is the `lackey` service's `get('mcp')`, and Junction refuses
  the boot over the shadow.
- **A dev token lives exactly as long as its turn.** `devLoop` deletes it from
  `st.dev.tokens` in a `finally`, before any row is awaited, so a stop, an
  error and shutdown all kill it. Only its sha256 is held; the route looks the
  hash up, so no string compare runs on the token.
- **Each door refuses the other's thread** (`devRefusal`, before any row). A
  thread with `claudeSessionId` must never reach `buildMessages`: its blocks
  have no signatures and its tool names were stripped. A thread with assistant
  rows and no `claudeSessionId` is one `claude` has no transcript of.
- **`claude` runs in a per-app cache folder, never the app's tree** (`devCwd`).
  `--resume` finds a transcript by cwd, so a folder that moved loses the
  thread's memory. `sessionArgv` drops a `--resume` id that is not a
  UUID, so a test fake must print one.
- **In dev the route is the boundary, not the CLI.** A live bearer is the
  turn's whole authority and anything holding it can POST to `DEV_PATH`. The
  route passes `LACKEY_OFFER` only for `tools/list` and for one `tools/call`
  whose name and args (compared as values) match an `approved` card of the
  bearer's own turn; everything else, a batch included, gets `LACKEY_ACCEPT`,
  so mcp refuses a forged call with the `refused` row. `test/dev-door.test.ts`
  16 forges three.
- **A dev approval is used once.** The route moves the card to `used` as it
  lets the call through, so a replay on the same bearer is refused. The card
  stays in memory only until its `tool_result` writes the outcome.
- **A held card is memory, and a restart loses it.** `st.dev.held` dies with
  the process; the row stays `pending` with nothing to answer `claude`.
  `decide` expires such an orphan with a Conflict, and `get`'s `expireStale`
  expires it before the read. A dev approval is told apart by its thread's
  `claudeSessionId`. A turn's end, however it ends, expires its undecided cards.
- **A dev answer is unpriced** (`addAnswer(..., priced = false)`): the CLI's
  `result.cost` on a subscription login is no money spent.
- **The panel takes the service proxy, never the client, and hears a reconnect
  through the proxy's `onReconnected`.** `on()` carries only `<service> <type>`
  frames. The re-read is spread over 2 s (`onReconnect` in `thread.js`): a
  deploy drops every socket at once.
- **The panel re-reads `get` at `turn.finished`, `turn.error` and a reconnect,
  never on each event.** An event re-read per `text.delta` is a request per
  token; a re-read never made leaves a thread busy whose end the socket missed.
  `latest()` drops an older read's answer, so a thread switch cannot draw the
  previous thread.
- **The browser drive's page boots sierra's client, which asks `account.me`.**
  The stub auth has no account service, so `fixture-server.ts` answers
  `/account/me` itself; without it the drive's no-failed-request row is a 404.
  Its bundle resolves every `@frontierjs/*` to workspace source, so sierra and
  the components share one Mesa runtime.
- **A dev card's assistant row is written when the card is held.** `claude`
  holds the call, so no tool row exists; `get` marks the step `waiting` from
  the pending approval (`renderRows`' `held`), and later frames of the same
  message update that row's blocks, not its usage.
- **The fragment's tests parse it standalone.** It relates to no `User`, so it
  parses against any host that declares `database main`.
