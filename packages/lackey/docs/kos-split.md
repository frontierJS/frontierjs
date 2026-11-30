# kos split — which parts of Koba's loop Lackey takes

Step 0.2 of `IDEAS/in-app-agent.md`. It sorts every function in kos's
`api/src/domain/companion/{llm,prompt,engine}.ts` (kos `f7a6a5c`, read
2026-11-29). The **generic** rows are Phase 1–3's build list.

- **owned**: the framework already has it. Lackey calls the owner and does not port the kos code.
- **generic**: Lackey ports it, with kos's names and env reads swapped for the app's.
- **tasks**: background tasks only, deferred to Phase 5 (`FJS-D2434`).
- **kos**: kapp data or kapp policy. It stays in kos as the app's configuration.

In round numbers: about 200 of `llm.ts`'s 234 lines are owned, about 230 lines
across `engine.ts` and `prompt.ts` are tasks, about 90 are kos, and about 700 are
generic.

## llm.ts — the Messages API call

| kos function | Sort | Owner or Lackey step | Note |
| --- | --- | --- | --- |
| `Block`, `Usage`, `StreamResult` | owned | `conduit-anthropic` `types.ts`, `assemble()`'s return | `assemble()` already returns `invalidInput` |
| `once()`: fetch, headers, status triage | owned | `streamMessage(bindStream(conduit), req)` + `translate()` | 401 is `signed_out`, 403 is `forbidden`, 400 is `refused` |
| `readStream()`: the SSE fold | owned | `assemble(events)` | Lackey reads the generator and emits each `text_delta` itself, in place of `onText` |
| `messagesUrl()` / `ANTHROPIC_BASE_URL` | owned | the conduit target's address; `startAnthropicSink()` for tests | |
| `llmTuning.timeoutMs` | owned | the descriptor's `resilience.timeout_ms` | |
| `streamMessage()`'s resend loop, `Retryable`, `sleep`, `retryDelayMs`/`maxRetryDelayMs` | generic, into the connector | 1.2 | `FJS-D2326` allows a resend on 429/529 only. kos also resends on a 5xx and on a dropped stream, and loses that when it moves |
| `CompanionError` + `CompanionErrorKind` | generic | 1.3 | Maps `AnthropicFailure.kind` to a sentence for the person, plus `aborted` and `cap` |
| `NOT_CONFIGURED` | generic | 1.3, 1.7 | Uses the app's name for its agent (`FJS-D2436`). With the dev door, a missing key in dev means `claude -p` runs |

## prompt.ts — what the model is told

| kos function | Sort | Owner or Lackey step | Note |
| --- | --- | --- | --- |
| The cache-layout header (tools → system → messages, four breakpoints) | generic | 1.3 | The rule the request builder keeps: nothing that changes per turn goes before the last user message |
| `CORE_PROMPT` § Hard limits, § Data is data, § How to work | generic | 1.3, 2.1 | Lackey writes the hard limits from the tool classes, so the prompt and the gate say the same thing |
| `CORE_PROMPT`'s first paragraph, link table, scan-credit sentence | kos | app config | Lackey needs slots for the agent's name, what the app is, and record links |
| `MAIN_ROLE` first paragraph (a sidebar that follows the person) | generic | 1.3 | |
| `MAIN_ROLE` second paragraph (`start_task` and the others) | tasks | Phase 5 | |
| `TASK_ROLE`, `ORCHESTRATION_TOOLS`, `ORCHESTRATION_NAMES` | tasks | Phase 5 | |
| `PageContext`, `sanitizeContext()`, `clean()` | generic | 1.3, 3 | |
| `ENTITY_PATHS`, `entityPath()` | kos data, generic mechanism | 1.3 | The app supplies the noun-to-route map. Sierra's resources may already know it (check in Phase 3) |
| `turnNote()` | generic | 1.3 | "kapp" becomes the app's name, and `AGENCY_TZ` becomes the app's time zone |

## engine.ts — the loop

