// @frontierjs/conduit-stripe — Stripe over conduit, both directions.
//
// Extracted from `example/api/src/providers/stripe/` (FJS-D153's first
// instance). The builder returns a descriptor and installs nothing (FJS-D890);
// every call takes `send` rather than an app, so the connector runs in a drive
// with no junction in the process.
//
// ─── Two secrets, one per direction ──────────────────────────────────────
// `STRIPE_SECRET_KEY` is what the shop spends with; `STRIPE_WEBHOOK_SECRET`
// is what Stripe signs events with. Separate at Stripe, separate here: one
// compromise must not be both directions.

import type { ConduitRequest, ConduitResult, TargetDescriptor } from '@frontierjs/conduit'
import { translate, type StripeFailure } from './errors.ts'
import type { PaymentIntent, StripeCustomer, StripePaymentMethod, StripeSetupIntent, StripeCharge, StripeRefund, StripeAccount, StripeAccountLink, StripeAccountStatus, StripeCheckoutSession, StripeBalanceTransaction } from './types.ts'

export * from './types.ts'
export * from './errors.ts'
export * from './verify.ts'
export * as tax from './tax.ts'

export const STRIPE_TARGET      = 'provider:stripe'
export const STRIPE_ADDRESS     = 'https://api.stripe.com'

/**
 * Pinned, and it has to be: without the header Stripe uses the ACCOUNT's
 * default version, which somebody can change in a dashboard, so the shape of
 * every response would move for reasons that are not in this repository.
 */
export const STRIPE_API_VERSION = '2024-06-20'

/** The send half, bound to the target. `(req) => conduit.send({ target: STRIPE_TARGET, ...req })`. */
export type Send = <T>(req: Omit<ConduitRequest, 'target'>) => Promise<ConduitResult<T>>

export function bindSend(conduit: { send<T>(req: ConduitRequest): Promise<ConduitResult<T>> }, target = STRIPE_TARGET): Send {
  return req => conduit.send({ target, ...req })
}

/**
 * The declared target.
 *
 * `encoding: 'form'` is the whole reason conduit grew one (FJS-556): Stripe
 * is `application/x-www-form-urlencoded`. The version header and the
 * idempotency header name are facts about who is on the other end, so they
 * sit on the target and never per call.
 */
export function stripeTarget(opts: { ref?: string; address?: string; id?: string } = {}): TargetDescriptor {
  return {
    id:            opts.id ?? STRIPE_TARGET,
    kind:          'provider',
    protocol:      'http',
    address:       opts.address ?? STRIPE_ADDRESS,
    encoding:      'form',
    auth:          { type: 'bearer', ref: opts.ref ?? 'STRIPE_SECRET_KEY' },
    headers:       { 'Stripe-Version': STRIPE_API_VERSION },
    idempotency:   { header: 'Idempotency-Key' },
    registered_at: Date.now(),
    last_seen_at:  null,
  }
}

// ─── Connect: whose account the money lands in (FJS-D2200) ───────────────
//
// A club's ticket and dues money is the club's: charges are DIRECT charges on
// its own connected account and the platform takes nothing. These keys are
// how a platform takes a cut or moves the money elsewhere, so no input type
// here offers them and the runtime refuses them too — a cast or a spread
// carries a key the type never offered.

/** Keys no charge this connector builds may carry. */
export const PLATFORM_FEE_KEYS = ['application_fee_amount', 'application_fee_percent', 'transfer_data'] as const

function refusePlatformFee(where: string, ...objects: unknown[]): void {
  for (const o of objects)
    if (o && typeof o === 'object')
      for (const k of PLATFORM_FEE_KEYS)
        if (k in o) throw new TypeError(`stripe: ${where} refuses '${k}' — a connected account's charge carries no platform fee (FJS-D2200)`)
}

// An empty or mistyped id must not fall through to a charge on the PLATFORM's
// own account, which is what an absent `Stripe-Account` header means.
function assertAccountId(account: string, what = 'account'): void {
  if (typeof account !== 'string' || !/^acct_[A-Za-z0-9]+$/.test(account))
    throw new TypeError(`stripe: ${what} must be a connected account id (acct_…), got ${JSON.stringify(account)}`)
}

function onAccount(account: string | undefined): { headers?: Record<string, string> } {
  if (account === undefined) return {}
  assertAccountId(account)
  return { headers: { 'Stripe-Account': account } }
}

