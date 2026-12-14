---
id: mesa-complexity-census
status: reading
dated: 2026-12-03
---

# Assessment — the most complex `.mesa` files in the tree

**Status: READING.** Dated 2026-12-03. Nothing here is a plan. A census of the
`.mesa` files in this repo (999 on 2026-12-03, `node_modules`, build output and
caches excluded; the ranking was taken from 992 of them a few hours earlier), asking which ones press hardest on the compiler and the reactivity
model, so a change to either has real files to be tried against. The counts are
a snapshot (`PHILOSOPHY.md` § VII): re-run the measurement before citing one.
The line counts below were re-read the day this was written; the rest were
taken from a regex pass, not the compiler, so a count is a ranking aid and not
a fact about the parse.

**How it was measured.** Per file: total lines; script lines with comments and
blanks removed; template blocks (`{#if}`, `{#each}`, `{#snippet}`, `{@render}`,
`{@attach}`, `{@html}`, `{#key}`, `{#await}`); deepest block nesting; `$:`
statements; `await`s and imports in the script; and how many distinct kinds of
construct the file uses. No one number is the answer. A long file and a hard file
are different things, and the three lists below are the three ways a file is
hard.

**Where the files are.** `packages/ui` 209 · `basecamp` 138 · `workbench` 113 ·
`mesa` 105 · `haven` 102 · `website/site` 90 · `example/web` 77 · `sierra` 65.
No other directory has more than 23.

## 1 — Largest app screens

Hard by size and by how much of the app one file holds. These are
imperative-heavy: most of their weight is `async` calls, polling and handlers,
not derived values.

| File | Lines | Script | Blocks | What makes it hard |
| ---- | ----: | -----: | -----: | ------------------ |
| `packages/workbench/web/src/routes/workbench/index.mesa` | 2,879 | 1,047 | 204 | A Claude chat per pinned checkout, polled. 70 `await`s, 311 functions, block nesting 12 (the deepest in the tree), no `$:` at all. |
| `packages/basecamp/web/src/routes/apps/[id]/index.mesa` | 1,774 | 632 | 143 | The App page: seven tabs, one request feeding all of them, 39 imports, 40 `await`s, 18 `$:` that read each other (a `$:` guard at line 440 stops a log follow when the tab changes). |
| `packages/workbench/web/src/components/claude/ClaudeCode.mesa` | 883 | 379 | 132 | Searchable tables, a drawer, a digest poll, writes that reread. 11 snippets, 32 imports. |
| `packages/workbench/web/src/routes/computer/index.mesa` | 1,201 | 285 | 116 | Mostly template: 623 markup lines. |
| `packages/basecamp/web/src/routes/servers/[id]/index.mesa` | 1,103 | 340 | 94 | Smaller sibling of the App page; 21 `$:`. |

## 2 — Hardest reusable components

Hard by what they must get right for every caller. Their length is mostly
comments (`Form.mesa` is 1,198 lines and 421 of script code).

| File | Lines | What makes it hard |
| ---- | ----: | ------------------ |
| `packages/ui/components/forms/Form.mesa` | 1,198 | A form state machine derived from the schema: validation timing, autosave, server error shapes, and `$context.form` rebuilt from `errors`. 4 `onMount`s. |
| `packages/ui/components/forms/DatePicker.mesa` | 1,479 | 445 script lines, calendar logic in `<script module>`, five snippets, `bind:start`/`bind:end`/`bind:value` all at once. |
| `packages/ui/components/display/Json.mesa` | 1,319 | A JSON viewer and editor: folding, search, diffs, five `{@attach}`s. One `tokens` snippet is rendered from 8 call sites. |
| `packages/ui/components/forms/MultiSelect.mesa` | 765 | Among the widest mixes of constructs in the tree: async search, keyboard navigation, `$context`, `<mesa:window>`, `{@attach}`. `Combobox.mesa` (605) scores the same way. |
| `packages/ui/components/layout/Shell.mesa` | 464 | The app frame. Eight levels of block nesting in a file this short; props arrive as scalars on purpose because a mutated session object reaches the component once and never again. |

## 3 — Densest reactivity

Hard per line. These are short files that are nearly all derived state, and
they are the best fit for testing reactivity changes.

