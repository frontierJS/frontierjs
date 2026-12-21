# conduit-stripe — package map

Stripe's dialect: form bodies, a bearer key, a pinned version, its own
webhook scheme. `src/index.ts` (target + calls) · `src/errors.ts` (the one
reader of `error.raw`) · `src/verify.ts` (pure verifier and `stripeDialect`) · `src/tax.ts` (Stripe Tax, exported as `tax`) · `sink.ts` · `test/stripe.drive.ts`.

## What bites

- **`translate()` is the only place that reads `error.raw`.** Conduit grades
  by status; a 402 decline is `client_error` and the body says `card_error`.
- **The sink parses the form by hand** on purpose — a decoder built from
  conduit's encoder agrees with it by construction.
- **Reset keeps the intents.** The drive's later sections refund what the
  first section made; a reset that cleared them made four rows fail as 404s.
- **The dialect checks the signature alone.** `verifyStripeSignature` also refuses a body that is not an event; the dialect must not, because conduit answers a non-event 200 and a 401 retries for days.
- **Connect's controller values are permanent on an account** (`FJS-D2200`): they are the `STANDARD_LIKE_CONTROLLER` constant, never an argument. No input type offers `PLATFORM_FEE_KEYS`, and `refusePlatformFee` refuses them at runtime; a new charge-creating call runs it on both its input and its built body.
- **A connected account's events are signed with the Connect endpoint's secret**, a different `whsec_…` at a different path, so the app registers a second Receiver under its own provider; `verifyStripeSignature` and `stripeDialect` stay the one verifier and surface `account`.
- **A capture and a cancel each require the caller's key.** Stripe answers a second capture or cancel `payment_intent_unexpected_state`, so an unkeyed replay after a lost response reads as a failure of a step that succeeded. Capture takes `application_fee_amount` and `transfer_data` at Stripe, so it runs `refusePlatformFee` like a charge does.
- **A failed off-session confirm is a 402 that names its intent.** `translate()` is where `authentication_required` becomes `requiresAction` and `error.payment_intent.id` becomes `paymentIntentId`; the kind stays `declined`. The sink stores the intent and remembers the 402 under the key, so a replay hands back the same decline, as Stripe does.
- **Customer create, detach and `chargeOffSession` require the caller's key**: a retry makes a second customer, reads as a failure of a detach that worked, or charges twice. A SetupIntent and a customer update are replayable unkeyed.
- **An expanded field is an object, not an id.** `latest_charge`, `payment_method` and a SetupIntent's `payment_method` are `string | object`; `idOf`, `cardOf` and `chargeCardOf` read either. `expand` is checked against an allow-list before it is sent.
- **The sink's saved cards are the sink's.** The last four chosen at `/_sink/setup/<seti>/confirm` is the test card (`0341` declines, `3155` needs its owner); a charge with a card not attached to the customer is `refused`.
- **A card saved at Checkout is the sink's reading of Stripe.** `createCheckoutSession({ customerId, saveCard })` sends `customer` and `payment_intent_data[setup_future_usage]=off_session`, and the sink attaches a card when the session is paid (`card.checkout.savesForOffSession`). No real test-mode session has confirmed that Stripe attaches it the same way or what consent wording its page shows; that run is owed before a README claims either.
- **A restricted key's 403 is a valid key.** `checkApiKey` reads the status from the result's `meta`, not `error.raw` (conduit gives 401 and 403 the same kind, `auth_failed`); the 403 says nothing of the mode, so `livemode` is `null` there. A 401 is `refused` with `code: 'api_key_invalid'` after `translate()`, since Stripe's body type is `invalid_request_error`.
- **The rates in the sink's tax paths are the sink's**, not any jurisdiction's. `tax.isExpired` takes the clock; `taxExpiresInSeconds: 1` is how the drive reaches the 90-minute case.

## Proving a change

`bun run drive`. Green means 63 rows; there is no fixture.
