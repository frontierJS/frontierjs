---
title: register:rulings
description: What fails when a ruling stops being true — every ruling's grade, written to rulings.snapshot.md
examples:
  - fli register:rulings
  - fli register:rulings --check
flags:
  check:
    char: c
    type: boolean
    description: Compare the committed snapshot against DECISIONS.md; exit 1 if it is stale
    defaultValue: false
---

A ruling nothing grades reads exactly like one that is enforced. This writes
the difference down, one row per claim a ruling's `*Enforced by:*` line makes and
every other ruling listed by date, into `rulings.snapshot.md` beside
`DECISIONS.md`.

**It is a snapshot**, so `fli done` and CI rerun it with `--check`. `fli decide`
rewrites it with each ruling it writes; one written by hand needs a run of this.
A project that does not keep the file is never given one by `fli decide`.

`no line` is not the same as ungraded: a ruling somebody read and found to be a
matter of judgment carries no line either.

<script>
const COLORS = { enforced: 'green', fails: 'red', none: 'yellow', 'no line': 'dim', retired: 'dim' }
</script>

```js
const { findRegisterRoot }             = await import(resolve(global.fliRoot, 'core/registers.js'))
const { rulingsSnapshot, countGrades } = await import(resolve(global.fliRoot, 'core/rulings.js'))
const { writeFileSync }                = await import('node:fs')

const root = findRegisterRoot(process.cwd())
if (!root) {
  log.error('No package.json at or above here declares `registers`')
  process.exitCode = 1
  return
}

const { file, rows, text, have } = rulingsSnapshot(root)
if (!rows.length) {
  log.error('DECISIONS.md holds no ruling here, so there is nothing to grade')
  process.exitCode = 1
  return
}

const stale = text !== have
if (flag.check) {
  echo(stale
    ? chalk`\n  {red ✗}  rulings.snapshot.md {dim is ${have === null ? 'missing' : 'stale'}. Run fli register:rulings.}\n`
    : chalk`\n  {green ✓}  rulings.snapshot.md\n`)
  if (stale) process.exitCode = 1
  return
}

if (flag.dry) log.dry(`would write ${file}`)
else if (stale) writeFileSync(file, text)

echo(chalk`\n  {green ✓}  rulings.snapshot.md {dim ${rows.length} rulings}`)
for (const [grade, n] of Object.entries(countGrades(rows))) {
  if (n) echo(`     ${chalk[COLORS[grade]](String(n).padStart(5))}  ${grade}`)
}
echo('')
```