// The id is a path segment: a stored provider reference is caller data and must not walk to another resource.
function assertIntentId(id: string): void {
  if (typeof id !== 'string' || !/^pi_[A-Za-z0-9_]+$/.test(id))
    throw new TypeError(`stripe: a payment intent id is pi_…, got ${JSON.stringify(id)}`)
}

/** Stripe's `capture_method`. `manual` authorizes the card and holds the amount until a capture or a cancel. */
export type CaptureMethod = 'automatic' | 'manual'

function assertMinor(n: number | undefined, what: string): void {
  if (n !== undefined && !Number.isInteger(n))
    throw new TypeError(`stripe: ${what} must be an integer in minor units, got ${n}. A major-unit amount here charges a hundredth of what was meant.`)
}

/**
 * Create a PaymentIntent. `amountMinor` is an INTEGER in the currency's minor
 * units: Stripe's wire format has no decimal point, and `12.40` here sends
 * twelve pence. `@frontierjs/toolbelt/units` is what knows the exponent.
 *
 * `replayable: true` and no key, on purpose: minting an intent moves no money,
 * and after a decline the next attempt must be a NEW intent rather than the
 * refused one handed back under the same key.
 *
 * `captureMethod: 'manual'` makes it a card authorization (a deposit): once
 * confirmed it sits in `requires_capture` holding the amount, and
 * `capturePaymentIntent` takes some or all of it or `cancelPaymentIntent`
 * releases it. Stripe releases an online card's hold itself after 7 days.
 */
export async function createPaymentIntent(send: Send, req: {
  amountMinor: number
  currency:    string
  reference:   string
  /** A connected account id: the intent is a DIRECT charge on it, sent as `Stripe-Account`. */
  account?:    string
  captureMethod?: CaptureMethod
  key?:        string
}): Promise<{ intent?: PaymentIntent; error?: StripeFailure }> {
  assertMinor(req.amountMinor, 'amountMinor')
  refusePlatformFee('createPaymentIntent', req)
  const body = {
    amount:   req.amountMinor,
    currency: req.currency.toLowerCase(),
    automatic_payment_methods: { enabled: true },
    metadata: { order_reference: req.reference },
    ...(req.captureMethod ? { capture_method: req.captureMethod } : {}),
  }
  refusePlatformFee('createPaymentIntent', body)
  const result = await send<PaymentIntent>({
    method: 'POST',
    path:   '/v1/payment_intents',
    body,
    ...onAccount(req.account),
    ...(req.key ? { idempotency_key: req.key } : { replayable: true }),
  })
  if (result.error) return { error: translate(result.error) }
  return { intent: result.data }
}

/** What a read or a charge may ask Stripe to inline: the latest charge carries the card's brand and last four. */
export type IntentExpand = 'latest_charge' | 'payment_method'

// Stripe reads `expand[0]=…` in a GET's query as it does in a form body.
function expandQuery(expand: readonly string[] | undefined, allowed: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  ;(expand ?? []).forEach((e, i) => {
    if (!allowed.includes(e)) throw new TypeError(`stripe: cannot expand '${e}' here; allowed: ${allowed.join(', ')}`)
    out[`expand[${i}]`] = e
  })
  return out
}

/**
 * Read one PaymentIntent back. A second press of Pay finds the pending
 * payment row, and the browser needs that intent's `client_secret` again, which
 * the app never stored. A direct charge's intent lives on the connected
 * account, so `account` is required to find it there; without it the read
 * looks on the platform and answers not found. `expand: ['latest_charge']`
 * puts the charge's card brand and last four on the answer.
 */
export async function retrievePaymentIntent(send: Send, req: {
  id:       string
  account?: string
  expand?:  readonly IntentExpand[]
}): Promise<{ intent?: PaymentIntent; error?: StripeFailure }> {
  assertIntentId(req.id)
  const result = await send<PaymentIntent>({ method: 'GET', path: `/v1/payment_intents/${req.id}`, query: expandQuery(req.expand, INTENT_EXPAND), ...onAccount(req.account) })
  if (result.error) return { error: translate(result.error) }
  return { intent: result.data }
}

const INTENT_EXPAND: readonly IntentExpand[] = ['latest_charge', 'payment_method']

/**
 * Refund, in whole or in part. The one call where a retry costs real money,
 * so the key is REQUIRED: what makes two attempts the same refund is the
 * shop's intention, and a uuid minted here would be unique and guard nothing.
 */
