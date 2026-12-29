---
id: customer-installs
status: proposed
dated: 2026-12-28
---

# Idea — customer installs: one product, an isolated copy per customer, managed from Basecamp

**Status: PROPOSED.** Dated 2026-12-28. Nothing here is built. Do not cite this
file as describing behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-28): software is moving toward an isolated box per
user or account and away from one large shared SaaS. If we go that way, what
manages the boxes? Is Basecamp or Workbench the closest thing?

**The answer: Basecamp.** It already runs a fleet of boxes. It does not know that
40 of them are the same product for 40 customers. Creating a box is the easy
part; keeping 200 copies upgraded is the job.

"Install" is a working word here, not a ruled noun (Q3).

---

## Who manages what

- **Basecamp** manages servers and the Apps on them: provisioning, deploys,
  domains, secrets, backups, monitors, alerts, patching. The Outpost is its agent
  on each box.
- **Workbench** is the developer's laptop. It manages the *Basecamps*, because one
  cannot safely restart or destroy itself (`workbench-basecamps.md`). Customers
  are not its job.

## What isolated can mean

| Shape | What each customer gets | Cost |
| --- | --- | --- |
| Shared app, database per customer (`strategy database`) | own data and own SQLite write lock | cheapest; one deploy |
| **Container and database per customer, on shared boxes** | also own crashes, limits, version and rollback | memory per process, a port, a control plane |
| Box per customer | also own machine, for compliance or "it is yours" | a server bill and patching each |

**Direction: the middle row is the default and a box is the upgrade.** Both are
the same thing placed differently, so moving a customer up is a new placement plus
moving their data. `scaling.md` § 2 weighs the same shapes for throughput and calls
the per-account control plane Basecamp's job.

Containers on a shared box suit a product we wrote and run. They do not contain
hostile code: whoever can deploy to a box can read everything on it
(`shared-servers.md`).

## What exists (read 2026-12-28)

- **Stamping one out.** `apps.fromBlueprint` makes an App from a `Blueprint`, and
  `App.blueprintId` records which one. A multi-service Blueprint makes several Apps
  sharing a `groupId` (`FJS-D2533`), so one install may be a group of Apps.
- **A level above App.** `Project` holds environments, and each App carries a
  `projectId`.
- **Placement and limits.** `AppServer` places an App on a Server; `App` carries
  `cpuLimit` and `memLimitMb`.
- **What each App last shipped.** `Deployment` records `imageSha256`, `releaseId`,
  `schemaHash` and `pivot`, so most of a version screen's data is already stored.
- **A Workspace per client** (`FJS-D2472`), for clients whose apps Kobami runs.

## What is missing

1. **A way to move existing installs forward.** `App.blueprintId` is "a record of
   origin and never a live link" (`schema.lite`). The Blueprint's values are copied,
   so editing it changes no running App. That is right for a catalog (Q4), and it
   leaves nothing that updates a product's installs.
2. **Rollout.** A `Deployment` belongs to one App. Nothing found ships a release to
   3 customers, waits, then ships to the rest, or stops when one fails.
3. **Version drift.** No screen groups Apps by product to show who is on which
   version, whose migration failed and who is pinned.
4. **Sign-up to running install.** Server, Blueprint, DNS and certificate steps
   exist separately. Nothing chains them behind a payment.
5. **A customer record.** Nothing ties an install to a plan, billing or suspension.

Items 1 to 3 come first: they are what makes many installs operable.

## What this disagrees with

`frontier-cloud.md` prices hosting on one more tenant being "a file, not a
server". The middle row makes it a process and the last row a server. Which one a
plan is priced on needs settling before either is sold.

## Open questions

- **Q1 — Whose products is this for first?**
  - **A** — Our own (Dueday, Paylode, maid.tech): an install per customer, run by
    us. Customers never see Basecamp.
  - **B** — Other developers, running their products' installs from their Basecamp.
  - **Recommend A** — one product with real customers says what a rollout needs. B
    is the same machinery with somebody else signed in.
- **Q2 — Where do a product's installs live?**
  - **A** — One Workspace per product, holding every customer's install.
  - **B** — One Workspace per customer, as `FJS-D2472` does for clients.
  - **C** — The operator's own Workspace, one existing `Project` per product.
  - **Recommend C** — a Server belongs to one Workspace, so under B customers
    cannot share a box and under A two of our own products cannot. C keeps a
    Workspace meaning a party that signs in, which is why `FJS-D2472` still stands
    for clients who are members of theirs. The cost: a member of the operator's
    Workspace reaches every customer's secrets, acceptable only while we run every
    install (Q1 A). Not covered: nothing would catch an install filed in the wrong
    Project, so a rollout would miss it silently.
- **Q3 — What is the noun?** "Install" is already used for a Basecamp itself.
  Run `decision-rules` and check `VOCABULARY.md` before any model is named.
- **Q4 — What is the product record?**
  - **A** — `Blueprint` gains a live link to the Apps made from it.
  - **B** — A new model above App.
  - **C** — The `Project` from Q2, with `App.blueprintId` left as origin only.
  - **Recommend C** — it adds no noun. A lets an edit to a hub-wide catalog entry
    change running Apps. The release a rollout is moving to is recorded with the
    rollout. Reopen B if one product must span Projects or Workspaces.

No outside product was read for how it models this; do that before ruling Q2 or Q4.

## If it is picked up

In order, each useful without the next:

1. The version screen: Apps grouped by product, each with its running release.
2. A rollout: deploy to these 3, check health, then the rest; stop on a failure.
3. Sign-up to running install.
4. The customer record, plan and suspension.
5. Moving an install from a shared box to its own.
