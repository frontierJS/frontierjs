# The dev door — `claude -p` as the turn loop when no key is set

Step 0.4 of `IDEAS/in-app-agent.md` (`FJS-D2435`). Probed on 2026-11-29 against
Claude Code 2.1.332: a real `Session` (haiku) behind a wrapper that added the
flags below, pointed at a fake app MCP with one read tool and one write tool.
Step 1.7 builds from this file.

## What the probe showed

- **An approve-class call arrives as a permission card.** The read tool, named in
  `--allowedTools`, ran without asking. The write tool, left out, came back as a
  `permission` event: `tool` is `mcp__app__invoices_send`, `text` is its input,
  and `toolUse` is the block id. That is enough to park an Approval row.
- **Approve and Decline both resume the turn.** An allow ran the call. A deny
  sent `denial()`'s note, the stream reported `refused`, the model said it had
  not sent, and the MCP server never saw the call. `result.denied` counts it.
- **Every MCP request carries the person's bearer token**, from a 0600 config
  file, as `claudeDoor`'s `agent` already writes it.
- **The card offers Always allow** (`card.always: true`), because the CLI sends
  a rule suggestion. An approve-class card never offers it: Lackey refuses
  `always` for an approve-class call, and an Always rule would skip every later
  Approval in that process.

## What `@frontierjs/claude` lacks

1. **`Session` cannot be pointed at an app.** `sessionArgv` has no MCP config and
   loads `user,project,local` settings, so a dev agent would get the account's
   MCP servers, hooks and allow rules. Step 1.7 adds an `agent` option, which
   `claudeDoor` already has, to `Session`: `--mcp-config <0600 file>`,
   `--strict-mcp-config`, `--tools ""`, `--allowedTools` with the read and draft
   methods, `--setting-sources ""` and `--permission-mode default`. The account's
   own mode would otherwise apply, and under `auto` an approve-class call would
   run without asking.
2. **`Session` passes on only summaries.** A `tool` event is one line
   (`name {json}`), and the result's content never reaches the host. The full
   `tool_use` and `tool_result` blocks are in the raw `assistant` and `user`
   frames, which `readAskEvent` folds away. `FJS-D2441` (Q11): `Session` gains an
   Observer of that raw content, and Lackey writes the same `LackeyMessage` rows
   as the deployed loop, stripping the prefix itself. Rows in dev are the panel's
   record and never rebuild a request. Open for 1.7: whether a subagent's frames
   (`parent_tool_use_id`) reach the Observer. Lackey offers no Agent tool, so it
   may never come up.

## Where dev differs from deployed

| | Deployed (key) | Dev door |
| --- | --- | --- |
| The model's memory | request rebuilt from `LackeyMessage` rows | Claude Code's transcript, through `--resume <session id>` kept on the thread |
| Tool names | mcp projection names (`invoices_send`) | `mcp__<server>__invoices_send`, prefix stripped at the seam |
| A tool call as the person | `app.mcp.answer(req, user, { via: 'lackey', accept })` in process | HTTP to Lackey's own `<apiPrefix>/lackey-dev/mcp`, with a token minted per turn; the route makes the same `answer` call as the turn's principal, so `via: 'lackey'` IS set. Not mounted in production |
| Message rows | the loop writes them | the same rows, from `Session`'s raw-content Observer (`FJS-D2441`) |
| Limits | `turnIterations` requests per turn | none passed to `claude`; its own `error_max_turns` ends the turn as `max_steps` |
| Refusal, cut off | `refused`, `cut_off` statuses and notes | no equivalent; a turn is `done`, `max_steps`, `stopped` or `failed` |
| A parked Approval | a placeholder `tool_result` and a row that waits up to 24 h; the turn ends `waiting` (2.2) | a held `can_use_tool` behind the same row (`messageId` null, no placeholder); the turn stays busy and the process alive (2.4). A stop, an error, the process dying or shutdown expires it; a restart loses the card, and `decide` and `get` expire the orphan |
| Approve | `runApproved` calls mcp with `LACKEY_OFFER`, as the deciding request's principal, then the loop resumes | the card is answered allow (never Always) and `claude` makes the call as the turn's principal; the route passes `LACKEY_OFFER` only to the one `tools/call` matching the approved card by name and args, once |
| Decline | `DECLINED_RESULT` fills the placeholder, then the loop resumes | the card is answered deny with `DECLINED_RESULT` (`Session`'s `deny` words) |
| The card's args | the `tool_use` input | the card's input (`Session`'s `card` hook), which an allow sends back unchanged |
| The panel's step for a waiting call | `waiting`, from the placeholder | none yet: the assistant row lands with the frame after the decision |
| Cost | `costMicros` per message (1.5) | `costMicros` null; tokens still reach the day row, and `usageSummary` counts the answers `unpriced`. The CLI's `result.cost` is not stored |
| Never-class | not in the projection; a forged call refused (2.3) | the same: the route passes `accept`, so a forged call is refused with the `refused` trail row |
