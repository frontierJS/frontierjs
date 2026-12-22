---
id: new-repository
status: proposed
dated: 2026-12-21
---

# New repository — a project starts in Basecamp, and its repository is made at the forge

**Status: PROPOSED.** Dated 2026-12-21. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-21): Basecamp is where a project begins. Starting
one creates its git repository at a forge, seeded with the starter files and
with what Basecamp knows about the project, and different projects can live
on different git servers.

Today the order is backwards. A person runs `fli new`, creates the repository
by hand (`gh repo create`, or `fli gh:create` from a template), pushes it, and
only then pastes the remote into *New project → From a repository*
(`projects.fromRepo`, `IDEAS/git-deploy.md`). This plan adds a third choice
beside it, *New repository*. That choice makes the repository, pushes the
first commit, and then runs the same `fromRepo` body, connect included.

## What the tree already has

Checked against the tree on 2026-12-21.

| Need | Owner today | Where |
| --- | --- | --- |
| Project, environment, App, Variables, Domain in one call | `projects.fromRepo` (`FJS-D1555`) | `api/src/services/projects/projects.service.ts` |
| Deploy key and push hook written at the forge | `SourceConnector.setDeployKey` / `setPushHook` (`FJS-D1571`) | `api/src/providers/source/index.ts`, `github.ts` |
| A forge account | a `Secret`, `kind: providerKey`, `providerKind: github` | `db/schema.lite` `Secret` |
| A push from Basecamp with the account's token | `gitCredential` (`FJS-D2108`), used by site drafts | `api/src/domain/site/site-checkout.ts` |
| The starter files | pure builders in `cli/core/scaffold/{app,api,web,surface}.js`; *which* file is written *where* lives in the command body | `packages/cli/commands/project/new.md` |
| The clone's link back to its App | `deploy.app_id` in `frontier.config.js`, read by `release.js` | `packages/cli/core/release.js` |
| A Forgejo dialect | `ForgejoGit` reads repos and pulls; `createRepo` throws "not built"; not wired | `api/src/providers/git/forgejo.ts` |

Basecamp already imports `@frontierjs/cli/core/*` at runtime (`pages.service.ts`,
`outpost-dev.ts`, `site-ask.ts`), so calling the scaffold from Basecamp adds no
new direction of dependency.

## The shape

The decisions below were run through `decision-rules` on 2026-12-21 and passed
as stated here.

- **The first commit is the `fli new` scaffold, rendered by Basecamp and pushed
  with git.** A forge-side template repository would be a second source of the
  starter, drifting from `fli new`. A plain `git push` is also the same on every
  forge. That leaves two per-forge calls, *create the repository* and the
  existing *key and hook*, and no per-forge commit API. Backstage's
  `publish:gitea` does the same: it creates the repository and then calls
  `initRepoAndPush` [1]. Pushing to an empty repository also avoids GitHub's
  Git Data API refusing one (`409`, "Git Repository is empty") [5].
- **The project's information is committed in the same first commit**, after
  the scaffold is rendered. No forge's template can carry it: Forgejo and Gitea
  expand only a fixed list (`REPO_NAME`, `REPO_OWNER`, `REPO_DESCRIPTION`,
  dates and URLs) [4]. GitLab's API documents no substitution at all.
  *What* goes in is Q1.
- **A forge is an account, not a new noun.** Each forge account is a
  `providerKey` `Secret` as GitHub's is (`FJS-D1571`). `ProviderKind` gains
  `forgejo`, which also covers Gitea, and Anvil wherever it speaks the same API.
  The account the person picks decides which git server the project lives on,
  so two projects on two servers are two accounts. Backstage models it the same
  way: a list of hosts, each with its own token [2]. Where a self-hosted
  forge's address lives is Q3.
- **The repository stays on `App.source`.** A project with an API App and its
  static Apps shares one repository through each App's source, as `fromRepo`
  already writes it. A Project column would be a second copy.
- **A new method, `projects.fromScaffold`, with its own input.** It shares one
  extracted body with `fromRepo`. `fromRepo` keeps meaning *the repository
  exists*. A flag on it would make it a branching method, and its `FJS-D1570`
  rule ("a forge that shows no file seeds blank") would fight the seeding. The
  name is provisional.
- **`createRepo` belongs on `SourceConnector`, the one owner of forge writes**
  (Invariant 4). `ForgejoGit.createRepo`, `deleteRepo`, `createWebhook` and
  the stub's `createRepo` in `providers/index.ts` are folded into it or deleted,
  so there is no third place to make a repository.

### The order of one call

A repository cannot be rolled back with Basecamp's transaction, so the forge
work comes first and the rows come after. This is `fromRepo`'s own rule taken
one step earlier: everything that can be refused is asked before a row exists.

1. **Check first.** The account's token is live, the owner is one it may
   create under, and the name is free. A repository that already exists and
   is empty, or whose only commit is Basecamp's seed, is reused. One with any
   other history is refused by name. That makes a retry safe, and
   `SourceConnector` already promises every write is safe to repeat.
2. **Create the repository** at the forge: private by default, no `auto_init`.
3. **Mint the App's id**, render the scaffold plus the project's files with that
   id in them, and push the first commit with the account's credential.
