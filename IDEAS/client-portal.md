---
id: client-portal
status: proposed
dated: 2026-12-03
---

# Idea — maid.tech is every client's portal, and each client's site lives in their own Cloudflare account

**Status: PROPOSED.** Dated 2026-12-03. Nothing here is built. Ruled: Q1 (reopened to B), Q2 (moot), Q4, Q5, Q6, Q9 and Q10 (`FJS-D921` amended, `FJS-D2461`–`FJS-D2465`). Open: Q3, Q7, Q8 and Q11. Do not cite this file as describing behavior — see `VERIFYING.md`.

**Redirected later the same day, by the owner: the portal is a new repo, codename *Mojo*, broadened to any kind of client.** The maid.tech port stays as it is for now, and may still go ahead as a straight port. Read "maid.tech" below as Mojo wherever it means the portal.

The owner's direction (2026-12-03): **maid.tech becomes the portal for every Kobami client**, not only cleaning businesses. A client signs in once and sees their leads, their reports and their website, edits the site, previews a draft and publishes it, and never meets git or Cloudflare.

The same day's rulings set the shape:

- **Each client has a Cloudflare account of their own**, holding their site and their DNS zone (`FJS-D2462`, `FJS-D2463`).
- **Client sites do not go through Basecamp.** maid.tech holds each client's token beside the editing and deploy code, and takes Basecamp's site module as its reference (`FJS-D2464`, amending `FJS-D921`).

This file says what maid.tech takes on, where a site builds, and in what order.

## What the tree already does

Read 2026-12-03.

**maid.tech (`fjs-prototypes/maidtech`), ruled in its Q6 (`docs/plan-done.md` § Q6, R-Q6a–g):**

- The census found 100 sites (95 live, on 88 accounts). 96 are ksite repositories on GitHub (`kobamisites/<domain>`) and 82 carry a Cloudflare Pages deploy hook. Pages is deprecated (`site-hosting.md`).
- `pages` is a mirror of `site/content/` with 9,355 rows on 84 sites, edited by 1–13 accounts a month from 2025-05 to 2026-08.
- The port's ruling: "the app is its EDITOR and PUBLISHER, never its host". It ports:
  - `Site`: domain, repo, branch and `deployHook @secret`
  - `Page`: `pages.save` commits through the GitHub API, compare-and-set on the blob `sha`
  - `Deployment`: a publish is a row, and the job posts the Pages hook and never learns whether the build passed
- **A page is code** (R-Q6): 268 text files on 78 sites hold a `<script>`. A site's build runs whatever its repository holds.
- Legacy maid.tech already kept **a Cloudflare token per client**, for DNS (`services/integrations/providers/`).
- **It already serves the hard part for client sites.** alpinemaids.com's booking form is `embeds.maid.tech/BasicLead.js`, and the lead widgets wrote 109,632 responses on 135 accounts.

**Basecamp's owner editing (`packages/basecamp`, `owner-editing.md` Phases 1–4 built)** is the reference maid.tech takes:

- `services/drafts` serves sites, list, files, read, save, arrange, photo, ask, publish, history, revert, handoff and redeem: about 2,000 lines with `domain/site/*`.
- **`site-checkout.ts` (700 lines) is the git core.** A draft is the branch `draft/<slug>` on the remote, and the clone is only a cache. Each save is one commit pushed there, publish merges through a temporary index with no working tree, and revert is that merge run backwards (`FJS-D1227`–`FJS-D1229`).
- The grant is a (user, site, `edit` or `publish`) row (`FJS-D1230`). The preview signs in through a one-time handoff (`FJS-D1357`). Ask runs Claude over the draft (`FJS-D1424`).
- **What does not carry over** is the rest of its imports: Outpost's executor, the edge provider, the workspace's credentials and the release record.
- **site-kit already owns the content side**, shared whichever app serves it: the editor UI (`src/editor/`), `applyEdit`, `formOf` and the editable set (`FJS-D1226`).

**KOS (`KOBAMI/kos`)** is the agency's operations app, where Kobami staff work. It imports clients and leads from maid.tech (`MT_API_URL`).

## Prior art

Researched 2026-12-03, five passes, from vendor docs. A claim a pass could only read through a search summary or a third party is marked *(unconfirmed)*. Every Webflow row is secondary, because its help center refused the fetches. The git-backed editors (Decap, Tina, CloudCannon, Netlify Visual Editor, Sanity, Framer, Webflow Editor) are in `owner-editing.md` § Prior art and are not repeated.

