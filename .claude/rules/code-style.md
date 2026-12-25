---
paths:
  - "**/*.{js,mjs,cjs,ts,mts,mesa}"
---

# Code style

Loaded when a source file is read. Match the file you are in first; this is what the repo does when there is no local precedent. The one-line version is in the root `CLAUDE.md` § House style, because a rule scoped by path does not load while a NEW file is being written.

- **Comments explain the failure, not the mechanism.** `// increment the counter` is noise; `// vite hops ports silently, so the drive would talk to the other app` is the house voice.
- **A comment must be load-bearing. Delete it otherwise.** Test: if it vanished, could someone editing this file make a mistake it would have prevented?
  - **No edit history in code** ("used to be", "this replaced X", "merged 2026-08-08"). That is `DECISIONS.md` and git. Narrow exception: a past bug stated because the shape still invites it (`--ring` in `tokens.css`), where the history IS the warning.
  - **No dates in code comments.** If the comment needs one, it belongs in a decision record the code points at.
  - **No persuasion** — "the whole point", "deliberately", "which is exactly why", italics for emphasis. State the constraint flatly; if it needs selling, it needs a ruling.
  - **Never narrate your own edit.** The reader does not know a change happened.
  - **Leave the comments around a change shorter than you found them.** A change is the one moment somebody is already at those lines to ask the test above of each neighbor; a change that only adds leaves the old narration standing beside new facts, and the next reader cannot tell which comment is still true.
- **Never put a backtick in a comment inside a template literal.** A SQL schema, an nginx config and a shell script are all written as one here, and a comment quoting `an identifier` closes the literal — the file then fails to PARSE, so the failure is nothing to do with what the comment says and points at a line further down. Twice in one day: `packages/caravan/src/db.ts` (every `bun run api` and therefore every drive) and the nginx deploy template (the cli suite). Use plain words or `--` quoting; the cli's *every shipped command compiles to parseable JS* test is the only thing that catches it, and it only covers `commands/`.
- **Every non-trivial file opens with a header block** — what it is, and what it is for. Test harnesses document their own traps at the top (`example/web/test/verify.mjs`).
- **Section dividers inside a file**: `// ─── name ──────` (box-drawing, padded to a consistent width). Not `// ---`, not banner boxes.
- **Aligned columns** where a run of lines is parallel — imports, object literals, `const` blocks. See `example/api/src/app.ts`.
- **No semicolons**, single quotes, 2-space indent, in TS and JS alike (`packages/css`'s own build/test scripts are the one holdout). TypeScript in junction, auth, caravan, conduit and every `conduit-*` connector (`FJS-D890`), notifications, mcp, claude, lackey (`FJS-D2440`), site-kit's `server/` (`FJS-D2602`) and testing; plain ESM JavaScript in every other package. Do not introduce TS into a JS package.
- **Check toolbelt before writing a string, encoding or formatting helper** (`packages/toolbelt/src/` is one folder per kit; `packages/toolbelt/docs/layout.md` says what each holds). A helper that moves there takes every copy with it in the same change. A copy that stays has a comment saying why.
- **Fake clients hide real bugs.** Cross-package behavior is tested against the real dependency — `{ post: {…} }` passed every test and failed every real Litestone client.
- **A new `on*` states its tier** (`FJS-D06` §1) — **Hook** may mutate the arguments or halt the operation, **Guard** answers allow/deny, **Observer** receives and cannot act. The word goes on the option that holds it: conduit's callbacks are `observers:` because a throw in one is swallowed, and `management.hooks` beside it keeps *hook* because that pipeline can refuse the call.

## Functions, branching, loops, errors

These hold for code you write or are already changing. Untouched code stays as it is: a restyle is never its own change, and never rides along in someone else's diff.

**Functions**

- **One job, named with a verb.** `function name()` at the top level, an arrow for a callback.
- **Up to three positional parameters, then an options object.** A bare `true` at a call site says nothing, so a boolean always goes in the options.
- **Decide in a pure function, act in its caller.** The one that works out the answer does no write, send or clock read, so a test reaches it without a fake.
- **A factory only wires.** An inner function that does not need the shared scope moves out to module level and takes what it uses as arguments. `makeTable` in `packages/litestone/src/core/client.js` is over 5,000 lines because each addition was one more closure; add beside such a function, not inside it.

**Branching**

- **Refusals and edge cases return first**, and the main path stays at the outer indent. After a `return`, `throw` or `continue` there is no `else`.
- **One ternary per expression.** A second level becomes `if`s, a table or a named function.
- **Branches that only map a value to a value are a table.** A closed set throws on a member it does not know, so a new enum value fails loudly instead of taking the default.

```js
// before
const tone = s === 'paid' ? 'success' : s === 'late' ? 'danger' : 'info'

// after
const TONE = { paid: 'success', late: 'danger', draft: 'info' }

function toneOf(status) {
  if (!Object.hasOwn(TONE, status)) throw new Error(`no tone for status "${status}"`)
  return TONE[status]
}
```

**Loops**

- **`for…of` to do work, `map`/`filter` to transform.** Skip an item with an early `continue`. `for…of` replaces `.forEach`, which cannot `break` and drops the promise of an async callback. `join` in `packages/litestone/src/core/query.js` is the shape.
- **An indexed `for` is for a position the body uses, or a hot path a bench has measured.** `reduce` is for a simple total.
- **`await` in a loop means the order matters.** Independent calls go through `Promise.all`, in batches when the list can grow.

**Errors**

- **Catch what you can name, and let the rest reach its owner.** A swallow says in a comment why it is best-effort. On junction, litestone and auth's request and Data path this is counted (`FJS-D2131`, the `catch-names-its-error` rule).
