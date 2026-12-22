---
id: box-ssh-keys
status: proposed
dated: 2026-11-04
---

# Idea — whose SSH key a new box carries

**Status: RULED. Q1–Q3 ruled (FJS-D2154, D2155, D2153). DigitalOcean only for v1. 0.1 and 0.3 answered; 0.2 (`server:create`) next.**
Probed against the tree 2026-11-04. Do not cite this file as behavior — see `VERIFYING.md`.

**The ask** (owner, 2026-11-04): when a box is created for Basecamp, what decides whose SSH
keys go on it? The answer is two paths that do not agree, and a column that looks as if it
decides and does not.

## What exists (probed 2026-11-04)

- **A box `fli` buys carries the public key of whoever runs it.** `fli basecamp:create` and
  `fli server:create` both call `publicKey()` (`packages/cli/core/cloud.js:251`): `--key
  <file.pub>`, else `~/.ssh/id_ed25519.pub`, else `~/.ssh/id_rsa.pub`. Exactly one key.
  `buyBox()` hands it to `provision-host.ts`, whose `create()` (`:170`) puts it on the cloud
  account through `connector.sshKey()` (reused when the key body already matches, else named
  `fli <name>`) and orders the box with `sshKeys: [handle]`. The vendor's own cloud-init
  writes it into root's `authorized_keys`.
- **A box Basecamp's API makes carries no key.** `servers.service` `provisionStep('create')`
  (`servers.service.ts:895`) sends `userData` (the enrollment cloud-init) and no `sshKeys`.
  That follows `FJS-D241` — a machine Basecamp made is installed by cloud-init, never reached
  over SSH — and the `MachineSpec` comment (`providers/compute/index.ts:210`) names Basecamp's
  own box as the one machine with `sshKeys`. The Provision screen
  (`web/src/routes/servers/provision.mesa`) asks for no key.
- **`Server.sshKeyId` installs nothing.** It names an `sshKey` Secret, editable on the
  server's page since `FJS-D1834`, and only `ssh.unknown-key` reads it
  (`server-postures.service.ts:61` → `domain/host/posture.ts:215`): each fingerprint in
  `authorized_keys` that the Secret does not hold is a stranger. Nothing in the CLI or the
  API writes the column, so a new box's control reads `unknown` until a person sets it by hand.
- **No key on the box keeps password login on.** The enrollment script turns password login
  off only when some `authorized_keys` holds a line (`providers/compute/enrollment.ts:328`),
  and otherwise prints *no authorized ssh key on this machine: password login is left on*.
  So every API-made box keeps password login on.

**The gap.** `FJS-D241` struck SSH as Basecamp's way *in*, and kept `ssh_key` "as a person's
recovery path" (`IDEAS/deploy-plane.md` § ring 1). On an API-made box that recovery path is
never laid. On a `fli`-made box it is laid, but Basecamp does not know which key it was.

## Open questions

- ~~**Q1 — Does a box Basecamp's API makes get a key at create?**~~ **Answered 2026-11-14 (`FJS-D2154`): A — Install the public half of the `sshKeyId` Secret at create: `connector.sshKey()` once per public key line, then `sshKeys` on `connector.create`. Basecamp still never connects. The vendor writes the key, and the app uses no private key. The Provision screen gains the `sshKeyId` picker. If the workspace has exactly one `sshKey` Secret, the picker defaults to it. If nothing is picked, the screen says the box will carry no key and will keep password login on, so a keyless box is never created silently.**
  - **A** — Install the public half of the `sshKeyId` Secret at create: `connector.sshKey()`
    once per public key line, then `sshKeys` on `connector.create`. Basecamp still never
    connects. The vendor writes the key, and the app uses no private key.
    The Provision screen gains the `sshKeyId` picker. If the workspace has exactly one `sshKey`
    Secret, the picker defaults to it. If nothing is picked, the screen says the box will carry
    no key and will keep password login on, so a keyless box is never created silently.
  - **B** — No key. Recovery goes through the vendor's console or a root password, and the
    Provision screen says so.
  - **C** — Every `sshKey` Secret in the workspace goes on every box, with no per-box choice.
  - **Recommend A** — It lays the recovery path `FJS-D241` kept, through a connector method
    that already exists (`sshKey()`, used by ring 0). It turns password login off on fleet
    boxes, because the enrollment script's check then finds a key. And `ssh.unknown-key` grades
    from the first heartbeat instead of reading `unknown`. C installs a key on boxes its owner
    never meant it for, and `FJS-D1834` already made the choice per box.