export async function createRefund(send: Send, req: {
  paymentIntentId: string
  amountMinor?:    number
  /** The connected account the charge was made on; a direct charge is refunded there or not found. */
  account?:        string
  key:             string
}): Promise<{ refund?: StripeRefund; error?: StripeFailure }> {
  assertMinor(req.amountMinor, 'amountMinor')
  if (!req.key) throw new TypeError('stripe: a refund needs an idempotency key')
  const result = await send<StripeRefund>({
    method: 'POST',
    path:   '/v1/refunds',
    body:   {
      payment_intent: req.paymentIntentId,
      ...(req.amountMinor === undefined ? {} : { amount: req.amountMinor }),
    },
    ...onAccount(req.account),
    idempotency_key: req.key,
  })
  if (result.error) return { error: translate(result.error) }
  return { refund: result.data }
}

/**
 * Capture an authorized intent (`requires_capture`), in whole or in part.
 * `amountMinor` absent takes everything authorized; less captures that much
 * and Stripe releases the rest, and there is no second capture for it. More
 * than was authorized, or an intent already captured or cancelled, answers
 * `refused`. Money moves, so the key is REQUIRED, as a refund's is: a replay
 * after a lost response must hand back the first capture, not a refusal that
 * reads like a failure.
 */
export async function capturePaymentIntent(send: Send, req: {
  id:           string
  amountMinor?: number
  /** The connected account the authorization was made on; a direct charge is captured there or not found. */
  account?:     string
  key:          string
}): Promise<{ intent?: PaymentIntent; error?: StripeFailure }> {
  assertIntentId(req.id)
  assertMinor(req.amountMinor, 'amountMinor')
  if (!req.key) throw new TypeError('stripe: a capture needs an idempotency key')
  // Stripe's capture takes `application_fee_amount` and `transfer_data`: the platform's cut can be added here too.
  refusePlatformFee('capturePaymentIntent', req)
  const body = req.amountMinor === undefined ? {} : { amount_to_capture: req.amountMinor }
  refusePlatformFee('capturePaymentIntent', body)
  const result = await send<PaymentIntent>({
    method: 'POST',
    path:   `/v1/payment_intents/${req.id}/capture`,
    body,
    ...onAccount(req.account),
    idempotency_key: req.key,
  })
  if (result.error) return { error: translate(result.error) }
  return { intent: result.data }
}

/**
 * Cancel an intent; on an authorization this releases the hold. A cancelled
 * intent cannot be captured or authorized again, so the key is REQUIRED: a
 * replay after a lost response must hand back the first cancel, where an
 * unkeyed second try answers `refused` because the intent is already cancelled.
 */
export async function cancelPaymentIntent(send: Send, req: {
  id:       string
  /** The connected account the intent was made on. */
  account?: string
  key:      string
}): Promise<{ intent?: PaymentIntent; error?: StripeFailure }> {
  assertIntentId(req.id)
  if (!req.key) throw new TypeError('stripe: cancelling a payment intent needs an idempotency key')
  refusePlatformFee('cancelPaymentIntent', req)
  const result = await send<PaymentIntent>({
    method: 'POST',
    path:   `/v1/payment_intents/${req.id}/cancel`,
    body:   {},
    ...onAccount(req.account),
    idempotency_key: req.key,
  })
  if (result.error) return { error: translate(result.error) }
  return { intent: result.data }
}

/**
 * The controller values that make a v1 account behave like Standard
 * (FJS-D2200): Stripe is liable for losses, the account pays Stripe's fees,
 * Stripe collects requirements through its hosted onboarding, and the club
 * has the full Dashboard. All four are permanent on the account, so they are
 * a constant and never an argument.
 * https://docs.stripe.com/connect/migrate-to-controller-properties
 */
export const STANDARD_LIKE_CONTROLLER = Object.freeze({
  losses:                 { payments: 'stripe' },
  fees:                   { payer: 'account' },
  requirement_collection: 'stripe',
  stripe_dashboard:       { type: 'full' },
} as const)

/**
 * Create a connected account for a club. The key is REQUIRED: an unkeyed
 * retry after a lost response is a second account, and the club onboards the
 * one the app did not keep.
 */
