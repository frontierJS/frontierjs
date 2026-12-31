---
id: site-kit-server
status: proposed
dated: 2026-12-23
---

# Idea — site-kit owns the server half of its editor, and three apps run it

**Status: PROPOSED.** Dated 2026-12-23. Phase 1 and Phase 3 are built: Mojo
and Basecamp run on them in their own trees, not deployed. ELA is not. Do not cite this file as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-23): Elite Lawn Care will want to edit their
website from ELA, the app Kobami builds for them. site-kit ships the Edit button
and the on-page editor. The API they talk to exists twice, in Basecamp and in
Mojo, and ELA would make a third. So the API becomes part of site-kit, and
**Basecamp, Mojo and ELA each install it and run it themselves**.

## What the tree has

Read 2026-12-23.

| Piece | Basecamp | Mojo | site-kit |
| --- | --- | --- | --- |
| The editor on a preview, its sign-in client | — | — | `src/editor/` |
| What may be edited, and how an edit is applied | — | wraps it to admit `.mesa` | `src/editable.js` |
| Git core: draft branch, save, merge, revert | `domain/site/site-checkout.ts` | the same file, changed | — |
| Drafts service: 18 methods there, 20 in Mojo | `services/drafts/` | `services/drafts.service.ts` | — |
| Ask, preview, publish, and their three jobs | `domain/site/`, `jobs/site-*` | the same, changed | — |
| Where a build runs | Outpost, over `/site/preview` and `/site/publish` | throwaway containers (`domain/build/run-build.ts`) | — |
| The site's row | `App`, kind `static` | `Site`, one file per client | — |
| Who may edit | `AppEditor` | `Grant` | — |

Mojo's copy is about 4,100 lines of API code. Lines that differ between the two,
comments included: `site-checkout.ts` 253, `site-ask.ts` 319, `site-preview.ts`
215, `site-publish.ts` 269, the drafts service 720.

**The copies are three weeks apart and each already lacks something the other
has.** `FJS-D2465` named the drift as the price of copying.

| Only in Basecamp | Only in Mojo |
| --- | --- |
| A checked SVG upload (`FJS-D2595`, `checkedSvg`) | An editor's key that reaches one site (`drafts:site:<address>`) |
| | A preview that reads `ready` only once its address serves the build (`await-address.ts`) |
| | Any git host, and a repository the app holds itself |
| | A client's own `.mesa` components (Mojo 10.4) |

## The shape

New entry points in `@frontierjs/site-kit`. Nothing a client site imports today
changes.

| Entry | Holds | Imported by |
| --- | --- | --- |
| `./server` | `siteDrafts()`, a Junction plugin: the drafts service, the git core, Ask, preview, publish, the three Caravan jobs | the three apps |
| `./server/cloudflare` | A pasted Cloudflare token checked against its account; apart, so only an app that uses it installs conduit | Mojo and ELA |
| `./server/docker` | The container builder and the Ask box, with their Dockerfiles and wrapper | Mojo, and ELA if Q3 says so |
| `./screens/*.mesa` | A site's status, drafts, publish and history, and the sign-in page the editor's popup opens | Mojo and ELA |
| `./schema.lite` | `Site` and `Deployment`, appended to an app's schema as `lackey.lite` is | Mojo and ELA |

```ts
app.configure(siteDrafts({
  sites,                       // the seam below
  dir, env, publicUrl,         // the clones, the secrets git must not inherit, where Edit goes
  builder,                     // one commit built and uploaded; answers its address
  ask: (site) => stream,       // a connection to Claude on the app's key, or why not
  components: true,            // admit .mesa; Basecamp leaves it off
  formKit: { package, guide }, // a kit whose guide an ask about a form is given
  draftWaiting: (event) => n,  // who is told a draft is ready; absent, `ready` refuses
  observers: { published, previewed },  // told after the fact; a throw is logged
}))
```

**`sites` is the one seam between the engine and an app's rows.**