- ~~**Q2 — Does a `fli`-bought box record the key it carried?**~~ **Answered 2026-11-14 (`FJS-D2155`): A, if 0.2 finds a Server row to write.**
  - **A** — When the box becomes a Server, store the public key as an `sshKey` Secret (or reuse
    one holding the same key body) and set `sshKeyId`.
  - **B** — Leave it. The person picks the Secret on the server's page.
  - **Recommend A, if 0.2 finds a Server row to write** — the key is known at that moment and
    lost after it. B leaves `ssh.unknown-key` at `unknown` on Basecamp's own box, the box
    whose keys matter most. **The catch for Basecamp's own box:** `fli basecamp:create` runs
    before any Basecamp exists to hold a Secret, so the key would have to be handed over later,
    at enroll or the first heartbeat. That opens a second path into the Secret, which
    Invariant 4 argues against. If 0.2 finds no clean place, take B, and have the `unknown`
    row's `fix:` say why. Depends on Q1 = A, which makes the Secret the one origin.

- ~~**Q3 — Does Basecamp manage a box's `authorized_keys`, or only grade it?**~~ **Answered 2026-11-14 (`FJS-D2153`): B — The Secret stays the declaration and the box is never rewritten wholesale. The server's page lists every key on the box, marked held-by-the-Secret or not, and a key the Secret does not hold carries two acts: **Trust** copies its public line into the Secret, and **Remove from box** has the Outpost delete that one line. Basecamp refuses to remove a key the Secret holds (only it knows the Secret), and the Outpost refuses the file's last key. Root's file only, as the Outpost reads today, and the panel says so.** (owner,
  2026-11-14). The Outpost already reads root's file every heartbeat (`rootKeys`,
  `packages/outpost/src/docker.js:2132`), but the list surfaces only inside the failing
  `ssh.unknown-key` message, and settling a stranger key means an SSH session.
  - **A** — Reconcile: the Outpost writes the whole file from the `sshKeyId` Secret, so a
    Secret edit adds or removes root SSH on every box that names it.
  - **B** — The Secret stays the declaration and the box is never rewritten wholesale. The
    server's page lists every key on the box, marked held-by-the-Secret or not, and a key the
    Secret does not hold carries two acts: **Trust** copies its public line into the Secret,
    and **Remove from box** has the Outpost delete that one line. Basecamp refuses to remove
    a key the Secret holds (only it knows the Secret), and the Outpost refuses the file's last
    key. Root's file only, as the Outpost reads today, and the panel says so.
  - **Recommend B** — reading and trusting change nothing on the box, and a removal touches
    one line a person chose, so no single save locks every box out, Basecamp's own included.
    A makes a Secret edit a fleet-wide root grant, and a second writer of the file beside the
    vendor's cloud-init and `fli`. Under B `ssh.unknown-key` keeps catching keys laid by any
    other path, which A would silently overwrite.
- **FJS-D2565 — Does Remove from box refuse the last key in the file, or the last key the
  box's sshd accepts?** `FJS-D2153` says the file's last key. A file holding one live key and
  one `ssh-dss` line has two keys, so removing the live one passes that check and leaves root
  a file sshd takes nothing from. Step 3.4 builds whichever is picked.
  - **A** — The last key sshd accepts, by the types step 3.1 reads off `sshd -T`. With no
    list read, every line counts, which is today's rule.
  - **B** — The file's last key, as ruled. The panel's mark on a dead line is the warning.
  - **Recommend A** — the refusal exists to keep root a way in, and a dead line is not one.

