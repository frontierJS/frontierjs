---
id: client-workspaces
status: proposed
dated: 2026-12-04
---

# Idea — a client's Workspace on Kobami's Basecamp, and a dev mode they edit by asking

**Status: PROPOSED. Nothing new is built; it composes `preview-branch.md`
(slices 1–4 built), `demo-box.md` and `sandboxes.md`.** Do not cite this file
as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-04): Kobami builds FJS apps for clients, and a
client should be able to change their own app. It started as "give the client
a devbox" and narrowed in the same conversation to this:

- **One shared Kobami Basecamp, one Workspace per client.** It is the client's
  dev and sandbox space, and their production deploys go out from it.
- **The client rarely visits Basecamp.** Kobami works there on their behalf;
  the client uses the apps Kobami builds for them.
- **The client edits through the ask panel in a dev mode** — shift+alt-click,
  say what should differ. That is their preferred way of working.
- **The client sees no code and gets no IDE.** If Basecamp grows a basic
  viewer or editor, `editor-kit.md` may be enough for it.

So no client gets a devbox. The machine that runs their dev mode is Kobami's
(Q6), and a devcontainer is for Kobami's own builders (Phase 4).

## What the tree already has

| Need | Owner today | Where |
| --- | --- | --- |
| A client edits the UI on live data, never logs into Basecamp, submits a PR | the preview branch, slices 1–4 built 2026-10-10; slice 0 (a real client) never run | `preview-branch.md`, `packages/cli/core/vite-ask.js`, `vite-ask-client.js` |
| An edit run that can write only under `web/` | `askArgv({ edit })` | `packages/cli/core/ask-claude.js` |
| A tenant per client with its own servers | `Workspace`; `Server` carries one `workspaceId` | `packages/basecamp/db/schema.lite` |
| What a sandbox Workspace refuses by type | proposed, for strangers | `demo-box.md` § The gate |
| A sandbox copy of a tenant's data | ruled `FJS-D2467`–`FJS-D2469` (`strategy database` only, one per tenant, reset) | `sandboxes.md` |
| Static deploy to a workspace's Cloudflare account | `FJS-D1252` | Basecamp `edge`, `pages` services |

## Hazards, named now

- **A Workspace separates what each one sees in the UI, not what each can reach
  on the machine** (`shared-servers.md`): Outpost is root with the Docker socket,
  and a `bind` volume is a host path. Client apps run on a sandbox server apart
  from the box that runs Kobami's own apps, and a client Workspace refuses
  `bind` and `exposesPort`.
- **A dev server runs model-written code as the box's user** (Charter
  `docs/hosting.md` Q3). Two clients' dev modes in one process space can read
  each other's worktrees, so a hosted dev mode is one container per client (Q6).
- **A placeholder field in `meta` is unclassified** (Q5). Sierra writes a
  `Json` change as `{ $merge }` of the keys that moved (`FJS-D176`), so other
  keys survive; but nothing validates the value, and a phone number there is
  not `@personal`, so the audit trail logs it plainly (Invariant 7 redacts
  declared fields only). Kobami's PR that promotes it to a column classifies it.
- **A client admin can see Basecamp's own screens** (Q9): a branch diff, a
  release's commit. "No code for the client" covers those screens as well as
  the ask panel, and they are read by Kobami membership, as Q8 is.
- **Q1 A with Q2 A gives Kobami's Basecamp root on every client's production
  server.** One compromised Basecamp reaches them all; it belongs in
  `THREATS.md` once Q2 is recorded.
- **The ask panel shows a per-file diff** (`vite-ask-client.js` `diff()`). That
  is code on the client's screen (Q8).
- **Basecamp still cannot build an app from the client's own repo** without
  cloning the monorepo (`package-host.md` 3.2). Phase 1 waits on it.

## Open questions

- ~~**Q1 — Where a client's sandbox and dev space lives.**~~ **Answered 2026-12-04 (`FJS-D2472`): A — one shared Kobami Basecamp, a Workspace per client.**
  - **A** — one shared Kobami Basecamp, a Workspace per client.
  - **B** — a Basecamp per client, in the client's own cloud account.
  - **Recommend A.** One more tenant is a row, not a server (`demo-box.md`
    shape A). B is a fleet of Basecamps nothing indexes, and a box per client
    before any client needs one.
- ~~**Q2 — Which Basecamp controls a client's dedicated production server.**~~ **Answered 2026-12-04 (`FJS-D2473`): A — Kobami's, enrolled under the client's Workspace. A client who leaves has their box re-enrolled to a Basecamp of their own.**
  - **A** — Kobami's, enrolled under the client's Workspace. A client who
    leaves has their box re-enrolled to a Basecamp of their own.
  - **B** — the client's own Basecamp; Kobami's is sandbox only.
  - **Recommend A.** An Outpost enrolls against one Basecamp. B makes promotion
    to production cross between two Basecamps, which no code does.