| Call | Answers |
| --- | --- |
| `open(id, me)` | The site and the caller's role, `edit` or `publish`, or null. Null is a 404 that says nothing about the site |
| `list(me)` | The sites the caller may edit |
| `people(ids)` | Names and emails, for a commit's author and a history |
| `system(id)` | The same site with its git and Cloudflare credentials, for a job |
| `releases(id)` | Where a release is queued, started, stepped and finished |

- `./schema.lite` comes with the implementation of `sites` over it, so Mojo and
  ELA write only who is asking (`caller`, 1.4). Basecamp installs no model: it implements `sites` over
  `App`, `AppEditor` and its own `Deployment`.
- The id is opaque to the engine. Mojo's is `<account>.<site>`, because its sites
  live in one file per client; ELA's and Basecamp's are plain ids.
- ELA's tenancy is `strategy row`, so its copy of `Site` gains
  `accountId`. The fragment is appended, not imported, for that reason.

**What stays in each app:** accounts, people, who holds which role, mail,
branding, and everything that is not the site (leads, reports, billing).

## Hazards, named now

- **A client site installs site-kit too, and must never load the server.** The
  files sit on its disk; no site build may import them. `caravan`, `litestone`,
  `claude` and `auth` are optional peers, as `junction` is now, so a site does
  not install them. A test proves both (§ The nine, 9).
- **An editor is older than its server.** A site carries the site-kit it was
  built with, and the server is the app's. Every method the editor calls keeps
  accepting the last released editor's arguments, or a site has to be rebuilt
  before its owner can edit it. `test/server/released-editor/` tests it.
- **The editor posts to `<origin>/drafts` with no `apiPrefix`.** The plugin
  answers that path whatever the app's prefix is.
- **The editor opens `/sites/<id>/edit/` on the app's origin** (`handoff.js`).
  An app that mounts the screens mounts them there.
- **The app stores a client's Cloudflare token and a Claude credential**, and
  its volume holds the site's repository. An app that holds the only copy of a
  repository owes a backup of it (Mojo 11.2), proven by a restore.
- **ELA installs published packages.** It gets nothing here until site-kit is
  released and ELA's pins are raised, and an editor fix reaches it the same way.
- **Mojo is live on one client** (alpinemaids.com). Its trial week is over
  (owner, 2026-12-23), so the extraction can start and Mojo can be redeployed
  on it once its tests and drives pass.
- **Basecamp's Ask is not Mojo's.** It runs Claude Code in the API's own process
  with the workspace's API key (`domain/site/site-ask.ts` `askDraft`), and Outpost
  has no part in it. `ask` is a seam with two implementations, as `builder` is.
- **A photo save is larger than Junction's 256 KB default.** Mojo sets
  `http.maxBodySize` to 10 MB and ELA sets nothing, so its photo saves would be
  refused. The preview's origin also has to pass the app's CORS: ELA allows
  every origin today, and Mojo asks `isPreviewOrigin`.
- **A build and an Ask can overlap.** Mojo caps an Ask's container at 2 GB, and
  Basecamp's Outpost builds on chartered as well. One build at a time does not
  bound the memory; builds and Asks share one queue in ELA.

## What this changes in what is ruled

- `FJS-D2465` (copy it) is reversed by Q1.
- `FJS-D921` and `FJS-D2464` said which **app** holds owner editing. Each app
  still holds its own sites, credentials and grants; the code is site-kit's.
- **Elite's site is held by ELA, so it is not in Mojo.** Mojo's plan says it is
  every Kobami client's portal; a client with an app of their own is the
  exception. Kobami's staff work on that site from ELA, and its leads stay in
  ELA, where its estimator already sends them.

## Open questions

