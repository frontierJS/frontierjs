---
id: reminders
status: proposed
dated: 2026-12-07
---

# Idea — Reminders: a note to yourself, sent once at a time you chose

**Status: IDEA.** Probed against the tree 2026-12-07. Do not cite this file as behavior.

Prompted by the owner on a failing `patch.reboot-pending`, whose fix reads
*Reboot the machine at a quiet hour*. Basecamp will not schedule the reboot
(`FJS-D2498`), and the owner asked why nothing can at least *remind* them to do it.

A **reminder** is one person's note to themselves, sent once at a time they
chose, about a record they were looking at. The person who sets it is the only
one reminded and the only one who sees it. It does nothing on its own; it is
there so the person does not forget.

---

## What exists (probed)

- **The clock.** Caravan's cron runs a `*.job.ts` every minute (`monitor-sweep`,
  `release-sweep`). `dispatch(name, data, { delay })` and `caravan.cancel(id)` also
  exist; Q2 says why the sweep is used instead.
- **Telling a person.** `notifyPeople(app, kind, userIds, payload, workspaceId)`
  (`api/src/domain/notification/notify.ts`) delivers a `NotificationKind` through
  each person's preferences. The kinds are listed in three places that must match:
  the enum in `db/schema.lite`, `domain/notification/kinds.ts` and
  `api/src/notifications/<Kind>.notification.ts`. `db/test/schema.test.ts` holds
  them together.
- **A loose subject.** `Notification.subjectType NotificationContext?` with
  `subjectId String?`, no foreign key, the type checked by an enum
  (`Deployment Alert JobRun Server Workspace Monitor App`). `fli check`'s
  `polymorphic-subject` grades such a pair.
- **Push is a workspace's, not a person's.** A `push: true` kind publishes to
  `Workspace.pushTopic`, so every phone subscribed to it rings (`FJS-D1586`).
- **A precedent for "later".** `AlertRule.snoozedUntil`: a time the clock acts on,
  with nothing to clear it afterwards.

---

## Open questions (owner)

- ~~**Q1 — What may a reminder be about?**~~ **Answered 2026-12-07 (`FJS-D2499`): C — Any record: `subjectType NotificationContext?` + `subjectId`, the pair `Notification` already uses, so the button can sit on a server, an app, a monitor or a deployment, and the reminder links back to it.**
  - **A** — Only a failing posture control whose fix is done by hand. The button
    sits on that control's row.
  - **B** — Any posture control row, by-hand fix or not.
  - **C** — Any record: `subjectType NotificationContext?` + `subjectId`, the
    pair `Notification` already uses, so the button can sit on a server, an app,
    a monitor or a deployment, and the reminder links back to it.
  - **Recommend A** — one screen, and the noun stays narrow until a second place
    asks for it.
- ~~**Q2 — Where does a reminder's time live, and what sends it?**~~ **Answered 2026-12-07 (`FJS-D2500`): A — On the `Reminder` row only, sent by a sweep every minute (`reminder-sweep.job.ts`). Moving or cancelling one is a patch to the row.**
  - **A** — On the `Reminder` row only, sent by a sweep every minute
    (`reminder-sweep.job.ts`). Moving or cancelling one is a patch to the row.
  - **B** — On the row and on a delayed caravan job keyed by the reminder's id.
    Sent to the second, but the time has two homes and every change is a cancel
    and a dispatch again.
  - **Recommend A** — one home for the time, and a minute is closer than anyone
    sets a reminder.
- ~~**Q3 — Does a reminder ring phones?**~~ **Answered 2026-12-07 (`FJS-D2501`): A — Email and in-app by default; no push until a person has their own topic. Each person can still change it under their notification preferences.**
  - **A** — Email and in-app by default; no push until a person has their own
    topic. Each person can still change it under their notification preferences.
  - **B** — Push to the workspace's topic as well.
  - **Recommend A** — push today rings every phone in the workspace, and a
    reminder is one person's.

---

## Design

```lite
model Reminder {
  id          String    @id @default(uuid())
  workspaceId String
  userId      String    @immutable              // who set it, and the only one reminded
  subjectType NotificationContext?              // what it is about (Q1)
  subjectId   String?
  note        String    @trim @length(1, 500)
  at          DateTime
  firedAt     DateTime? @system
  cancelledAt DateTime?
}
```

- **Only its owner reads or changes it**, by row policy, as with `Notification`.
- **`at` is stored in UTC.** The button's presets, such as *Tonight 3:00*, are worked
  out in the viewer's time zone.
- **The sweep marks a reminder sent only after it is delivered.** A crash between
  the two sends it twice, never zero times: a duplicate reminder costs less than a
  missed one. Only a send that threw is retried: `notifyPeople` names those
  through `{ failed }`, and a person who turned reminders off, or is suspended, is
  stamped (owner, 2026-12-07), so turning reminders back on never delivers a stale one.
- **A posture row fills in the note**, e.g. *Reboot web-1 (patch.reboot-pending)*,
  so the reminder needs no column of its own for the control.

---

## Phases

### Phase 1 — The reminder, sent

Goal: a reminder set through the API arrives at its time and a cancelled one does not.
Done when: in dev, a reminder set two minutes out arrives in-app and by email, a
cancelled one sends nothing, and a past `at` is refused by name.

- [x] 1.1 `model Reminder` as § Design, with the row policy that confines it to its
  owner; migration.
- [x] 1.2 The `Reminder` kind in all three lists: the enum, `kinds.ts` (email, in-app,
  no push; Q3), and `Reminder.notification.ts` with the note and a link to the subject.
- [x] 1.3 The `reminders` service: create (refuses an `at` in the past), list mine,
  cancel (stamps `cancelledAt`).
- [x] 1.4 `reminder-sweep.job.ts`, every minute: due, unsent, uncancelled rows go to
  `notifyPeople`, then are stamped `firedAt`.

### Phase 2 — The button

Goal: a person sets, sees and cancels a reminder from the record it is about.
Done when: a browser drive sets one from a server page, sees it listed, and cancels it.

- [x] 2.1 A *Remind me…* control: presets (*Tonight 3:00*, *Tomorrow 9:00*) and a
  custom date and time, in the viewer's time zone.
- [x] 2.2 On the server page, including each failing posture row with its note
  filled in; then the app and deployment pages. Basecamp has no monitor page
  (`FJS-4761`), so a monitor has no button yet.
- [x] 2.3 A person's open reminders, each with *Cancel*, shown where their
  notifications are.
- [ ] 2.4 The open list loads 100 rows and drops fired and cancelled ones in the
  browser, so an open reminder can fall off once a person has 100 older rows.
  `reminders.find` should answer open ones only when asked. Nobody has
  that many yet.
- [ ] 2.5 A look at the app and deployment headers with the form open. It opens
  inline as a card, and may need a popover where the header is narrow. The
  posture-row button is undriven: the seed has no failing control.

---

## See also

`IDEAS/server-posture.md` (the controls that prompted it, and Phase 5, the patch run
that fixes `FJS-4760`) · `IDEAS/phone-ping.md` and `IDEAS/web-push.md` (a person's own push, which reopens Q3).
