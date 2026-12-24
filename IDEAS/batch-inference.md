---
id: batch-inference
status: proposed
dated: 2026-12-23
---

# Batch inference — many model questions at half price, answered within a day

**Status: PROPOSED.** Dated 2026-12-23. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`.

**Waits on an app that needs it:** one with thousands of questions nobody is
waiting on, such as tagging an import or summarizing an archive.

## What a vendor offers

Read from [DigitalOcean's batch docs](https://docs.digitalocean.com/products/inference/how-to/use-batch-inference/)
on 2026-12-23; nothing was called.

- Upload a JSONL file, one request per line under a `custom_id`; create a job;
  poll it; download a results file and an error file.
- Up to 50% cheaper. The only completion window is 24 hours.
- 50,000 requests or 200 MB a file, text only, OpenAI and Anthropic models only.
- `request_id` is an idempotency key: a repeated create returns the same job.
- An expired job keeps, and bills, the requests that finished.
- OpenAI and Anthropic each have a batch API of their own, not read here.

## Why it is not a door

A `Door` answers one question in one call (`packages/toolbelt/src/ask/ask.js`). A batch answers up to a
day later, possibly after a restart, and some of its questions may fail while the
rest succeed.

## The likely shape

1. The connector submits, reads a job's status and fetches its results. Each is
   one call and holds no state.
2. A Caravan job polls and hands each result to the app by `custom_id`.
3. Each result reads as a `Reply`, graded by the door's own code: `door.ts`
   exports its request building and its completion-to-`Reply` step rather than a
   batch copying them. `costUsd` stays `null`, since the list price is not the
   batch price.
4. The app supplies the submit key, because a repeated create without one is a
   second bill.
5. Every submitted `custom_id` ends as a `Reply`, including one that is in neither
   file or was in an expired job. A sink test drops a line and proves it.

A batch would also sidestep Caravan's missing per-queue rate limit (`FJS-1522`)
for this kind of work.

## Open questions

- **Q1 — Which vendor first?** The first app's own. OpenAI, Anthropic and
  DigitalOcean each spell the upload differently.
- **Q2 — Where does the job's id live between polls?** The app's own row, or
  Caravan's job payload.
  **Recommend the app's row**: it holds the submitted ids too, so both live in one
  place, as `conduit-37signals` leaves its cursor with the caller.