4. **Open the transaction**: project, environment, App (with the minted id),
   Variables, Domain. This is `fromRepo`'s body.
5. **Connect**: deploy key and push hook, as `fromRepo` does today.

If step 4 fails, a seeded repository is left at the forge. The answer names it
and Basecamp does not delete it. A retry with the same name reuses it (step 1).

## Hazards, named now

- **GitHub: one token has exactly one owner** (a user or an org) [3]. So the
  *owner* picker is the list of accounts, and one account cannot create under
  both a user and an org.
- **GitHub: creating needs a broader grant than connect.** Creating takes
  *Repository creation: write* (added 2026-10-13, narrower) or *Administration:
  write* [3][6]. The 2026-10-13 changelog says the creator is given access to
  the repository it made [6]. Whether a token scoped to *selected
  repositories* can then write the key and hook on it, and whether a
  fine-grained token can create under a *user* account at all, are unconfirmed:
  third-party reports conflict. Probe 0.1 answers both before anything is built.
- **The credential reaches only the account's own host.** `site-checkout.ts`
  attaches a token only to an `https://github.com` remote, because a token sent
  wherever an admin's URL points leaves with whoever typed it. A Forgejo account
  widens that to the account's own address and nothing else.
- **Template expansion has had two CVEs on Gitea and Forgejo** (symlink
  dereference, and a `.git` RCE up to Forgejo 16.0.3) [4][7]. This plan never
  uses forge templates, which is one more reason not to start.
- **A remote on a self-hosted forge is not recognized today.** `forgeRepo`
  parses only `github.com` and `bitbucket.org`. A Forgejo remote is matched
  against the workspace's accounts' addresses, not a regex.

---

### Phase 0 — Prove the trip by hand

Goal: every forge call this plan makes has been made once with a real token, and
the answers are written under each step.
Done when: a repository created by script, pushed by git and then given to
`fromRepo` with connect on releases on a push. This happens once on GitHub and
once on a Forgejo container.

- [ ] 0.1 GitHub token probe. Use a fine-grained token with *Repository creation:
  write*, *Contents: write*, *Administration: write* and *Webhooks: write*, run
  once scoped to *selected repositories* and once to *all*. `POST /user/repos`
  and `POST /orgs/{org}/repos`, then a deploy key and a hook on the new
  repository. Record which grants each call actually needs, and whether the
  selected-repositories token sees what it made.
- [ ] 0.2 Forgejo probe on a disposable container (`docker run` over stdin, per
  the snap-docker rule). `POST /user/repos` and `/orgs/{org}/repos` with
  `CreateRepoOption`, then `POST /repos/{o}/{r}/keys` and `/hooks`. Record the
  token scopes each needs: the research could not confirm them.
- [ ] 0.3 Render and push. A Bun script runs the `fli new` scaffold into a temp
  directory and pushes it with `git` over HTTPS to each empty repository from
  0.1 and 0.2, credential through the environment as `site-checkout.ts` does.
  Then `fromRepo` with connect on, push a commit, and watch it release.
- [ ] 0.4 Write what 0.1–0.3 found under each step, and re-order Phase 1 by it.

### Phase 1 — One scaffold, two callers

Goal: `fli new` and Basecamp get the same file tree from one function.
Done when: a test renders the scaffold through both callers for the same spec
and finds the trees identical, and `fli new`'s existing tests are green.

- [ ] 1.1 Pull *which file goes where* out of `commands/project/new.md` into
  `cli/core/scaffold/plan.js`: a pure `scaffoldFiles(spec) → { path: content }`.
  `fli new` writes what it returns, and nothing it writes changes.
- [ ] 1.2 The comparison test above, in the cli's own suite.

### Phase 2 — GitHub: Basecamp makes the repository

Goal: *New project → New repository* on GitHub ends on the same *Connect your
repository* panel `fromRepo` ends on.
Done when: the drive creates a project from Basecamp's form, the repository
exists at GitHub with the seed commit, and a push releases.

- [ ] 2.1 `conduit-github` gains `createRepository(send, { owner, name,
  description, private })`, find-before-create, with its grant in the
  `errors.ts` table, and `owners(send)`, the user or org the token may create
  under. Each has a drive, as the connector's other writes do.
- [ ] 2.2 `SourceConnector` gains `createRepo` and `owners`, through `sendVia`.
  Fold or delete `ForgejoGit.createRepo`/`deleteRepo`/`createWebhook` and the
  stub's `createRepo` in `providers/index.ts`.
- [ ] 2.3 Extract `fromRepo`'s body into one function both methods call. Then
  `projects.fromScaffold` with input `ProjectFromScaffold`: account, owner, name,
  private, scaffold shape (Q2), server, hostname. It follows § The order of
  one call.
- [ ] 2.3a Each `fli new --template` shape gets its own Apps (Q2, `FJS-D2569`).
  `fromRepo` today makes one git-built App. Write down what each shape needs
  before building it: full-stack (an API App plus its fronting static App,
  `FJS-D1979`), api-only, web-only, site-only (`runSiteStep`), widgets-only
  and extension-only. A shape with no release path yet still gets its
  repository and its project, plus a sentence on the panel saying what does
  not deploy. It is never refused.
