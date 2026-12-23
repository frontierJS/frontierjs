---
title: register:check
description: Grade ISSUES.md, DECISIONS.md and IDEAS/ against the rules they state about themselves
examples:
  - fli register:check
  - fli register:check --strict
  - fli register:check --json
  - fli register:check --stale-days 30
flags:
  strict:
    char: s
    type: boolean
    description: Fail on warnings as well as errors
    defaultValue: false
  json:
    char: j
    type: boolean
    description: Emit the findings as JSON
    defaultValue: false
  rules:
    char: r
    type: boolean
    description: List the rules and what each one is for, without running them
    defaultValue: false
  stale-days:
    type: string
    description: Days before an open row counts as unverified; 0 turns the rule off
    defaultValue: '60'
---

```js
// `args` is already bound in the compiled shim — a second declaration is a
// SyntaxError the compiler reports as a clean build (Invariant 15).
const { runRegisterCheck, formatRegisterCheck, RULES } =
  await import(resolve(global.fliRoot, 'core/register-check.js'))

const { findRegisterRoot } = await import(resolve(global.fliRoot, 'core/registers.js'))

// The nearest package.json declaring `registers`, so a run from inside a
// package or a surface means the project's registers.
const root = findRegisterRoot(process.cwd()) ?? $.paths.root

if (flag.rules) {
  echo('')
  for (const rule of RULES) {
    const isError = rule.level === 'error'
    echo(`  ${(isError ? chalk.red : chalk.yellow)(isError ? '✗' : '⚠')}  ${chalk.bold(rule.id.padEnd(18))} ${chalk.dim(rule.what)}`)
  }
  echo('')
  echo(chalk.dim('  An error is a register contradicting itself. A warning is one that is thin.'))
  echo('')
  return
}

const staleDays = Number.parseInt(flag['stale-days'] ?? '60', 10)

// A root with no register at all is a refusal rather than a pass, and it is the
// commonest way to reach one: `fli` walks up to the nearest package root, so
// this run from inside a package reads that package's directory. Printed as a
// message and not a stack, because the fix is to change directory.
let result
try {
  result = runRegisterCheck({ root, staleDays: Number.isFinite(staleDays) ? staleDays : 60 })
} catch (err) {
  echo('')
  echo(`  ${chalk.bold('fli register:check')}\n`)
  for (const line of String(err.message).split('\n')) echo(`  ${chalk.red(line)}`)
  echo('')
  process.exitCode = 1
  return
}

if (flag.json) {
  echo(JSON.stringify(result, null, 2))
  if (result.errors.length || (flag.strict && result.warnings.length)) process.exitCode = 1
  return
}

echo('')
echo(`  ${chalk.bold('fli register:check')}\n`)
for (const line of formatRegisterCheck(result)) echo(line)
echo('')

if (result.errors.length) {
  process.exitCode = 1
} else if (flag.strict && result.warnings.length) {
  echo(chalk.red(`  --strict: ${result.warnings.length} warning(s) count as failures`))
  echo('')
  process.exitCode = 1
}
```

## What it reads

**The project's `package.json` declares where the registers are and what their
ids look like**, and the nearest one above the working directory that does is
the project graded:

```json
"registers": { "prefix": "FJS" }                     // files at the root
"registers": { "prefix": "ELA", "dir": ".project" }  // files in a folder
```

Inside `dir`: `ISSUES.md` and `ISSUES_ARCHIVE.md`, `DECISIONS.md` beside them,
`IDEAS/*.md` in a directory. A register a project does not have is absent from
the report rather than a failure: an app with no `IDEAS/` has not done anything
wrong. The report names the ones it read, so a small count is legible as a
small register.

**An undeclared prefix is refused** once an issue or decision file exists: ids
are read by the prefix, so without one every row is unparsed and the report
would be the whole file.

**A root holding NONE of the registers is refused**, and the exit code is 1. A
project with two registers is being graded on two, while a directory with none
is one this command cannot answer for, and `0 open · 0 rulings · ✓ every
register agrees with itself` is a pass over a question nobody asked.

## Errors and warnings are two different claims

An **error** is a register that contradicts itself, and none of them can be
true on purpose:

