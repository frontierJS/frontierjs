---
id: editor-kit
status: proposed
dated: 2026-11-28
revised: 2026-11-29
---

# Idea — `editor-kit`: the parts of a text editor, which Lathe, ELA and MT each put together their own way

**Status: PROPOSED. Nothing is built.** Do not cite this file as describing
behavior — see `VERIFYING.md`.

Lathe (`fjs-prototypes/lathe`, stressor #47) has a text editor written in Mesa:
a piece table, a line tokenizer, virtual rows and a hidden textarea. This idea
moves that engine into a framework kit, `@frontierjs/editor-kit`, and adds a
second view: a live preview for markdown in the style of Obsidian.

**Lathe is the example app, not the kit.** It uses the kit as a code editor.
ELA and MT use the same parts as an email editor, site-kit as a page body
field, and the Mesa REPL as a plain source pane. A tree-model editor in the
style of ProseMirror is a different engine, and none of these consumers needs
one.

## Owner rulings, 2026-11-29 (in chat)

- **A kit, not a system.** It is a set of parts that each app puts together
  differently, the way `map-kit`, `email-kit` and `print-kit` are. It gets no
  codename and owns no runtime.
- **Named `editor-kit`.** Kits are named for what they hold. Not taken:
  `text-kit` (too generic), `galley` (a codename, and this is not a system),
  `composer-kit` ("Composer" already names the message box in ELA's
  `components/messages/Composer.mesa` and workbench's `chat/Composer.mesa`,
  and nobody composes code), and `composition-kit` ("composition" is the IME
  event the kit's own core handles, `compositionstart`/`compositionend`, and
  the framework's word for component composition).
- **The core is `/doc`.** It holds the text, the history and positions that
  survive edits. Lathe already calls it that (`createDoc`). The piece table is
  `doc`'s storage and is not exported on its own.
- **Q1: a `@syntax(md)` field opts in.** `MarkdownInput` stays the default
  control. An app that wants the preview view registers editor-kit's control
  through `registerControl`, which keeps `FJS-D1656` as written. Making it the
  default can be ruled again once Phase 6 has two consumers.
- **Q2: one `Editor`, with the prose component named now.** The kit ships one
  `Editor.mesa` with `view="source" | "preview"`, and each prose app builds its
  own editor on it. Once ELA's and site-kit's editors both exist, what they
  share is lifted into the kit as **`ProseEditor`**. That name is reserved now.
  It is not `Composer`, `RichEditor` (which suggests true WYSIWYG) or
  `DocEditor` (which blurs with `/doc`).
- **Q3: the REPL gets Mesa-aware completion before the swap.** Completion
  sources for Mesa tags, directives and kit components, from the compiler's
  analysis, land before Phase 2 removes CodeMirror. Word completion alone is
  not accepted. Lathe's `.mesa` buffers get the same sources.
- **Q4: two markdown parsers, graded against each other.** The preview's
  tokenizer (`toolbelt/grammars` `markdown`) and the renderer
  (`toolbelt/markdown`) stay separate codebases. A shared corpus in CI fails
  the build when they disagree. One derived grammar is reconsidered only if
  the corpus keeps finding drift.
- **Q5: a screen-reader gate, and a textarea on touch.** Phase 6 does not ship
  until it passes a screen-reader pass (VoiceOver and NVDA). On touch devices,
  prose editors fall back to a plain textarea (raw markdown, merge fields as
  `{{tokens}}`) until a test on a real phone (iOS Safari and Android Chrome)
  passes. After that, the kit is turned on for touch.

## Where it came from

Four editors in the tree each solve the same problem differently:

| Where | What it uses now | What is wrong with it |
| --- | --- | --- |
| The Mesa REPL, `packages/mesa/example/index.html:1381-1521` | CodeMirror 6, about 15 vendored bundles plus `@replit/codemirror-vim` | Third-party, and a second vim beside toolbelt's. `.mesa` is highlighted by CodeMirror's `html()` parser, so Mesa's own syntax goes unhighlighted. `packages/mesa/CLAUDE.md` warns about an `@codemirror/state` `instanceof` trap. |
| ELA's reference app, `web/src/components/Crepe.svelte` (750 lines) | Milkdown Crepe for template bodies, the composer, the sites CMS and call-flow, with a custom `raw_html` atom node | D268 / ELA-078: Crepe rewrites the stored markdown on mount, so the page shows "1 unsaved change" with no edit. The port dropped the editor (P-MSG-57, P-MSG-58; ruling 347), so template bodies are an HTML code box and the composer is a `Textarea`. |
| kcms, `cms/src/pages/index.svelte` | Crepe, plus merge-field `{{x}}` and block-component nodes through `$remark`/`$node`/`$prose` | The same normalization risk, and Svelte |
| site-kit's editor, `packages/site-kit/src/editor/Field.mesa:240` | a textarea for a page body | plain text, no preview while typing |

`FJS-D1656` (2026-10-30) gave the kit `MarkdownInput` and ruled that "only a
WYSIWYG editor stays somebody else's", arriving through `registerControl`
(`FJS-D17`). Q1 asks how `editor-kit` fits that ruling.

## The thesis: there are two kinds of editor, and every consumer here is the first kind

| | CodeMirror-shaped | ProseMirror-shaped |
| --- | --- | --- |
| The document | a flat string of lines | a tree of typed nodes plus marks, constrained by a schema |
| Formatting | characters in the text (`**bold**`) | structure, with no marker characters |
| Markdown | is the document | a parser on the way in and a serializer on the way out, outside the editor |
| Large files | draws only the visible window | draws the whole document |
| Built on it | Obsidian, Replit, Chrome DevTools | Milkdown and Crepe, Tiptap, Atlassian |

**Lathe is CodeMirror-shaped.** A ProseMirror-shaped editor would share little
of its core:

| Part | Shared with a tree editor? |
| --- | --- |
| Document model: a piece table of lines versus a node tree | no |
| Drawing: fixed-height virtual rows with `ch` column math | no |
| Input: a hidden textarea versus `contenteditable` | mostly no |
| Undo over text ranges | the idea carries over, the code does not |
| Position mapping (`shiftOffset`, marks) | the idea carries over. ProseMirror's positions are flat integers too. |
| The keys engine, grapheme segmentation, clipboard, find | yes |
| A decoration layer | partly |

**None of the consumers needs a tree.** ELA, MT, kcms and site-kit all store
markdown, so everything they edit already has a text form. What they would
want a schema for can be built over text:

- **A merge field or a `raw_html` block** is a widget over `{{name}}` or the
  HTML, marked as an atomic range (CodeMirror 6's `atomicRanges`), so the
  cursor steps over it and backspace deletes it whole.
- **A table** is a widget with an editor per cell that writes back into the
  pipe table. Obsidian does exactly this.
- **A kcms block component** is a widget over the component's markdown form.
- **"Only these things are allowed here"** becomes commands and a paste handler
  that refuse anything else. That is weaker than a schema, and enough for
  these apps.

Keeping the text as the record also rules out D268 by construction. Nothing is
reserialized, so loading a file cannot change it.

A tree engine pays off only for documents with no text form, or with rules
text cannot hold: strict nesting, column layouts, collaborative rich text with
semantic merge. When a real app needs one, that is a separate idea.

## Prior art

| Source | What it does | What we take |
| --- | --- | --- |
| Obsidian ([decorations](https://docs.obsidian.md/Plugins/Editor/Decorations), [modes](https://obsidian.md/help/edit-and-read)) | Live Preview is CodeMirror 6 with decorations, and the text never changes. Markers hide per element and come back when the cursor enters that element. Highlighting comes from a CodeMirror 5-style line tokenizer that carries state (the `HyperMD-*` line classes). Reading view is a separate remark-parse 8 renderer, which a metadata worker also runs. | The whole design. Lathe already makes the same base choices: a line tokenizer, text as the record, a folder on disk. |
| Obsidian's two parsers ([forum](https://forum.obsidian.md/t/reading-view-re-parses-text-after-a-list-marker-as-block-markdown-live-preview-does-not/117996), [obsidian-markdown-parser](https://github.com/mnaoumov/obsidian-markdown-parser)) | Live Preview and Reading view disagree on task-list bodies, setext headings and link definitions | A warning, not a pattern. See Q4. |
| CodeMirror 6 ([guide](https://codemirror.net/docs/guide/)) | Mark, replace, widget and line decorations, plus `atomicRanges`. It measures from the DOM, so text can be proportional and rows can differ in height. | The decoration vocabulary and the atomic-range rule |
| ProseMirror | Schema, steps, position mapping, and markdown conversion outside the editor | The reason it is not the base here: whatever the serializer does not hold exactly comes back normalized (D268) |
| Zed's DeltaDB and Delta ([announcement](https://shapeof.com/archives/2025/8/deltadb_from_zed.html)) | Every edit is an operation tied to the agent conversation that produced it, and comments anchor to edits, not lines | Phase 3's pending layer, and the "who wrote this" idea under § Later |

## What exists

**Already in toolbelt, and staying there.** `toolbelt/grammars`
(`tokenizeLine`, `lineHTML`, and the `markdown`, `mesa`, `js`, `html`, `css`
and `lite` grammars) and `toolbelt/glow`, which already sits on `grammars` and
is used by ui's `Code.mesa`, Mesa's markdown compiler and `toolbelt/markdown`.
So are `toolbelt/keys`, `toolbelt/textbox` (the vim text model) and
`mesa/keys`. These are pure functions with importers in several packages,
which is what toolbelt is for. `editor-kit` depends on them and moves none of
them.

**In Lathe, moving to the kit:**

- `lathe/shared/`: `buffer` (the piece table), `snippet`, `replace`.
- `lathe/desktop/src/lib/`: `doc`, `history`, `highlight/lines`, `pairs`,
  `fold`, `cursors`, `find`, `complete`, `segment`, `motion`, `indent`,
  `comment`. None of these call the sidecar.
- The view, `desktop/src/components/Editor.mesa`, 3,104 lines. Most of its ties
  to the page are callback exports with no-op defaults (`oncommand`, `onpage`,
  `peers`, `onmode`).

**In Lathe, staying in Lathe:** `lib/snippets/index.js` loads snippets through
`workspace.js` (the sidecar). `lib/keymap.js` is the owner's VS Code keymap
(Q19 in Lathe's PLAN). `readClip()` tries Tauri first and falls back to the
browser clipboard. `ROW = 32` and the Fira Code ligature choice are owner
preferences. Claude, the picture of a selection and the page's leader actions
are Lathe's too.

## What is missing

1. **A decoration layer.** Today a row is one HTML string from `lineHTML`.
   Live Preview needs the four kinds: *mark* (style a range), *replace* (hide a
   range or swap in an element), *widget* (insert an element) and *line*
   (classes on the row). It also needs an *atomic* flag on replace and widget
   ranges. Decorations are built per visible line from the tokenizer's output,
   so a keystroke still rebuilds one row. The cursor-reveal rule ("show the
   markers of the element the cursor is in") is a decoration source, not a
   special case in the view.
2. **Measured layout.** The cursor, selection and hit-testing are column math
   in `ch` over a monospace grid. With markers hidden, proportional text and a
   larger font for headings, that math is wrong, so positions must be measured
   from the DOM (Range rects, the way CodeMirror does it).
3. **Rows of different heights.** `{#virtual each}` takes only a literal row
   height (Lathe's `Editor.mesa`, the `ROW` comment). A heading, an image or a
   table needs a taller row, which is a Mesa change: a measured or declared
   height per row, with offsets kept in a prefix-sum structure.

The source view keeps the fixed grid and the column math, so Lathe's G1 and G2
gates are not paid for by the prose view. Measured layout and variable heights
belong to the preview view only.

## Shape

`packages/editor-kit`, published as `@frontierjs/editor-kit`. Its exports
follow `map-kit`'s pattern: the pure half as subpaths named for what they
hold, and the components beside them.

| Export | What it holds | Comes from |
| --- | --- | --- |
| `/doc` | **the core**: text, history, line states, positions that survive edits | Lathe's `lib/doc.js`, over `shared/buffer` |
| `/decorations` | mark, replace, widget and line sets, atomic ranges, pending layers | new |
| `/layout` | `grid` and `measured` | grid is today's math; measured is new |
| `/cursors`, `/find`, `/fold`, `/pairs`, `/history`, `/snippets` | the editing features | Lathe's `lib/` and `shared/` |
| `/widgets` | merge field, table, image: the pieces prose editors share | new |
| `Editor.mesa` | the assembled view, `view="source" \| "preview"`. The keymap, snippet source and clipboard come in as props. | Lathe's `Editor.mesa`, split |

How each app puts it together:

| App | View | What it adds on top of the kit |
| --- | --- | --- |
| **Lathe**, the example app | source, plus preview for `.md` | the owner's keymap, vim, sidecar snippets, the Tauri clipboard, page actions, and Claude's edits as a pending layer |
| **ELA and MT: an email editor** | preview | merge-field widgets, a paste filter, and email-kit rendering the result for the preview and the send. In ELA it replaces the HTML code box for template bodies, and the `Textarea` in `Composer.mesa` if ruling 347 is reopened. |
| **site-kit**: a page body | preview | image and block widgets, in place of `Field.mesa`'s textarea |
| **kcms** | preview | its block-component widgets |
| **The Mesa REPL** | source | `Mod-Enter`, the vim toggle, `onUpdate` → compile |
| **A form field for `@syntax(md)`** | preview | opt-in through `registerControl`, with `MarkdownInput` still the default (Q1) |

## Phases

Sized on `overview.md`'s scale. Each phase leaves Lathe working.

### Phase 0 — Create the kit and move the pure modules (S)

Create `packages/editor-kit`. Move `buffer`, `doc`, `history` and the other
`lib/` and `shared/` modules into it with their tests, and export them by the
Shape table. Lathe imports them from there. No behavior changes.

### Phase 1 — Split the view (M)

Split `Editor.mesa` into the kit's view and a Lathe host component. The keymap
table, snippet source and clipboard become props. Lathe's drives
(`drive:workspace` and the rest) and the G1/G2 headless runs are the test.

### Phase 2 — The REPL on the kit, source view only (S)

Swap CodeMirror out of `packages/mesa/example/index.html`. Keep
`getEditorValue` and `setEditorValue` as they are, prebuild the kit into
`example/vendor/` with `build-vendor.mjs`, and update `test/browser/repl`. Then
delete the CodeMirror bundles and the `@codemirror/*` and
`@replit/codemirror-vim` devDependencies.

Before the swap, add completion sources for Mesa tags, directives and kit
components, taken from the compiler's analysis, so the REPL does not fall back
to word completion (Q3). Lathe's `.mesa` buffers use the same sources.

### Phase 3 — The decoration layer, on the grid (M)

Add mark, line and atomic replace decorations within the fixed grid, so
nothing yet changes width or height. The first users need no new layout:

- **find matches**;
- **Claude's pending edits in Lathe**, drawn over the buffer as suggested
  changes and accepted or rejected per hunk, instead of written to disk and
  caught by the watcher. That is Lathe's open problem with an agent writing a
  file that has unsaved changes, and a pending layer is the kit's general form
  of it.

### Phase 4 — Variable rows and measured layout (L)

The Mesa change to `{#virtual each}`, plus measured cursor, selection and
hit-testing behind `layout: measured`. Its own gates: typing latency in a
2,000-line markdown file with headings and images, and a scroll fling.

### Phase 5 — The preview view for markdown (M)

Decoration sources for headings, emphasis, strong, links, lists, task boxes,
quotes and code fences, with markers revealed per element when the cursor
enters them. Fenced code inside is highlighted by the same grammars.

A shared markdown corpus in CI grades the preview's tokenizer against
`toolbelt/markdown`'s renderer, and a disagreement fails the build (Q4).

### Phase 6 — Widgets, and the first prose editors (M)

Images, the table editor, and merge-field and block widgets as atomic ranges,
exported from `/widgets`. Then the first two prose consumers, each built in its
own app: ELA's template email editor, and site-kit's body field. MT and kcms
follow on the same parts. The `@syntax(md)` form field is an opt-in control
(Q1). When the two editors both exist, what they share becomes `ProseEditor`
(Q2).

The phase ships only after a screen-reader pass (VoiceOver and NVDA). On touch,
prose editors fall back to a plain textarea until a test on a real phone (iOS
Safari and Android Chrome) passes (Q5).

## Later, out of the same parts

Not phases, and not the reason the kit exists. Each one uses `/doc` and
`/decorations` once they hold up under an editor:

- **A read-only `TextView.mesa`** for diffs (Lathe's `LineDiff.mesa`), search
  results, logs and terminal output.
- **Streaming text**, such as a Claude reply: a document that grows at its end
  and redraws only what changed (`markdown-kit.md` § Streaming, Phase 2).
- **Comments pinned to text** that move with it as it changes
  (`anchored-feedback.md`).
- **Who wrote each piece**: you, a Claude session, a formatter or `git
  checkout`, kept per piece of the piece table and shown in the gutter.

## Not in scope

- A tree document model (see the thesis).
- Collaboration, CRDTs, several cursors from several people.
- Obsidian's own syntax (wikilinks, embeds, callouts, `^block-id`) unless a
  consumer asks for it.
- Moving `toolbelt/grammars` or `toolbelt/glow`.

## Open questions

None. Q1–Q5 were ruled on 2026-11-29 and are recorded under Owner rulings.