- ~~**Q3 — What deploys a client app's static parts to the client's Cloudflare account.**~~ **Answered 2026-12-04 (`FJS-D2474`): A — Basecamp, from the Workspace's account (`FJS-D1252`). `FJS-D2464` stands for the sites Kobami builds in Mojo.**
  - **A** — Basecamp, from the Workspace's account (`FJS-D1252`). `FJS-D2464`
    stands for the sites Kobami builds in Mojo.
  - **B** — Mojo, for every client: Basecamp hands it the built output.
  - **C** — no Cloudflare in v1; every client app goes to the dedicated server.
  - **Recommend A.** The release record and the build are already in Basecamp.
    Only `site/` and a prerendered `web/` can go there; an `api/` needs the server.
  - **The line is the product, not the artifact** (owner, 2026-12-04). Basecamp
    is the power-user dev mode where any app is made; Mojo is a product for
    service businesses and their websites. An app in a Basecamp Workspace
    deploys every surface it has, a `site/` included, from that Workspace's
    account. A client of both products is connected in each, and two stored
    credentials for two products is not a duplicate.
- ~~**Q4 — The client's interface for changing their app.**~~ **Answered 2026-12-04 (`FJS-D2475`): A — the ask panel in dev mode only: no code, no IDE, no Basecamp login.**
  - **A** — the ask panel in dev mode only: no code, no IDE, no Basecamp login.
  - **B** — the ask panel, plus an `editor-kit` code viewer in Basecamp.
  - **C** — a hosted IDE (a devcontainer on Codespaces or a VM).
  - **Recommend A.** It is `preview-branch.md` § The design point 3 as written.
    `editor-kit` is for text (markdown, a mail body, a page field), which a
    client meets inside the app Kobami builds, not as a viewer over source.
- ~~**Q5 — A client asks for a change that needs the schema or the API.**~~ **Answered 2026-12-04 (`FJS-D2476`): A now, B after `sandboxes.md` is built.**
  - **A** — keep the preview branch's UI-only rule. Submit refuses the diff,
    and the refusal becomes a request to Kobami, carrying the client's words.
  - **B** — dev mode runs against a sandbox copy of the client's data
    (`sandboxes.md`), so a schema change is allowed and Kobami reviews the
    migration in the PR.
  - **Recommend A now, B after `sandboxes.md` is built.** A keeps dev mode on
    live data with no schema drift. "Add a field" is the most common ask a
    client makes, so A's refusal has to read as "sent to Kobami", never as "no".
- ~~**Q6 — Where a client's dev mode runs.**~~ **Answered 2026-12-04 (`FJS-D2477`): B — on the sandbox server, a container per client holding the worktree, the dev server and `claude`, opened from Basecamp.**
  - **A** — on the Workbench machine behind a tunnel, as slice 3's Open builds
    it today (`localMachineRefusal`). It is up only while Kobami starts it.
  - **B** — on the sandbox server, a container per client holding the
    worktree, the dev server and `claude`, opened from Basecamp.
  - **Recommend A for 0.1, then B.** A is slice 0 as written and needs no code.
    B is the only shape where the client edits when they choose, and it is
    `preview-branch.md` § Slice 5's fleet-machine host.
- ~~**Q7 — Whose key goes in a client Workspace's `providerKey` Secret.**~~ **Answered 2026-12-04 (`FJS-D2478`): C — a per-Workspace toggle allows or refuses Kobami's key, and the client can always enter their own, which wins when present. Kobami's key is resolved from Kobami's own Workspace at run time and never stored in the client's: a Workspace admin (Q9) can deploy an App that reads its Secrets.**
  `FJS-D2109` stands: the key is a Workspace Secret read through the
  `anthropicKey` resolver, because a camp serving clients cannot carry one
  operator key for all of them. What is open is whose key, and the budget.
  - **A** — Kobami's key, with a per-client budget the client cannot raise.
  - **B** — the client's own Console account's key.
  - **C** — a per-Workspace toggle allows or refuses Kobami's key, and the
    client can always enter their own, which wins when present. Kobami's key
    is resolved from Kobami's own Workspace at run time and never stored in
    the client's: a Workspace admin (Q9) can deploy an App that reads its
    Secrets.
  - **Recommend A.** The client is not a member (Q9) and asked for no account
    of their own; `preview-branch.md` § Slice 5 names the per-pin budget.
    B reopens for a client who wants the spend on their own bill.
  - **Amended 2026-12-04 (`FJS-D2478`):** per client plan, a Kobami superadmin
    creates a key dedicated to that client in Kobami's Anthropic account, with
    a spend limit, and stores it as their Workspace Secret, or stores none. The
    client's own key replaces it. A dedicated, capped key may sit where a
    client admin can read it, so nothing is resolved from Kobami's Workspace.
- ~~**Q8 — What the client sees after a run.**~~ **Answered 2026-12-04 (`FJS-D2480`): A, withheld by the server.**
  - **A** — the page reloads, a one-sentence summary of what changed, and Undo.
    The per-file diff is shown to Kobami members only.
  - **B** — the diff, as the panel shows it today.
  - **Recommend A, withheld by the server.** The ask route leaves the diff out
    of the stream for a principal who is not a Kobami member; hiding it in the
    panel is an affordance only (Invariant 6). Since a client is not a member
    (Q9), the route tells the two apart by the app's own principal level.