export async function createConnectedAccount(send: Send, req: {
  /** ISO 3166-1 alpha-2. */
  country:       string
  email?:        string
  /** A hint; once an account link exists only the owner can change it, in onboarding. */
  businessType?: 'company' | 'individual' | 'non_profit' | 'government_entity'
  metadata?:     Record<string, string>
  key:           string
}): Promise<{ account?: StripeAccount; error?: StripeFailure }> {
  if (!req.key) throw new TypeError('stripe: creating a connected account needs an idempotency key')
  const result = await send<StripeAccount>({
    method: 'POST',
    path:   '/v1/accounts',
    body:   {
      country:    req.country.toUpperCase(),
      controller: STANDARD_LIKE_CONTROLLER,
      ...(req.email        ? { email: req.email } : {}),
      ...(req.businessType ? { business_type: req.businessType } : {}),
      ...(req.metadata     ? { metadata: req.metadata } : {}),
    },
    idempotency_key: req.key,
  })
  if (result.error) return { error: translate(result.error) }
  return { account: result.data }
}

/**
 * A single-use link into Stripe's hosted onboarding. `refreshUrl` is where a
 * spent or expired link lands, and it should mint a new link; `returnUrl`
 * passes no state and does NOT mean onboarding finished — read the status.
 * Unkeyed and replayable, as an intent is: a link moves no money.
 */
export async function createAccountLink(send: Send, req: {
  account:    string
  refreshUrl: string
  returnUrl:  string
  key?:       string
}): Promise<{ link?: StripeAccountLink; error?: StripeFailure }> {
  assertAccountId(req.account)
  const result = await send<StripeAccountLink>({
    method: 'POST',
    path:   '/v1/account_links',
    body:   { account: req.account, type: 'account_onboarding', refresh_url: req.refreshUrl, return_url: req.returnUrl },
    ...(req.key ? { idempotency_key: req.key } : { replayable: true }),
  })
  if (result.error) return { error: translate(result.error) }
  return { link: result.data }
}

/** The status read off an account object — the retrieved one, or the one `account.updated` carries. */
export function accountStatus(account: StripeAccount): StripeAccountStatus {
  const r = account.requirements
  return {
    id:               account.id,
    chargesEnabled:   !!account.charges_enabled,
    payoutsEnabled:   !!account.payouts_enabled,
    detailsSubmitted: !!account.details_submitted,
    currentlyDue:     r?.currently_due ?? [],
    pastDue:          r?.past_due ?? [],
    eventuallyDue:    r?.eventually_due ?? [],
    disabledReason:   r?.disabled_reason ?? null,
  }
}

export async function retrieveAccountStatus(send: Send, account: string): Promise<{ status?: StripeAccountStatus; error?: StripeFailure }> {
  assertAccountId(account)
  const result = await send<StripeAccount>({ method: 'GET', path: `/v1/accounts/${account}` })
  if (result.error) return { error: translate(result.error) }
  return { status: accountStatus(result.data!) }
}

/**
 * The balance transaction a charge names in `balance_transaction` — its `fee`
 * is Stripe's fee on the charge. A direct charge's lives on the connected
 * account, so `account` is required to find it there; without it the read
 * looks on the platform and answers not found.
 */
export async function retrieveBalanceTransaction(send: Send, req: {
  id:       string
  account?: string
}): Promise<{ balanceTransaction?: StripeBalanceTransaction; error?: StripeFailure }> {
  // The id is a path segment: a webhook's `balance_transaction` is caller data and must not walk to another resource.
  if (typeof req.id !== 'string' || !/^txn_[A-Za-z0-9]+$/.test(req.id))
    throw new TypeError(`stripe: a balance transaction id is txn_…, got ${JSON.stringify(req.id)}`)
  const result = await send<StripeBalanceTransaction>({ method: 'GET', path: `/v1/balance_transactions/${req.id}`, ...onAccount(req.account) })
  if (result.error) return { error: translate(result.error) }
  return { balanceTransaction: result.data }
}

/** One line on a hosted Checkout page, priced inline. */
export interface CheckoutLineItem {
  name:        string
  amountMinor: number
  quantity?:   number
}

