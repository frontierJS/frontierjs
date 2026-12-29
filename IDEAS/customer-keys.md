---
id: customer-keys
status: partial
dated: 2026-12-28
---

# Idea — a customer's own key for a vendor, with ours as the fallback where that is safe

**Status: PARTIAL.** Dated 2026-12-28. Steps 1.1–1.3, 2.1 and 2.2 are built and
unreleased. Do not cite the rest as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-28): ELA's bots run on our Anthropic key. Let a
customer use theirs, and fall back to ours when they have not set one. Then: not
for Claude alone, but for any connector.

**The answer:** the lookup is the same for every vendor, so conduit owns it. The
fallback is not, so an app states it for each key, and unstated means none. Claude
in ELA is the first user and the proof.

"Customer" here is an ELA `Account`, the row tenant. This paper covers a key a
customer pastes. A credential a login mints is
[`third-party-credentials.md`](third-party-credentials.md), which owns the seam
both spend through (`FJS-D848`, `FJS-D1075`).

---

## The rule

| The customer's key | Fallback off (the default) | Fallback on |
| --- | --- | --- |
| never set, removed or switched off | the call fails: not connected | our key |
| set and working | theirs | theirs |
| set, but refused, out of credit or rate limited | theirs, and the call fails saying so | the same |
| set, but it could not be read or decrypted | the call fails | the same |
| the call names no customer | the call fails | the same |

Only an absent key falls back. If a broken key did too, one expired card would
move a customer's whole bill to us with nobody told. For the same reason an app
never switches a refused key off by itself: "switched off" is a person's choice.

Others are looser. Vercel's AI Gateway also falls back to its own credentials when
the customer's key fails ([BYOK](https://vercel.com/docs/ai-gateway/authentication-and-byok/byok),
read 2026-12-28).

## Which vendors may fall back

- **The key only pays for usage:** Anthropic, OpenAI, DataForSEO, maps. Our key
  gets the same answer, so an app may turn the fallback on.
- **The key acts as the customer:** Stripe, Telnyx, Gmail, Microsoft. Never. On
  our Stripe key a customer's payments land in our account; on our Telnyx key
  their texts leave from our number.

Off is the default because the second kind fails quietly and costs more.

## An API key, not a Claude login

The customer makes an API key in the Claude Console and pastes it in. Anthropic
does not permit a third-party app to offer Claude.ai login, or to collect or
store its credentials ([Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance),
read 2026-12-28).

The same page says a product may not pay for its end users' Claude usage. That
condition is about running **Claude Code** in a product. Lackey calls the
Messages API, so the fallback is not what it describes; the Commercial Terms
themselves were not read. ELA's Ask panel does run Claude Code, and is asked
about in [`client-workspaces.md`](client-workspaces.md) § Open questions.

## What is already built

- **A key per call.** `auth.per_caller` asks the resolver `getFor(ref, who)`, and
  junction's plugin fills `who` from the call in progress (`FJS-D848`), for a
  send and for a stream (1.1).
- **The connector spelling.** Eight connectors have a per-caller target;
  dataforseo, github and telnyx spell it `perCaller: true`.
- **ELA's half.** `Integration.secret` is `@encrypted`. `accountKey` in
  `api/src/providers/account-key.ts` answers one ref from it, and Esri, Google
  Static Maps and Telnyx use it. Stripe has a resolver of its own, and its
  connect screen checks a key before storing it.

## What is missing

1. **The apps still carry their own lookup.** ELA's `accountKey` and the sstime
   prototype's copy of it give way to 1.2's helper.
2. **Nothing can say whose key was spent.** Only the resolver knows, and conduit
   does not report it. A second lookup by the caller could disagree with the
   first if the key changed in between.
3. **`openaiTarget()` has no `perCaller`.**
4. **`LackeyUsage` cannot give a customer's bill.** It is one row per person per
   day, with no account and no payer.
5. **ELA's Ask Claude on tickets and calls records no usage.** It calls Anthropic
   outside Lackey and drops the answer's token counts.

---

## Phase 1 — Conduit: any vendor

- [x] 1.1 **A stream carries its caller (`FJS-5041`).** `app.conduit.stream()`
      writes `who` as `send()` does, read when it is called.
      Built 2026-12-28: `packages/conduit/per-caller.test.ts`.
- [x] 1.2 **The resolver helper.** `createCallerResolver({ find, appKey })` in
      `packages/conduit/src/credentials.ts`. `find` returns the customer's key,
      returns null for none, or throws when it cannot read one; `appKey` is where
      ours comes from, absent by default. It chains to nothing: `byRef` routes the
      refs. Every cell of § The rule is a row in `per-caller.test.ts`. The README
      says never to set `appKey` for a key that acts as the customer, and nothing
      enforces it.
