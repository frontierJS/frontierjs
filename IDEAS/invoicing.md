---
id: invoicing
status: reading
dated: 2026-12-18
---

# Reading — invoicing for a freelancer or a small agency

**Status: READING.** This is the research behind stressor #55 (Dueday,
`fjs-prototypes/dueday/PLAN.md`), an invoicing app in the shape of FreshBooks
with no time tracking. It proposes nothing for the framework and describes no
behavior of it. Each claim carries its source; *(inferred)* marks a reading
nobody published. Researched 2026-12-18 by one read-only agent, from vendor
help pages and the source of two open-source apps.

**Sources, abbreviated:**
- **IN** is Invoice Ninja, `github.com/invoiceninja/invoiceninja/blob/v5-stable/`.
- **IS** is InvoiceShelf, `github.com/InvoiceShelf/InvoiceShelf/blob/master/`, a fork of Crater.
- **FB** is FreshBooks' help pages.
- **BC** is BigCapital, `github.com/bigcapitalhq/bigcapital` at `ff460d4` (§ 11). Its paths are under `packages/server/src/modules/`.

Paths are relative to each repo.

**Not verified:**
- Wave on numbering, credit notes and tax.
- How FreshBooks records "viewed", and whether its estimates take deposits. Also FreshBooks on compound and per-line tax.
- IN's payment-application code.

---

## 1. Lifecycle