/**
 * A hosted Checkout page in `payment` mode — on a connected account when
 * `account` is given, as a direct charge. `paymentMethodTypes` is how ACH is
 * offered (`['card', 'us_bank_account']`); absent, Stripe offers what the
 * account has turned on. `metadata` is copied onto the PaymentIntent as well,
 * so `payment_intent.succeeded` and a later refund carry it.
 * `captureMethod: 'manual'` makes the session's intent a card authorization
 * (`payment_intent_data[capture_method]`): `checkout.session.completed` names
 * the intent in `payment_intent`, which then sits in `requires_capture` for
 * `capturePaymentIntent` or `cancelPaymentIntent`. Stripe holds cards and
 * not bank debits, so a held session that offers `us_bank_account` is refused.
 * Unkeyed and replayable: a session moves no money until somebody pays it.
 *
 * `customerId` with `saveCard` keeps the card the buyer pays with on that
 * customer (`payment_intent_data[setup_future_usage]=off_session`): the paid
 * session's intent names it in `payment_method`, and `chargeOffSession` takes
 * it from there. This is the door for an app that already sends its buyer to
 * the hosted page; `createSetupIntent` is the one for a card collected with
 * no payment. A card is saved FOR somebody, so `saveCard` with no customer
 * throws, and so does `customerId` beside `customerEmail`, which Stripe
 * refuses with a bare 400.
 */
export async function createCheckoutSession(send: Send, req: {
  currency:            string
  lineItems:           CheckoutLineItem[]
  successUrl:          string
  cancelUrl?:          string
  account?:            string
  clientReferenceId?:  string
  customerEmail?:      string
  /** The customer paying. Their address is the customer's own, so not beside `customerEmail`. */
  customerId?:         string
  /** Keep the card on `customerId` for `chargeOffSession`. */
  saveCard?:           boolean
  metadata?:           Record<string, string>
  paymentMethodTypes?: string[]
  /** When the hosted page stops taking payment. Stripe allows 30 minutes to 24 hours from now, and 24 hours when unset. */
  expiresAt?:          Date
  captureMethod?:      CaptureMethod
  key?:                string
}): Promise<{ session?: StripeCheckoutSession; error?: StripeFailure }> {
  if (!req.lineItems?.length) throw new TypeError('stripe: a checkout session needs at least one line item')
  for (const li of req.lineItems) assertMinor(li.amountMinor, `lineItems[${li.name}].amountMinor`)
  refusePlatformFee('createCheckoutSession', req)
  if (req.customerId !== undefined) assertId('cus', 'customer', req.customerId)
  if (req.customerId && req.customerEmail) throw new TypeError('stripe: a checkout session takes customerId or customerEmail, not both')
  if (req.saveCard && !req.customerId) throw new TypeError('stripe: saveCard keeps the card on a customer, so it needs customerId')
  // Stripe answers a bare 400 for a window outside its bounds, and a caller holding
  // stock against this moment needs to know before the buyer is sent away.
  const life = req.expiresAt ? req.expiresAt.getTime() - Date.now() : null
  if (life !== null && !(life >= 30 * 60_000 && life <= 24 * 3_600_000))
    throw new TypeError('stripe: a checkout session expires between 30 minutes and 24 hours from now')
  const currency = req.currency.toLowerCase()
  const intentData = {
    ...(req.metadata      ? { metadata: req.metadata } : {}),
    ...(req.captureMethod ? { capture_method: req.captureMethod } : {}),
    ...(req.saveCard      ? { setup_future_usage: 'off_session' } : {}),
  }
  const body = {
    mode:        'payment',
    line_items:  req.lineItems.map(li => ({ price_data: { currency, unit_amount: li.amountMinor, product_data: { name: li.name } }, quantity: li.quantity ?? 1 })),
    success_url: req.successUrl,
    ...(req.cancelUrl          ? { cancel_url: req.cancelUrl } : {}),
    ...(req.clientReferenceId  ? { client_reference_id: req.clientReferenceId } : {}),
    ...(req.customerEmail      ? { customer_email: req.customerEmail } : {}),
    ...(req.customerId         ? { customer: req.customerId } : {}),
    ...(req.paymentMethodTypes ? { payment_method_types: req.paymentMethodTypes } : {}),
    ...(req.expiresAt          ? { expires_at: Math.floor(req.expiresAt.getTime() / 1000) } : {}),
    ...(req.metadata           ? { metadata: req.metadata } : {}),
    ...(Object.keys(intentData).length ? { payment_intent_data: intentData } : {}),
  }
  refusePlatformFee('createCheckoutSession', body, (body as { payment_intent_data?: object }).payment_intent_data)
  const result = await send<StripeCheckoutSession>({
    method: 'POST',
    path:   '/v1/checkout/sessions',
    body,
    ...onAccount(req.account),
    ...(req.key ? { idempotency_key: req.key } : { replayable: true }),
  })
  if (result.error) return { error: translate(result.error) }
  return { session: result.data }
}