- [x] 1.3 **A new key is used at once.** The helper asks `find` on every send and
      the README says to leave it out of `withCache`. A test connects and removes
      a key between calls.
- [ ] 1.4 **The answer says who paid.** The resolver returns *the app's* or *the
      customer's* with the key, `withCache` keeps the two together, and conduit
      reports it on a send's and a stream's meta. The key is never reported.
      Done when: a test changes the key mid-call and the report still names the
      key that was sent. This changes what a resolver may answer (`FJS-D848`,
      `FJS-D1075`), so it takes a ruling first,
      and its one reader is Q2.

## Phase 2 — Claude and Lackey

- [x] 2.1 **`anthropicTarget({ perCaller: true })` (`FJS-5042`).** Off by default;
      three rows in the connector's drive. OpenAI's connector waits for an app
      that needs it.
- [x] 2.2 **Lackey stays on one customer's key.** No change to Lackey was needed.
      `loop.test.ts` § a customer's own Anthropic key: three customers' turns at
      once, tool rounds and the resume after an Approve included.
- [ ] 2.3 **A key change in the middle of a conversation.** Connecting a key moves
      old threads to another Anthropic organization. Their history holds signed
      thinking blocks and compaction blocks; whether those are accepted there is
      unknown. `FJS-4961` is a near relative.
      Done when: one thread is continued live across keys of two organizations,
      and either it answers or Lackey drops what cannot cross. It needs a real key
      from each of two organizations, so the owner supplies them.
- [ ] 2.4 **Usage says which account and who paid**, per Q2, from 1.4's report.
      Done when: a person with turns on both keys has two figures for the day.
- [ ] 2.5 **The refusal reads as itself.** A refused customer key says who can fix
      it and where. `FJS-4939` hides the related "not set up" sentence.
      Done when: a 401 on a customer's key shows that sentence in a production
      build's panel. Today it says to ask an admin to check the Anthropic key,
      proven in `loop.test.ts`; whose key it was needs 1.4, and the panel is not
      driven.

## Phase 3 — ELA

After a release with 1.1–1.3 and 2.1 in it, and ELA's pins raised together.

- [ ] 3.1 **The lookup.** `accountKey` becomes conduit's helper for the three that
      use it, and Anthropic joins them with the fallback on. `secretFromIntegration`
      answers null for both "no row" and "no secret" today; the two must differ.
      Correct the comment in `app.ts` that says `sstimeKeys` drops `getFor`: it
      passes it on.
      Done when: a test covers every row of § The rule for Anthropic, and Telnyx
      with no key still sends nothing.
- [ ] 3.2 **Both targets.** `assistantTarget` (bots, assistant, routines) and
      `anthropicTarget` (Ask Claude on tickets and calls) go `perCaller`.
      Done when: a bot, a routine started by the clock and Ask Claude each spend
      the right account's key on the stand-in.
- [ ] 3.3 **Ask Claude's usage is recorded**, against the account and who paid.
      Done when: an account's month on our key counts it and Lackey's turns.
- [x] 3.4 **The connect screen.** `/settings/integrations/claude/`, linked from
      nowhere until 3.2 (ELA `1985458`, `591478a`, 2026-12-28; its drive is
      `verify:claude-key`).

The `Integration` model and the connect screen stay ELA's until a second app
needs them.

---

## Open questions

- ~~**Q1 — With a fallback stated, what does a call that names no customer spend?**~~ **Answered 2026-12-28 (`FJS-D2612`): B — nothing: it is refused.**
  - **A** — our key.
  - **B** — nothing: it is refused.
  - **Recommend B** — every bot turn has an account, so a missing one is a bug worth hearing about.
- **Q2 — Where do the account and the payer of a turn live?** Deferred by the owner 2026-12-28. Steps 2.4 and 3.3 wait on it, and so does any report of what one customer spent on our key.
  - **A** — two columns on `LackeyUsage`, both in its unique key.
  - **B** — on each message, with the day's row summing it.
  - **Recommend A** — it answers the bill in one read, and adding both at once is one migration for every app with Lackey.
- ~~**Q3 — Is there a cap on what customers spend on our key?**~~ **Answered 2026-12-28 (`FJS-D2613`): B — no cap, reported only.** ELA's `docs/plan/lackey.md` Q5 ruled no cap on 2026-12-08, when the users were staff; customers' bots reopen it.
  - **A** — dollars per account per month; the owner picks the amount.
  - **B** — no cap, reported only.
  - **Recommend A** — after step 3.3, since a cap that misses Ask Claude is not one.
