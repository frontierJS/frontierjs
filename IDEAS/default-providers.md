---
id: default-providers
status: proposed
dated: 2026-12-21
---

# Default providers: what a new app stands on that FrontierJS does not write

**Status: PROPOSED.** Dated 2026-12-21. The rows were read from the tree on
2026-12-21, not run. The defaults in Q1–Q3 are ruled; nothing in the plan is
built. Do not cite this file as describing behavior. See `VERIFYING.md`.

**The ask** (owner, 2026-12-21): a business that generates its own CRM still
needs a reliable database, authentication, backups, security, email delivery,
payment processing, hosting, monitoring and data portability, and someone has to
provide them. FrontierJS does not have to provide them itself. It must have a
defined answer for each, and a recommended setup that a new app gets by default.

The doctrine is `PHILOSOPHY.md` § IV, *Batteries vs. smallness*, which says
it as a principle and names no vendor. The vendors are rulings: `FJS-D2573`
mail, `FJS-D2571` host, `FJS-D2572` bucket. **This file is the origin of the
rows.** The public page, `website/site/content/routes/direction/foundations.mesa`,
draws its tags from this table, and a source comment at its top names this file,
as `portable.mesa` names its sources.

The vendor is a **Provider** (`VOCABULARY.md`). A need with no vendor, because
the framework or the app's own database answers it, says *none* in that column.

## The nine needs

| # | Need | Default Provider | Owner in the tree | The exit | Today |
| --- | --- | --- | --- | --- | --- |
| 1 | Database | none: SQLite on the app's own disk | `packages/litestone`: WAL, `synchronous=NORMAL`, `busy_timeout`, STRICT (README § Convention decisions) | the `.db` file itself | built |
| 2 | Authentication | none: `@frontierjs/auth` rows in the app's own database | `packages/auth`: password, magic link, TOTP, OAuth, API keys; `conduit-oidc` for a company directory | the rows are the app's; nothing is held by a vendor | built. Passkeys are open (`packages/auth/PROJECT_STATE.md`). The scaffold's reset and verify hooks only log the link (step 1.1) |
| 3 | Backups | **Cloudflare R2** (`FJS-D2572`) | `litestone replicate` (Litestream); Basecamp's archives and `BackupDestination`; `conduit-s3` | any S3-compatible bucket; Backblaze B2 was the first one used live | built to a bucket. R2 never live; a restore never drilled on a real box (`backups.md` Phase 5) |
| 4 | Security | none: access rules in the schema, junction's defaults, Cloudflare in front | Invariants 6 and 7; junction CSRF and CSP (`FJS-D1192`); `THREATS.md` B1–B19; `fli deploy:doctor`; `build-check.js` | not a vendor | partial. Server hardening is `server-posture.md`, unbuilt; headers, CORS and rate limits have no grader (`go-live.md` row 2) |
| 5 | Email delivery | **Resend** (`FJS-D2573`) | `createResendMailer` in `packages/junction/src/mail/index.ts`; `conduit-resend`; `email-kit` for the markup | `createSmtpMailer`, or `conduit-postmark`, `-mailgun`, `-sendgrid` | the sender is built; `fli new` wires none (step 1.1); SPF/DKIM/DMARC has no grader (`go-live.md` row 13) |
| 6 | Payments | **Stripe**, for an app that takes money | `conduit-stripe`: intents, Checkout, refunds, saved cards, webhook signature | Stripe holds the card data, so the app holds references only (`PHILOSOPHY.md` Axiom 1) | connector built. Billing is app code in `example/`, not a package (`billing.md` Phase 7) |
| 7 | Hosting | **DigitalOcean** server running Basecamp and Outpost (`FJS-D2571`); DNS and static sites on Cloudflare | `conduit-digitalocean`, `packages/basecamp`, `packages/outpost`, `fli deploy`; `conduit-cloudflare` | `conduit-hetzner`; any SSH box through `fli deploy`; an app's blueprint is plain compose (`/direction/portable/`) | built. Zero-to-live on a real droplet never run (`zero-to-live.md` Phase 0) |
| 8 | Monitoring | none yet. Crash ping over ntfy, Basecamp alerts, Outpost heartbeat | `packages/notifications/crash.ts`; Basecamp `alerting.ts`; `box-health.md` | not a vendor | partial. No uptime monitor (`uptime-monitoring.md`), no error tracking, no logs off the box (`go-live.md` row 5) |
| 9 | Data portability | none: the SQLite file and the blueprint | `litestone export` / `backup`; `fli db:download`; Basecamp blueprint export and archive restore | the row is the exit | partial. A person cannot download an app's archive from a screen (`app-archives.md`) |

**Reading the table.** Rows 1, 2 and 4 are answered by the framework and the
app's own database, with no vendor. Rows 3, 5, 6 and 7 are a vendor, chosen
once here and swappable through the column *The exit*. Rows 8 and 9 are partly
answered and partly a gap, and the gap is named in its own file.

## Plan

### Phase 0 — The rows are true

Goal: every *Today* cell names a thing that runs, or an open box somewhere.
Done when: each *Today* cell cites a file, an `FJS-###` or a plan step, and was
read against the tree on the day it is cited.