// ─── Card on file: customers, SetupIntents, saved cards, off-session charges ───
//
// The sequence an app runs: `createCustomer`, `createSetupIntent` and hand the
// `client_secret` to the browser, which collects the card and the owner's
// consent; read the result with `retrieveSetupIntent(..., expand: ['payment_method'])`;
// keep the payment method id; later `chargeOffSession` with it. A card that
// declines or needs its owner answers as a failure (see `StripeFailure`), and
// `detachPaymentMethod` takes the card off the customer.

function assertId(prefix: string, what: string, id: string): void {
  if (typeof id !== 'string' || !new RegExp(`^${prefix}_[A-Za-z0-9_]+$`).test(id))
    throw new TypeError(`stripe: a ${what} id is ${prefix}_…, got ${JSON.stringify(id)}`)
}

/** The id of a field Stripe returns either as an id or, when expanded, as the object. */
export function idOf(ref: string | { id: string } | null | undefined): string | null {
  return ref == null ? null : typeof ref === 'string' ? ref : ref.id
}

/** A payment method's card, or null for anything else or an unexpanded id. */
export function cardOf(pm: string | StripePaymentMethod | null | undefined): { brand: string; last4: string; expMonth: number; expYear: number } | null {
  const c = pm && typeof pm === 'object' ? pm.card : undefined
  return c ? { brand: c.brand, last4: c.last4, expMonth: c.exp_month, expYear: c.exp_year } : null
}

/** The card an intent was charged with, read off its expanded `latest_charge`; null where it was not expanded. */
export function chargeCardOf(intent: PaymentIntent): { brand: string; last4: string; expMonth: number; expYear: number } | null {
  const ch = intent.latest_charge
  const c = ch && typeof ch === 'object' ? (ch as StripeCharge).payment_method_details?.card : undefined
  return c ? { brand: c.brand, last4: c.last4, expMonth: c.exp_month, expYear: c.exp_year } : null
}

/**
 * Create a customer. The key is REQUIRED: an unkeyed retry after a lost
 * response is a second customer, and the card the browser saves lands on the
 * one the app did not keep.
 */
export async function createCustomer(send: Send, req: {
  name?:     string
  email?:    string
  metadata?: Record<string, string>
  account?:  string
  key:       string
}): Promise<{ customer?: StripeCustomer; error?: StripeFailure }> {
  if (!req.key) throw new TypeError('stripe: creating a customer needs an idempotency key')
  refusePlatformFee('createCustomer', req)
  const result = await send<StripeCustomer>({
    method: 'POST',
    path:   '/v1/customers',
    body:   {
      ...(req.name     ? { name: req.name } : {}),
      ...(req.email    ? { email: req.email } : {}),
      ...(req.metadata ? { metadata: req.metadata } : {}),
    },
    ...onAccount(req.account),
    idempotency_key: req.key,
  })
  if (result.error) return { error: translate(result.error) }
  return { customer: result.data }
}

/** Read a customer. A deleted one answers with `deleted: true` and no other fields rather than an error; the caller decides what that means. */
export async function retrieveCustomer(send: Send, req: { id: string; account?: string }): Promise<{ customer?: StripeCustomer; error?: StripeFailure }> {
  assertId('cus', 'customer', req.id)
  const result = await send<StripeCustomer>({ method: 'GET', path: `/v1/customers/${req.id}`, ...onAccount(req.account) })
  if (result.error) return { error: translate(result.error) }
  return { customer: result.data }
}

/**
 * Update a customer. Only the fields given are sent. `defaultPaymentMethod`
 * becomes `invoice_settings[default_payment_method]`, and a card that is not
 * attached to this customer is `refused`. `null` for `name`, `email` or the
 * default clears it; a `metadata` value of `null` deletes that key. Repeating
 * the same update changes nothing, so the key is optional and an unkeyed update
 * is replayable.
 */