- ~~**Q1 — Where the server half of the editor lives.**~~ **Answered 2026-12-23 (`FJS-D2597`): B — in `@frontierjs/site-kit`, as entry points of its own.**
  - **A** — copied per app, as `FJS-D2465` has it.
  - **B** — in `@frontierjs/site-kit`, as entry points of its own.
  - **C** — a new package, `@frontierjs/site-editor`.
  - **Recommend B.** site-kit already owns the editor, its sign-in and the editable set, so the owner exists. `FJS-D2465`'s argument for one owner stands, and its case against a package was a missing second consumer: ELA is the third. C splits one protocol across two packages, so a method and the button that calls it would be two releases.
- ~~**Q2 — Whether ELA runs the engine or calls Mojo's.**~~ **Answered 2026-12-23 (`FJS-D2598`): A — each app runs it locally.**
  - **A** — each app runs it locally.
  - **B** — a remote mode: ELA shows the screens and passes calls to Mojo.
  - **Recommend B.** It keeps the Docker access, the repository, the Cloudflare token and the Claude credential out of the app that holds a client's customers and payments. It costs a sign-in between two apps, which nothing has yet.
- ~~**Q3 — Where ELA's site builds run.**~~ **Answered 2026-12-23 (`FJS-D2600`): B, proven in Phase 0 first.** ELA is on chartered, a server with about 2 GB of memory free. Mojo's build of a 109-page site took its server to 2.0 of 3.9 GB in use; Elite's has 140 pages.
  - **A** — Mojo's arrangement: the host's Docker socket relayed into ELA's volume. Whoever can write that socket is root on the server, so a hole in ELA is a hole in everything beside it.
  - **B** — a rootless Docker daemon under a user of its own, its socket handed to ELA. A hole in ELA reaches that user and no further. Nobody has run the build box this way.
  - **C** — the Outpost already on that server, which builds sites for Basecamp today. It takes orders signed by its Basecamp only, so ELA would ask Basecamp, which is Q2's remote call by another route.
  - **Recommend B, proven in Phase 0 first.** It is A without the root. If it does not run, the choice comes back here rather than falling to A on a server with real customer data.
- ~~**Q4 — Who in ELA may edit and publish the website.**~~ **Answered 2026-12-23 (`FJS-D2599`): A — an administrator does both, and nobody else sees it.**
  - **A** — an administrator does both, and nobody else sees it.
  - **B** — a grant per person, `edit` or `publish`, as Mojo has.
  - **Recommend A.** Elite has one site and few administrators. `roleOf` is one function, so B is added later without touching the engine.
- ~~**Q5 — Which Claude credential ELA's Ask runs on.**~~ **Answered 2026-12-23 (`FJS-D2601`): A — an Anthropic API key.**
  - **A** — an Anthropic API key.
  - **B** — a Claude Code login, as Mojo has.
  - **C** — none: ELA starts without Ask.
  - **Recommend A.** It is paid per use and separate from a person's login, on a server that holds a client's customers. Mojo's one recorded real Ask cost 1.3 cents, and it is a key of its own with its own spend limit, not the one ELA's other features use.
- ~~**Q6 — Whether the server half is TypeScript in a JavaScript package.**~~ **Answered 2026-12-23 (`FJS-D2602`): A — TypeScript, in site-kit's server folder only; the rest of site-kit stays JavaScript.**
  - **A** — TypeScript, in site-kit's server folder only; the rest of site-kit stays JavaScript.
  - **B** — converted to JavaScript.
  - **Recommend A.** `FJS-D2440` ruled Lackey the same way: the move stays a move. B rewrites about 4,100 lines whose behavior must not change.
- ~~**Q7 — Where Elite's repository lives.**~~ **Answered 2026-12-23 (`FJS-D2603`): A — a private GitHub repository under `kobamisites`, with a token that reaches only it.**
  - **A** — a private GitHub repository under `kobamisites`, with a token that reaches only it.
  - **B** — held by ELA, as Mojo holds Alpine's. Mojo's backup and restore then move into site-kit too.
  - **C** — Cloudflare Artifacts, git hosting in Elite's own Cloudflare account, generally available since 2026-12-10. The free plan caps a repository at 32 MB, and Elite's content is 133 MB, so it needs Workers Paid. A push is capped at 64 MiB, so the first load is split. A git token lasts a year at most, so ELA would have to renew it. A's token may expire too: `kobamisites`' own policy sets how long it lasts, and it has not been read.
  - **Recommend A.** The owner leaned to it on 2026-12-23 and asked about C. The engine takes any https git address, so C stays open for later, when a client should own their own repository.

