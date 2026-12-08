---
id: ksite-cutover
status: proposed
dated: 2026-12-04
---

# Plan — moving Kobami's client sites onto `@kobami/ksite`

**Status: PROPOSED. Q1–Q8 are ruled (Q5 by the overnight probe, `FJS-D2491`). The rest of the owner's 2026-12-06 rulings, and which sites are in and out, are in `fjs-prototypes/ksite/docs/cutover/by-package.md` § Rulings. Phase 0.1 is next.** Do not cite as behavior — see `VERIFYING.md`.

**The goal is site-kit's goal for every client** (`site-kit-plan.md`): a client site is its `content/` folder and two version numbers, and an engine fix reaches all of them as a bump. Done means the legacy template at `~/code/KOBAMI/SITES/ksite` is archived because no live site builds from it.

**The method is hops.** Each phase moves a few sites end to end, all the way to live, and its job is to find the kinks. Each kink becomes one of two things: code in `ksite port` / `ksite grade`, so the next site doesn't hit it, or an `FJS-###` row. A hop is finished when the sites are live and the hand steps that were left are written down. The measure across hops is **hand steps per site**, which should fall toward zero before the waves in Phase 6 start.

This plan restates neither of the papers it sits on: `site-kit-parity.md` is what the engine lacks, and `site-kit-plan.md` is how site-kit got built. Its Phase 6 ("a block moves when a site that is moving names it", `FJS-D607`) is where block work from this plan lands.

## The fleet, measured 2026-12-04

Every git repo under `~/code/CLIENTS/*/` was checked for a `site/package.json` naming Routify, which marks a legacy ksite. 99 sites qualify. "Touched" means a commit since 2025-12-04.

| Generation | Stack | Sites | Touched | Theme lives in |
| --- | --- | --- | --- | --- |
| 0.5.x | Svelte 5.36, UnoCSS | 46 | 39 | `content/settings/theme.scss` |
| 0.4.x (uno) | Svelte 5.16, UnoCSS | 8 | 4 | `src/` (no `theme.scss`) |
| 0.0–0.4 (windi) | Svelte 3, WindiCSS | 45 | 17 | `src/` |

- **Already on site-kit:**
  - **Luminous Heart:** ported in `fjs/`, never cut over.
  - **kobami.com:** on vendored 0.6.0 tarballs. Its production release waits on `FJS-D2132`, which settles which host a static App claims as its custom domain.
  - **alpinemaids:** a WordPress port; its step 1 is done.
- **The template:** legacy is at 0.5.58 and still taking commits; busybeemaids moved today. The port forked at about 0.5.52.
- **Hosting:** every 0.5 site deploys to Cloudflare Pages through a deploy hook and ships `functions/api/event.js`, the Plausible proxy and lead fallback. Sierra's `functions:` (`FJS-1540`, closed) is the counterpart.
- **Blocks:** the preset has 21 of legacy's 75 blocks. Here is how many of the 46 0.5 sites name each unported engine block that the most sites use:

  | Block | Sites |
  | --- | --- |
  | Services | 45 |
  | Faqs | 45 |
  | LeadForm | 39 |
  | SitePages | 34 |
  | SocialRatings | 32 |
  | List | 32 |
  | CallToAction | 30 |
  | Trust | 29 |
  | Process | 27 |
  | Track404 | 25 |
  | Features | 24 |
  | BlogPosts | 20 |

  Some of those names resolve to `content/blocks/*.md` rather than to a `.svelte` block. Measuring that split is Phase 0.3's job.

## Open questions

- ~~**Q1 — Where does a converted site deploy?**~~ **Answered 2026-12-04 (`FJS-D2482`): C — a Worker per site.**
  - **A** — the same Cloudflare Pages project, with the build command switched to site-kit and the root switched to `fjs/`. No DNS change, and rollback is switching the root back.
  - **B** — a Basecamp static App, the way kobami.com's test camp works. This waits on `FJS-D2132`, the custom-domain ruling; it is the way back in for a later host-move plan.
  - **C** — a Worker per site.
  - **Recommend A** — one variable per hop. Moving the engine and the host together means a broken site has two suspects, and every client's DNS becomes part of the hop. A host move can be its own plan once the engine is everywhere.