export async function updateCustomer(send: Send, req: {
  id:                   string
  name?:                string | null
  email?:               string | null
  metadata?:            Record<string, string | null>
  defaultPaymentMethod?: string | null
  account?:             string
  key?:                 string
}): Promise<{ customer?: StripeCustomer; error?: StripeFailure }> {
  assertId('cus', 'customer', req.id)
  if (typeof req.defaultPaymentMethod === 'string') assertId('pm', 'payment method', req.defaultPaymentMethod)
  refusePlatformFee('updateCustomer', req)
  const result = await send<StripeCustomer>({
    method: 'POST',
    path:   `/v1/customers/${req.id}`,
    body:   {
      ...(req.name     !== undefined ? { name: req.name } : {}),
      ...(req.email    !== undefined ? { email: req.email } : {}),
      ...(req.metadata !== undefined ? { metadata: req.metadata } : {}),
      ...(req.defaultPaymentMethod !== undefined ? { invoice_settings: { default_payment_method: req.defaultPaymentMethod } } : {}),
    },
    ...onAccount(req.account),
    ...(req.key ? { idempotency_key: req.key } : { replayable: true }),
  })
  if (result.error) return { error: translate(result.error) }
  return { customer: result.data }
}

/**
 * Start saving a card: a SetupIntent for `customerId` with `usage:
 * 'off_session'`, which is what makes the saved card chargeable without the
 * customer present. The browser confirms it with `client_secret`; the owner's
 * consent is the app's to record, and `metadata` is where its reference rides.
 * Cards only unless `paymentMethodTypes` says otherwise: the pinned API
 * version needs the list, and a bank debit saved here would be charged the
 * same off-session way. Unkeyed and replayable: it moves no money, and an
 * unused SetupIntent lapses.
 */
export async function createSetupIntent(send: Send, req: {
  customerId:          string
  metadata?:           Record<string, string>
  paymentMethodTypes?: string[]
  account?:            string
  key?:                string
}): Promise<{ setupIntent?: StripeSetupIntent; error?: StripeFailure }> {
  assertId('cus', 'customer', req.customerId)
  refusePlatformFee('createSetupIntent', req)
  const result = await send<StripeSetupIntent>({
    method: 'POST',
    path:   '/v1/setup_intents',
    body:   {
      customer:             req.customerId,
      usage:                'off_session',
      payment_method_types: req.paymentMethodTypes ?? ['card'],
      ...(req.metadata ? { metadata: req.metadata } : {}),
    },
    ...onAccount(req.account),
    ...(req.key ? { idempotency_key: req.key } : { replayable: true }),
  })
  if (result.error) return { error: translate(result.error) }
  return { setupIntent: result.data }
}

/**
 * Read a SetupIntent back. `expand: ['payment_method']` inlines the saved
 * card, so one read answers `succeeded` and which card (`cardOf`).
 */
export async function retrieveSetupIntent(send: Send, req: {
  id:       string
  expand?:  readonly 'payment_method'[]
  account?: string
}): Promise<{ setupIntent?: StripeSetupIntent; error?: StripeFailure }> {
  assertId('seti', 'setup intent', req.id)
  const result = await send<StripeSetupIntent>({ method: 'GET', path: `/v1/setup_intents/${req.id}`, query: expandQuery(req.expand, ['payment_method']), ...onAccount(req.account) })
  if (result.error) return { error: translate(result.error) }
  return { setupIntent: result.data }
}

/** Read one saved payment method. Detached, it still reads, with `customer: null`. */
export async function retrievePaymentMethod(send: Send, req: { id: string; account?: string }): Promise<{ paymentMethod?: StripePaymentMethod; error?: StripeFailure }> {
  assertId('pm', 'payment method', req.id)
  const result = await send<StripePaymentMethod>({ method: 'GET', path: `/v1/payment_methods/${req.id}`, ...onAccount(req.account) })
  if (result.error) return { error: translate(result.error) }
  return { paymentMethod: result.data }
}

/** The cards attached to a customer, newest first. `limit` is 1 to 100 and defaults to Stripe's 10; `hasMore` says there are more. */
export async function listPaymentMethods(send: Send, req: {
  customerId: string
  type?:      string
  limit?:     number
  account?:   string
}): Promise<{ paymentMethods?: StripePaymentMethod[]; hasMore?: boolean; error?: StripeFailure }> {
  assertId('cus', 'customer', req.customerId)
  if (req.limit !== undefined && !(Number.isInteger(req.limit) && req.limit >= 1 && req.limit <= 100))
    throw new TypeError(`stripe: limit is an integer from 1 to 100, got ${req.limit}`)
  const result = await send<{ data: StripePaymentMethod[]; has_more: boolean }>({
    method: 'GET',
    path:   '/v1/payment_methods',
    query:  { customer: req.customerId, type: req.type ?? 'card', limit: req.limit },
    ...onAccount(req.account),
  })
  if (result.error) return { error: translate(result.error) }
  return { paymentMethods: result.data!.data, hasMore: result.data!.has_more }
}