- [ ] 0.1 Probe rows 3, 5 and 7 by running them: a Litestream replica to an R2 bucket, a Resend send through `createResendMailer`, `deploy:doctor` against a droplet (shared with `zero-to-live.md` 0.3)
- [ ] 0.2 File an `FJS-###` for each *Today* gap that has no id

### Phase 1 — Mail is wired from the first commit

Goal: an app made by `fli new --auth` sends its reset and verify mail.
Done when: a scaffolded app with `RESEND_API_KEY` set sends a reset email through
Resend, and with no key it logs the link as it does today; `generators-run.test.js`
asserts both.

- [ ] 1.1 The scaffold's `core/auth.ts` sends through `app.mail`, which is `createResendMailer` when `RESEND_API_KEY` is set and `createLogMailer` otherwise
- [ ] 1.2 `.env.example` names `RESEND_API_KEY` and `MAIL_FROM`

### Phase 2 — `fli new` writes the recommended setup

Goal: a new app names each default Provider's settings, and nothing runs that the
app did not ask for (`PHILOSOPHY.md` § III, *Declaration is a contract*).
Done when: `fli new` output lists one line per need, saying which Provider is wired
and which variables it reads.

- [ ] 2.1 `.env.example` carries the R2 replica variables, commented out until a server is named
- [ ] 2.2 `--template stripe` adds `conduit-stripe` with its webhook receiver, as `--template conduit` adds conduit today
- [ ] 2.3 The closing message of `fli new` prints the nine rows for the app it just made

### Phase 3 — Doctor checks each need

Goal: `fli deploy:doctor` says, per need, which Provider is configured.
Done when: `fli deploy:doctor --json` returns a row per need, and an unconfigured
need prints `warn` with the variable it is missing.

- [ ] 3.1 One doctor row per need, using `go-live.md`'s category words (rows 3, 5, 9 and 13 there)
- [ ] 3.2 A live-mode key check for Stripe and Resend (`go-live.md` 1.3)

### Phase 4 — Close the gaps that have no Provider

Goal: rows 8 and 9 stop saying *partial*.
Done when: each item below is built in its own file, and this table's cell is
updated from that file.

- [ ] 4.1 An uptime check (`uptime-monitoring.md`)
- [ ] 4.2 An unhandled error reaches a person, not only the log (`alerting.md`)
- [ ] 4.3 A person downloads an app's archive from a screen (`app-archives.md`)
- [ ] 4.4 Passkeys in `packages/auth`

## Open questions

- ~~**Q1 — Which mail provider a new app defaults to.**~~ **Answered 2026-12-22 (`FJS-D2573`): B — Resend: junction already ships `createResendMailer`, and the junction README's example uses it.**
  - **A** — Postmark: known for transactional delivery, and its inbound
    `Receiver` is built (`inbound-email.md`), so one Provider carries mail
    both ways.
  - **B** — Resend: junction already ships `createResendMailer`, and the
    junction README's example uses it.
  - **C** — SMTP, with no vendor named.
  - **Recommend A** — one Provider for mail in and out, chosen for delivery.
- ~~**Q2 — Which host a new app's server defaults to.**~~ **Answered 2026-12-22 (`FJS-D2571`): A — DigitalOcean: the most complete connector (servers, SSH keys, machine backups, reserved IPs), and the one `zero-to-live.md` targets.**
  - **A** — DigitalOcean: the most complete connector (servers, SSH keys,
    machine backups, reserved IPs), and the one `zero-to-live.md` targets.
  - **B** — Hetzner: cheaper per server, but `conduit-hetzner` is mostly
    unbuilt (`hetzner-host.md`).
  - **Recommend A** — B returns when `hetzner-host.md` is built.
- ~~**Q3 — Which bucket backups and Litestream default to.**~~ **Answered 2026-12-22 (`FJS-D2572`): A — Cloudflare R2: no egress fees, and Cloudflare already holds DNS and the static sites, so it adds no vendor account.**
  - **A** — Cloudflare R2: no egress fees, and Cloudflare already holds DNS
    and the static sites, so it adds no vendor account.
  - **B** — Backblaze B2: the first bucket used live with Basecamp backups.
  - **Recommend A** — R2 takes its first live run in step 0.1.

## Prior art

1. **The Twelve-Factor App, IV. Backing services**
   (<https://12factor.net/backing-services>): a database, a mail service or a
   bucket is an attached resource, named by configuration and swapped without a
   code change. This is the *exit* column.
2. **Rails 8, "No PaaS required"**
   (<https://rubyonrails.org/2024/11/7/rails-8-no-paas-required>): Solid Queue,
   Solid Cache and Solid Cable on the app's own database, and Kamal to deploy to
   a server you rent. Rows 1, 2 and 7 have the same shape here.
3. **Laravel's drivers** (<https://laravel.com/docs/mail>): one driver per need in
   `config/`, with a default named and the others a setting away, and the hosting
   sold beside the framework (Forge, Cloud).

All three name a default and let it be swapped. None says where a need goes when
nothing answers it. Here, rows 8 and 9 are written down as gaps. The URLs were
cited from memory and not fetched on 2026-12-21.

## See also

`go-live.md` (the pre-launch categories) · `zero-to-live.md` (row 7) ·
`backups.md` (row 3) · `billing.md` (row 6) · `alerting.md`,
`uptime-monitoring.md` (row 8) · `app-archives.md` (row 9) ·
`server-posture.md` (row 4)
