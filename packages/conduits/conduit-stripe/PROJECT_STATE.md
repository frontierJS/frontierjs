# conduit-stripe — state

**Extracted, sink-only, drive green (63 rows).** 2026-10-11; Stripe Tax folded in 2026-11-05 (FJS-D1915); Connect added 2026-11-16 (FJS-4375, FJS-D2200): v1 controller properties behaving like Standard, account links, account status, direct charges and Checkout on a connected account, Connect webhooks through the one verifier. Card authorization and disputes added 2026-11-27 for grouppi's lending deposits (FJS-D2422; `IDEAS/group-lending.md` 4.5 and the connector half of 6.1): `captureMethod: 'manual'` on an intent and a Checkout session, `capturePaymentIntent` (whole or part), `cancelPaymentIntent`, the `charge.dispute.*` objects typed, and the sink's matching routes and events. Card on file added 2026-12-17 for ELA (phase 29.2): customers, SetupIntents, saved cards, `chargeOffSession` (and its manual-capture hold), `expand`, `requiresAction` and `paymentIntentId` on `StripeFailure`, and the sink's matching routes, test cards and events; `checkApiKey` (`GET /v1/balance`, a restricted key's 403 read as valid) added the same day.

- Source: `example/api/src/providers/stripe/` at `6ad199f2`.
- Drive green against: the sink. Fixture: none exists.
- Real vendor: never called; no key in the environment.
- Gaps: the sink's SetupIntent is confirmed by `/_sink/setup/<seti>/confirm`, not by a client secret; no 3DS challenge flow, so `requires_action` on an on-session confirm has no completion step; the sink's held Checkout session completes `paid`, and its cancel sends `payment_intent.canceled` alone; neither is checked against a real test-mode run yet. The sink does not expire a hold after 7 days. Finding for `CONTRACT.md`: the version header and the
  idempotency header name belong on the target, not per call (moved here).
- FJS filed: none.
- 2026-12-21: `createCheckoutSession` takes `customerId` and `saveCard`, a second door to a card on file for an app that pays through the hosted page (Dueday's auto-bill, its PLAN.md step 9.0j). Sink and one drive row; a real test-mode session is owed.
