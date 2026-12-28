# Changelog

The user-facing history of the FrontierJS VS Code extension. Engineering detail
— why a defect existed and what it cost — is in the repository's git history.

## 0.1.3 — unreleased

### Litestone (`.lite`)

- **A brace inside a string no longer ends the model.** A field such as
  `data String @default("{}")` stopped highlighting at the `}`, and every field
  below it in that model showed as plain text.
- **Formatting no longer damages a schema.** A multi-line `@@transitions`
  body or an attribute message wrapped onto a second line was rewritten, and
  could leave a string open to the end of the file. The formatter now changes
  whitespace only, and declines to format a file rather than change anything
  else.
- **Format on save is off by default.** `litestone.formatOnSave` re-aligns
  every model's columns, which rewrites a hand-aligned schema; turn it on if
  you want that. Format Document still works on demand.

### Mesa (`.mesa`)

- **Typing an element name suggests the element.** `ul` at the start of a line
  or after a tag offers `<ul></ul>`, whatever your Emmet settings are.
- **Frontmatter is highlighted as YAML.** A `---` block at the top of a
  component is route metadata and Sierra reads it as real YAML, so it now
  renders as YAML rather than plain text. Only at the very start of the file,
  and only three dashes — the same shape both parsers accept.
- **Words like "one", "once" and "only" in text are plain text.** They were
  colored as event handlers, and hovering one showed the event listener help.

## 0.1.2 — unreleased

### Mesa (`.mesa`)

- **`<script module>` is highlighted.** The grammar matched only a bare
  `<script>` tag, so a module block — the data half of every Resource file —
  rendered as plain text. `<style global>` and `<script lang="js">` are fixed
  with it, and `module` is now colored as the keyword it is.

## 0.1.1 — unreleased

- **Real icons.** Mesa had no icon in the manifest for its whole life, and
  Litestone's was a placeholder. Both languages now ship artwork — a sun
  behind a butte for `.mesa`, a feather for `.lite`/`.litestone` — and the
  marketplace icon is the frontiersman rather than three lines at 128px.

## 0.1.0 — unreleased

First release. Litestone gets a language server; Mesa gets editor support.

### Litestone (`.lite`, `.litestone`)

- **Diagnostics** as you type, from the real parser rather than a copy of it.
  A document mid-keystroke usually does not parse, and that is the normal state
  rather than invalid input — the server stays up and reports what it can.
- **Imports are followed.** A schema that imports a package's models
  (`import "@frontierjs/auth/schema.lite"`) is parsed with those models present,
  so a relation pointing at one is no longer an error nobody could remove. An
  import that resolves to nothing is not reported: the package may simply not be
  installed. The root is the open buffer, so unsaved edits are what you see.
- **Completions** for field types, `@attributes`, `@@model-attributes`,
  `@funcName(fieldArg)` calls, and model and enum names. What the language
  contains is asked of Litestone's own catalog, so the offered set cannot drift
  behind the language.
- **Hover** documentation for attributes, types, models, enums and functions,
  including where a word is legal and what its arguments accept.
- **Go-to-definition** from a model reference to its declaration, and from
  `@funcName` to its function block.
- **Formatting** — aligned field columns and normalized spacing, on demand or
  on save.

### Mesa (`.mesa`)

- **Syntax highlighting** with embedded JavaScript and CSS, plus coloring that
  separates `let` (reactive), `const` (derived) and `var` (non-reactive).
- **Hover**, **completions** (`$`, `{`, `:`, `|`, `<`) and the **outline** panel,
  which groups props and state.
- **Snippets** for both languages.
- **Diagnostics** need the Mesa compiler, and it is your workspace's own rather
  than a copy shipped here — resolved from `node_modules/@frontierjs/mesa`, from
  a `packages/mesa` above the file being edited, or from `mesa.compilerPath`.
  Without it the other features still work and the extension says so once.