## Plan

### Phase 0 — Probes

Goal: what a keyless box really gets, and where a `fli` box becomes a Server.
Done when: each step below has its answer written under it.

- [x] 0.1 What DigitalOcean does on a create with no `ssh_keys`, and whether
  `digitalocean-sink.ts` models it. **v1 is DigitalOcean only** (owner, 2026-11-14); Hetzner
  waits until after v1, which is why its stand-in is not probed here.
  - **No key: root logs in with a password, and the password goes to the account's inbox.**
    DO's API create takes no password field (the connector sends none), and *"If you do not
    specify any SSH keys, we email a temporary password to your account's email address"*
    ([recommended droplet setup](https://docs.digitalocean.com/products/droplets/getting-started/recommended-droplet-setup/)).
    The support page's *"We do not email a Droplet's root password"* covers the Control
    Panel, where the person sets a password at create. The enrollment script then leaves
    password login on (`enrollment.ts:381`), so the box takes SSH passwords and the only
    person who knows the password is whoever reads the DO account's email, who may not be a
    Basecamp user.
  - **With a key: DO turns password login off and emails nothing.** The enrollment drop-in
    `10-basecamp.conf` turns it off as well. It sorts before cloud-init's `50-cloud-init.conf`,
    and sshd takes the first value it reads.
  - **Recovery with no working key** is the Control Panel: Settings, then Reset Root
    (which emails a temporary password), then the Recovery Console. That works on Ubuntu and
    Debian only. AlmaLinux, Fedora and Rocky cannot be reset from outside the box
    ([lost SSH key](https://docs.digitalocean.com/support/i-lost-the-ssh-key-for-my-droplet/)).
  - **Not yet tested on a real droplet.** The email on an API create rests on one DO page.
    Confirming it means paying for a droplet, so it is the owner's call and does not block
    Phase 1, which installs a key either way.
  - **The stand-in:** `CREATED` keeps the whole create body, `ssh_keys` included, so 1.2's
    `compute.test.ts` row can assert on it. It accepts any `ssh_keys` without checking that
    they name a key it holds, and its posture reading carries no keys (that is 1.4). The
    email happens outside the API, so the stand-in needs nothing for it.
- [ ] 0.2 Whether `fli basecamp:create` / `fli server:create` ever write a Server row, and
  which step does
  - `basecamp:create` (read 2026-11-14, `commands/basecamp/create.md:117`): an install makes
    the admin, enrolls the box with `fli deploy:outpost`, then mints an admin API key filed in
    `~/.config/fli/basecamps.json`. After that step a Server row exists and `fli` holds a key
    to Basecamp's API, so the record goes through that API, not a second path. `server:create`
    is not yet traced
- [x] 0.3 Whether an `sshKey` Secret holding only a private key yields a public key line, not
  only a fingerprint (`privateKeyBlobs` in `posture.ts` has the blob; the type prefix is what
  is owed)
  - **Yes, for every OpenSSH private key.** The type prefix is the blob's own first string,
    so the line is `<type> <base64(blob)>`. Run 2026-11-14 with keys from `ssh-keygen`:
    ed25519, ed25519 with a passphrase, RSA and ECDSA each gave back exactly the
    `<type> <body>` in their `.pub`. A passphrase does not matter, because the public blob
    sits in the unencrypted header.
  - **The comment is lost.** It sits in the encrypted private section, so a derived line
    has none. The `name` given to `connector.sshKey()` is the label DO shows.
  - **A PEM key (`BEGIN RSA PRIVATE KEY`) has no public blob, but its public half can be
    derived** when the key is unencrypted: `createPublicKey(pem)` gives the JWK, and
    `ssh-rsa` + `e` + `n` builds a matching line. An encrypted PEM gives nothing without its
    passphrase. `publicKeyFingerprints` skips PEM today, so a Secret holding only a PEM key
    grades `ssh.unknown-key` unknown. If 1.1 reads PEM keys, fingerprints should read the
    same set, so that the key installed and the key graded are always the same key.

### Phase 1 — Key at create (Q1 = A)

Goal: an API-made box carries the keys its `sshKeyId` Secret names.
Done when: a `compute.test.ts` row asserts the create body carries the key, and a box the
stand-in made grades `ssh.unknown-key` pass.

- [ ] 1.1 `publicKeyLines(data)` beside `publicKeyFingerprints`: every public key line in a
  Secret, plus the line for each private key's public half, unencrypted RSA PEM keys
  included (owner, 2026-11-14). `publicKeyFingerprints` reads the same set, so the key
  installed and the key graded are always the same key
- [ ] 1.2 `provisionStep('create')` resolves `sshKeyId` (scoped to the workspace, as
  `refuseForeignAccount` already does), calls `connector.sshKey()` per line, passes `sshKeys`
- [ ] 1.3 The `sshKeyId` picker on the Provision screen. It defaults to the workspace's only
  `sshKey` Secret when there is one, and warns that the box will carry no key and keep
  password login on when nothing is picked
- [ ] 1.4 The stand-ins write the created machine's `ssh_keys` into the posture reading they
  serve

### Phase 2 — `fli` records its key (Q2 = A)

Goal: Basecamp's own box names the key `fli` put on it.
Done when: after `fli basecamp:create` against a stand-in, the box's Server row has an
`sshKeyId` whose Secret holds the key from `--key`.

- [ ] 2.1 After `basecamp:create` mints its admin key, store or reuse the `sshKey` Secret
  through Basecamp's API and set the box's `sshKeyId`; `server:create` follows once 0.2
  traces it

### Phase 3 — The keys panel (Q3 = B)

Goal: a person settles every key on a box from its server page, with no SSH session.
Done when: a Basecamp service test row refuses removing a held key, an `outpost` test row
refuses removing the last key, and a drive on the server page against a stand-in trusts one
stranger key and removes another, after which `ssh.unknown-key` grades pass, and a test row
marks one key or not as the accepted types change.

- [ ] 3.1 The Outpost reports each key's public line beside its fingerprint: read the file
  itself and fingerprint each line, since `ssh-keygen -lf` drops the line Trust needs.
  It also reports the key types `sshd -T` accepts (`pubkeyacceptedalgorithms`,
  `pubkeyacceptedkeytypes` before 8.5; an RSA key is listed there as `rsa-sha2-*`)
- [ ] 3.2 The keys panel on the server's page, from the latest posture reading: user, type,
  fingerprint, comment, and held-or-stranger. With no `sshKeyId` named it lists the keys and
  disables both acts, since no key is a stranger until a Secret says who is known. It says
  it shows root's keys only. A line whose type 3.1's list lacks is marked as one
  the box's sshd refuses, held or not (`ssh-dss`, `ssh-mldsa44-ed25519` on an older box;
  `FJS-4831`). With no list read, nothing is marked
- [ ] 3.3 Trust appends the key's public line to the `sshKeyId` Secret, scoped to the
  workspace as `refuseForeignAccount` is
- [ ] 3.4 Remove from box: a signed Outpost command that deletes one line by fingerprint.
  Basecamp refuses a fingerprint the Secret holds; the Outpost fingerprints the file's own
  lines at act time (no caller-supplied path or pattern), refuses the file's last key,
  writes through a temp file and rename at mode 0600, and keeps the prior file beside it
- [ ] 3.5 Either act refreshes the posture reading, so the panel and the control agree
- [ ] 3.6 Each act leaves its own audit record naming who acted and which fingerprint, since
  the Secret edit Trust makes logs as `[redacted]`

## See also

`IDEAS/server-posture.md` (Q12, `ssh.unknown-key`) · `IDEAS/deploy-plane.md` (the install
rings, `FJS-D241`) · `IDEAS/zero-to-live.md` (ring 0, `FJS-D1253`)
