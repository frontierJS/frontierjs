---
title: workspace:verify
description: Check again that the last release this checkout shipped is served and installs
alias: ws:verify
examples:
  - fli ws:verify
---

The last step of `ws:pub`, alone. It publishes nothing and bumps nothing.

It fetches every tarball the last release uploaded and compares it to the file
that was shipped, then installs `fli` and a fresh app from each host. Run it when
`ws:pub` shipped and could not finish checking, such as on a network that dropped
after the uploads.

The release is the newest one this workspace published, read from the record
`ws:pub` leaves beside its tarballs.

```js
const { join } = await import('path')
const { fliTmpRoot }                 = await import(new URL('file://' + global.fliRoot + '/core/utils.js'))
const { lastReceipt, verifyRelease } = await import(new URL('file://' + global.fliRoot + '/core/publish-verify.js'))
const { plural }                     = await import(new URL('file://' + global.fliRoot + '/core/text.js'))

const { wsRoot } = await $.wsPackages()
const release = lastReceipt(join(fliTmpRoot(global.fliRoot), 'publish'), wsRoot)
if (!release) throw new Error('no release to check: there is no record of one for this workspace, and `fli ws:pub` leaves it')

const { released } = release
echo`  Checking ${plural(released.length, 'package')} {dim ${released.map(r => `${r.name}@${r.newVersion}`).join(', ')}}`
if (flag.dry) return

await verifyRelease(release, { echo, log, chalk })
echo`  {green ✓} the release is served`
```
