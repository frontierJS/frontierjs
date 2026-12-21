---
id: incus-provider
status: proposed
dated: 2026-12-18
---

# Idea — Incus: our own hardware as a cloud Basecamp buys machines from

**Status: PROPOSED. Nothing is built; Phase 0 is next, on a machine in the office (`FJS-D2561`).** Dated 2026-12-18. Do not
cite this file as behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-12-18, after reading [Lahijan](https://github.com/avestura/lahijan)):
what would an FJS version of a self-hosted cloud look like? Lahijan is a Go
control plane over Incus (compute), PowerDNS (DNS) and SeaweedFS (S3). Its program
only does the control-plane work: the backends do the real work, and Basecamp is
already a control plane. So the FJS version is **three connectors and one new
`ComputeProvider` member**, not a new app.

**Read `packages/basecamp/docs/vision.md` before any phase.** Basecamp is "not a
hosting platform" and "never grows a capability `fli` cannot also perform". Phases
0–3 fit both: an Incus VM is a machine you own, bought from your own hardware
instead of DigitalOcean. Phase 5 (strangers renting machines) does not fit as
written and waits on Q6.

---

## What exists (probed 2026-12-18)

- **The seam is `ComputeConnector`** (`packages/basecamp/api/src/providers/compute/index.ts`):
  `descriptor`, `catalog`, `machine`, `backups`/`setBackups`/`unheldBackups`, `verify`,
  `create`, `sshKey`, `destroy`, `powerOff`, `marked`, `addMark`. DigitalOcean and
  Hetzner implement it; `CONNECTORS` registers them. `ComputeProvider` is
  `{ custom hetzner digitalocean }` and every member is also a `ProviderKind` (`FJS-D1607`).
- **Conduit already pins a self-signed server certificate** (`pinned_cert` →
  `pinFor()` in `packages/conduit/src/transports/http.ts`), which is what an Incus
  host presents. It has no client-certificate (mutual TLS) option. Incus does not
  need one if the bearer JWT works (§ Measured).
- **Basecamp finds orphans by mark** (`marked`/`addMark`, `markFor(serverId)`), and
  `create` answers the vendor's id "which is the only thing that has to survive".
  That is Lahijan's ADR-0019 problem (a side effect that dies halfway) already
  answered for provisioning.
- **Related plans:** `paas-parity.md` row 7 (Incus with one VM per app, if Basecamp ever
  runs untrusted code), `frontier-cloud.md` step 8 (Workspace = customer),
  `hetzner-host.md` (the `--cloud` flag shape on `fli basecamp:*`), `app-peering.md`
  (Headscale, for Q2).

## Prior art

- **Lahijan** (read 2026-12-18; Go, one maintainer, not production-ready). What
  transfers is its ADRs, not its code:
  - [ADR-0045](https://github.com/avestura/lahijan/blob/main/docs/adr/0045-seaweedfs-iam-via-filer-document.md):
    an in-memory fake hid four failures that a real daemon showed at once. **Phase 0
    runs against a real Incus before any stub is written**, and the stub's fixtures
    are captured from that run.
  - [ADR-0040](https://github.com/avestura/lahijan/blob/main/docs/adr/0040-incus-in-container-topology.md):
    264 lines about running the Incus daemon inside a container. **Install Incus on
    the host** (Q1), not in Docker.
  - [ADR-0042](https://github.com/avestura/lahijan/blob/main/docs/adr/0042-agent-tool-bridge-rbac-audit-actor.md):
    an agent acts as the user, with a `via_agent` flag, through one enforcing
    wrapper. `/mcp` and Lackey already go through the gate, and Phase 2 adds no
    agent path of its own.
  - [ADR-0047](https://github.com/avestura/lahijan/blob/main/docs/adr/0047-self-contained-install.md):
    one compose file, generated secrets. It concerns Phase 5 only.
- **Incus documentation** — [instance options](https://linuxcontainers.org/incus/docs/main/reference/instance_options/),
  [authentication](https://linuxcontainers.org/incus/docs/main/authentication/).

## How each connector member maps to Incus

One Basecamp *account* is one Incus host (Q7): its `Secret` holds the client key and
the host's certificate pin. Each row is a hypothesis until Phase 0 runs it.

| Member | Incus |
| --- | --- |
| `descriptor` | The host's address, `pinned_cert` = the host certificate, a signer that mints the bearer JWT |
| `verify` | `GET /1.0`, which answers `auth: trusted` or not |
| `catalog` | Regions: one, the host. Images: the host's image list plus a pinned remote alias. Sizes: a fixed table of `limits.cpu`/`limits.memory`, each priced as a share of the host's monthly cost (Q8). **Never `null`**: `priceIn()` reads null as *not sold here*, and `provision-host.ts` and `servers.service.ts` refuse a create on it |
| `create` | `POST /1.0/instances` with `cloud-init.user-data` carrying Outpost's enrollment, and the mark in `user.*`. **The name is ours** (derived from the Server id), so the id is known before the call and no create can be orphaned unnamed |
| `machine` | `GET /1.0/instances/<name>?recursion=1` (state and addresses) |
| `powerOff` | `PUT /1.0/instances/<name>/state` with `{ action: stop, force: true }` |
| `destroy` | Force stop, then `DELETE`. 404 answers true |
| `marked` / `addMark` | `user.basecamp.*` config keys. User keys "can be used in search", so `marked` is one filtered list |
| `backups` / `setBackups` | `snapshots.schedule` (cron or `@daily`) and `snapshots.expiry`. Neither is live-updated, so a change takes effect from the next snapshot. `backupShare` is 0 (no vendor bill) |
| `sshKey` | Incus has no key store, so the key goes into cloud-init. Answer its fingerprint as the handle |
| `reservedIps` | Absent until Q3 is ruled |

---

## Plan

### Phase 0 — A real Incus host, probed by hand

Goal: every row of § How each connector member maps to Incus is a measurement,
not a hypothesis.
Done when: § Measured has a dated answer for 0.2–0.6, and the fixtures for
Phase 1 are saved from these runs.

- [ ] 0.1 Ready the office machine (`FJS-D2561`) and check it can run VMs: `/dev/kvm` exists, and `incus info` reports VM support
- [ ] 0.2 Install Incus from the distribution package, trust a client certificate with `incus config trust add`, and call `GET /1.0` from Bun through conduit with `pinned_cert` and a hand-signed bearer JWT. Record the algorithm and claims it accepts
- [ ] 0.3 Create a VM with `cloud-init.user-data` and a `user.basecamp.server` key; time create → running → cloud-init done; find it by the user-key filter; force-stop and delete it
- [ ] 0.4 From yuma, reach the host's Incus API and a port inside that VM under each Q2 option; record which work and what each costs
- [ ] 0.5 Set `snapshots.schedule`/`snapshots.expiry`, wait for one snapshot, and read it back the way `backups()` would
- [ ] 0.6 Run Outpost's enrollment inside the VM by cloud-init, and see it heartbeat to a dev Basecamp

### Phase 1 — `conduit-incus`

Goal: a connector package that speaks the Incus REST API, built like `conduit-hetzner`.
Done when: `bun run drive` is green over fixtures captured in Phase 0, and one
recorded run against the Phase 0 host passes.

- [ ] 1.1 Scaffold `packages/conduits/conduit-incus/` (TypeScript, the three root markdown files, held out of releases like the rest)
- [ ] 1.2 The bearer-JWT signer through conduit's signer seam, with a short expiry, built on `signJwt` in `conduit-oidc/src/jwt.ts` (one JWT mint, Invariant 4) and registered in Basecamp's `app.ts` beside `s3Signer`; the pinned host certificate on the descriptor
- [ ] 1.3 The verbs: server info, instances list (filtered by user key), get, create, state, delete, and an operation wait for Incus's async answers
- [ ] 1.4 Error translation into conduit's refusal vocabulary: not trusted, not found, an operation that failed
- [ ] 1.5 The drive, over the Phase 0 fixtures

### Phase 2 — `incus` as a Basecamp `ComputeProvider`

Goal: provision, run, back up and destroy a fleet machine on our own hardware,
from Basecamp and from `fli`, the same way as at Hetzner.
Done when: from the Basecamp screen, a VM is provisioned on the Phase 0 host,
enrolls and heartbeats, takes an app deploy, takes a scheduled snapshot, and is
destroyed, and `marked()` then finds nothing. Then the same with `fli`.

- [ ] 2.1 Add `incus` to `ProviderKind` and `ComputeProvider`, plus its migration; register the connector in `CONNECTORS`
- [ ] 2.2 `catalog`, `verify`, `machine`, `create`, `destroy`, `powerOff`, `marked`, `addMark` over `conduit-incus`
- [ ] 2.3 `backups`, `setBackups`, `unheldBackups` over the snapshot keys; refuse by name a policy Incus cannot hold
- [ ] 2.4 `sshKey` through cloud-init
- [ ] 2.5 The account form: paste the host address and the trust token once. The client key goes in a `Secret`. The host certificate is public, so it is not a credential: it is stored on the account and reaches `pinned_cert` by widening `descriptor()`'s `{ accountId, ref, address? }` with a `pin`. The account also takes the host's monthly cost (Q8)
- [ ] 2.6 A host reinstalled with a new certificate fails every call with `CERT_PIN_MISMATCH`; the account page says so and offers to re-pin. Nothing else notices a stale pin today
- [ ] 2.7 `fli` parity: `--cloud incus` wherever `hetzner-host.md` put `--cloud hetzner`
- [ ] 2.8 `verify:provision` with a stubbed Incus, then the real walk in the Done line

### Phase 3 — The Incus host as a fleet member

Goal: the host itself is a Server Basecamp watches, and it knows what it has given out.
Done when: the host's Server page shows capacity allotted vs free, and a create that
would overcommit memory is refused by name before anything is sent.

- [ ] 3.1 Install Incus on an enrolled Server: done by `fli` first (vision rule), then called from Basecamp
- [ ] 3.2 Link a VM's Server row to the host that runs it, and show it on both pages
- [ ] 3.3 Capacity: CPU and memory allotted vs the host's own, from `GET /1.0/resources`

### Phase 4 — `conduit-powerdns` (gated on Q5)

Goal: DNS with no Cloudflare account, for a fleet that wants it.
Done when: Q5 is ruled, and, if built, a zone and records are edited through the
same screen that edits Cloudflare's.

- [ ] 4.1 Rule Q5
- [ ] 4.2 The connector: `X-API-Key`, zones, and `PATCH` of rrsets
- [ ] 4.3 A PowerDNS blueprint beside the SeaweedFS one
- [ ] 4.4 Wire it where Cloudflare DNS is wired, as a second provider

### Phase 5 — Machines for people outside the fleet (gated on Q6)

Goal: someone who is not the fleet's operator gets a VM, a zone and a bucket, and pays for them. It lives in a stressor app for now (`FJS-D2562`); bringing it into Basecamp later reopens vision.md.
Done when: Q6 is ruled and its home has a plan of its own; this phase then shrinks
to a pointer.

- [x] 5.1 Rule Q6 — `FJS-D2562`: a stressor app in `fjs-prototypes`
- [ ] 5.2 Start from the schema in § Measured (row tenancy; a ledger nobody can update or delete)
- [ ] 5.3 Per-tenant S3 keys on SeaweedFS: read Lahijan's ADR-0045 first

---

## Open questions

- ~~**Q1 — Which host runs Incus.**~~ **Answered 2026-12-18 (`FJS-D2561`): C — A machine in the office.**
  - **A** — A Hetzner dedicated server (bare metal, KVM, a routed IPv6 /64).
  - **B** — A Hetzner Cloud or DigitalOcean VM running system containers only, if 0.1 finds no nested virtualization.
  - **C** — A machine in the office.
  - **Recommend A** — VMs are the point (`paas-parity.md` row 7: no two apps share a kernel), and B gives that up; 0.1 measures before money is spent.
- **Q2 — How Basecamp reaches the host and an Outpost inside a VM.** A VM on the default bridge is behind the host's NAT, and with the host in the office (`FJS-D2561`) the host's own Incus API is behind the office's NAT too.
  - **A** — A routed public IPv6 address per VM.
  - **B** — The tailnet (Headscale, live at `hs.awe.dev`).
  - **C** — An Incus proxy device forwarding a host port to each VM.
  - **Recommend B, until 0.4 measures** — with the host behind the office's NAT (`FJS-D2561`), the tailnet is the one option that reaches both the host's API and a VM without opening ports. It adds a runtime dependency, which vision.md weighs against, and A is simpler if 0.4 finds routed IPv6 at the office.
- **Q3 — How public traffic reaches apps in VMs.** IPv4 is scarce on one host.
  - **A** — A host-level Caddy routing by hostname to each VM.
  - **B** — Extra IPv4 addresses bought per VM, as `reservedIps`.
  - **Recommend A** — one address serves every VM; B stays for the rare app that needs its own address.
- **Q4 — VMs or system containers by default.**
  - **A** — VMs: a kernel per machine.
  - **B** — System containers: faster to start and denser, but they share the host kernel.
  - **Recommend A** — isolation is why Incus is here at all; containers become a size option only where the host cannot run VMs.
- **Q5 — Is PowerDNS worth building?** Cloudflare DNS is shipped (`cloudflare-dns.md`).
  - **A** — Build Phase 4 now.
  - **B** — Not until a client cannot use Cloudflare.
  - **Recommend B** — nothing asks for it yet, and Phase 4 stays gated.
- ~~**Q6 — Where self-service for outsiders lives.**~~ **Answered 2026-12-18 (`FJS-D2562`): B — A separate FJS app (a stressor in `fjs-prototypes`) that uses `conduit-incus` (and `conduit-powerdns`, `conduit-s3`) directly.**
  - **A** — Amend vision.md so that Basecamp becomes a hosting platform.
  - **B** — A separate FJS app (a stressor in `fjs-prototypes`) that uses `conduit-incus` (and `conduit-powerdns`, `conduit-s3`) directly.
  - **C** — `frontier-cloud.md` step 8, where Workspace = customer and the product is hosted apps, not raw machines.
  - **Recommend B** — the connectors are the shared part; Basecamp stays "your servers stay yours", and C sells something different.
- **Q7 — One account = one host, or a cluster?**
  - **A** — One account is one Incus host.
  - **B** — One account is an Incus cluster.
  - **Recommend A** — an Incus cluster answers on one address, so the account shape survives a later move.
- **Q8 — What an Incus size costs.** The wizard's cost line and `Server.plan` copy the number, and `null` refuses the create.
  - **A** — The host's monthly cost × the size's memory ÷ the host's memory.
  - **B** — A monthly price the operator types per size.
  - **C** — `0`, commented as *own hardware*.
  - **Recommend A** — derived, one number to enter, and it shows what a VM really takes from the box. C reads as *free*, which `priceIn` exists to keep apart.

## Measured

**2026-12-18 — Incus documentation** (read, not run):
- Remote clients authenticate with a trusted TLS client certificate, or with "a
  signed JWT which has its Subject field set to the full fingerprint of their client
  certificate", with `NotBefore`/`NotAfter`, signed by that certificate's key, sent
  in `Authorization` as a bearer token (`incus remote get-client-token` makes one).
  The algorithm is not stated; 0.2 finds it.
- A client certificate can be restricted to projects ("TLS authorization").
- `user.*` keys are free-form, live-updated, and "can be used in search".
- `snapshots.schedule` takes cron or `@daily`; empty disables it; `snapshots.expiry`
  applies only to snapshots taken after it changes.
- The page does not say VMs need KVM; 0.1 checks it on the host.

**2026-12-18 — the Phase 5 schema, run through Litestone in memory.** It parsed, a
system create of a `LedgerEntry` worked, and a system update and delete were both
refused: `"LedgerEntry.update" is LOCKED — not accessible via ORM`. Litestone warned
that `auth().tenantId` is not graded with no `@@auth` model, so a real schema
declares one.

```lite
tenancy { strategy row  column tenantId }

model Instance {
  id        String         @id @default(uuid())
  tenantId  String
  name      String         @trim @length(1, 63)
  kind      InstanceKind   @default(container)
  image     String
  cpus      Int            @default(1)
  memoryMb  Int            @default(1024)
  status    InstanceStatus @default(pending) @system
  @@gate(4.4.4.4)
}

model LedgerEntry {
  id        String   @id @default(uuid())
  tenantId  String
  amount    Int      @money(USD)
  reason    String
  createdAt DateTime @default(now())
  @@gate(4.8.9.9)
}
```