- **`duplicate-id`** — two records of the same kind under one id. An id is never
  reused, so the second one is a defect wearing the first one's name. A ruling
  and the question that asked for it legitimately share an id across registers
  and are not reported.
- **`unknown-ref`** — a record cites an id no register holds. Either the id was
  renamed, or the record it points at was never written.
- **`dead-citation`** — code or a document cites a ruling id no register holds,
  which is what deleting a folded ruling leaves behind. Move the citation to the
  ruling that replaced it. Only an id at or below the highest issued counts, and
  in a test file only a comment or a test title does, so fixture ids are not
  read. A closed question row keeps its id live only when it holds the answer
  itself: one linking its own id in `DECISIONS.md` is waiting on a ruling that
  is gone, and is an `unknown-ref`. It needs git, and skips generated `*.snapshot.*` files.
- **`dead-link`** — a linked path is in neither the file's own directory nor the
  project root. Closed records are exempt: their links describe the code as it
  was, and a file renamed by the fix is the fix working.
- **`lives-in`** — a ruling's `*Lives in:*` code span names a path no package
  holds, a symbol (in the parenthesis after a path) its file no longer mentions,
  or an `@scope/name` no `package.json` declares. A path is written from the
  root or from its package, so it is dead only when neither finds it; a bare
  `src/index.ts` matches in every package and so grades no symbol. A ruling with
  a `**Status:**` is exempt, as a closed row is. Prose after the marker is not
  read: only code spans are claims.
- **`enforced-by`** — a ruling's `*Enforced by:*` names a test file, check rule,
  CI phase or drive that is not there; a test with no `§ <title>`, or a title
  its file no longer holds, skips, or gives to a `describe`; a claim with no `(covers: …)`; or prose
  where a claim should be. A path is written from the root. `none` is a valid
  answer, and so is no line at all. An amended ruling is still graded; a
  superseded or withdrawn one is not. Whether the test would FAIL without the
  rule is not graded: `covers:` is where the author says which half it holds.
- **`unknown-status`**, **`unknown-severity`**, **`malformed-date`** — a value
  outside the vocabulary the register declares in its own conventions table.
- **`env-cause`** — an `env:` segment naming a cause outside the table
  (`port`, `shared db`, `stale process`, `timing`, `real machine`, `network`).
  The count per cause is what the segment is for, and a misspelled one is a
  row no count sees.
- **`id-section`** — a row filed under a section its ID PREFIX does not belong
  to. `ISSUES.md` holds two registers in one file and the reader tells them
  apart by section, while the conventions table tells them apart by prefix:
  `FJS-D##` is a ruling, `FJS-###` is a defect. So a defect id among the
  questions, or a ruling id under a severity heading, is exact and needs no
  judgment. § Closed and the archive hold both on purpose — a question that
  gets its ruling closes under the id it was asked under.

A **warning** is a register that is thin, and every one is a legitimate state to
be in on the way somewhere:

- **`unnamed-ruling`** — a ruling with no id. Nothing can cite it, so it cannot
  close an issue or be pointed at from a code comment.
- **`missing-anchor`** — an open row with no `<a id>`, so nothing can deep-link
  it.
- **`stale-verified`** — an open row nobody has re-checked inside `--stale-days`.
- **`env-smell`** — an open row whose TITLE reads like an environment failure
  (a timeout, a hang, a port, a run that passes in a fresh worktree) and names
  no `env:` cause. A lead: the row may be code, and the answer is either the
  segment or a title that says what is wrong with the code.
- **`timing-unmeasured`** — an open row naming `env: timing` with no `repro:`
  segment. The message says how to measure it: `fli repro <id>`, or why that
  refuses (a drive holds a port or a browser; the row links no test).

## Noted, never graded

`stale-verified` is the only finding whose answer changes overnight, which means
this command's output is **not reproducible** and must never feed a committed
snapshot. `--stale-days 0` turns it off for a caller that needs a stable answer.
`timing-unmeasured` is a backlog no edit can clear until `register:repro`
measures a drive. Both are `noted` in the rule table: the repo's CI prints their
counts and does not fail on them.

## In CI

```
fli register:check
```

Exits 1 on any error. `--strict` makes warnings count too, which is what a
project wants once its registers are clean — before that it fails on the
backlog rather than on the change, and a check that is red on arrival is a
check everybody learns to skip.
