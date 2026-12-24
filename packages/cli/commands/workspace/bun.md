---
title: workspace:bun
description: The one Bun version this repo runs — show it, or move it and every copy
alias: ws:bun
examples:
  - fli ws:bun
  - fli ws:bun 1.5.0
  - fli ws:bun --check
args:
  -
    name: version
    description: The exact version to move to (default is to report)
    defaultValue: ''
flags:
  check:
    char: c
    type: boolean
    description: Exit 1 if a copy differs from .bun-version
    defaultValue: false
---

<script>
import { readFileSync, writeFileSync } from 'fs'
import { resolve } from 'path'

const { PIN_FILE, readPin, isExact, findCopies, digestTags, writeCopies, imageDigest } =
  await import(new URL('file://' + global.fliRoot + '/core/bun-pin.js'))

// Every file is worked out before one is written, so a tag Docker Hub does not
// have yet leaves the tree as it was.
const plannedWrites = async (root, version) => {
  const paths = [...new Set(findCopies(root).map(c => c.path))]
  const files = paths.map(path => ({ path, text: readFileSync(resolve(root, path), 'utf8') }))
  const tags  = [...new Set(files.flatMap(f => digestTags(f.text, version)))]
  const digests = Object.fromEntries(await Promise.all(tags.map(async tag => [tag, await imageDigest(tag)])))
  return [{ path: PIN_FILE, next: `${version}\n` },
    ...files.map(f => ({ path: f.path, next: writeCopies(f.text, version, digests) }))]
    .filter(w => w.path === PIN_FILE || w.next !== files.find(f => f.path === w.path).text)
}

const copyRows = (copies, pin, chalk) => copies.map(c => c.version === pin
  ? chalk`  {green ✓} ${c.version}  {dim ${c.path}:${c.line}}`
  : chalk`  {red ✗} ${c.version}  ${c.path}:${c.line}`)
</script>

```js
const root = await $.wsRoot()
if (!root) { log.error('No workspace found from here'); process.exitCode = 1; return }

if (arg.version) {
  if (!isExact(arg.version)) { log.error(`Name one exact version, such as 1.5.0 — got "${arg.version}"`); process.exitCode = 1; return }

  let writes
  try { writes = await plannedWrites(root, arg.version) }
  catch (err) { log.error(`Nothing was written: ${err.message}`); process.exitCode = 1; return }

  if (flag.dry) { for (const w of writes) log.dry(`write ${w.path}`); return }
  for (const w of writes) writeFileSync(resolve(root, w.path), w.next)
}

const pin    = readPin(root)
const copies = findCopies(root)
const stale  = copies.filter(c => c.version !== pin)

echo`
  {bold Bun ${pin}}  {dim ${PIN_FILE}}
`
echo.lines(copyRows(copies, pin, chalk))

if (Bun.version !== pin) echo`
  {yellow !} this machine runs ${Bun.version}: {bold curl -fsSL https://bun.sh/install | bash -s bun-v${pin}}`

if (stale.length) {
  echo`
  {red ${stale.length} of ${copies.length} differ} — {bold fli ws:bun ${pin}} writes them`
  if (flag.check) process.exitCode = 1
}
```

## What it moves

`.bun-version` at the workspace root is where the version is chosen. Both
workflows read the file. What ships without the repo root carries a copy, and
`fli ws:bun <version>` writes each one: an `oven/bun` image tag, with its digest
from Docker Hub where the line pins one, and Basecamp's `BUN_VERSION`, which is
the Bun a new machine is installed with.

Copies are found by how they are spelled, so a new Dockerfile needs no entry
here. CI's `hygiene` phase fails one that differs.

Nothing is committed, and the Bun on this machine is not touched. Machines
already enrolled keep the Bun they have.

## What it leaves alone

- `engines.bun` and `fli doctor`'s `MIN_BUN` are the OLDEST Bun supported.
- `bun-types` is a dependency, and moves with the others.
- A scaffolded app's Dockerfile takes the Bun that wrote it.
- Markdown, where a version is what something was measured on.
