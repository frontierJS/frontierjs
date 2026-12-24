---
title: 04-verify-assets
description: Fetch each uploaded release asset through packages.frontierjs.com and compare it to the tarball shipped, then install fli and a fresh app from each host the run shipped to
---

<script>
// A dry run ships nothing, so it names what the real one would: a package goes
// where it is missing, else wherever `--to` says.
function wouldShip(host, { released, to, missing }) {
  return released
    .filter(({ name }) => (missing?.[name] ?? to).includes(host))
    .map(({ name, newVersion }) => `${name}@${newVersion}`)
}
</script>

```js
const { wsRoot, released, uploaded, published } = $.config
if (!released?.length) return

const { describeVerify, verifyRelease, writeReceipt } = await import(new URL('file://' + global.fliRoot + '/core/publish-verify.js'))

if (flag.dry) {
  const would = { wsRoot, released, uploaded: wouldShip('tarballs', $.config), published: wouldShip('npm', $.config) }
  for (const line of describeVerify(would)) log.dry(`  ${line}`)
  return
}

// Written before the first question, so `fli ws:verify` can ask again whatever
// stops this one.
const release = { wsRoot, released, uploaded, published }
writeReceipt(release)
await verifyRelease(release, { echo, log, chalk })
```
