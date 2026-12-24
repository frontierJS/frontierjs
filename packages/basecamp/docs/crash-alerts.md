# Crash alerts

When an app Basecamp released dies of an uncaught error, it reports the crash to
Basecamp before it exits, and Basecamp tells people. Docker restarts the
container within seconds, so a monitor probing the URL usually never sees it.

## Turning it on

The app needs `@frontierjs/notifications` configured and a release made by
Basecamp. The release gives the container `BASECAMP_URL` and `BASECAMP_APP_ID`,
so there is nothing to set. An app released before this existed starts
reporting at its next release.

The **Crash alerts** card on the App's page holds the rest. Alerts are on for a
new App. A developer can switch them off and pick channels; making a channel is
an admin's. A static App has no process to crash and no card.

## Who hears a crash

| Who | What decides it |
| --- | --------------- |
| Each member of the workspace, by email and the bell | Their own notification preferences, under *App crashed* |
| Phones subscribed to the workspace's critical push topic | Whoever subscribed in the ntfy app; no preference turns it off |
| Each channel picked on the card | The App's picks; a paused channel is skipped |

With the switch off, none of them hear it. The picks are kept.

A crash never resolves itself. Basecamp cannot see that the cause is gone, so an
incident a channel opens is closed by a person.

## A crash loop

The app reports once per 10 minutes and counts the crashes in between; the next
page says how many there were. Basecamp also accepts at most 12 reports an hour
from one App.

## When Basecamp is down

The app falls back to its own ntfy topic, if it has one. Set `NTFY_BASE_URL` and
`NTFY_TOPIC` (and `NTFY_TOKEN` if the server wants one) as Variables on the App.
Without them, a crash while Basecamp is down is counted into the next page and
nobody hears it at the time. The switch does not reach this path: an App with
alerts off still pings its own topic while Basecamp is down.

## When nothing arrives

1. **Read the app's boot log.** `crash ping` names the servers it reports to.
   `crash ping off` means the container has neither pair of settings, so it was
   not released by Basecamp. Neither line means the app does not configure
   `@frontierjs/notifications`.
2. **Read the app's log at the crash.** A `[notifications] crash ping` line says
   why Basecamp did not take the report.
3. **On a laptop, check the address.** A Basecamp on its default
   `http://localhost:8120` hands that address to the container, where it means
   the container itself (`FJS-4938`). Production is on https and unaffected.

A process that hangs, or dies before it finishes booting, reports nothing. Put a
monitor on the App's URL for those.

## What the app sends

`POST /hooks/crash/{appId}` with `{ message, stack?, host?, missed? }`. It takes
no credential (`FJS-D2358`): anyone holding the App's id can page its channels,
and the hourly limit is what caps that. The app's half, with what each answer
makes it do, is [The crash ping](../../notifications/README.md#the-crash-ping).
`bun run verify:crash` drives both halves through a real container.