- **IN** stores six statuses: draft, sent, partial, paid, cancelled and reversed. It derives overdue and unpaid from `due_date` (`app/Models/Invoice.php` ~L249–263, ~L500–520). "Viewed" lives on the invitation, not the invoice.
- **IS** keeps two axes: `status` (draft, sent, viewed, completed) and `paid_status` (unpaid, partially paid, paid). A daily cron stores overdue as a flag, which can go stale between runs (`app/Console/Commands/CheckInvoiceStatus.php`).
- **Stripe** stores draft → open → paid, plus void and uncollectible (the write-off). Past due is only a badge. Finalizing freezes the amount and the customer, and a later change is a credit note, or a void and reissue. Only a draft can be deleted ([overview](https://docs.stripe.com/invoicing/overview), [transitions](https://docs.stripe.com/invoicing/integration/workflow-transitions)).
- **FB** keeps a sent invoice editable. Its "financial lock" blocks edits in closed periods ([create](https://support.freshbooks.com/hc/en-us/articles/216631328-How-do-I-create-an-invoice), [financial lock](https://support.freshbooks.com/hc/en-us/articles/360061299751-What-is-financial-lock)).
- **Wave** shows one status at a time: unsent, sent, viewed, partial, paid, overpaid or overdue ([statuses](https://support.waveapps.com/hc/en-us/articles/39378150396820-Invoice-statuses)).

**Recommended:** store `draft | sent | void | writtenOff`. Derive paid, partial and overdue from the payments and the due date. A sent invoice is sealed except for its notes.

## 2. Numbering

- **IN:** the number can be applied when the invoice is saved or when it is sent. `MarkSent.php` claims draft → sent with a conditional UPDATE and applies the number only if it won. `ApplyNumber.php` retries up to 50 times on a unique-key collision.
- **IS:** the next number is MAX+1 per company (`app/Services/SerialNumberFormatter.php` L118–147). Deleting the newest invoice reuses its number.
- **Stripe** numbers an invoice when it is finalized.
- **FB:** a number is never reused, even after delete ([create](https://support.freshbooks.com/hc/en-us/articles/216631328-How-do-I-create-an-invoice)).

**Recommended:** number at send, in the same transaction as the status change. A draft has no number, so deleting one leaves no gap.

## 3. The pay link

- **FB:** a client needs no account to view, save a PDF or pay from the emailed link ([client accounts](https://support.freshbooks.com/hc/en-us/articles/115011425548-How-do-client-accounts-work)).
- **Stripe:** the hosted page is a long random URL. It expires 30 days after the due date, and never more than 120 days after. An expired link lands on a page that mails fresh links to the invoice's recipients. A voided invoice's page stays up and says so ([hosted invoice page](https://docs.stripe.com/invoicing/hosted-invoice-page)).
- **IN:** each recipient gets an invitation with a random key, stamped `sent_date`, `viewed_date` and `opened_date` when the page loads (`app/Factory/InvoiceInvitationFactory.php` L27, `app/Models/InvoiceInvitation.php` ~L146–158).
- **IS:** a `unique_hash` on the invoice serves its PDF at `/invoices/pdf/<hash>` (`app/Models/Invoice.php` L131, L348).

**Recommended:** one random token per invoice, expiring after the due date, with a recovery page. A page load stamps "viewed", but a mail scanner fetching the link also loads the page, so it is a weak signal *(inferred)*.

## 4. Payments

- **IN:** a `paymentables` pivot holds an amount and a refunded amount per invoice, so one payment can span several invoices and a refund is tracked per invoice (`app/Models/Payment.php`).
- **IS** changes a stored `due_amount` on every payment and recomputes the status from it (`app/Models/Invoice.php` ~L688–750).
- **FB:** an overpayment becomes a credit. Credit notes, prepayments and overpayments pool into one client credit balance that "Apply Credit" spends. A recurring invoice spends credit before it sends ([credits](https://support.freshbooks.com/hc/en-us/articles/115011590827-How-do-credits-work)).
- **Stripe** records money paid outside Stripe as `paid_out_of_band`. It also allows partial payment on the hosted page ([automatic collection](https://docs.stripe.com/invoicing/automatic-collection)).

**Recommended:** payments are append-only, and an allocation row splits one payment across invoices. The unallocated remainder is the client's credit. A refund is a negative row. The balance is derived, never stored.

## 5. Recurring invoices

- **IN:** a schedule has a frequency from daily to every three years, `next_send_date`, `remaining_cycles` (-1 means forever) and `auto_bill`. Its cron selects the schedules with `next_send_date <= now` (`app/Jobs/Cron/RecurringInvoicesCron.php`). The next date advances one period from the last scheduled date, so after downtime it catches up one period a run *(inferred)*.
- **IS met the missed-period bug and rewrote its scheduler.** A comment in `routes/console.php` says one cron per schedule "only billed in the exact minute their expression matched, so a missed minute skipped the period". It now polls every minute for `next_invoice_at <= now`, without overlap, and backs a failed schedule off for an hour (`app/Console/Commands/GenerateRecurringInvoices.php`).
- **FB** has AutoPay, where the client saves a card, and AutoCollect, where the owner attaches one. A failed charge is retried before it is flagged ([autopay FAQ](https://www.freshbooks.com/autopay-faq)).
- **Wave** schedules have a frequency, a start, an end and a time zone, and autopay needs auto-send ([recurring](https://support.waveapps.com/hc/en-us/articles/115002488243-Recurring-invoices-What-does-this-status-mean)).

**Recommended:** poll `nextRunOn <= today` rather than match a cron minute. Advance the date and create the invoice in one transaction. Make (schedule, period) unique, so a double run is refused.

## 6. Reminders and late fees

- **FB:** up to three reminders, each N days before or after the due date. A late fee is added as a new line: a percentage of the value, a percentage of the balance, or flat ([reminders and late fees](https://support.freshbooks.com/hc/en-us/articles/227559727-What-are-payment-reminders-and-late-fees)).
- **IN:** three reminders plus an endless one, each with its own fee, added as a line. A reminder fires only while `balance > 0` (`app/Jobs/Util/ReminderJob.php` L63–65, L277–299).
- **Wave:** 14, 7 or 3 days before, on the day, and 3, 7 or 14 days after. It stops once the invoice is paid ([reminders](https://support.waveapps.com/hc/en-us/articles/208621676-Schedule-invoice-payment-reminders)).
- **Stripe:** skips a reminder while a payment is processing. It can mark an invoice uncollectible 30, 60 or 90 days past due ([automatic collection](https://docs.stripe.com/invoicing/automatic-collection)).

**Recommended:** a list of offsets from the due date, and a sent-row per offset, so no reminder repeats. Reminders stop at a zero balance, a void or a write-off. A late fee changes a sent total, which makes it the likeliest source of a dispute.

## 7. Estimates

- **IN:** draft, sent, approved, converted, rejected and cancelled, with expired derived (`app/Models/Quote.php` L205–217).
- **Wave:** draft, saved, sent, viewed, accepted, converted and expired ([estimate status](https://support.waveapps.com/hc/en-us/articles/38404610747668-Understand-an-estimate-status)).
- **FB:** the client or the owner accepts, then the owner converts to an invoice by hand.

**Recommended:** `draft | sent | accepted | declined | converted`, with expired derived from `validUntil`. The client accepts on the link, and converting copies the lines into a draft invoice that records its estimate.

## 8. Credit notes and write-offs

- **Stripe:** a credit note reduces an open invoice. On a paid invoice it is refunded, credited to the customer's balance, or recorded as settled outside Stripe. Uncollectible keeps the amount for bad-debt reporting ([overview](https://docs.stripe.com/invoicing/overview)).
- **IN:** cancelling zeroes the balance and keeps a backup of it, so the cancellation can be reversed.

**Recommended:** a write-off is a status that keeps the amount. Void and reissue covers most of a small owner's corrections. The credit note waits until one is needed.

## 9. Tax and currency

- **IN:** three tax slots per line and three on the invoice, plus a tax-inclusive flag (`app/Helpers/Invoice/InvoiceSum.php`). Rounding takes its precision from the client's currency.
- **IS:** a compound-tax flag on each tax type (`app/Models/TaxType.php`).
- **FB:** currency is a client setting that new documents copy, and one invoice can override it ([currency](https://support.freshbooks.com/hc/en-us/articles/217212017-How-do-I-change-my-Client-s-Currency-and-Language-)).

**Recommended:** each invoice carries its own currency, copied from the client. Up to two taxes per line, not compounded, priced exclusive of tax. Money is stored as integer minor units.

## 10. What users complain about

- **Rounding.** IN rounds lines and documents differently, so they can differ by a cent ([#4370](https://github.com/invoiceninja/invoiceninja/issues/4370)). A v4 → v5 migration shifted totals by 1–2 cents, and paid invoices stopped matching their payments ([forum](https://forum.invoiceninja.com/t/total-amounts-of-several-invoices-are-not-the-same-in-invoice-ninja-v5-after-migration-from-v4/12062)). A quantity with 6 decimals broke a 2-decimal export ([#13539](https://github.com/invoiceninja/invoiceninja/issues/13539)).
- **Payment drift.** A payment posted twice doubled the balance due ([forum](https://forum.invoiceninja.com/t/payments-posting-twice-and-balance-due-is-doubled/3759)). Applied credits counted revenue twice ([#2730](https://github.com/invoiceninja/invoiceninja/issues/2730)).
- **Recurring.** IS's skipped period, in § 5.

**Recommended:** one rounding rule, tested: round each line to the currency's precision, then sum. Payments are the source of truth. Put unique keys on the invoice number, on (schedule, period) and on the payment's idempotency key.

## 11. What BigCapital does that ours do not (read 2026-12-24)

BC is a full double-entry accounting product. It was read, not run, and set
beside Dueday and thod.

**License:** AGPL, and every `EE/` folder is under a separate commercial
license. Take the idea, never the code. The `EE/` files were not opened.

### 11.1 A closing date

- **BC:** `TransactionsLocking/guards/TransactionsLockingGuard.ts` holds a `lockToDate`, for everything or per group (sales, purchases, financial), with an optional unlocked window inside it. Creating, editing and deleting a dated document all ask it, and an edit asks for the **old date and the new one**, so nothing is moved out of a closed month.
- **Dueday:** a sent invoice stays editable (its Q3) and the accountant's export reads live columns, so a quarter's figures can change after they were handed over.
- **thod:** an expense's reversal is dated on the expense's own day (2026-12-24), so an edit or void of an old expense rewrites that month.

**Recommended:** one "books closed through" day on the business row. Every write that carries a business date is refused on or before it, on the old date and the new. In thod a correction to a closed month is then a reversal dated today.

### 11.2 Stripe's fee and the payout

- **BC:** `StripePayment/CreatePaymentReceivedStripePayment.ts` deposits a card payment in a "Stripe clearing" account, not in the bank, because Stripe pays out days later and net of its fee. No code recording the fee itself was found.
- **Dueday:** `Payment.amount` is the gross and the fee is recorded nowhere, so the exported payments never add up to a bank deposit.

**Recommended:** record the fee of each card payment and refund, and the payout it left in, from Stripe's balance transactions. Export both.

### 11.3 Bank reconciliation

- **BC, matching:** `BankingMatching/` ties one or more bank lines to one or more documents whose amounts agree, best guess first by amount and then by date. A pending bank line cannot be matched, because the feed replaces it when it posts.
- **BC, rules:** `BankRules/` is an ordered list of conditions on description, payee and amount that suggests a category. The first match wins.
- **BC, finishing:** `BankingReconciliation/commands/FinishBankReconciliation.service.ts` takes the statement's ending balance, requires the difference to be zero, and links each cleared entry to one reconciliation. A linked entry cannot be changed until the reconciliation is undone.
- **thod:** its Q22, unanswered.

**Recommended:** start with a statement CSV, not a bank feed. Compare whole cents exactly: BC sums floats and accepts a match up to 0.01 off.

### 11.4 Cash and accrual reports

- **BC:** each ledger row carries a `basis`, and one that is both carries none. `PaymentReceived/commands/PaymentReceivedCashGL.ts` recognizes the invoice's income, tax and discount in the proportion that was paid, on the day of the payment.
- **Ours:** thod's reports are accrual only. Dueday's tax export goes by the invoice's issue date, which is accrual.

**Recommended:** ask the accountant which basis they file on before building anything. In whole cents a proportional split needs a remainder rule: the last payment takes what is left.

### 11.5 Ours is already the better one

- **Money:** whole cents, where BC has `decimal(13,3)` columns, float sums and tolerances.
- **History:** thod's entries are immutable and corrected by reversal. BC deletes and rewrites a document's entries when it is edited (`Ledger/LedgerStorage.service.ts` `deleteByReference`).
- **Balance:** thod's `postEntry` refuses an entry that does not sum to zero. BC's shared `commit` does not check. Its manual journals are checked on their own.
- **Not needed yet:** multi-currency gain and loss, inventory cost layers, warehouses, branches.
- **Small, worth a look:** BC pauses a recurring schedule after five failures in a row. Dueday tries again every hour with no end.
