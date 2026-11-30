---
title: 01b-ci
description: Grade the release commit in a checkout of it, before any tag exists
---

<script>
import { existsSync, rmSync, rmdirSync } from 'fs'
import { join, dirname } from 'path'
</script>

```js
const { graded, released, resume } = $.config
if (!released?.length) return

// A release in flight was graded before its tag was written, so a tagged
// resume has nothing to run.
if (resume) { echo`  {dim CI: skipped -- these tags were written after a green run}`; return }

// Preflight refuses --no-ci beside npm, so what is skipped here reaches the
// release host alone (FJS-D1819).
if (!flag.ci) { log.warn(`  CI: skipped (--no-ci) -- ${graded.map(g => g.sha.slice(0, 12)).join(', ')} is tagged ungraded`); return }

const { gradeAtCommit, pendingRetry } = await import(new URL('file://' + global.fliRoot + '/core/vendor.js'))
// Beside the repo, as the pre-push hook's worktree is: a checkout under it sits
// in `.fli-tmp`, a path biome.json ignores, and the lint phase then checks no
// file and fails the gate (FJS-3830).
const scratchFor = (cwd) => join(`${cwd.replace(/\/+$/, '')}-publish-ci`, String($.config.startTime))

// The full tier, in a checkout of the release sha rather than the working tree:
// a push is the one thing that cannot be taken back once npm has the package,
// and the graded bytes must be the ones the tag will name whatever lands in the
// main tree meanwhile (`FJS-D1720`, `FJS-D1721`).
//
// `deploy --source npm` grades the PUBLISHED framework, and the bump just
// raised the scaffold's pins to versions no host holds yet, so ci.mjs skips
// that branch by name and `04-verify-assets` grades it after publish
// (`FJS-D1726`).
//
// A retry reruns what the last attempt failed first, and stops if that is still
// red; a bump over a commit with a clean full green runs the fast tier
// (`gradeAtCommit`, FJS-D2460).
for (const { cwd, sha } of graded) {
  const ci = join(cwd, 'scripts/ci.mjs')
  if (!existsSync(ci)) {
    log.warn(`  CI: no scripts/ci.mjs in ${cwd} -- nothing gates ${sha.slice(0, 12)}`)
    continue
  }
  const retry = pendingRetry(cwd, sha)
  if (flag.dry) {
    for (const argv of retry?.plan ?? [])
      log.dry(`  Would rerun first what failed on ${retry.sha.slice(0, 12)}: node scripts/ci.mjs ${argv.join(' ')}`)
    log.dry(`  Would run the full CI in a checkout of the bump commit (${cwd}): bun install --frozen-lockfile, then node scripts/ci.mjs`)
    log.dry('  -- or only its fast tier, when HEAD already has a clean full green in .cache/ci-runs and the bump touches nothing else (FJS-D2460)')
    log.dry('  Its deploy phase skips `--source npm` by name: the bumped pins are on no host until this release ships')
    continue
  }
  echo`  CI: grading ${sha.slice(0, 12)} {dim -- a checkout of it, not the working tree}`
  const scratch = scratchFor(cwd)
  let result
  try {
    result = gradeAtCommit({ repo: cwd, sha, scratch, say: line => echo`  {dim CI: ${line}}` })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
    try { rmdirSync(dirname(scratch)) } catch { /* another run's checkout is in it */ }
  }
  const { status, kept, stillRed } = result
  if (status !== 0) {
    if (stillRed) log.error(`  CI still red on ${sha.slice(0, 12)}: what failed on ${retry.sha.slice(0, 12)} fails again, so the full run did not start -- nothing tagged, nothing pushed`)
    else log.error(`  CI failed on ${sha.slice(0, 12)} -- nothing tagged, nothing pushed`)
    // The run's own "detail:" line names .cache/ci-last.txt of a checkout that is gone.
    if (kept) log.error(`  The failures in full: ${kept}`)
    log.error('  Commit the fix and run `fli ws:pub` again: the release commit is kept and tagged once a run is green, and the next run reruns what failed before the full gate')
    throw new Error(`CI failed on ${sha.slice(0, 12)}`)
  }
  const over = result.prior ? ` -- fast tier, over the full green on ${result.prior.sha.slice(0, 12)}` : ''
  echo`  {green ✓} CI green on ${sha.slice(0, 12)}{dim ${over}}`
}
```