/**
 * Take a saved card off its customer. A second detach answers
 * `payment_method_unexpected_state`, so a replay after a lost response would
 * read as a failure of a step that worked: the key is REQUIRED.
 */
export async function detachPaymentMethod(send: Send, req: {
  id:       string
  account?: string
  key:      string
}): Promise<{ paymentMethod?: StripePaymentMethod; error?: StripeFailure }> {
  assertId('pm', 'payment method', req.id)
  if (!req.key) throw new TypeError('stripe: detaching a payment method needs an idempotency key')
  const result = await send<StripePaymentMethod>({ method: 'POST', path: `/v1/payment_methods/${req.id}/detach`, body: {}, ...onAccount(req.account), idempotency_key: req.key })
  if (result.error) return { error: translate(result.error) }
  return { paymentMethod: result.data }
}

/**
 * Charge a saved card with its owner absent: a PaymentIntent for `customerId`
 * and `paymentMethodId`, `off_session` and confirmed in the same request.
 * `captureMethod: 'manual'` makes it a hold on the card (`requires_capture`),
 * which `capturePaymentIntent` takes or `cancelPaymentIntent` releases.
 *
 * Money moves, so the key is REQUIRED, as a refund's is: a replay under it
 * hands back the first answer, including the first decline. A card that is
 * declined, or needs its owner (`authentication_required`), is `error` with
 * `kind: 'declined'`, `requiresAction: true` for the second, and
 * `paymentIntentId` naming the intent the attempt left; neither is retried
 * with the same key, and a fresh attempt takes a fresh key. `expand:
 * ['latest_charge']` puts the card's brand and last four on the answer.
 */
export async function chargeOffSession(send: Send, req: {
  customerId:      string
  paymentMethodId: string
  amountMinor:     number
  currency:        string
  reference:       string
  description?:    string
  metadata?:       Record<string, string>
  captureMethod?:  CaptureMethod
  expand?:         readonly IntentExpand[]
  account?:        string
  key:             string
}): Promise<{ intent?: PaymentIntent; error?: StripeFailure }> {
  assertId('cus', 'customer', req.customerId)
  assertId('pm', 'payment method', req.paymentMethodId)
  assertMinor(req.amountMinor, 'amountMinor')
  if (!req.key) throw new TypeError('stripe: an off-session charge needs an idempotency key')
  expandQuery(req.expand, INTENT_EXPAND)
  refusePlatformFee('chargeOffSession', req)
  const body = {
    amount:         req.amountMinor,
    currency:       req.currency.toLowerCase(),
    customer:       req.customerId,
    payment_method: req.paymentMethodId,
    off_session:    true,
    confirm:        true,
    automatic_payment_methods: { enabled: true, allow_redirects: 'never' },
    metadata:       { ...req.metadata, order_reference: req.reference },
    ...(req.description   ? { description: req.description } : {}),
    ...(req.captureMethod ? { capture_method: req.captureMethod } : {}),
    ...(req.expand?.length ? { expand: [...req.expand] } : {}),
  }
  refusePlatformFee('chargeOffSession', body)
  const result = await send<PaymentIntent>({ method: 'POST', path: '/v1/payment_intents', body, ...onAccount(req.account), idempotency_key: req.key })
  if (result.error) return { error: translate(result.error) }
  return { intent: result.data }
}

/**
 * Does this key work? One `GET /v1/balance`, the cheapest read every secret
 * key may make, for a form that takes a key from its owner. `valid: true`
 * with `livemode` is a key that read the balance. A RESTRICTED key without
 * balance permission is answered 403, and that is a valid key that cannot
 * read this: `valid: true, restricted: true, livemode: null`, since the 403
 * says nothing of the mode. A 401 is `error` through `translate()`
 * (`code: 'api_key_invalid'`), and so is anything else; neither says valid.
 * Reads the status from the result's meta, never from `error.raw`.
 */
export async function checkApiKey(send: Send): Promise<{ key?: { valid: true; restricted: boolean; livemode: boolean | null }; error?: StripeFailure }> {
  const result = await send<{ livemode?: boolean }>({ method: 'GET', path: '/v1/balance' })
  if (!result.error) return { key: { valid: true, restricted: false, livemode: !!result.data?.livemode } }
  if (result.error.kind === 'auth_failed' && result.meta?.status === 403) return { key: { valid: true, restricted: true, livemode: null } }
  return { error: translate(result.error) }
}