- [ ] 2.4 The project's files in the first commit (Q1, `FJS-D2567`):
  `deploy.app_id`, `deploy/Dockerfile` for a shape that builds an image, and
  the README section.
- [ ] 2.5 `projects/create.mesa`: a third choice beside *From a repository*. It
  picks the account first, then the owner it offers, then the shape, and the
  name defaults to the project's slug.
- [ ] 2.6 Drives. `fromScaffold` against a stand-in GitHub (create, push, a
  retry that reuses the repository, a refusal for a repository with history),
  and `verify-screens.mjs` for the form.

### Phase 3 — A second git server: Forgejo

Goal: a workspace holding a GitHub account and a Forgejo account starts one
project on each.
Done when: the same drive as 2.6 passes against a Forgejo container, and a
push to each releases its own App.

- [ ] 3.1 `ProviderKind` gains `forgejo` (a migration). The account's address
  is stored per Q3, and *Secrets* takes it on the form.
- [ ] 3.2 A Forgejo `SourceConnector`: `verify`, `setDeployKey`,
  `setPushHook`, `readFile`, `createRepo` and `owners`. `ForgejoGit`'s listing
  for `/git-activity/` reads through the same dialect, so there is one Forgejo
  client.
- [ ] 3.3 `forgeRepo` matches a remote against the workspace's account
  addresses, and `gitCredential` attaches a Forgejo account's token to its own
  host only.
- [ ] 3.4 Drive against a Forgejo container, and once against Anvil
  (`fjs-prototypes/anvil`) where it speaks the dialect.

GitLab is out of scope. Its create call is `POST /projects` with
`namespace_id` [8], and it fits the same `SourceConnector` once a workspace
needs it.

## Open questions

Each is ruled through `decision-rules` and the answer is cited by its `Q`.

- ~~**Q1 — What Basecamp writes into the first commit beyond the scaffold.**~~ **Answered 2026-12-21 (`FJS-D2567`): B — A, plus `deploy/Dockerfile` (the App's), and a README section naming the project, its environments, its domain and its Basecamp page.**
  - **A** — `deploy.app_id` in `frontier.config.js` only, so `fli deploy` and
    `fli db` from a fresh clone find their App.
  - **B** — A, plus `deploy/Dockerfile` (the App's), and a README section
    naming the project, its environments, its domain and its Basecamp page.
  - **C** — B, plus `.env.example` listing the App's Variables by name, never
    by value.
  - **Recommend B** — A is what a tool reads, and the Dockerfile is what the
    first push builds, so the repository and the App agree from commit one.
    The README is what a person cloning it reads. C repeats what Basecamp
    already holds and goes stale at the first new Variable.
- ~~**Q2 — Which scaffold shapes the form offers.**~~ **Answered 2026-12-21 (`FJS-D2569`): B — every `fli new --template` shape.**
  - **A** — full-stack only.
  - **B** — every `fli new --template` shape.
  - **Recommend A** for Phase 2, and B once a second shape has a deploy path
    `fromRepo` releases. `site-only` releases differently (`runSiteStep`).
- ~~**Q3 — Where a self-hosted forge account's address lives.**~~ **Answered 2026-12-21 (`FJS-D2568`): B — a plain `Secret.address` column, null for a vendor with one fixed address.**
  - **A** — inside the encrypted `Secret.data`, beside the token.
  - **B** — a plain `Secret.address` column, null for a vendor with one fixed
    address.
  - **Recommend B** — a remote is matched against addresses on every
    `fromRepo` and every push, and the screen shows which server an account
    opens. Neither should decrypt a token to learn a hostname.

## Sources

1. Backstage, `publish:gitea` (create, then `initRepoAndPush`) —
   https://raw.githubusercontent.com/backstage/backstage/master/plugins/scaffolder-backend-module-gitea/src/actions/gitea.ts
2. Backstage integrations, one entry per host with its token —
   https://backstage.io/docs/integrations/github/locations
3. GitHub, permissions for fine-grained tokens; one resource owner per token —
   https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens
4. Gitea template repositories, the fixed variable list —
   https://docs.gitea.com/usage/template-repositories
5. GitHub Git Data API, `409` on an empty repository —
   https://docs.github.com/en/rest/guides/getting-started-with-the-git-database-api
6. GitHub changelog 2026-10-13, *Repository creation* permission —
   https://blog.github.com/changelog/2026-10-13-github-app-improvements-for-least-privilege-and-management/
7. CVE-2025-68937, template symlink dereference —
   https://github.com/ClemaX/Gitea-Forgejo-CVE-2025-68937
8. GitLab, create a project — https://docs.gitlab.com/api/projects/

Coolify and Dokploy connect existing repositories only, and wire a non-GitHub
webhook by hand (https://coolify.io/docs/applications/ci-cd/gitea/integration,
https://docs.dokploy.com/docs/core/auto-deploy). Vercel's clone flow copies a
public repository into the person's account and passes project settings as
URL parameters, not into files (https://vercel.com/docs/deploy-button).