- ~~**Q9 — Whether a client is a member of their Workspace.**~~ **Answered 2026-12-04 (`FJS-D2479`): C — the client can be an admin of their own Workspace. The Workspace type's refusals (1.2) still bind them, and "a Kobami member" (Q8) means a member of Kobami's own Workspace, not an admin level.**
  - **A** — no: the Workspace has Kobami members only. The client's identity is
    their app's own account, which the ask panel already admits by
    (`preview-branch.md` § The design point 6).
  - **B** — a read-only member, to see deploys and bills.
  - **C** — the client can be an admin of their own Workspace. The Workspace
    type's refusals (1.2) still bind them, and "a Kobami member" (Q8) means a
    member of Kobami's own Workspace, not an admin level.
  - **Recommend A.** The owner expects them rarely to visit. B is a later
    addition, and billing may be Mojo's (`client-portal.md` Q7).
- **Q10 — May the ask panel run on Kobami's Claude key inside a client's app?**
  Anthropic's [Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
  page, read 2026-12-28, on running Claude Code in a product: "Customers may not
  pay for, resell, or intermediate Claude usage on their end users' behalf", and
  each end user signs in with a key or plan of their own, "unless we've mutually
  agreed otherwise". The panel starts the Claude Code program, and ELA's dev mode
  runs it on our key; `FJS-D2478` lets a client's plan do the same. An answer the
  owner was given on 2026-12-28 allows our own key for the Claude API and the
  Agent SDK, and says the rules change for Claude Code itself.
  Until this is ruled, ELA's panel is for system administrators only (owner, 2026-12-28).
  - **A** — ask Anthropic for written agreement, and give the panel to no more clients until they answer.
  - **B** — the client's own key only, which amends `FJS-D2478`.
  - **C** — a rebuild on the Claude API ([`ask-on-the-api.md`](ask-on-the-api.md) Phase 4). The Agent SDK is no way round: it is Claude Code packaged as a library.
  - **Recommend B** — the page's wording is plain, and a client's own key meets it today. A stays open beside it, for a client who should not need an Anthropic account.

## Plan

### Phase 0 — prove the parts that exist

Goal: each existing piece is shown working against a real client app before anything is built.
Done when: 0.1–0.4 each have a measured result written under them.

- [ ] 0.1 Run `preview-branch.md` slice 0 with one real client on a tunnel: shift+alt-click, Undo, Submit, and the PR Kobami reviews.
- [ ] 0.2 Pick which Basecamp is Kobami's shared one, then place an App on a second server in a client Workspace there.
- [ ] 0.3 Build a `fli new` app from its own repo on that Basecamp, packages from tarballs, no monorepo. It is expected to fail until `package-host.md` 3.2.
- [ ] 0.4 Show that a container on the sandbox server cannot reach the host or another client's volume.

### Phase 1 — a Workspace per client

Goal: a client's apps run on Kobami's Basecamp, sandbox and production, under their Workspace.
Done when: one client app deploys to the sandbox server and to the client's own production server from one Workspace.

- [ ] 1.1 The sandbox server, apart from the box that runs Kobami's apps.
- [ ] 1.2 A client Workspace refuses `bind`, `exposesPort`, outbound mail and server purchases. The refusals are `demo-box.md` § The gate's, one owner, with the expiry left out; this paper builds no gate of its own.
- [ ] 1.3 Enroll a client's production server under their Workspace (Q2).
- [ ] 1.4 Static parts to the client's Cloudflare account (Q3).

### Phase 2 — dev mode the client opens themselves

Goal: the client edits their app when they choose, with no one at Kobami starting anything.
Done when: a client opens dev mode, makes a change, and submits it, with Kobami offline.

- [ ] 2.1 A container per client on the sandbox server holding the worktree, the dev server and `claude` (Q6 B).
- [ ] 2.2 A per-client key (Q7, `FJS-D2478` as amended): a superadmin stores a dedicated Kobami key or none, by plan; the client's own key replaces it, and the Kobami key it replaced is revoked in the Console rather than left live.
  - Check first: whether Anthropic's spend limit is set per key or per Console Workspace, and whether a key can be created through the Admin API or only by hand.
- [ ] 2.3 The way into dev mode from the client's own app.

### Phase 3 — no code on the client's screen

Goal: everything the client sees is in their words, not the source's.
Done when: a drive as a client principal finds no source text in the panel.

- [ ] 3.1 The summary and Undo in place of the diff for a client (Q8).
- [ ] 3.2 A schema ask becomes a request to Kobami (Q5 A) through Submit's existing PR, with the client's words as its body. No new request noun.

### Phase 4 — a devcontainer for Kobami's builders

Goal: whoever builds a client's app gets the same machine on a VM, Codespaces or a laptop.
Done when: `fli new` writes `.devcontainer/`, and it runs `bun run dev` on Codespaces and on a plain VM.

- [ ] 4.1 `.devcontainer/devcontainer.json` from `fli new`: Bun, fli, Claude Code, the app's ports.
- [ ] 4.2 A bootstrap script for a VM with no devcontainer support.