- ~~**Q2 — Where do clients install `@kobami/ksite` from?**~~ **Answered 2026-12-04 (`FJS-D2483`): B, through GitHub Packages. `@kobami/ksite` stays private, and every site's build carries a read token.** This is part of `site-kit-plan.md` 5.4, the real publish.
  - **Only a registry gives an upgrade with no copy.** `FJS-D988` makes it the only place a version range exists, so the answer is a registry.
  - **`@frontierjs/site-kit` isn't in question.** It is framework code in the public repo and goes to public npm like the other publishable packages.
  - **Whether to show Kobami's template is a business call, so the owner rules it.** The `@kobami` npm scope's owner is still unestablished (`FJS-D988`).
  - **A** — public npm: drop `"private": true`. Anyone can then read the 75-block template; each client's content stays in its own private repo.
  - **B** — a private registry: npm private scope or GitHub Packages. Every Pages project carries a read token, set by one scripted loop, and the template is exposed only if that token leaks.
  - **C** — URL tarballs (`FJS-D1568`'s `packages.frontierjs.com` path) or tarballs vendored in each repo. Every bump rewrites 99 `package.json` files, and a vendored repack needs a new name (`FJS-4267`). That is the copy this plan exists to remove.
  - **Recommend A or B; never C.** Pick between A and B by whether the template is meant to be private.
- ~~**Q3 — Which sites make up hop 2?**~~ **Answered 2026-12-04 by the owner: whiteglove, taleen and harmonyhome, as recommended.** These are the census's smallest late-0.5 sites with no custom blocks:

  | Site | Version | Pages | Theme lines | Last touched |
  | --- | --- | --- | --- | --- |
  | whitegloveprimecleaning | 0.5.39 | 80 | 135 | 2026-08 |
  | taleencommercialcleaning | 0.5.48 | 95 | 271 | 2026-09 |
  | harmonyhometc | 0.5.45 | 93 | 348 | 2026-11 |
  | betterwayacct | 0.5.29 | 78 | 140 | (not a cleaning company) |

  **Recommend** whiteglove, taleen and harmonyhome: two quiet sites and one that is active.
- ~~**Q4 — What may change in legacy while the move runs?**~~ **Answered 2026-12-04 by the owner, as recommended.** **Recommend:** fixes only, each one mirrored into the preset in the same week. Every legacy feature added during the move widens the gap for every site that hasn't moved yet.
- ~~**Q5 — How does a WindiCSS site move?**~~ **Answered 2026-12-06 (`FJS-D2491`): A — extend `ksite port` to read their source.** 45 sites, 28 of them untouched for a year.
  - **A** — extend `ksite port` to read their source.
  - **B** — `site-kit fetch` the live site into content, the way alpinemaids did, then restyle onto the preset.
  - **C** — retire the dormant ones rather than port them.
  - **Recommend B** — `site-kit fetch` reads the rendered site, so it doesn't care which generation built it, and alpinemaids already proved it on a site with no ksite source at all. A teaches the converter a fourth dialect for sites that are mostly dormant. Phase 5 times both on one site before this is ruled.
  - **First measurement, overnight 2026-12-05, one site (thecleaningladies.ca, 0.4.8, WindiCSS, 83 routes).** `fjs-prototypes/ksite/docs/cutover/` holds the evidence; the site's `Q5.md` is in `~/code/CLIENTS/thecleaningladies/thecleaningladies.ca-fjs/`.
    - **A:** about 5 minutes and 3 hand fixes. Green, all routes, `_redirects` identical, tags carried. Unstyled, because its theme lives in `src/themes/*.scss` (about 1,200 lines), which `ksite port` does not read.
    - **B:** about 6 minutes and 3 hand fixes. Green, 83 of 83 routes, images kept. But it's a flat dump with no header, nav or footer, the lead widget is lost, the page overflows sideways, and settings and tags exist only because they were copied from A.
    - **This contradicts the recommendation above.** The probe recommends A plus a `src/themes` converter stage, which it estimates (unmeasured) at 2–4 days, one-off, for every pre-0.5 site.
 C is a business call for the owner, made per site from Phase 0.2's list.
- ~~**Q6 — Who signs off a cutover?**~~ **Answered 2026-12-06 by the owner, as recommended.** **Recommend:** a clean `ksite grade` plus the owner looking at the side-by-side report before the domain moves to the Worker. The client is told nothing unless something they can see changed.

- ~~**Q7 — What builds and releases each site's Worker?**~~ **Answered 2026-12-04 (`FJS-D2484`): A — Basecamp releases it, the way fjs.maverickmade.tech is a Worker released through Basecamp. Basecamp holds the token and the Cloudflare credentials once, and all 99 sites show up in one panel.** `FJS-D2482` makes each site a Worker; something has to build it on a push and hold the GitHub Packages token.
  - **A** — Basecamp releases it, the way fjs.maverickmade.tech is a Worker released through Basecamp. Basecamp holds the token and the Cloudflare credentials once, and all 99 sites show up in one panel.
  - **B** — Cloudflare Workers Builds, connected to each repo, with the token set per Worker by a scripted loop.
  - **C** — `site-kit deploy` from a laptop with wrangler, the way legacy's `deploy-site.js` runs today.
  - **Recommend A** — 99 sites want one place that says which version each one runs and what failed. B spreads that across 99 sets of build settings, and C keeps no record at all. Basecamp already releases a static site as a Worker.

- ~~**Q8 — Who owns a static page's head defaults?**~~ **Answered 2026-12-05 (`FJS-D2485`): A — Sierra: `document.titleTemplate`, the description falls back to the app's `description`, a canonical comes from `siteUrl` and the route, and `og:*` mirrors the title, description and front-matter `image`. The preset only maps `seo_titleAll`/`seo_description` onto them.** Every ported page lacks a meta description fallback, a canonical link, `og:*` tags and the `seo_titleAll` suffix, and so does Luminous Heart (`fjs-prototypes/ksite/docs/cutover/gotchas.md` § A1). Sierra's prerender reads only `head()` and page front matter.
  - **A** — Sierra: `document.titleTemplate`, the description falls back to the app's `description`, a canonical comes from `siteUrl` and the route, and `og:*` mirrors the title, description and front-matter `image`. The preset only maps `seo_titleAll`/`seo_description` onto them.
  - **B** — the preset: site-kit gains a per-page `head(page, settings)` seam a preset fills, and Sierra only calls it.
  - **C** — the converter writes the description and the suffixed title into every page's front matter. Canonical and `og:*` stay missing, and a business rename edits every page.
  - **Recommend A** — Sierra already owns the title, description, robots and the sitemap from `siteUrl`. A canonical is a fact of `siteUrl` plus the route, and every static Sierra site needs one. Next.js puts the same pair (`title.template`, `metadataBase`) in the framework.

## Phases

### Phase 0 — Groundwork

Goal: the tools each hop uses, and a host and registry that work, before any client changes.
Done when: `ksite census` and `ksite grade` run; a throwaway Worker, released by Basecamp (`FJS-D2484`), serves a site-kit build with `/api/event` answering on a spare hostname; and `@kobami/ksite` installs from GitHub Packages inside that build.

- [ ] 0.1 `ksite census <clients dir>`: the table above as a command. For each site it reports generation, version, page count, theme lines, custom blocks, which blocks it names that the preset lacks, the date it was last touched, its deploy hook, and which Cloudflare account holds its zone; a Worker's custom domain needs the zone on the Worker's account. Output goes to `fjs-prototypes/ksite/docs/census.md`.
- [ ] 0.2 Cross the census with the client list in Basecamp. The owner marks each site live, dormant or retired, and Q5's C is decided from this list.
- [ ] 0.3 Split the block census into `content/blocks/*.md` names and `.svelte` blocks, so the forecast of block work is real. `FJS-D607` still orders the actual work: a block moves when a site that is moving names it.
- [ ] 0.4 `ksite grade <legacy site> <new site>`, grown from Luminous Heart's `port/shots.mjs` and `dom.mjs`. It builds and serves both sites and walks the union of their sitemaps, comparing:
  - status;
  - the head: title, description, canonical and robots;
  - JSON-LD types;
  - the link set;
  - `_redirects`;
  - screenshots at 390 and 1280, with lazy images scrolled into view (see the Luminous Heart memory) and a pixel diff;
  - a lead-form post, captured by a stub.

  It writes one report the owner can read.
- [ ] 0.5 The real publish: `site-kit-plan.md` 5.4, behind the owner's go. site-kit goes to public npm and `@kobami/ksite` to GitHub Packages (`FJS-D2483`).
- [ ] 0.6 Hosting proof (`FJS-D2482`): ksite's own site deploys as a throwaway Worker released by Basecamp, from git with bun and a GitHub Packages token. Sierra's `functions:` output answers `/api/event`, which needs a Worker entry in front of the static assets where Pages read `functions/` itself. `_redirects` is honored, and a spare hostname serves it.
- [ ] 0.7 `fjs-prototypes/ksite/docs/cutover.md`: the runbook for one site. It covers port, grade, hand fixes, moving the custom domain from the Pages project to the Worker, rollback (the domain goes back to Pages, which stays up for a release), and a week of watching. Each hop rewrites it.
- [ ] 0.8 Post Q4's legacy rule in legacy's `CHANGELOG.md` and its `CLAUDE.md`.
- [ ] 0.9 Move the `ksite-buildout` skill and discovery-prep's ksite auditor to the preset's shape (`theme.css`, `content/routes`, site-kit's dialect). A new client built on the legacy shape is one more site to move.

### Phase 1 — Hop 1: Luminous Heart goes live

Goal: one real client served by site-kit. It's already ported, so this hop finds the kinks in cutting over, not in porting.
Done when: luminousheartportal.com is served by its Worker, `ksite grade` is clean against the live legacy site, a test lead arrives through the new form, and Plausible shows seven unbroken days.

- [ ] 1.1 Re-port from legacy's current content with `ksite port`, then re-grade.
- [ ] 1.2 Fix what the grade finds. Each fix goes to `ksite port`, the preset or an `FJS-###` row, never only into the site.
- [ ] 1.3 Move the domain to the Worker and watch it for seven days. Delete the Pages project one release later.

### Phase 2 — Hop 2: three small 0.5 sites

Goal: the first sites ported from scratch with the tools; Q3 picks them.
Done when: all three are live with clean grades, and the third site needed fewer hand steps than the first, with the count written under each step.

- [ ] 2.1 Site one
- [ ] 2.2 Site two
- [ ] 2.3 Site three

### Phase 3 — Hop 3: five heavy 0.5 sites

Goal: the blocks and themes the census ranks highest. That means theme files over 800 lines and sites that name LeadForm, Services, Faqs and SocialRatings, plus one site that isn't a cleaning company (betterwayacct or kidworks), to test what is generic.
Done when: five are live, and those blocks are in the preset with their own tests.

- [ ] 3.1 Pick the five from the census, then one step per site

### Phase 4 — Hop 4: the 0.4 generation

Goal: `ksite port` reads a site whose theme lives in `src/` and whose Svelte is 5.16. That covers eight sites; port one alone, then the rest.
Done when: one 0.4 site is live and the converter handles the generation without hand steps.

- [ ] 4.1 One 0.4 site, alone
- [ ] 4.2 The other seven

### Phase 5 — Hop 5: one WindiCSS site, both ways

Goal: answer Q5 by measuring, on one site that 0.2 marked live.
Done when: that site is live, and Q5 is ruled using the hours each way took.

- [ ] 5.1 Port it with an extended `ksite port`, timed
- [ ] 5.2 Fetch it with `site-kit fetch` and restyle, timed
- [ ] 5.3 Rule Q5 and cut the better one over

### Phase 6 — Waves

Goal: the remaining sites in waves of five, ordered by the census. One session per site, following the runbook.
Done when: every site 0.2 marked live is on the preset.

- [ ] 6.1 Write the wave list from the census; each wave adds its own steps here

### Phase 7 — Retire legacy

Goal: nothing builds from the legacy template.
Done when:
- `~/code/KOBAMI/SITES/ksite` is archived;
- legacy `site/` folders and deploy hooks are deleted one release after each site's cutover;
- the `[ACTION]` lines in legacy's `CHANGELOG.md` have nobody left to read them.

- [ ] 7.1 Archive legacy and delete each site's `site/` and deploy hook