### Agency builds, client edits

| Product | Account and billing | What the client may edit | Approval | How the agency's portal reaches the editor |
| --- | --- | --- | --- | --- |
| **Duda** | The agency, billing through its own Stripe ([billing](https://www.duda.co/features/client-billing-features)) | About 28 per-site flags. `LIMITED_EDITING` edits text, not design ([permissions](https://developer.duda.co/reference/client-permissions-object)) | Withholding `PUBLISH` | A 2-minute SSO link for one customer and site ([SSO](https://developer.duda.co/reference/authentication-get-sso-link)) |
| **Webflow** | The client pays, and the site stays in the agency workspace *(secondary)* | Content editor role: no structure, styles or code *(secondary)* | An editor branches and a reviewer merges ([branching](https://help.webflow.com/hc/en-us/articles/46651751861139-Page-branching), *secondary*) | Editor white-labeling ended in 2026 *(unconfirmed)* |
| **Wix Studio** | Transfer, or the client becomes Billing Manager ([payment](https://support.wix.com/en/article/wix-studio-letting-clients-pay-for-premium-plans-via-a-payment-request)) | Content Mode ([client invite](https://support.wix.com/en/article/wix-studio-inviting-a-client-to-join-a-site)) | A role permission | Child accounts by API (beta) |
| **Framer** | Transfer, or a paid Content Editor seat | Design, Content and Deploy are separate ([roles](https://www.framer.com/help/articles/member-roles-and-permissions/)) | *Finish Editing* emails whoever can publish ([help](https://www.framer.com/help/articles/on-page-editing/)) | — |
| **CloudCannon** | The agency's | Editable regions | Opening a pull request and merging it are separate permissions ([permissions](https://cloudcannon.com/documentation/developer-reference/permissions/)) | — |

### Home-service and SMB platforms

- **Jobber Websites** is self-serve over fixed sections, with no custom code. Publishing waits on a review of up to 3 business days and needs a Marketing Suite permission. The site's form is the CRM's own request form ([help](https://help.getjobber.com/en/articles/website-marketing-tools/)).
- **Housecall Pro** builds the site for the client, and after launch an edit goes through Support ([help](https://help.housecallpro.com/en/articles/8058145-websites-by-housecall-pro)). Scorpion and Hibu mostly take edit requests too ([Hibu](https://hibu.com/blog/marketing-solutions/what-you-get-with-a-hibu-one-smart-site)).
- **Yext** lets the client edit fields, which wait in "Changes Pending Review" until an administrator approves ([help](https://help.yext.com/hc/en-us/articles/57410748669595-Updating-Your-Site-or-Pages-Site)).
- **ServiceTitan** carries the campaign from the visit to the booked job and on to Google Ads ([Scheduling Pro](https://help.servicetitan.com/docs/scheduling-pro-integration-with-marketing-pro-ads)).
- **A portal's home is leads**, the inbox and call recordings ([Hibu dashboard](https://hibu.com/site/performance-dashboard)), and site editing is one tab.
- **AI editors keep history and restore** ([GoDaddy Airo](https://www.godaddy.com/help/backup-and-restore-with-airo-ai-builder-42967)). Durable invented testimonials with no warning ([review](https://cybernews.com/best-website-builders/durable-ai-website-builder-review/)).

### A product app over a hosting platform

- **The product app keeps the tenant, a site↔tenant↔hostname row and the UI**, including the DNS records to show the customer. The platform owns deployments and certificates ([Vercel KB](https://vercel.com/kb/architecture/multi-tenant-platforms)).
- **The app reads status live** rather than mirroring it ([Cloudflare for SaaS](https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/getting-started/)).
- **Netlify's claim flow** is the precedent for a site in the user's own account: the platform creates it under its team, and the user claims it into their own account ([guide](https://developers.netlify.com/guides/deploying-sites-from-ai-tools/)).
- **Rate limits:** the Cloudflare API allows 1,200 requests per 5 minutes. GitHub allows 80 content-creating requests a minute and 500 an hour ([GitHub](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)).

### Cloudflare Workers Builds (Q11)

- **It connects a Worker to a GitHub repository and builds on push** ([builds](https://developers.cloudflare.com/workers/ci-cd/builds/)):
  - **The production branch** deploys a new version.
  - **Every other branch** runs a preview build, by default `wrangler versions upload`. It answers a commit preview URL and a stable per-branch alias.
- **An API lists a Worker's builds** with status, outcome and branch. Getting one build by id returns its `preview_url` ([API](https://developers.cloudflare.com/api/resources/workers_builds/subresources/builds/)).
- **Limits, Free plan:** 3,000 build minutes a month, 1 concurrent build, a 20-minute timeout, 8 GB of memory. Paid: 6,000 minutes, then $0.005 a minute ([limits](https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/)).
- **Bun is in the build image**, 1.4.4 by default and set by `BUN_VERSION` ([build image](https://developers.cloudflare.com/workers/ci-cd/builds/build-image/)).
- **A known bug:** a Worker's preview trigger can be missing even though the dashboard shows it enabled. Creating it through the API fixed it ([issue](https://github.com/cloudflare/workers-sdk/issues/15140)).

### What recurs

- **The client gets a content role** and the agency keeps layout, code and design, enforced by the server. Owner editing already draws this line (`FJS-D1226`).
- **Publish is a separate permission from edit**, and withholding it is the first approval lever (`FJS-D2461`).
- **The site's forms are the platform's own widgets**, so a lead arrives already attributed.
- **A draft is a branch, and its preview is that branch's build.**

## The shape

| Layer | Where | Owns |
| --- | --- | --- |
| **Portal and the editor's back end** | maid.tech | The client's account, people, plan and billing, leads, forms and widgets. The site's grant (`edit`/`publish`) and the preview's sign-in (the handoff, now maid.tech's own). Draft branches, publish (merge) and revert through git. Ask. Each client's Cloudflare token (`FJS-D2464`). A **Website** tab reads drafts, previews and build outcomes live from git and Cloudflare |
| **Editor UI** | site-kit, in the preview build | Unchanged: the Edit button on the preview (`FJS-D1225`) and `src/editor/`. Its writes go to maid.tech |
| **Content** | GitHub, `kobamisites/<domain>` | The site's one origin. A branch is a draft |
| **Build** | a build server, apart from maid.tech's API (Q11) | `site-kit build` in a throwaway container per job with the site's warm cache, then a `wrangler` upload of only what changed, with that one client's token |
| **Hosting** | the client's own Cloudflare account | The Worker, its versions and previews, and the DNS zone (`FJS-D2463`) |
| **Agency staff** | KOS | Building a site, the developer's side of the repository, and holding `publish` where the agreement says so |

**An edit, end to end:**

1. The client presses *Edit my site* in maid.tech.
2. maid.tech checks the grant, mints the handoff and sends the browser to the draft's preview, signed in.
3. A save goes to maid.tech, which commits it to `draft/<slug>` and queues a preview build. The page swaps the words at once (`FJS-D1399`) while the build runs, and the upload sends only the pages that changed.
4. *Publish* (the `publish` grant) builds the draft without `--preview`, deploys it, and only then moves the production branch to it. That is Basecamp's order (`FJS-D1229`), copied, so a failed build leaves both the live site and the branch where the last publish left them.
5. maid.tech records who published what, and the outcome.

### What this does not change

The site stays static, and git stays the content's origin (`site-hosting.md`, `FJS-D33`). The editable set stays `FJS-D1226`'s, and Ask stays inside it (`FJS-D1250` refuses added code). Production never carries the editor. A preview build stamps `data-fjs-loc` and carries the editor, and a production build does neither (`FJS-D838`), whoever runs it.

## Open questions

- ~~**Q1 — Who owns a client's edits, drafts and grants.**~~ **Answered 2026-12-03 (`FJS-D921`): Every precedent keeps drafts and deploys on the platform and tenancy in the product app (§ Prior art). **B** puts a second holder of the Cloudflare account and the git login into a customer-facing app, and reverses `FJS-D921`'s reason. **C** makes a third owner of one translation (Invariant 4) for a single consumer. `decision-rules`, 2026-12-03: B and C fail *owner*.**
  - **A** — Basecamp, as `FJS-D921`, `FJS-D1230` and the built drafts API have it. maid.tech is a client of that API.
  - **B** — maid.tech: move `domain/site/*` and `services/drafts` into the portal, with the Cloudflare and git credentials beside them.
  - **C** — extract a sites Rig that both apps mount.
  - **Recommend A.** Every precedent keeps drafts and deploys on the platform and tenancy in the product app. B puts a second holder of the Cloudflare account and the git login into a customer-facing app. C makes a third owner of one translation for a single consumer.
  - **Reopened the same day, now B.** Once each client has their own Cloudflare account (`FJS-D2462`), the owner moved the token and the deploy code into maid.tech (`FJS-D2464`), and `FJS-D921` is amended for client sites. How maid.tech takes Basecamp's code is Q10, and where builds run is Q11.
- ~~**Q2 — How a maid.tech person holds a Basecamp grant.**~~ **Answered 2026-12-03 (`FJS-D2464`): moot: client sites do not go through Basecamp, so no maid.tech person needs a Basecamp grant; the editor signs in to maid.tech itself.**
  - The owner first asked whether app peering (`FJS-D1188`) was the edge. It was, with one gap: peering makes the app the principal, so naming the client needed either **A** the person in the call bounded by the peer's role, **B** a signed actor claim (RFC 8693 `act`), or **C** maid.tech as an OIDC provider for Basecamp. Recommend A. Withdrawn when the code moved.
- **Q3 — What maid.tech's `Site`, `Page` and `Deployment` become.**
  - **A** — `Site` gains what a Worker-built site needs (the client's Cloudflare account, the Worker's name, the production branch, the token as `@secret`) and loses `deployHook`. `Page`, `pages.save` and `sites.sync` retire for the on-page editor once Phase 4 moves the site off Pages. `Deployment` stays as the record of a publish, its outcome read from the build rather than from a hook.
  - **B** — keep the file editor beside the on-page editor, for files the preview cannot reach (settings, menus).
  - **Recommend A, measured first.** B is two writers to one repository, exactly the race R-Q6 had to pin. Phase 0.2 reads which paths the 1–13 accounts a month actually saved. A path the on-page editor cannot reach goes on owner editing's own list (menus and collections are its 3.1), not to a second editor.
- ~~**Q4 — Approval before a client's change goes live.**~~ **Answered 2026-12-03 (`FJS-D2461`): A, with B's trigger named.**
  - **A** — withhold the grant: a client holds `edit`, Kobami holds `publish` where the agreement says so, and the rest publish themselves. "Undo is the review": publish, then revert.
  - **B** — a review step: *Submit for review* puts the draft in a state Kobami approves from KOS (Yext, Framer, CloudCannon pull requests, Jobber).
  - **Recommend A, with B's trigger named.** `FJS-D1230` already splits `edit` from `publish`. B's cheapest form is a notification to the `publish` holder (Framer's *Finish Editing*), which comes before any new state on the draft.
- ~~**Q5 — Hosting past Cloudflare's 500 Workers a paid account.**~~ **Answered 2026-12-03 (`FJS-D2462`): D — **each client has a Cloudflare account of their own**, and Kobami wires their site into it (owner, 2026-12-03). A client's account holds one site and its previews, so the cap never binds, and `FJS-D1221`'s Version URLs keep working on the client's own `workers.dev` subdomain.**
  - **A** — keep a Worker per site and spread sites across Cloudflare accounts.
  - **B** — Workers for Platforms: one script per site in a dispatch namespace. Its user Workers get no Version URLs.
  - **C** — one shared Worker routing by hostname (Vercel's shared project).
  - **D** — each client has a Cloudflare account of their own.
  - **Recommend A, and watch the count.** D was not on the list when the recommendation was written.
- ~~**Q6 — A client's own domain.**~~ **Answered 2026-12-03 (`FJS-D2463`): A, if Q5 is D.**
  - **A** — the client's zone lives in the client's own Cloudflare account, and its records are written with that account's credential. A domain whose DNS is at a registrar moves its nameservers there, on Cloudflare's free plan.
  - **B** — Cloudflare for SaaS custom hostnames in a Kobami zone: 100 included, then $0.10 each. It stays the fallback for a client who will not move their DNS, and Phase 0.3 counts how many that is.
  - **Recommend A, if Q5 is D.**
- **Q7 — Where a client's plan and billing live.**
  - **A** — maid.tech, which already holds the account and its plan in `meta`.
  - **B** — KOS, beside the agency's contracts.
  - **Recommend A** — the portal is where the client is, and KOS already imports accounts from maid.tech. Duda bills through the agency's own Stripe, and that is the shape.
- **Q8 — The portal's name for a client who is not a cleaning business.**
  - **A** — keep maid.tech.
  - **B** — the portal answers on a neutral Kobami host, with maid.tech one of its names.
  - **C** — decide at Phase 3's first non-cleaning client.
  - **Recommend C.** It is a product call, not an architecture one: one app can serve two hostnames, and nothing before Phase 3 depends on it.
- ~~**Q9 — Where a client's Cloudflare credential lives, and the deploy code beside it**~~ **Answered 2026-12-03 (`FJS-D2464`): C — **the deploy code moves to maid.tech**, beside the token, and Basecamp keeps only the git checkout and the build machine.** (raised by Q5 D; the owner: "that probably means we need to re-think where the logic is stored").
  - **A** — Basecamp holds it, per App, and `FJS-D1252` changes from "the workspace's account" to "the App's".
  - **B** — maid.tech holds it as an `Integration` `@secret`, and Basecamp asks for it over peering at the start of each job.
  - **C** — the deploy code moves to maid.tech, beside the token.
  - **Recommend A.** Against it: the owner then took client sites out of Basecamp altogether, so Q11 asks where the build machine is, rather than assuming Basecamp's.
- ~~**Q10 — How maid.tech takes Basecamp's owner editing.**~~ **Answered 2026-12-03 (`FJS-D2465`): C — **copy it**: maid.tech writes its own from Basecamp's as a reference, and Basecamp keeps its copy.**
  - **What is already shared:** site-kit holds the editor, `applyEdit`, `formOf` and the editable set. Only the server half is in question: the git core (`site-checkout.ts`), the drafts API, the grant and the handoff.
  - **A** — **move it.** maid.tech takes the drafts API, the grant, the handoff, Ask and the git core, and Basecamp deletes them. Basecamp keeps releasing its own static Apps (`releaseSite`), which never needed an editor. Kobami's own sites become portal sites like any client's, and frontierjs.com is edited in git by developers.
  - **B** — **extract the git core** (draft branch, save, merge, revert through a temporary index) into a framework package that maid.tech and Basecamp both mount, with each app keeping its own API and grant.
  - **C** — **copy it**: maid.tech writes its own from Basecamp's as a reference, and Basecamp keeps its copy.
  - **Recommend A.** One owner per translation (Invariant 4): C is two draft implementations that drift, each with its own refusal wording and race handling. B pays a package's cost for a second consumer that only exists if Basecamp keeps editing sites nobody else edits. "Share rulings, not code" is the rule between ported apps, not between two copies of one framework seam. If a second consumer appears, A becomes B by moving the same file again.
- **Q11 — Where a client site builds.**
  - **The owner's requirement (2026-12-03):** "we want editing and then previewing for clients to be fast". Build on a server, and let wrangler upload only what changed. The upload session takes a manifest of every file's hash and asks back only for the ones it does not already hold: "Unmodified files will not be returned in the `buckets` field" ([direct upload](https://developers.cloudflare.com/workers/static-assets/direct-upload/)). So after a one-sentence edit, only the pages it changed travel.
  - **That rules out Workers Builds and GitHub Actions for previews.** Each save would be a queued, cold build, with 1 concurrent build on Cloudflare's free plan and minutes, not seconds, of wait. Both remain options only for production.
  - **What stays true wherever the server is:** a site's build runs the repository's code, and 268 files hold a `<script>` (R-Q6). It must not run with maid.tech's database, its secrets or another client's token in reach.
  - **A** — **a build box apart from maid.tech's API.** maid.tech's job sends the repository, the branch and that one client's token to a build machine. Each build runs in a throwaway container (Basecamp's `FJS-D1251` shape, copied per Q10), with that site's warm cache mounted: the install cache and the last build's output. Then `wrangler versions upload` for a preview, or `deploy` for a publish.
  - **B** — **inside maid.tech's own container**, as a job beside the API. It is the fastest to start, and it runs a client's repository beside every other client's data and token.
  - **C** — **a warm container per site**, kept running on the build box between saves. It is the fastest rebuild and costs memory per active site. Without A's throwaway rule, one site's leftovers are the next build's inputs.
  - **Recommend A, and measure before choosing C.** The speed comes from the warm cache and the hash-diff upload, not from where the process sits. B buys the start of a container (well under a second) with the widest blast radius in the system. Phase 0.7 measures a save → preview on a real site, cold and warm. C earns its place only if A's warm number is still too slow. The page's own word swap (`FJS-D1399`) already shows the edit at once, so the build lands behind it.

## The plan

### Phase 0 — Measure

Goal: the numbers and the one end-to-end proof each open question waits on.
Done when: each step below has its finding written under it, and Q3 and Q11 cite them.

- [ ] 0.1 List every Kobami client with a site: maid.tech's `Site` rows, KOS clients, and `kobamisites/*` on GitHub. Note which are already site-kit (kobami.com, Luminous Heart, alpinemaids.com in progress) and which are still ksite on Pages or WordPress.
- [ ] 0.2 Read what clients edited through maid.tech's page editor. From the reference's commits on `kobamisites/*` by the app's login, count saves by path and by account for the last 12 months (Q3).
- [ ] 0.3 Find where each live domain's DNS sits: a Kobami Cloudflare zone, the client's registrar, or elsewhere (Q6's fallback).
- [~] 0.4 Count Workers per Kobami Cloudflare account — dropped: each client's account holds one site (`FJS-D2462`), so the cap no longer binds.
- [ ] 0.5 Read Basecamp's site module as the reference: which files carry over unchanged (the git core in `site-checkout.ts`), and which are Basecamp-bound (executor, edge provider, release record, credentials) (Q10).
- [ ] 0.6 Prove one client-owned Cloudflare account end to end, by hand:
  - how the account is created and Kobami given access (a member invite, or a partner API)
  - the narrowest token that reads builds, writes DNS and manages the Worker
  - one `site-kit build --preview` and `wrangler versions upload` into it with that token, then one production deploy
- [ ] 0.7 Measure a save → preview on alpinemaids.com (108 routes) and kobami.com: build cold, build with a warm install cache and last output, and `wrangler versions upload` after a one-sentence change (how many files travel, how long). These are Q11's numbers.

### Phase 1 — A client's account builds their site

Goal: a site-kit site builds on the build server and serves from its client's own Cloudflare account, previews included.
Done when: a build of `draft/test` answers a preview URL whose page carries the editor and its stamps, a production build deploys without them, and a second preview after a one-sentence change uploads only the changed files, within Phase 0.7's warm number.

- [ ] 1.1 The build job: a throwaway container with the site's warm cache, `site-kit build` (with `--preview` for a draft), then `wrangler versions upload` or `deploy` with that client's token alone (Q11 A, `FJS-D1251`'s shape copied).
- [ ] 1.2 Connect one real client (alpinemaids.com is the candidate) to its own account, Worker and zone.
- [ ] 1.3 The job's result: outcome, preview URL, files uploaded, seconds taken. maid.tech stores what the Website tab shows of it.

### Phase 2 — Drafts in maid.tech

Goal: the on-page editor saves to maid.tech, and a client publishes from their own preview.
Done when: a drive signs into maid.tech, presses *Edit my site*, lands on the preview signed in, saves a sentence (the commit is on the draft branch), and publishes. The production build deploys it, and a person with no grant is refused.

- [ ] 2.1 The git core, copied from Basecamp's `site-checkout.ts` per Q10 (`FJS-D2465`), with its tests copied beside it.
- [ ] 2.2 maid.tech's drafts service: save, arrange, photo, publish, revert, history, handoff and redeem, over the git core, with the grant checked on every write.
- [ ] 2.3 The grant: `edit`/`publish` per person per site, written by the account's admin (`FJS-D2461`).
- [ ] 2.4 The editor's API origin points at maid.tech, and the preview origins it may write from are the ones its build jobs recorded.

### Phase 3 — The Website tab

Goal: a client sees and acts on their site from maid.tech.
Done when: a drive shows the site card, the open drafts with their preview links and build state, the last publish and its outcome, and Publish and Revert, every value read at request time.

- [ ] 3.1 The Website tab in maid.tech's web.
- [ ] 3.2 The `publish` holder is notified when a client with `edit` only leaves a draft (`FJS-D2461`'s trigger).
- [ ] 3.3 *Connect Cloudflare*: the token is stored `@secret`, and the tab shows the account's name and nothing more.

### Phase 4 — Off Pages, one site at a time

Goal: every maid.tech site builds in its client's account, and the Pages hook is gone.
Done when: every live `Site` has a client account, a Worker and a passing production build. `deployHook`, `Page`, `pages.save` and `sites.sync` are deleted, and a drive publishes one migrated site from the Website tab.

- [ ] 4.1 The recipe for a ksite-on-Pages site: the client's account, a Worker connected to the same repository, the zone moved, the DNS swapped. Proven on one low-traffic site.
- [ ] 4.2 The rest, in batches sized to GitHub's and Cloudflare's limits.
- [ ] 4.3 Cut `Site` and delete the Pages-era code (Q3).
- [~] 4.4 Basecamp deletes owner editing — dropped: Q10 ruled copy (`FJS-D2465`), so Basecamp keeps its own.

### Phase 5 — Forms and the hard part, served by the portal

Goal: a site's forms, address field and booking are maid.tech widgets that configure themselves by key.
Done when: a migrated site's lead form is one pasted script (`widget-loader.md`), a submission lands in maid.tech with its source and campaign, and a Plausible goal fires.

- [ ] 5.1 `widget-loader.md`'s Q1–Q4 ruled, then built in maid.tech's `widgets/`.
- [ ] 5.2 Attribution: UTM, referrer and click ids carried from the landing page onto the lead.
- [ ] 5.3 Address autocomplete proxied through maid.tech, its key restricted to maid.tech's own origin and never pasted on a site.

### Phase 6 — Ask from the portal

Goal: a client asks for a change in words and gets a draft.
Done when: a client's ask from maid.tech becomes a draft with a preview link, inside the editable set, and Revert undoes it.

- [ ] 6.1 maid.tech's assistant (Lackey, `in-app-agent.md`) gets a tool that runs an ask on the person's site.
- [ ] 6.2 An ask writes only `FJS-D1226`'s set and keeps `FJS-D1250`'s refusal of added code. A fenced folder for client blocks is a separate question, raised only after 6.1 has run on real clients.

## The nine (`decision-rules`, answered before any edit)

1. **Origin** — a site's content has one origin, its repository, and a draft is a branch there. maid.tech's `Page` mirror is a second origin for the same files, and Q3 retires it. **The draft code has two homes by ruling** (`FJS-D2465`): maid.tech's copy and Basecamp's. Each owns its own sites, and a fix in one is a fix owed to the other.
2. **Concept** — one new word, *portal*, which is maid.tech's product surface and not a model. The client's Cloudflare account is a credential on `Site`, not a noun.
3. **Complexity** — the problem's own. Edit, preview, publish, revert and ask exist. What is new is a build server of maid.tech's and a different home for the API.
4. **Predictability** — one editor and one publish path for a client and Kobami staff alike: a branch, its build, a merge. Two editors would be the surprise, and Q3 and Q10 remove them.
5. **Derived** — a draft's state is the branch list. A preview URL and a publish's outcome are what the build job answered, recorded once with the job.
6. **Owner** — maid.tech owns a client's site, from grant to publish, plus the account, billing, leads and widgets (`FJS-D2464`). Each client's Cloudflare account hosts their site and DNS. Basecamp keeps no client site. KOS owns the agency's work.
7. **Boundary** — the editor on a preview sends maid.tech a file, a location and the new text, and maid.tech decides the grant, the path rule and the branch. A preview holds a session and never a credential. A client's token reaches only that client's build job.
8. **Failure** — a publish touches a client's live site. The grant check runs on every write. A failed build leaves the live site and the production branch where they were (`FJS-D1229`'s order).
9. **Silence** — *stays true:* every edit and publish passes one grant check, in maid.tech. *What fails when it stops:* the moved `drafts` tests (Phase 2.1) and Phase 2's drive. maid.tech's `Deployment.create` is covered by nothing today, so Phase 2's drive is its first proof.

Adjudication: *batteries vs. smallness*. The build stays on a server of maid.tech's, because speed from save to preview is the product (Q11). Tier: Assessment (`IDEAS/`).

## Not in this file

- **Pins and threads on a preview** — `anchored-feedback.md`.
- **A client editing app UI, not a site** — `preview-branch.md`.
- **The hosted components' contract** (`<k-form>`, `<k-address>`) and the loader — `widget-loader.md`. Phase 5 cites it.
- **Self-serve signup that creates a client's account and site from a template** — after Phase 4, with its own file.