## The plan

### Phase 0 — Prove what is unknown

Goal: the two answers that could change the shape.
Done when: Q3 is ruled on a measurement, and Elite's site builds clean from git.

- [x] 0.1 Run Mojo's build box against a rootless Docker daemon: a cold build, a warm build, an Ask, and what each can reach.
  - **Done 2026-12-23: it works, with one change to the runner.** Tried in a throwaway Ubuntu 24.04 machine (a container running systemd) on the owner's computer, not on chartered. Two users: one with ELA's uid, 400005, and `sitebuild`, which owns the daemon and nothing else. Uploads went to the stand-in `wrangler`. The scripts are `fjs-prototypes/mojo/docs/measure/rootless-build-box/`.
  - **The change: files are streamed, never shared.** Mojo's runner bind-mounts the checkout and runs as the app's uid. Rootless refuses uid 400005 outright (it maps 65,536), and through a folder both can write, the app cannot delete what a build made. A tar into a Docker volume and a tar back out fixes both, the output is owned by the app, and `BUILD_BOX_VOLUME` is no longer needed. The site's cache becomes volumes.
  - **Times:** Alpine (110 pages) 41 s cold, 18 s warm. Elite (141 pages, content as it stands, on Alpine's packages) 100 s cold.
  - **Memory:** Alpine's build peaked at about 900 MB, Elite's at 1.4 GB. Under a 1 GB cap one Elite build passed and one was killed, so the cap is 1.5 GB and builds run one at a time. The idle daemon holds 330 MB. That is most of the 2 GB chartered was last recorded as having free: measure it there before 2.2.
  - **Ask:** the container runs with every limit Mojo sets, reads and edits the content, and its edit comes back. It ran Claude Code to the model's refusal of a fake key, not a real Ask.
  - **What a hole in the app reaches:** with the socket and `--privileged -v /:/host`, it could not read `/etc/shadow`, the app's home or a neighbor's file, nor write to the host. It still reaches the daemon itself: every site's volumes, and the Cloudflare token of an upload in progress.
  - **The network is open until the server closes it:** a build's container reached another app on the host. Mojo's firewall rules match its bridge, which a rootless daemon does not have. Rules on `sitebuild`'s own traffic closed it and left npm reachable.
  - **A server's setup needs:** `uidmap`, `docker-ce-rootless-extras`, lingering for `sitebuild`, and on Ubuntu 24.04 an AppArmor profile for `rootlesskit`, which the test did without.
- [x] 0.2 Finish Elite's port (`CLIENTS/elitelawncare/myelitelawncare.com-fjs`): `PortalFrame` and `BlogPosts` are empty, the live site gained `/update-card` on 2026-12-11, and the folder is not a git repository.
  - **Done 2026-12-23** (`16232ca`, local, no remote). A fresh clone installs, builds 142 pages in about a minute and passes `port/verify.mjs` (46 checks in Chrome, everything outside faked). It pins Alpine's framework tarballs (`3abd6a895`) and a newer ksite (`6982868`), because the older one draws no quote form in a page's hero.
  - **More was missing than the plan said:** 15 blocks were empty, not two, and the phone strip, veteran bar, stats row, page intros, blog sidebar and `/sitemap/` were gone. Titles, headings, links and image counts now match the live site on every page but `/sitemap/`, which is broken on live.
  - **A block with a script is `.mesa`:** the portal, the job application, the tip form and the blog list are, so 2.1's `components: false` keeps them out of an owner's reach.

### Phase 1 — Move Mojo's code into site-kit

Goal: one implementation, with Mojo running on it and nothing changed for its client.
Done when: Mojo's `domain/site`, `domain/build`, drafts service and site jobs are gone, its API tests pass against `siteDrafts()`, and `verify:edit` and `verify:website` pass.

- [x] 1.0 Commit Mojo's working tree (24 changed files on 2026-12-23, and `await-address.ts` and the rootless scripts untracked), so the move starts from a commit.
- [x] 1.1 The git core and `sites`, with Mojo's checkout tests moved beside them. The server folder joins `tsconfig.json`'s `include`, and the TypeScript lists in the root `CLAUDE.md` and `.claude/rules/code-style.md` (Q6). 
  - **Done 2026-12-23, in site-kit only.** `server/checkout.ts`, `repository.ts` and `sites.ts`, 22 tests. Mojo switched over in 1.2.
  - **A repository the app holds itself stays in Mojo**, with its backup and restore: the core is handed an address and never asks who holds it, and ELA's is on GitHub (`FJS-D2603`).
  - **The core is a factory,** `siteCheckout({ dir, env })`, where each copy read its folder and its secrets from the app's own globals. An ask is handed `.mesa` files only with `components`. Mojo's `formKitGuide` is `packedFile`, which names no package.
- [x] 1.2 The drafts service, the handoff and the three jobs, with Basecamp's SVG upload and Mojo's Cloudflare token check.
  - **Done 2026-12-23, and Mojo runs on it, not deployed.** Mojo's copies are deleted (about 4,000 lines) and what it fills in is `api/src/domain/site/sites.ts` and `api/src/core/site-drafts.ts`. Its API tests pass, as do its real-container run and `verify:website`, `verify:accounts` and `verify:leads`. `verify:edit` passes but for one check, `FJS-4960`, which is accepted and clears when kobami.com is rebuilt on a current junction.
  - **The plugin is `siteDrafts`.** The app hands it a `builder` that answers an address, and the engine owns the wait until that address serves the commit, so Basecamp gains it.
  - **The engine takes no container's shape.** `builder` gets `exportTree(into)`, not a folder, and `ask` answers a box and its one credential per site, or why there is none.
  - **Telling people is the app's.** `draftWaiting` answers how many were told, and without it `ready` refuses; a release or a preview that ended is an observer's, whose throw is logged.
  - **The form kit's name came out of the engine** as `formKit`, and the marker file is `site-build.txt`.
  - **Mojo's release record did not move.** It is the write half of `Releases` over Mojo's `Deployment`, so it moves with the model in 1.4.
- [x] 1.3 `./server/docker`: the builder, the Ask box, both images. Files are streamed (0.1), so one builder serves Mojo's daemon and a rootless one. No name in it says Mojo. The app passes Ask's credential in, and the engine reads none from the environment, where Mojo lets a Claude Code login win over a key; a test proves only the passed one reaches the box.
  - **Done 2026-12-23, and Mojo runs on it, not deployed.** `dockerBox({ name })` in `server/docker/`. Its tests pass on a rootful daemon, on a rootless one (`docker:29-dind-rootless`), and through a `socat` relay set up as Mojo's server has it. Mojo's own API tests, its end-to-end build of kobami.com, `verify:website` and `verify:edit` pass, but for the one check `FJS-4960` accepts.
  - **One `name` derives the images, the network, the volumes and the containers.** Mojo's is `mojo`, so the network its server's firewall closes keeps its name. A site's cache starts cold once, because it moves from a folder to volumes.
  - **The box builds its own images**, tagged by the hash of their folder, so one cannot be missing or older than the site-kit that uses it. Mojo's `setup.sh` no longer builds any.
  - **`AskBox.prepare` answers the way back.** An ask's edits have to come out of the volume again, and a failure there fails the ask instead of reading as "changed nothing".
  - **For 2.2:** `memory: '1536m'` is the cap 0.1 measured. One build at a time is not here: nothing in the box queues.
- [x] 1.4 `./schema.lite`, the `Sites` over it (Mojo's is `api/src/domain/site/sites.ts`), and its `fli` install, under `package-model-drift`. Mojo adopts it with no migration that moves data.
  - **Done 2026-12-23, and Mojo runs on it, not deployed.** `db/site.lite`, `siteModels()` in `server/site-models.ts`, and `fli site-kit:install`. Its tests run it as ELA would: one database, row tenancy, an administrator of one account refused the other's site.
  - **The gates ship at administrator with no policy**, which is ELA's rule as it stands (Q4). Mojo lowers them and keeps its own policies: shipping its claims would have an app state its roles twice.
  - **An app writes one function, `caller(me)`**, not `roleOf` alone. It answers the caller's own client and their role together, because reading a site as the system would skip ELA's tenancy.
  - **Mojo calls it once per client file**, and adds only the address that names the file, its grants and the repositories it holds.
  - **`Deployment.previewUrl` is now `url`**, since a live release's address was in it too. It is a rename in place; Mojo's `tenants-apply.ts` cannot bring it to an existing client file, so a deployed one is renamed by hand or made again (owner, 2026-12-23: Mojo is not in use and may be rebuilt).
  - **`package-model-drift` read `db/schema.lite` alone**, so Mojo's copy in `db/tenant.lite` was never compared. It now reads every `.lite` in `db/`, and passes over Basecamp's own `Deployment`.
  - **For 2.1:** the tenant column goes on `Site` alone. `Deployment` is scoped through its site.
- [x] 1.5 The screens, over the kit, with the app's own words passed in.
  - **Done 2026-12-23, and Mojo runs on them, not deployed.** `SiteScreen` and `EditorSignIn` in `screens/`. Mojo's two route files went from about 570 lines to about 50, and its `verify:website` passes unchanged.
  - **The app's words are one name, `team`** ("someone at Kobami"), and one yes or no, `technical`: whether this person reads git and build output. Its own tabs go inside `<SiteScreen>`.
  - **`drafts.site` is new:** the site's name, the caller's role and where it is live. The page asked an app's own service for those and guessed `publish` for a person with no grant. Mojo's `accounts.liveAddress` is gone; its accounts page asks `drafts.site` too.
  - **For `sites` implementers (3.1):** `SystemSite` gained `domain` and `Release` gained `url`.
  - **For 2.3:** ELA's sign-in page ignores `?next=`, so a signed-out person pressing Edit would land on ELA's home. It has to follow it, as Mojo's does. Kobami's staff need `technical`, or nobody can record the first release.
- [x] 1.6 The boundary test and the old-editor test (§ The nine, 9). The old-editor test starts from an editor built after `FJS-D2534`: older ones are not supported for now (owner, 2026-12-23, `FJS-4960`).
  - **Done 2026-12-24.** `test/boundary.mjs` builds a site against a copy of the package with no `server/`, no `screens/` and none of the peers only they use.
  - **The old editor is the real one:** 0.0.2's bundle, kept in `test/server/released-editor/` with its own Junction client and driven in Chrome over `siteModels()`. A replay of written-down requests would have missed `FJS-4960`, which was the client's reading of an answer.
  - **It fails after a release that changed `src/editor/` or Junction's client** until that release's editor is frozen, one command.
  - Every method but `sites` and `redeem` is refused to a person `sites.open` does not answer for, read off the service, so a new one is held to it.
- [x] 1.7 Release site-kit. 0.0.8 is out (2026-12-31), its editor frozen. If `src/editor/` or Junction's client changed since the last release, freeze the new editor after the tag: `bun test/server/released-editor/freeze.mjs` in `packages/site-kit`.

### Phase 2 — ELA

**Ask here waits for [`ask-on-the-api.md`](ask-on-the-api.md)** Phase 2, which
replaces Claude Code and its container: Anthropic does not let a product pay for
its users' Claude Code. Everything else in this phase can go first.

Goal: Elite edits and publishes their website from ELA.
Done when: a drive signs in to ELA as an administrator, opens the preview, edits a sentence on the page, asks for a change, publishes both to a `workers.dev` address, and reverts.

- [ ] 2.1 The plugin, the two models with `accountId` on `Site`, `caller` (Q4), the `/drafts` path and a request limit a photo fits. `components` is off to start.
- [ ] 2.2 The rootless daemon on ELA's server (0.1), after its free memory is measured, with a 1.5 GB cap and one queue for builds and Asks.
- [ ] 2.3 A Website entry in ELA's menu, over the screens.
- [ ] 2.4 Elite's repository (Q7), a backup and a proven restore if ELA holds the only copy, a warning before its git token lapses, and its own Cloudflare account.
- [ ] 2.5 The domain moves only when the portal, the card page and the estimator are proven on the new site.

### Phase 3 — Basecamp

Goal: the second copy is gone.
Done when: Basecamp's `domain/site`, drafts service and site jobs are deleted, and its `drafts.test.ts` passes over `sites` a builder that calls Outpost, and its own `ask`.

- [x] 3.1 `sites` over `App`, `AppEditor` and `Deployment`, the Outpost builder, and an `ask` that runs in Basecamp's process on the workspace's key. Two things the engine has no place for yet: Basecamp grades its drafts methods at VISITOR, not USER, and keeps an `apiKey` row for each key a preview signs in with.
  - **Done 2026-12-31**, `basecamp/api/src/domain/site/`: `sites.ts`, `site-release.ts`, `cloudflare.ts`, `site-drafts.ts`. The engine moved for it, in `site-kit/docs/CHANGES.md`: any signed-in caller, `recordKey`, a `site` queue, `cloudflare` asked once a build, `siteBranch`, and it settles a preview that died.
  - A publish now waits on the same queue as previews, so Basecamp's runs three at once.
  - A key issued on Basecamp's API keys screen no longer offers `drafts`: a scoped key reaches only the site its scope names, which only a preview's sign-in mints.
  - Its screens are still its own. Moving them onto `screens/` is not in this plan.
- [x] 3.2 Delete the copy.
  - With Claude Code in Basecamp's image (`FJS-D2110`), `CLAUDE_BIN`, and the cli's `contentPrompt`.

## The nine (`decision-rules`, answered before any edit)

1. **Origin** — one fewer. A site's content still has one origin, its repository.
2. **Concept** — no new noun. *Draft*, *preview*, *publish*, *Ask* and *builder* are in use.
3. **Complexity** — the problem's: three apps edit sites, and they differ in where the site's row is and where a build runs. Those are the two seams, and nothing else is an option but `components`.
4. **Predictability** — better: the editor behaves the same in all three, and a fix lands once.
5. **Derived** — a draft list is the branch list, and a preview's state is what its build answered, as now.
6. **Owner** — site-kit, which already owns the editor and the editable set. Mojo and Basecamp stop owning a translation of its protocol.
7. **Boundary** — `sites` and `builder`, typed. The engine never reads an app's tables, and an app never runs git.
8. **Failure** — a bad release now reaches three apps instead of one. Each app installs a release when it chooses to, and a failed build still leaves the live site and the branch alone.
9. **Silence** — *stays true:* a site build loads no server code; the last released editor works against the current server; every write passes `sites.open`. *What fails when it stops:* a site build in site-kit's tests whose module graph is searched for `server/`; a test that replays the released editor's calls; the drafts tests, run once per implementation of `sites`. Built in 1.6; the drafts tests run over a `Sites` in memory, and the released editor's over `siteModels()`.

**Adjudication:** *preservation vs. evolution*. Two working copies are not a
reason to keep two. Tier: Assessment (`IDEAS/`).

**Graded by hand.** The skill was not loadable from the session that wrote this,
so the nine were answered from `PHILOSOPHY.md` § V directly.

## Not in this file

- **A remote mode**, unless a client's app cannot hold a build box. Q2 has the argument.
- **Leads, reports and forms.** They are Mojo's (Phases 5, 6 and 12) and ELA has its own.
