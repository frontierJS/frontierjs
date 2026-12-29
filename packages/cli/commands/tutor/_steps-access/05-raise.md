---
title: 05-raise
description: One character, and the same request answers differently
---

## Raising it

Change the first number from `0` to `4`:

```text
@@gate(4.4.4.5)
```

Push, restart, and ask the **same request** as the step before. It is now
refused. Nothing else changed — no service, no route, no hook.

The restart is not tidiness: an app reads `db/schema.lite` once, at
`createClient`, so a process started before the edit goes on enforcing the gate
it booted with.

```js
if (!await narrate($)) return

$.config.__step = 5

if (!needs($, ['appDir', 'userToken'], { from: { appDir: '01-app', userToken: '03-people' } })) return

const edit = editModel($, 'Note', '@@gate(0.4.4.5)', '@@gate(4.4.4.5)')
if (!edit.ok) {
  log.error(`${edit.why} — this step edits the gate on model Note`)
  $.config.abort = true
  return
}

pushSchema($)

const api = await restartApi($)
if (!await must($, api.up, {
  likely: 'the API did not come back after the schema change — its output is below',
  detail: serverLog(api),
})) return

if (!await must($, probe.httpStatus({
  url:     apiUrl($, '/notes'),
  expect:  401,
  retries: 5,
  name:    'the stranger who could list notes a moment ago is now refused',
}), {
  likely:    'the edit did not reach the running app — was db:push run, and did the API restart?',
  reproduce: `grep '@@gate' ${schemaFile($)}`,
})) return

if (!await must($, probe.httpStatus({
  url:     apiUrl($, '/notes'),
  headers: asCaller($.config.userToken),
  name:    'and a signed-in caller still reads them',
}), {
  likely: 'the read gate went above 4 — check the first of the four numbers',
})) return

log.info('one character in db/schema.lite, and the same GET answers 200 and 401')
```