| kos function | Sort | Owner or Lackey step | Note |
| --- | --- | --- | --- |
| `limits`: `turnIterations`, `toolResultChars`, `messageChars`, `approvalTtlMs`, `maxTokens` | generic | 1.3, 2.2 | |
| `limits`: `taskSteps`, `taskWallMs`, `taskTokens`, `tasksPerUser`, `tasksPerServer` | tasks | Phase 5 | |
| `ALL_CLASSES` (read/draft/assign/spend) | generic, reshaped | 2.1 | `FJS-D2433`'s classes are read/draft/approve/never. kos's `assign` (a `patch` that runs without asking) becomes approve |
| `PENDING`, `VIA` | generic | 1.4, 2.2 | See the audit fork below for `VIA` |
| `companionModel()`, `channelFor()` | generic | 1.3, 1.6 | The model is a plugin option, not `COMPANION_MODEL` |
| `State` (`turns`, `inflight`, `toolCache`), `stateOf`, `detach`, `companionIdle`, `isBusy` | generic | 1.3 | |
| `State` (`tasks`, `queue`) | tasks | Phase 5 | |
| `onCompanionEvent`, `emit` | generic | 1.6 | |
| `asPerson` | generic, minus `isTeam` | 1.4 | kos refuses anyone who is not on the team. In Lackey that check is the lackey service's `gate:` |
| `withDb` | generic | 1.3 | |
| `counted` | tasks | Phase 5 | Only the task token guard reads it |
| `usageSummary`, `addUsage` | generic | 1.5 | `todayIso()` / `AGENCY_TZ` becomes the app's time zone. Price with `pricedUsage` / `costOf`, which return `null` for an unpriced model, never 0 |
| `toolsFor` | generic, new source | 1.4 | Lackey reads the tools from a `tools/list` through `app.mcp.answer` as the person, in place of `aiToolsFor`. kos caches per `getLevel()`, and Lackey needs its own cache key for "the tools this person sees" |
| `systemFor`, `requestBody` | generic | 1.3 | Drop the task role. `fallbacks: 'default'` goes with its beta in `betas`, or the API answers 400 (the sink does the same; `checkRequest()` does not check it) |
| `Row`, `toolUsesOf`, `buildMessages`, `rowsOf` | generic | 1.3 | Drop the `opts.task` branch and the `taskId` filter |
| `textOf` | owned | `assemble().text` | |
| `Step`, `renderRows`, `contentText` | generic | 1.6, 3 | |
| `VERBS`, `describeCall` | generic, minus four cases | 1.6 | The `start_task`…`cancel_task` cases are tasks |
| `serializeResult` | generic, smaller | 1.4 | mcp's answer is already the wire shape, list envelope included. Lackey caps its length and does not reshape it (Invariant 4) |
| `errorText` | mostly owned | 1.4 | mcp's `isError` result carries the error body as `structuredContent`. Lackey only adds the field list to the text |
| `nameOf`, `describeSpend` | kos | 2.1 | Per-tool Approve card text. Lackey needs a place for it beside the class declaration, with kos's last line as the default |
| `LoopCtx`, `LoopEnd`, `loop`, `runToolsChecked`, `note` | generic | 1.3 | Drop `onStep` (tasks only) |
| `runTools` | generic | 1.4, 2.2 | `callAiTool` becomes a `tools/call` through `app.mcp.answer`. The spend branch becomes the approve class. kos's probe call for `AiApprovalRequired` goes, because the declared class decides |
| `orchestrate` | tasks | Phase 5 | |
| `startTurn`, `mainTurn` | generic | 1.3 | |
| `enqueue`, `pump`, `runTask`, `finishTask`, `cancelTask`, `markInterruptedTasks`, `taskView` | tasks | Phase 5 | |
| `approvalView`, `expireMainApprovals`, `fillResult`, `stillPending` | generic | 2.2 | |
| `assertConfigured` | generic | 1.7 | With no key it chooses the dev door, not a 503 |
| `send`, `stop` | generic | 1.6 | |
| `decide` | generic, minus two branches | 2.2 | The `reporting_runScan` → `confirm: true` line is kos. The task-resume branch is tasks |
| `removeThread` | generic, minus task cancel | 1.6 | |

## Forks this sort turned up

- **Audit tag**, ruled `FJS-D2439`. The caller names itself with
  `app.mcp.answer(request, user, { via: 'lackey' })`. This is an in-process
  argument and never read off the wire, and the transport stays `'mcp'`. Step 1.4.
- **Tables before Phase 5**, ruled `FJS-D2438`. All five ship in 1.1. `LackeyTask`
  and the `taskId` columns stay empty until Phase 5 writes them.
- **Approve card text.** Covered in the `describeSpend` row. Step 2.1.