| File | Lines | What makes it hard |
| ---- | ----: | ------------------ |
| `packages/haven/web/src/components/Desk.mesa` | 480 | 459 lines of script against 16 of markup. 24 `$:`: lines 94–107 chain `reply → seen → answer → links → drawn → body → spots → hot`, and lines 433–452 derive the pane's title, footer and a frame key from them. 11 `{@attach}`, 8 `onDestroy`. |
| `packages/haven/web/src/components/Scene.mesa` | 584 | 12 `$:`, 10 `{@attach}`, 9 `$context` uses. Draws one room for several members and runs unchanged in the browser and the terminal (`FJS-D985`). Its `$:` statements are guarded side effects (`if (here) stage.see(x, y)`), not just derivations. |
| `packages/haven/web/src/components/Brigade.mesa` | 493 | 338 script lines against 7 of markup; 9 `onDestroy`. |

## What the census says about coverage

- **`{#await}` is nearly unused.** It appears twice in the whole tree
  (`packages/sierra/test/fixtures/hydrate-site/src/components/Quote.mesa` and
  `packages/ui/components/display/Cell.mesa`). The complex files above all load
  data with an awaited `const` or a plain `await` in a function. So no complex
  real file exercises the template-block form, and for the awaited-`const` form
  the work in `IDEAS/mesa-ordered-awaits.md` has the App page and `Form.mesa` as
  its only large real callers.
- **The two kinds of hard do not overlap.** The biggest files are imperative
  and the densest are reactive; nothing is both. A reactivity change proven on
  `Desk.mesa` says little about the Workbench screen, and the other way round.
- **Nothing here is a fixture.** The 105 `.mesa` files under `packages/mesa`
  are small, so the complex cases live in apps and in `packages/ui`.

## Open questions

- **Q1 — Is a compile-and-parse test over these files worth it?** Invariant 15
  says a clean compile is not proof of valid JS.
  `packages/mesa/scripts/corpus.mjs` already compiles every `.mesa` file in the
  workspace, twice each, and parses every output with acorn, so the cheapest
  candidate (a loop over § 3) would repeat a part of it.
  `packages/ui/test/compile-all.mjs` is gated by `ui`'s own test script, which
  covers § 2's files; nothing gates § 1 and § 3. On 2026-12-13 `bun
  packages/mesa/scripts/corpus.mjs` printed `1009 files · 2018 compiles · 2
  refused · 0 invalid JS` in about 35 seconds.
  - **A** — Gate the existing corpus run: a test in `packages/mesa` that fails
    on any invalid JS and on a refusal outside a named allowance. It covers
    every file here with no new loop.
  - **B** — Add a new loop over the three § 3 files. It is fast, but it covers 3
    of 1,009 files and restates logic `corpus.mjs` holds.
  - **C** — Leave it manual. Nothing is added, but a file with invalid output is
    found only when somebody remembers to run `bun run corpus`.
  - **Recommend A** — the check exists and is green, so gating it adds no new
    test logic and extends `ui`'s precedent to the whole tree. Its 35 seconds is
    the cost to price against, and it can run in CI rather than in the package's
    quick test. The two refusals need a named allowance first. Confidence 2.
- **Q2 — Should the Workbench screen and the App page be split?** They are the
  two files over 1,700 lines (2,879 and 1,811 on 2026-12-13). The census gives
  no argument for or against. Basecamp already extracts App-page parts into
  components (`AppBackups`, `AppEditors`, `AppEnvironments`, `LogView`,
  `VariablesEditor`), and `IDEAS/claude-chat.md` step 3.2 lifts the chat out of
  the Workbench route.
  - **A** — Split both now, as a dedicated change each, into per-tab and
    per-panel components.
  - **B** — Split along the seams already planned or established, and no
    dedicated refactor: the Workbench chat comes out in `claude-chat` step 3.2,
    and App-page tabs are extracted one at a time when each is next changed, as
    `AppBackups` and `LogView` were.
  - **C** — Leave both whole.
  - **Recommend B** — both seams have a precedent in this tree, and neither
    file is blocking anything. A pays the risk now: the App page has one request
    feeding every tab and 18 `$:` statements that read each other (a guard at
    line 440 stops a log follow on a tab change), so a split moves reactive
    state across component boundaries, and the census's own note is that props
    arrive as scalars. A stays the reopen path if a tab's next change proves
    hard to make in place. Confidence 2.
