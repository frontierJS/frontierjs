// src/domain/host/posture.ts — the one grader of a machine's security posture.
//
// The Outpost reports FACTS (`inspector.posture()` in packages/outpost) and this
// file decides what they mean. What a machine SHOULD look like is derived from
// Basecamp's own rows — the apps placed on it, the SSH port, the key it was
// given — so a grader on the box would be a second owner of that, and a stale
// one until the Outpost is upgraded (IDEAS/server-posture.md).
//
// Pure: no db, no clock, no app, no network. `declaredFor` takes the rows,
// `gradePosture` takes the readings, `now` and what the advisory sources said
// (`checkComponents`), and every test of a control goes here.
//
// A reading the box could not take arrives as `null`, and a control reading it
// is `'unknown'` — never passing. A grader that read a missing `sshd -T` as
// "password auth is off" would report the box clean exactly when it could not
// look, which is `alerting.ts`'s *no-data is not resolved* for the same reason.

import { createHash } from 'node:crypto'
import { headroomShort } from './db-disk.ts'
import type { DatabaseDisk } from './db-disk.ts'
import type { RuntimeReading } from './runtime.ts'
import { RUNTIME_RESTART_HOLD_MS } from './runtime.ts'
import { MACHINE, componentById } from './components.ts'
import type { VersionsReading } from './components.ts'
import type { ComponentCheck, ComponentChecks } from '../../core/dependencies.ts'

// ─── The wire ─────────────────────────────────────────────────────────────
// snake_case: the Outpost's contract, not this app's model fields.

export interface Listener   { address: string; port: number; process: string | null }
export interface Published  { host_ip: string; host_port: number; container_port: number; proto: string }

export interface PostureReadings {
  os?:           { id: string; version: string; codename?: string | null } | null
  kernel?:       { running: string; installed: string[] } | null
  reboot?:       { required: boolean; since: string | null; pkgs: string[] } | null
  updates?:      { pending: number; security: number } | null
  auto_updates?: { enabled: boolean; last_run: string | null } | null
  versions?:     VersionsReading | null
  listening?:    Listener[] | null
  containers?:   { name: string; published: Published[] }[] | null
  firewall?:     { input_policy: string | null; forward_drop: boolean; exposed: number[] } | null
  ssh?:          { password_authentication: string; permit_root_login: string; pubkey_authentication?: string; max_auth_tries?: number } | null
  ssh_keys?:     { user: string; type?: string; bits?: number; fingerprint: string; comment?: string }[] | null
  uid0?:         string[] | null
  nopasswd?:     string[] | null
  docker_group?: string[] | null
  time?:        { synced: boolean; offset_s: number | null } | null
  // Which of multipathd and fwupd's units are active: the ones the install turns off.
  unneeded?:    { active: string[] } | null
  outpost_unit?: { exposure: number; predicate: string | null } | null
  privileged?:   { name: string; privileged: boolean; docker_sock: boolean }[] | null
  files?:        { path: string; mode: string; owner: string; group: string }[] | null
  cert?:         { expires_at: string } | null
  // The box a Basecamp runs on only: the files `fli deploy` told its Outpost
  // hold the database, the env file and the secrets directory's ENCRYPTION_KEY,
  // each null when unreadable or absent.
  host_files?:   { db: FileStat | null; env: FileStat | null; key?: FileStat | null } | null
}

export interface FileStat { path: string; mode: string; owner: string; group: string }

export type ControlState = true | false | 'unknown'
export type Severity     = 'high' | 'medium' | 'low'

export interface Control {
  id:       string
  group:    string
  ok:       ControlState
  severity: Severity
  message:  string
  /** What a person does about it: a failing control carries one, and an
   *  unknown one where a person can make it known. */
  fix?:     string
  /** `patch.component-advisories` only: each component it looked up, as the
   *  server page lists them. Kept with the grade because a lookup is as true as
   *  the day it was made, and a screen must not redo it. */
  components?: ComponentCheck[]
}

/** What this machine should look like, from Basecamp's rows. */
export interface Declared {
  /** Ports allowed to listen on a public address. */
  expectedPorts: number[]
  /** Ports an app on this machine publishes on every interface by declaration. */
  exposedPorts:  number[]
  /** SHA256 fingerprints of the keys Basecamp gave it: null when no Secret is
   *  named, empty when the named one holds no public half Basecamp can read. */
  sshKeys:       string[] | null
  /** The Outpost version this Basecamp installs, and the one the machine last reported. */
  outpost:       { expected: string | null; running: string | null }
}

/** The Outpost's own clock for this report (`OUTPOST_POSTURE_MS`). */
export const POSTURE_INTERVAL_MS = 6 * 60 * 60_000

const OUTPOST_COMMAND_PORT = 8180
const CADDY_ADMIN_PORT     = 2019

// ─── declared ─────────────────────────────────────────────────────────────

/**
 * The expected set, derived and never typed in.
 *
 * The static origin on 8181 binds loopback and Caddy fronts it (`FJS-D1459`),
 * so it is never expected; everything else on a public address is an app that
 * declared `hasExposedPort` (`FJS-D930`). An app with no hostname that does not
 * declare it is an unexpected listener, because until every published port
 * binds loopback that is what it is.
 */
export function declaredFor(input: {
  sshPort:   number | null | undefined
  apps:      { kind?: string | null; port?: number | null; hasExposedPort?: boolean | null }[]
  sshKeyData?: string | null
  expectedOutpostVersion?: string | null
  outpostVersion?:         string | null
}): Declared {
  const exposed = input.apps
    .filter(a => a.hasExposedPort && typeof a.port === 'number')
    .map(a => a.port as number)
  const expected = new Set([input.sshPort || 22, 80, 443, OUTPOST_COMMAND_PORT, ...exposed])

  return {
    expectedPorts: [...expected].sort((a, b) => a - b),
    exposedPorts:  exposed,
    sshKeys:       input.sshKeyData ? publicKeyFingerprints(input.sshKeyData) ?? [] : null,
    outpost:       { expected: input.expectedOutpostVersion ?? null, running: input.outpostVersion ?? null },
  }
}

const OPENSSH_MAGIC = 'openssh-key-v1\0'

/** The public blobs an `openssh-key-v1` private key keeps in its header, which
 *  stays unencrypted under a passphrase. A PEM key carries none. */
function privateKeyBlobs(data: string): Buffer[] {
  const blobs: Buffer[] = []
  for (const m of data.matchAll(/-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/g)) {
    // A Secret's data may hold the key JSON-quoted, so its newlines are a literal \n.
    const raw = Buffer.from(m[1].replace(/\\n|\s/g, ''), 'base64')
    if (raw.subarray(0, OPENSSH_MAGIC.length).toString('latin1') !== OPENSSH_MAGIC) continue
    let at = OPENSSH_MAGIC.length
    const u32 = () => { if (at + 4 > raw.length) throw new RangeError('truncated'); const n = raw.readUInt32BE(at); at += 4; return n }
    const str = () => { const n = u32(); if (at + n > raw.length) throw new RangeError('truncated'); const b = raw.subarray(at, at + n); at += n; return b }
    try {
      str(); str(); str()   // cipher, kdf, kdf options
      for (let i = u32(); i > 0; i--) blobs.push(str())
    } catch { /* a truncated key names nothing */ }
  }
  return blobs
}

/**
 * Every OpenSSH public key in a Secret's data, as the `SHA256:…` fingerprint
 * `ssh-keygen -lf` prints: each public key line, and the public half of each
 * OpenSSH private key. None found grades `ssh.unknown-key` unknown rather than
 * failing every key.
 */
export function publicKeyFingerprints(data: string): string[] | null {
  const found = [
    ...[...data.matchAll(/(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+|sk-[\w@.-]+) (AAAA[0-9A-Za-z+/]+=*)/g)].map(m => Buffer.from(m[1], 'base64')),
    ...privateKeyBlobs(data),
  ].map(blob => 'SHA256:' + createHash('sha256').update(blob).digest('base64').replace(/=+$/, ''))
  return found.length ? [...new Set(found)] : null
}

// ─── the controls ─────────────────────────────────────────────────────────

const isLoopback = (address: string) =>
  address.startsWith('127.') || address === '::1' || /%lo$/.test(address)

// `ss` prints every interface as `0.0.0.0`, `*` or `::`, and Docker publishes
// to `0.0.0.0` and `::` together, so all of these are "reachable from outside".
const isEveryInterface = (address: string) =>
  address === '0.0.0.0' || address === '::' || address === '*' || address === ''

// End of standard support. A release missing from the table grades unknown,
// never passing: a box on a release nobody listed is the one most likely EOL.
const EOL: Record<string, string> = {
  'ubuntu 18.04': '2023-05-31', 'ubuntu 20.04': '2025-05-31',
  'ubuntu 22.04': '2027-06-01', 'ubuntu 24.04': '2029-05-31',
  'debian 10':    '2024-06-30', 'debian 11':    '2026-08-31',
  'debian 12':    '2028-06-30', 'debian 13':    '2030-06-30',
}

const REBOOT_GRACE_DAYS = 7
// A pending reboot this old is a kernel fix nobody has run for a fortnight.
export const REBOOT_HIGH_DAYS = 2 * REBOOT_GRACE_DAYS
const CERT_WARN_DAYS    = 30
// `systemd-analyze security` scores 0 (locked down) to 10; above 7 it says EXPOSED.
const SANDBOX_MAX       = 7

/** `5.15.0-198-generic` → `5.15`, the series a kernel package belongs to. */
const series = (kernel: string) => /^(\d+\.\d+)/.exec(kernel)?.[1] ?? kernel

const days = (ms: number) => Math.floor(ms / 86_400_000)

// `severity` is a grade that climbs with age; the control's own is the floor.
type Grade = { ok: ControlState; message: string; fix?: string; severity?: Severity; components?: ComponentCheck[] }
const unknown = (why: string, fix?: string): Grade => ({ ok: 'unknown', message: why, ...(fix ? { fix } : {}) })

/**
 * Each control: its id, group, severity, and a grade of the readings.
 * A control's grade answers `unknown` whenever the reading it needs is null.
 *
 * `hardenedAtInstall` is a control `installScript()` satisfies, and the script
 * carries a `# posture: <id>` line at the step that does it. compute.test.ts
 * holds the two sets equal, so a step dropped from the install cannot leave a
 * box graded against it as though it ran.
 */
const CONTROLS: { id: string; group: string; severity: Severity; hardenedAtInstall?: true; fix?: string; grade: (r: PostureReadings, d: Declared, now: number, components: ComponentChecks | null) => Grade }[] = [
  { id: 'ssh.password-off', group: 'ssh', severity: 'high', hardenedAtInstall: true, fix: 'Sign in with an SSH key first, so this cannot lock you out. Then set PasswordAuthentication no in /etc/ssh/sshd_config.d/10-basecamp.conf on the machine, then run systemctl reload ssh', grade: (r) => {
    if (!r.ssh) return unknown('sshd -T could not be read')
    return r.ssh.password_authentication === 'no'
      ? { ok: true,  message: 'Password authentication is off' }
      : { ok: false, message: `PasswordAuthentication is ${r.ssh.password_authentication}` }
  } },

  { id: 'ssh.root-key-only', group: 'ssh', severity: 'high', hardenedAtInstall: true, fix: 'Set PermitRootLogin prohibit-password in /etc/ssh/sshd_config.d/10-basecamp.conf on the machine, then run systemctl reload ssh', grade: (r) => {
    if (!r.ssh) return unknown('sshd -T could not be read')
    const v = r.ssh.permit_root_login
    return ['no', 'prohibit-password', 'without-password'].includes(v)
      ? { ok: true,  message: `PermitRootLogin is ${v}` }
      : { ok: false, message: `PermitRootLogin is ${v} — root may log in with a password` }
  } },

  { id: 'ssh.unknown-key', group: 'ssh', severity: 'high', fix: 'Delete each key named from that user\'s ~/.ssh/authorized_keys unless you added it', grade: (r, d) => {
    if (!r.ssh_keys) return unknown('authorized_keys could not be read')
    if (!d.sshKeys)  return unknown('No SSH key is named for this machine, so no key on it can be told from a stranger\'s',
      'Press Edit on this machine and pick its SSH key: a Secret holding the private key Basecamp uses, or the public key line of each person who reaches the box')
    if (!d.sshKeys.length) return unknown('The SSH key Secret named holds no public key Basecamp can read',
      'Store the key in OpenSSH format, or add its public key line (ssh-ed25519 AAAA…) to the Secret')
    const known    = new Set(d.sshKeys)
    const strangers = r.ssh_keys.filter(k => !known.has(k.fingerprint))
    return strangers.length
      ? { ok: false, message: `Keys Basecamp did not issue: ${strangers.map(k => `${k.user} ${k.fingerprint}${k.comment ? ` (${k.comment})` : ''}`).join(', ')}` }
      : { ok: true,  message: `${r.ssh_keys.length} authorized key(s), all issued by Basecamp` }
  } },

  { id: 'net.firewall-default-deny', group: 'network', severity: 'high', hardenedAtInstall: true, fix: 'On the machine, run systemctl enable --now basecamp-firewall.service and check nft list table inet basecamp', grade: (r) => {
    if (!r.firewall) return unknown('The firewall ruleset could not be read')
    return r.firewall.input_policy === 'drop'
      ? { ok: true,  message: 'Inbound policy is drop' }
      : { ok: false, message: r.firewall.input_policy ? `Inbound policy is ${r.firewall.input_policy}` : 'No inbound filter chain' }
  } },

  { id: 'net.unexpected-listener', group: 'network', severity: 'high', fix: 'Stop the process named or bind it to 127.0.0.1; a port an app must serve publicly is declared on that App', grade: (r, d) => {
    if (!r.listening) return unknown('Listening sockets could not be read')
    const expected = new Set(d.expectedPorts)
    const strays   = r.listening.filter(l => !isLoopback(l.address) && !expected.has(l.port))
    const named    = [...new Map(strays.map(l => [`${l.port}`, `${l.port}${l.process ? ` (${l.process})` : ''}`])).values()]
    return named.length
      ? { ok: false, message: `Listening on a public address: ${named.join(', ')}` }
      : { ok: true,  message: 'Nothing unexpected listens on a public address' }
  } },

  { id: 'net.container-public', group: 'network', severity: 'high', fix: 'Publish the container\'s port on 127.0.0.1 only, or declare it on the App that needs it public', grade: (r, d) => {
    if (!r.containers) return unknown('Published container ports could not be read')
    const exposed = new Set(d.exposedPorts)
    const open    = r.containers.flatMap(c => c.published
      .filter(p => isEveryInterface(p.host_ip) && !exposed.has(p.host_port))
      .map(p => ({ name: c.name, port: p.host_port })))
    if (!open.length) return { ok: true, message: 'No container publishes an undeclared port on every interface' }

    // A published port is forwarded, never input, so it is reachable whatever
    // the inbound policy says unless the forward chain drops it; the box's
    // exposed set is what that chain lets through.
    const fw = r.firewall
    if (!fw) return unknown(`Published on every interface (${open.map(o => o.port).join(', ')}) and the firewall could not be read`)
    const bare  = fw.forward_drop ? open.filter(o => fw.exposed.includes(o.port)) : open
    const named = [...new Set(bare.map(o => `${o.port} (${o.name})`))].join(', ')
    if (!bare.length) return { ok: true, message: 'Every undeclared public container port is dropped by the firewall' }
    return fw.forward_drop
      ? { ok: false, message: `Let through by the firewall's exposed set though no app declares it: ${named}` }
      : { ok: false, message: `Published on every interface with no forward drop: ${named}` }
  } },

  { id: 'net.caddy-admin-loopback', group: 'network', severity: 'high', fix: 'Set Caddy\'s global admin option to localhost:2019 and restart Caddy', grade: (r) => {
    if (!r.listening) return unknown('Listening sockets could not be read')
    const admin = r.listening.filter(l => l.port === CADDY_ADMIN_PORT)
    if (!admin.length) return { ok: true, message: 'Caddy\'s admin API is not listening' }
    return admin.every(l => isLoopback(l.address))
      ? { ok: true,  message: 'Caddy\'s admin API is on loopback only' }
      : { ok: false, message: `Caddy's admin API listens on ${admin.filter(l => !isLoopback(l.address)).map(l => l.address).join(', ')}` }
  } },

  { id: 'patch.security-pending', group: 'patching', severity: 'medium', hardenedAtInstall: true, fix: 'On the machine, run systemctl start apt-daily-upgrade.service, or wait a day for its timer; then see patch.reboot-pending', grade: (r) => {
    if (!r.updates) return unknown('Pending updates could not be read')
    return r.updates.security === 0
      ? { ok: true,  message: `No security updates pending (${r.updates.pending} other)` }
      : { ok: false, message: `${r.updates.security} security update(s) pending` }
  } },

  { id: 'patch.component-advisories', group: 'patching', severity: 'medium', grade: (_r, _d, _now, components) => gradeComponents(components) },

  { id: 'patch.auto-updates-on', group: 'patching', severity: 'medium', hardenedAtInstall: true, fix: 'On the machine, run systemctl enable --now apt-daily.timer apt-daily-upgrade.timer and check /etc/apt/apt.conf.d/20auto-upgrades', grade: (r) => {
    if (!r.auto_updates) return unknown('unattended-upgrades could not be read')
    return r.auto_updates.enabled
      ? { ok: true,  message: r.auto_updates.last_run ? `Automatic updates on, last run ${r.auto_updates.last_run}` : 'Automatic updates on' }
      : { ok: false, message: 'Automatic security updates are off' }
  } },

  { id: 'patch.reboot-pending', group: 'patching', severity: 'medium', fix: 'Run Patch and reboot from the server page at a quiet hour', grade: (r, _d, now) => {
    if (!r.reboot) return unknown('reboot-required could not be read')
    if (!r.reboot.required) return { ok: true, message: 'No reboot required' }

    // `/var/run/reboot-required` can name a kernel that will never boot — a
    // 5.15 image installed beside a running 6.8 HWE kernel — and graded on its
    // age alone this control would fail forever. A pending reboot is one whose
    // packages are something other than another series' kernel.
    const running = r.kernel?.running ? series(r.kernel.running) : null
    const real = r.reboot.pkgs.filter(p => {
      if (p === 'linux-base') return false
      const image = /^linux-image-(.+)$/.exec(p)
      return !(image && running && series(image[1]) !== running)
    })
    if (r.reboot.pkgs.length && !real.length)
      return { ok: true, message: `Reboot-required names only another kernel series (${r.reboot.pkgs.join(', ')})` }

    const since = r.reboot.since ? Date.parse(r.reboot.since) : NaN
    if (!Number.isFinite(since)) return unknown('A reboot is required and when it became required could not be read')
    const age = days(now - since)
    if (age < REBOOT_GRACE_DAYS) return { ok: true, message: `Reboot required for ${age} day(s)` }
    return age < REBOOT_HIGH_DAYS
      ? { ok: false, message: `Reboot required for ${age} days` }
      : { ok: false, message: `Reboot required for ${age} days`, severity: 'high' }
  } },

  { id: 'os.eol', group: 'os', severity: 'medium', fix: 'Run do-release-upgrade on the machine, or provision a new one and move its apps there', grade: (r, _d, now) => {
    if (!r.os) return unknown('/etc/os-release could not be read')
    const eol = EOL[`${r.os.id} ${r.os.version}`]
    if (!eol) return unknown(`No support date known for ${r.os.id} ${r.os.version}`)
    return Date.parse(eol) > now
      ? { ok: true,  message: `${r.os.id} ${r.os.version} is supported until ${eol}` }
      : { ok: false, message: `${r.os.id} ${r.os.version} left support on ${eol}` }
  } },

  { id: 'time.synced', group: 'runtime', severity: 'low', hardenedAtInstall: true, fix: 'On the machine, run systemctl restart chrony and check chronyc tracking', grade: (r) => {
    if (!r.time) return unknown('Time sync could not be read')
    return r.time.synced
      ? { ok: true,  message: r.time.offset_s === null ? 'Clock synchronized' : `Clock synchronized, offset ${r.time.offset_s}s` }
      : { ok: false, message: 'The clock is not synchronized' }
  } },

  // multipathd and fwupd have no work on a cloud machine, and fwupd wakes on
  // D-Bus to poll for firmware (FJS-D1825). Off at install; one turned back on
  // by a person or a package upgrade shows here.
  { id: 'host.unneeded-services', group: 'runtime', severity: 'low', hardenedAtInstall: true,
    fix: 'As root on this box: systemctl disable --now multipathd.service multipathd.socket; systemctl mask --now fwupd.service fwupd-refresh.timer',
    grade: (r) => {
    if (!r.unneeded) return unknown('The state of multipathd and fwupd could not be read')
    return r.unneeded.active.length
      ? { ok: false, message: `Running, and not needed on this box: ${r.unneeded.active.join(', ')}` }
      : { ok: true,  message: 'multipathd and fwupd are off' }
  } },

  { id: 'outpost.sandbox', group: 'outpost', severity: 'low', hardenedAtInstall: true, fix: 'Press Re-enroll this machine on its screen: the install rewrites outpost.service with its sandbox', grade: (r) => {
    if (!r.outpost_unit) return unknown('systemd-analyze security could not score the outpost unit')
    return r.outpost_unit.exposure <= SANDBOX_MAX
      ? { ok: true,  message: `outpost.service exposure ${r.outpost_unit.exposure}` }
      : { ok: false, message: `outpost.service exposure ${r.outpost_unit.exposure}${r.outpost_unit.predicate ? ` ${r.outpost_unit.predicate}` : ''}` }
  } },

  { id: 'outpost.cert-expiry', group: 'outpost', severity: 'medium', grade: (r, _d, now) => {
    if (!r.cert) return unknown('The command port\'s certificate could not be read')
    const left = days(Date.parse(r.cert.expires_at) - now)
    if (!Number.isFinite(left)) return unknown(`Unreadable expiry: ${r.cert.expires_at}`)
    return left > CERT_WARN_DAYS
      ? { ok: true,  message: `Certificate valid for ${left} days` }
      : { ok: false, message: left < 0 ? `Certificate expired ${-left} day(s) ago` : `Certificate expires in ${left} day(s)` }
  } },

  // Re-enrolling is the one path that moves a running Outpost to a new version
  // (FJS-D1820): the unit pins it, and an install against an online row runs nothing.
  { id: 'outpost.version-behind', group: 'outpost', severity: 'medium', grade: (_r, d) => {
    const { expected, running } = d.outpost
    if (!running || !expected) return unknown('The Outpost has not reported its version')
    let order: number
    try { order = Bun.semver.order(running, expected) } catch { return unknown(`Unreadable version: ${running}`) }
    return order >= 0
      ? { ok: true,  message: `Outpost ${running}` }
      : { ok: false, message: `Outpost ${running} runs here; this Basecamp installs ${expected}`,
          fix: 'Press Re-enroll this machine on its screen, and run the command it gives on the machine' }
  } },

  { id: 'accounts.extra-uid0', group: 'accounts', severity: 'high', fix: 'Unless you made the account, treat the machine as compromised: rebuild it rather than clean it', grade: (r) => {
    if (!r.uid0) return unknown('/etc/passwd could not be read')
    const extra = r.uid0.filter(u => u !== 'root')
    return extra.length
      ? { ok: false, message: `uid 0 besides root: ${extra.join(', ')}` }
      : { ok: true,  message: 'Only root has uid 0' }
  } },

  // CIS Docker 1.2.2. dockerd mounts the host's / into any container it is
  // asked for, so a member is root, and reads every secret a file mode or an
  // env file was meant to keep from them (`FJS-3359`). The Outpost runs as
  // root and needs nobody in it.
  { id: 'accounts.docker-group', group: 'accounts', severity: 'high', fix: 'On the machine, run gpasswd -d <user> docker for each user named', grade: (r) => {
    if (!r.docker_group) return unknown('The docker group could not be read')
    return r.docker_group.length
      ? { ok: false, message: `In the docker group, which is root on this box: ${r.docker_group.join(', ')}` }
      : { ok: true,  message: 'The docker group has no members' }
  } },

  { id: 'docker.privileged', group: 'runtime', severity: 'high', fix: 'Redeploy the container without privileged mode or the docker.sock mount; if no app of yours runs it, find who started it', grade: (r) => {
    if (!r.privileged) return unknown('Containers could not be inspected')
    const bad = r.privileged.filter(c => c.privileged || c.docker_sock)
    return bad.length
      ? { ok: false, message: `Privileged or holding docker.sock: ${bad.map(c => c.name.replace(/^\//, '')).join(', ')}` }
      : { ok: true,  message: 'No container is privileged or mounts docker.sock' }
  } },
]

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low']
const bySeverity = (s: string | null) => { const i = SEVERITY_ORDER.indexOf(s ?? ''); return i < 0 ? SEVERITY_ORDER.length : i }

/**
 * `patch.component-advisories`: nothing the machine runs is named by a
 * published advisory. A known one fails whatever else went unanswered; short of
 * that, a lookup without a whole answer or a version the machine could not read
 * is unknown, or a Bun that failed to print its version would close the finding
 * against it. A component the Outpost is too old to report is neither, and the
 * message names it. `severity` is the floor, raised by a high or critical one.
 */
function gradeComponents(found: ComponentChecks | null): Grade {
  if (!found) return unknown('Component advisories were not looked up')
  const graded = found.checks.filter(c => c.graded)
  if (!graded.length) return unknown('No component version was reported')

  const name = (c: ComponentCheck) => {
    const elsewhere = c.where.length === 1 && c.where[0] === MACHINE ? '' : ` (${c.where.join(', ')})`
    return `${c.label} ${c.version}${elsewhere}`
  }
  const worst    = (c: ComponentCheck) => Math.min(...c.advisories.map(a => bySeverity(a.severity)))
  const affected = graded.filter(c => c.advisories.length).sort((a, b) => worst(a) - worst(b))
  const open     = graded.filter(c => c.error)
  const gaps     = [
    ...open.map(c => `${name(c)}: ${c.error}`),
    ...(found.unread.length ? [`could not be read on the machine: ${found.unread.join(', ')}`] : []),
    ...(found.missing.length ? [`not reported, so not checked: ${found.missing.join(', ')}`] : []),
  ]
  const say  = (...parts: string[]) => [...parts, ...gaps].join('; ')
  const grade = { components: found.checks }

  if (affected.length) return { ok: false, ...grade, ...(worst(affected[0]) <= bySeverity('high') ? { severity: 'high' as const } : {}),
    message: say(...affected.map(c => `${name(c)} has ${[...c.advisories].sort((a, b) => bySeverity(a.severity) - bySeverity(b.severity))
      .map(a => `${a.id} (${a.severity ?? 'severity not given'}, ${a.fixedIn ? `fixed in ${a.fixedIn}` : 'no fixed release named'})`).join(', ')}`)),
    fix: [...new Set(affected.map(c => c.id))].map(id => `${componentById(id)!.label}: ${componentById(id)!.upgrade}`).join('. ') }
  if (open.length || found.unread.length) return { ok: 'unknown', message: say(), ...grade }
  return { ok: true, message: say(`No published advisory names ${graded.map(name).join(', ')}`), ...grade }
}

export const CONTROL_IDS         = CONTROLS.map(c => c.id)
export const HARDENED_AT_INSTALL = CONTROLS.filter(c => c.hardenedAtInstall).map(c => c.id)

/**
 * Grade one report.
 *
 * A report older than twice its interval grades every control `unknown`: the
 * Outpost stopped reporting, and the last answer it gave says nothing about the
 * box now. Stale reads as unknown, never as the clean answer it last gave.
 */
export function gradePosture(
  readings: PostureReadings | null | undefined,
  declared: Declared,
  { at, now, intervalMs = POSTURE_INTERVAL_MS, components = null }:
    { at: string | number; now: number; intervalMs?: number; components?: ComponentChecks | null },
): Control[] {
  const taken = typeof at === 'number' ? at : Date.parse(at)
  const stale = !Number.isFinite(taken) || now - taken > 2 * intervalMs

  return CONTROLS.map(({ id, group, severity, fix, grade }) => {
    if (stale || !readings) return { id, group, severity, ok: 'unknown' as const,
      message: stale ? 'The last report is stale' : 'No report' }
    let g: Grade
    try { g = grade(readings, declared, now, components) }
    catch { g = unknown('The reading was not in the shape the grader expects') }
    return { id, group, severity, ...g, ...(g.ok === false && fix ? { fix } : {}) }
  })
}

// ─── replication ──────────────────────────────────────────────────────────
// Graded on READ from `Server.replication`, which every heartbeat rewrites, so
// a stopped unit is red within one beat of this window rather than at the
// next six-hourly report. `last_sync_at` is Litestream's own, and it stops
// when the bucket stops answering: Litestream's `addr` metrics count local
// WAL syncs, which carry on while nothing reaches the bucket.

/** Behind by more than this is failing. A healthy app reads about one heartbeat behind. */
export const REPLICA_MAX_LAG_MS = 5 * 60_000

export interface ReplicationReading {
  apps?:       { app_id: string; status: string | null; last_sync_at: string | null; databases?: number }[]
  // Basecamp's own database, on its box only.
  host?:       { status: string | null; last_sync_at: string | null; databases?: number }
  error?:      string
  checked_at?: string
}

/** One app's distance from its bucket, as the App screen draws it; a null
 *  `appId` is Basecamp's own, as `/hub/backups/` does. */
export function replicaLag(reading: ReplicationReading | null | undefined, appId: string | null, now: number):
  { lastSyncAt: string | null; lagMs: number | null; late: boolean; status: string | null; error: string | null; checkedAt: string | null } {
  const entry = (appId === null ? reading?.host : reading?.apps?.find(a => a.app_id === appId)) ?? null
  const at    = entry?.last_sync_at ? Date.parse(entry.last_sync_at) : NaN
  const lagMs = Number.isFinite(at) ? Math.max(0, now - at) : null
  return {
    lastSyncAt: entry?.last_sync_at ?? null,
    lagMs,
    late:       lagMs === null || lagMs > REPLICA_MAX_LAG_MS,
    status:     entry?.status ?? null,
    error:      reading?.error ?? null,
    checkedAt:  reading?.checked_at ?? null,
  }
}

const minutes = (ms: number) => Math.round(ms / 60_000)

/** `backup.replica-lag`: every app placed here that names a replica, and
 *  Basecamp's own database when `host`, is within `REPLICA_MAX_LAG_MS`. */
export function gradeReplication(
  reading: ReplicationReading | null | undefined,
  apps:    { id: string; slug: string }[],
  now:     number,
  host     = false,
): Control {
  const control = (g: Grade): Control => ({ id: 'backup.replica-lag', group: 'backup', severity: 'high', ...g })
  if (!apps.length && !host) return control({ ok: true, message: 'No app on this machine replicates' })
  const checked = reading?.checked_at ? Date.parse(reading.checked_at) : NaN
  if (!Number.isFinite(checked)) return control(unknown('This machine has not reported Litestream — an Outpost too old to read it, or no heartbeat yet'))
  if (now - checked > REPLICA_MAX_LAG_MS) return control(unknown(`The last Litestream reading is ${minutes(now - checked)} min old`))
  if (reading?.error) return control({ ok: false, message: reading.error })

  const behind: string[] = []
  let worst = 0
  const expected = [
    ...apps.map(a => ({ id: a.id as string | null, name: a.slug, listed: !!reading?.apps?.some(r => r.app_id === a.id),
      why: 'no volume yet, or the list has not reached this machine' })),
    ...(host ? [{ id: null, name: 'Basecamp\'s own database', listed: !!reading?.host,
      why: 'the list has not reached this machine, or its Outpost has no OUTPOST_HOST_DB_PATH' }] : []),
  ]
  for (const e of expected) {
    const { lagMs } = replicaLag(reading, e.id, now)
    if (!e.listed) behind.push(`${e.name} is not replicating here (${e.why})`)
    else if (lagMs === null) behind.push(`${e.name} has never synced`)
    else if (lagMs > REPLICA_MAX_LAG_MS) behind.push(`${e.name} is ${minutes(lagMs)} min behind its bucket`)
    else worst = Math.max(worst, lagMs)
  }
  const what = [apps.length ? `${apps.length} app(s)` : '', host ? 'Basecamp\'s own database' : ''].filter(Boolean).join(' and ')
  return behind.length
    ? control({ ok: false, message: behind.join('; ') })
    : control({ ok: true,  message: `${what} replicating, at most ${Math.round(worst / 1000)}s behind` })
}

// ─── read-only copies ─────────────────────────────────────────────────────
// Graded on READ from the `AppCopy` rows naming this machine. Age is the last
// refresh that served the copy, never `asOf`: a quiet App's newest write stays
// where it was while every refresh succeeds (`FJS-D1999`).

export interface CopyReading {
  name:        string
  /** Two of its cron's intervals: one missed refresh is a notice, two is this control. */
  maxAgeMs:    number
  refreshedAt: string | null
  status:      string | null
  error:       string | null
  createdAt:   string
}

const span = (ms: number) => ms < 72 * 3_600_000 ? `${Math.round(ms / 3_600_000)} h` : `${days(ms)} days`

/** `backup.copy-age`: each read-only copy on this machine was served inside two of its schedule's intervals. */
export function gradeCopies(copies: CopyReading[], now: number): Control {
  const control = (g: Grade): Control => ({ id: 'backup.copy-age', group: 'backup', severity: 'medium', ...g,
    ...(g.ok === false ? { fix: 'Open the App\'s Backups tab: the read-only copy card names the last refresh\'s error, and turning the copy off and on runs one now' } : {}) })
  if (!copies.length) return control({ ok: true, message: 'No read-only copy is served from this machine' })

  const behind: string[] = []
  for (const c of copies) {
    const why = c.error ? `: ${c.error}` : ''
    if (c.refreshedAt) {
      const age = now - Date.parse(c.refreshedAt)
      if (age > c.maxAgeMs) behind.push(`${c.name}'s copy was last refreshed ${span(age)} ago, past its schedule's ${span(c.maxAgeMs)}${why}`)
    } else if (c.status === 'failed') behind.push(`${c.name}'s copy has never been served here${why}`)
    else if (c.status !== 'running' && now - Date.parse(c.createdAt) > c.maxAgeMs)
      behind.push(`${c.name}'s copy has not been refreshed since it was turned on ${span(now - Date.parse(c.createdAt))} ago`)
  }
  return behind.length
    ? control({ ok: false, message: behind.join('; ') })
    : control({ ok: true,  message: `${copies.length} read-only cop${copies.length === 1 ? 'y' : 'ies'} inside ${copies.length === 1 ? 'its' : 'their'} schedule` })
}

// ─── runtime ──────────────────────────────────────────────────────────────
// Graded on READ from `Server.runtime`, which every heartbeat rewrites. A
// container under `--restart unless-stopped` that keeps crashing still reads
// `running` on `App.status`, which only a deploy moves (`FJS-3853`); this is
// the observation that says otherwise.

/** Older than this, the reading says nothing about the box now. */
export const RUNTIME_MAX_AGE_MS = 5 * 60_000

function runtimeAge(reading: RuntimeReading | null | undefined, what: string, now: number): Grade | null {
  const checked = reading?.checked_at ? Date.parse(reading.checked_at) : NaN
  if (!Number.isFinite(checked)) return unknown(`This machine has not reported its ${what} — an Outpost too old to read them, or no heartbeat yet`)
  if (now - checked > RUNTIME_MAX_AGE_MS) return unknown(`The last ${what} reading is ${minutes(now - checked)} min old`)
  return null
}

/** `runtime.containers`: every live placement here has a container, and every
 *  one of theirs but a swap's set-aside (Q4 A) is running. `apps` is the
 *  Server's live placements of a long-running kind, by id and slug. */
export function gradeRuntimeContainers(
  reading: RuntimeReading | null | undefined,
  apps:    { id: string; slug: string }[],
  now:     number,
): Control {
  const control = (g: Grade): Control => ({ id: 'runtime.containers', group: 'runtime', severity: 'high', ...g })
  const stale = runtimeAge(reading, 'containers', now)
  if (stale) return control(stale)
  if (!reading?.containers) return control(unknown('The machine could not list its containers (docker ps failed)'))

  const slug = new Map(apps.map(a => [a.id, a.slug]))
  const live = reading.containers.filter(c => !c.replaced && !!c.app_id && slug.has(c.app_id))
  const bad: string[] = []
  for (const c of live) {
    if (c.state === 'running') {
      // A restart the receiver stamped inside the hold window (`FJS-D1860`):
      // the container is up again, and the control still says it fell.
      const seen = c.restartedAt ? Date.parse(c.restartedAt) : NaN
      if (Number.isFinite(seen) && now - seen <= RUNTIME_RESTART_HOLD_MS)
        bad.push(`${(c.app_id && slug.get(c.app_id)) ?? c.name} restarted ${c.restartsSinceLast ?? 1} time(s) ${minutes(now - seen)} min ago${c.oom_killed ? ', out of memory' : ''}`)
      continue
    }
    const restarts = c.restart_count ? `, ${c.restart_count} restart(s)` : ''
    const exit     = c.exit_code != null && c.state !== 'restarting' ? `, exit ${c.exit_code}` : ''
    bad.push(`${(c.app_id && slug.get(c.app_id)) ?? c.name} is ${c.state ?? 'in an unknown state'}${restarts}${exit}${c.oom_killed ? ', out of memory' : ''}`)
  }
  for (const a of apps)
    if (!live.some(c => c.app_id === a.id)) bad.push(`${a.slug} has no container on this machine`)

  return bad.length
    ? control({ ok: false, message: bad.join('; ') })
    : control({ ok: true,  message: `${live.length} container(s) running` })
}

/** `runtime.units`: every supervised unit the machine has is `active`. A unit
 *  systemd does not know (`load` not-found) is not installed here and is not
 *  graded: `basecamp-litestream` exists only where something replicates. */
export function gradeRuntimeUnits(reading: RuntimeReading | null | undefined, now: number): Control {
  const control = (g: Grade): Control => ({ id: 'runtime.units', group: 'runtime', severity: 'high', ...g })
  const stale = runtimeAge(reading, 'units', now)
  if (stale) return control(stale)
  if (!reading?.units) return control(unknown('The machine could not read its systemd units'))

  const installed = reading.units.filter(u => u.load !== 'not-found')
  const bad = installed.filter(u => u.active !== 'active')
    .map(u => `${u.unit} is ${u.active ?? 'in an unknown state'}${u.sub ? ` (${u.sub})` : ''}`)
  return bad.length
    ? control({ ok: false, message: bad.join('; ') })
    : control({ ok: true,  message: `${installed.length} unit(s) active` })
}

// ─── ingress names ────────────────────────────────────────────────────────
// Declared exposure, never a failure: an ingress name is on by default and
// public the moment it serves (`IDEAS/ingress-name.md` § Security 3–4), so an
// App nobody meant to publish is read here, not discovered. Graded on read
// from the rows, so a stale report cannot hide one and a switch shows at once.

/** The ingress names Caddy on a machine serves an App at (`FJS-D1952`); a redirecting one serves nothing. */
export function gradeIngressNames(names: string[]): Control {
  const sorted = [...names].sort()
  return { id: 'net.ingress-names', group: 'network', severity: 'low', ok: true,
    message: sorted.length ? `Served to the internet at ${sorted.join(', ')}` : 'No App here is served at an ingress name' }
}

// ─── the box a Basecamp runs on ───────────────────────────────────────────

// The default `backupCron` is daily, so two days is one missed run and a grace.
const BACKUP_MAX_AGE_DAYS = 2

// Owner and group may do anything; any bit for everyone else is a reader of
// `ENCRYPTION_KEY` or of every workspace's rows who is not the stack.
const worldAccess = (mode: string) => (Number.parseInt(mode, 8) & 0o007) !== 0

function fileControl(what: string, stat: FileStat | null | undefined): Grade {
  if (!stat) return unknown(`The ${what} could not be read — fli deploy writes its path into this box's Outpost config`)
  if (!/^[0-7]{3,4}$/.test(stat.mode)) return unknown(`Unreadable mode for ${stat.path}: ${stat.mode}`)
  return worldAccess(stat.mode)
    ? { ok: false, message: `${stat.path} is mode ${stat.mode} — readable outside ${stat.owner}:${stat.group}` }
    : { ok: true,  message: `${stat.path} is mode ${stat.mode}` }
}

/** How much of a key's sha256 a sentence shows: enough to tell two keys apart, never the key. */
export const shortFingerprint = (hex: string) => hex.slice(0, 12)

const HUB_CONTROLS: { id: string; group: string; severity: Severity; fix: string; grade: (r: PostureReadings | null, host: HostDeclared, now: number) => Grade }[] = [
  // Graded in process from the hub App's AppBackup rows, so a stale report does not hide it.
  { id: 'hub.backup-recent', group: 'hub', severity: 'high', fix: 'Take one now on /hub/backups/, and turn on the scheduled backup in /hub/settings/', grade: (_r, host, now) => {
    if (!host.lastBackupAt) return { ok: false, message: 'No backup has ever finished' }
    const age = days(now - Date.parse(host.lastBackupAt))
    return age <= BACKUP_MAX_AGE_DAYS
      ? { ok: true,  message: age === 0 ? 'Last backup finished today' : `Last backup finished ${age} day(s) ago` }
      : { ok: false, message: `Last backup finished ${age} days ago` }
  } },
  // An app with a scheduled backup or drill whose newest good run is older than
  // two of its own intervals, or has never finished one (`FJS-3879`). In
  // process, like the hub's, so a machine that stopped reporting does not hide it.
  { id: 'app.backup-recent', group: 'hub', severity: 'high', fix: 'Open the app\'s backups or drills and run one by hand to see why the scheduled one fails', grade: (_r, host, now) => {
    const stale = host.scheduledApps.filter(a => !a.lastOkAt || days(now - Date.parse(a.lastOkAt)) > a.maxAgeDays)
    if (!host.scheduledApps.length) return { ok: true, message: 'No app has a scheduled backup or drill' }
    return stale.length
      ? { ok: false, message: `${stale.map(a => `${a.name} ${a.what}`).join(', ')}: no good run inside ${stale.length === 1 ? 'its' : 'their'} schedule` }
      : { ok: true, message: `${host.scheduledApps.length} scheduled run(s) are current` }
  } },
  // `app.backup-recent` grades only the schedules that exist, so an App with a
  // data volume and no schedule, no bucket and no replica graded clean (`FJS-4115`).
  { id: 'app.offbox-copy', group: 'hub', severity: 'high', fix: 'Open the app\'s backups: pick a destination and a schedule, or point its replica at a bucket', grade: (_r, host) => {
    const bare = host.unprotectedApps ?? []
    return bare.length
      ? { ok: false, message: `${bare.join(', ')}: a data volume with no copy off this machine` }
      : { ok: true,  message: 'Every app with a data volume has a copy off this machine' }
  } },
  // Every archive holds `Secret.data` and the fleet's secret Variables as
  // ciphertext under ENCRYPTION_KEY, which never travels with one — so a box
  // whose key has no copy elsewhere has backups that die with it. Nothing here
  // can see that copy; a person attests it (`hubConfig.attestEscrow`), and the
  // attestation names the key by digest so a regenerated key voids it rather
  // than a stale "kept" standing. In process, like the backup control.
  { id: 'hub.key-escrowed', group: 'hub', severity: 'high', fix: 'Copy the ENCRYPTION_KEY in use off this box, then attest the copy on /hub/backups/ (fli basecamp:backup does both). Never replace the key to clear this: everything encrypted under it becomes unreadable', grade: (_r, host) => {
    if (!host.keyFingerprint) return { ok: false, message: 'ENCRYPTION_KEY is the development placeholder — a copy of it protects nothing', fix: 'Set ENCRYPTION_KEY to the output of openssl rand -hex 32 before any secret is stored, then copy it off this box and attest the copy on /hub/backups/' }
    const live = shortFingerprint(host.keyFingerprint)
    if (!host.keyEscrow) return { ok: false, message: `No copy of ENCRYPTION_KEY ${live} is attested off this box — every archive is unreadable without it` }
    const kept = shortFingerprint(host.keyEscrow.fingerprint)
    return host.keyEscrow.fingerprint === host.keyFingerprint
      ? { ok: true,  message: `A copy of ENCRYPTION_KEY ${live} was attested off this box on ${host.keyEscrow.at.slice(0, 10)}` }
      : { ok: false, message: `The attested copy is of key ${kept}, not the key in use ${live} — the key changed since ${host.keyEscrow.at.slice(0, 10)}` }
  } },
  // The hub's key can delete every archive it wrote, so a stolen hub or a prune
  // bug empties the bucket unless the vendor refuses it (`FJS-D1809`). Derived
  // from the lock the destination's `test` read; where the bucket cannot say
  // (an R2 bucket lock), a person attests it, as for the key's escrow.
  { id: 'hub.bucket-locked', group: 'hub', severity: 'high', fix: 'Turn on a compliance-mode Object Lock on the bucket (docs/backups.md § 1) and test the destination again; on R2, add a bucket lock and attest it on the destination', grade: (_r, host) => {
    const lock = host.bucketLock
    if (!lock) return unknown('The hub sends its archives to no bucket')
    if (!lock.tested) return unknown(`'${lock.name}' has not been tested, so its lock was never read`, 'Test the destination')
    if (lock.lockDays) return { ok: true, message: `'${lock.name}' keeps every archive ${lock.lockDays} day(s) under a compliance-mode Object Lock` }
    if (lock.lockDays === 0) return { ok: false, message: `'${lock.name}' has no compliance-mode Object Lock — the hub's key can delete every archive in it` }
    return lock.attestedAt
      ? { ok: true,  message: `'${lock.name}' did not answer its lock; one was attested on ${lock.attestedAt.slice(0, 10)}` }
      : { ok: false, message: `'${lock.name}' did not answer its lock and none is attested — the hub's key may delete every archive in it` }
  } },
  // A full disk refuses every write, and the backup stages its copy on this
  // same disk. In process: the report's `df` is the box's, and the database may
  // sit on another volume (`FJS-3908`).
  { id: 'hub.disk-free', group: 'hub', severity: 'high', fix: 'Free space on the volume named, or grow it, before the next write is refused', grade: (_r, host) => {
    const disk = host.dbDisk
    if (!disk) return unknown('The free space under the database could not be read')
    const short = headroomShort(disk)
    return short
      ? { ok: false, message: short }
      : { ok: true,  message: `${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB free on ${disk.path}; the databases are ${(disk.dbBytes / 1024 ** 2).toFixed(1)} MB` }
  } },
  { id: 'hub.db-mode',  group: 'hub', severity: 'high', fix: 'As root on this box, chmod o-rwx the path named', grade: (r) => fileControl('database volume', r?.host_files?.db) },
  { id: 'hub.env-mode', group: 'hub', severity: 'high', fix: 'As root on this box, chmod o-rwx the path named', grade: (r) => envControl(r?.host_files) },
  // The two URLs boot on their localhost defaults and nothing refuses that in
  // production: every invitation, reset link and sign-in redirect points at the
  // reader's own machine, and a provisioned box is told to enroll with itself.
  { id: 'hub.app-url', group: 'hub', severity: 'high', fix: 'Set FRONTIER_APP_URL to the address people open Basecamp at, then restart the API', grade: (_r, host) => {
    const { production, appUrl } = host.install
    if (!loopback(appUrl)) return { ok: true, message: `Emailed links point at ${appUrl}` }
    return production
      ? { ok: false, message: `FRONTIER_APP_URL is ${appUrl} — every emailed link points at the reader's own machine` }
      : { ok: true,  message: `FRONTIER_APP_URL is ${appUrl}, the development default` }
  } },
  // Enrollment refuses plain http off loopback (FJS-1603), so that one fails in
  // any environment: no machine can join until it changes.
  { id: 'hub.api-url', group: 'hub', severity: 'high', fix: 'Set FRONTIER_API_URL to the https address machines reach the API at, then restart the API', grade: (_r, host) => {
    const { production, apiUrl } = host.install
    if (loopback(apiUrl)) return production
      ? { ok: false, message: `FRONTIER_API_URL is ${apiUrl} — a provisioned machine is told to enroll with itself` }
      : { ok: true,  message: `FRONTIER_API_URL is ${apiUrl}, the development default` }
    return apiUrl.startsWith('https://')
      ? { ok: true,  message: `Machines enroll with ${apiUrl}` }
      : { ok: false, message: `FRONTIER_API_URL is ${apiUrl} — enrollment carries a machine's key and refuses anything but https` }
  } },
  // Sibling subdomains are one site, so an App at <appId>.<zone> can set a
  // Domain=<zone> cookie that Basecamp under the same zone receives: session
  // fixation against the control plane. A finding, not a refusal (`FJS-D1955`).
  { id: 'hub.ingress-zone', group: 'hub', severity: 'high', fix: 'On /dns/, move the workspace\'s ingress zone to a domain of its own that Basecamp is not opened under', grade: (_r, host) => {
    const zones = host.ingressZones ?? []
    if (!zones.length) return { ok: true, message: 'No workspace has an ingress zone' }
    const at     = hostnameOf(host.install.appUrl)
    const shared = at ? zones.filter(z => at === z.zone || at.endsWith(`.${z.zone}`)) : []
    return shared.length
      ? { ok: false, message: `${shared.map(z => `${z.workspace}'s ingress zone ${z.zone}`).join(', ')} holds ${at}, so any App served there can set a cookie Basecamp receives` }
      : { ok: true,  message: `No ingress zone holds ${at ?? host.install.appUrl}` }
  } },
  // The hub App row (`FJS-D1603`) starts nothing, so a wrong one is wrong in
  // silence: its server is where FJS-3515's address and every hub archive hang,
  // and its port is a record of what the box publishes, not an instruction.
  { id: 'hub.app-row-drift', group: 'hub', severity: 'medium', fix: 'Press Use this Basecamp server on /servers/ to place the hub App again, and set its port to what the box publishes', grade: (r, host) => {
    const row = host.hubApp
    if (!row)          return unknown('No hub App yet — Use this Basecamp server on /servers/ makes it')
    if (row === 'gone') return { ok: false, message: 'The hub settings name an App that no longer exists' }
    if (!row.placed)   return { ok: false, message: 'The hub App is placed on no server' }
    if (row.port == null || !r?.containers) return { ok: true, message: 'The hub App is placed on this box' }
    const published = r.containers.flatMap(c => c.published).filter(p => p.host_port === row.port)
    if (!published.length) return { ok: false, message: `The hub App says port ${row.port}, which no container on this box publishes` }
    const inner = row.containerPort ?? row.port
    return published.some(p => p.container_port === inner)
      ? { ok: true,  message: `The hub App is placed on this box and port ${row.port} is published` }
      : { ok: false, message: `Port ${row.port} is published to ${published[0].container_port}, not the ${inner} the hub App says` }
  } },
  // No mailer is a supported state (core/mailer.ts), and the one place an
  // operator learned of it was a log line per unsent invitation.
  { id: 'hub.mailer', group: 'hub', severity: 'medium', fix: 'Set RESEND_API_KEY, or MAIL_URL and MAIL_API_KEY for a relay, and MAIL_FROM on a domain you send from, then restart the API', grade: (_r, host) => {
    const { mailer, mailFrom } = host.install
    if (!mailer) return { ok: false, message: 'No mailer — MAIL_URL and RESEND_API_KEY are both unset, so invitations and password resets are never sent' }
    return mailFrom.endsWith('@localhost')
      ? { ok: false, message: `Mail goes through ${mailer} from ${mailFrom}, which receivers reject — set MAIL_FROM` }
      : { ok: true,  message: `Mail goes through ${mailer} from ${mailFrom}` }
  } },
  // A ping always has a server (`push.ts`), so this row NAMES the rung rather
  // than failing on one: rung 3 is public and the topic's suffix is the whole
  // secret, which an operator should read here and not discover. The one
  // failure is the hub's own ntfy App with a blank iOS relay: iOS delivers
  // through Apple, so such a phone hears nothing in the background and the
  // ping that says the box is down arrives when the app is next opened.
  { id: 'hub.push', group: 'hub', severity: 'low', fix: 'Set the iOS relay Variable on the ntfy App to https://ntfy.sh and redeploy it', grade: (_r, host) => {
    const { rung, url, relay } = host.install.push
    if (rung === 1) return { ok: true, message: `Phone pings via your ntfy at ${url}` }
    if (rung === 3) return { ok: true, message: 'Phone pings via ntfy.sh (public server; the topic is the secret)' }
    return relay
      ? { ok: true,  message: `Phone pings via the ntfy App at ${url}, iOS relayed through ${relay}` }
      : { ok: false, message: `Phone pings via the ntfy App at ${url}, whose iOS relay is blank — an iPhone hears nothing in the background` }
  } },
]

function hostnameOf(url: string): string | null {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, '') }
  catch { return null }
}

function loopback(url: string): boolean {
  try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname) }
  catch { return false }
}

// ENCRYPTION_KEY is in the env file until it moves to its own file in the
// secrets directory (FJS-3359), and the env file still holds every other secret
// after it does, so both are graded and the worse one is the answer. No key file
// is the key still in the env file, not an unknown.
function envControl(files: PostureReadings['host_files']): Grade {
  if (!files?.key) return fileControl('file holding ENCRYPTION_KEY', files?.env)
  const env = fileControl('env file', files.env)
  const key = fileControl('file holding ENCRYPTION_KEY', files.key)
  if (env.ok === false) return env
  if (key.ok !== true)  return key
  if (env.ok !== true)  return env
  return { ok: true, message: `${env.message}; ${key.message}` }
}

export const HUB_CONTROL_IDS = HUB_CONTROLS.map(c => c.id)

/** Graded from Basecamp's own rows, so a missing or stale report does not hide them. */
const IN_PROCESS = new Set(['hub.backup-recent', 'app.backup-recent', 'app.offbox-copy', 'hub.key-escrowed', 'hub.bucket-locked', 'hub.disk-free', 'hub.app-url', 'hub.api-url', 'hub.mailer', 'hub.push', 'hub.app-row-drift', 'hub.ingress-zone'])

/** What the box a Basecamp runs on should look like, beyond any fleet machine. */
export interface HostDeclared {
  /** `finishedAt` of the hub App's newest successful AppBackup; null when none has. */
  lastBackupAt:   string | null
  /** Each app with a backup or drill schedule, and when its newest good run finished; null when none has. */
  scheduledApps:  Array<{ name: string; what: 'backup' | 'drill'; maxAgeDays: number; lastOkAt: string | null }>
  /** Names of the apps that hold a data volume and send no copy off the machine: no scheduled backup to a bucket and no replica. */
  unprotectedApps?: string[]
  /** sha256 hex of the key in use; null on the development placeholder. */
  keyFingerprint: string | null
  /** The standing attestation — when, and the sha256 of the key it was made for; null when none. */
  keyEscrow:      { at: string; fingerprint: string } | null
  /** The bucket the hub's archives go to and its Object Lock as `test` read it
   *  (`lockDays` null when the bucket could not say); null when the hub names none. */
  bucketLock?:    null | { name: string; tested: boolean; lockDays: number | null; attestedAt: string | null }
  /** Each workspace's ingress zone (`FJS-D1962`); absent or empty when none has one. */
  ingressZones?:  Array<{ workspace: string; zone: string }>
  /** The hub App row: null before `useHost` made it, `gone` when the pointer names no live row. */
  hubApp:         null | 'gone' | { placed: boolean; port: number | null; containerPort: number | null }
  /** The disk the hub database lives on; null when it cannot be read (`:memory:`, or statfs failed). */
  dbDisk:         DatabaseDisk | null
  /** What the env says this installation is reached at and mails through. */
  install: {
    production: boolean
    appUrl:     string
    apiUrl:     string
    /** The address mail is posted to; null when no mailer is configured. */
    mailer:     string | null
    mailFrom:   string
    /** Which ntfy server a ping leaves through -- `app.push`, resolved at boot. */
    push:       { rung: 1 | 2 | 3; url: string; relay?: string | null }
  }
}

/**
 * The `hub.*` controls, graded from the host row's newest report. The fleet
 * controls are that row's own (`gradePosture`), so these are only what the box
 * holding `ENCRYPTION_KEY` adds. `hub.backup-recent` and `hub.key-escrowed`
 * read rows, never the report, so they are graded whether or not it is stale.
 */
export function gradeHub(
  readings: PostureReadings | null | undefined,
  host: HostDeclared,
  { at, now, intervalMs = POSTURE_INTERVAL_MS }: { at: string | number; now: number; intervalMs?: number },
): Control[] {
  const taken = typeof at === 'number' ? at : Date.parse(at)
  const stale = !Number.isFinite(taken) || now - taken > 2 * intervalMs
  return HUB_CONTROLS.map(({ id, group, severity, fix, grade }) => {
    if (!IN_PROCESS.has(id) && (stale || !readings))
      return { id, group, severity, ok: 'unknown' as const, message: stale ? 'The last report is stale' : 'No report' }
    let g: Grade
    try { g = grade(readings ?? null, host, now) }
    catch { g = unknown('The reading was not in the shape the grader expects') }
    return { id, group, severity, ...g, ...(g.ok === false ? { fix: g.fix ?? fix } : {}) }
  })
}

/** Each control's last KNOWN grade across reports, newest first. A report where
 *  a control was unknown does not forget the grade before it, so true -> unknown
 *  -> false is still a failure. Controls never graded true/false are absent. */
export function lastKnownControls(reports: Array<Control[] | null | undefined>): Control[] {
  const known = new Map<string, Control>()
  for (const report of reports)
    for (const c of report ?? [])
      if (c.ok !== 'unknown' && !known.has(c.id)) known.set(c.id, c)
  return [...known.values()]
}

/** How a graded report sorts: failing high first, then any failing, then unknown. */
export function postureRank(controls: Control[]): number {
  const failing = controls.filter(c => c.ok === false)
  return failing.filter(c => c.severity === 'high').length * 10_000
    + failing.length * 100
    + controls.filter(c => c.ok === 'unknown').length
}

const advisoryKeys = (c: Control | undefined) =>
  (c?.components ?? []).flatMap(p => p.advisories.map(a => `${p.id} ${a.id}`))

/** An advisory `after` names that the last known grade did not. A lookup that
 *  went unanswered last time makes an old one read as new: told twice is the
 *  cheap side of that mistake. */
function namesNewAdvisory(before: Control | undefined, after: Control): boolean {
  const known = new Set(advisoryKeys(before))
  return advisoryKeys(after).some(k => !known.has(k))
}

/** Which controls moved between two reports: unknown on either side is no move.
 *  A control already failing fails again when it names a new advisory, or a flaw
 *  published against a machine nobody has patched yet would reach no one. */
export function postureChanges(before: Control[] | null, after: Control[]): { failed: Control[]; restored: Control[] } {
  const prior = new Map((before ?? []).map(c => [c.id, c]))
  const newlyFailing = (c: Control) => {
    const was = prior.get(c.id)
    return was?.ok === false ? namesNewAdvisory(was, c) : was?.ok !== 'unknown'
  }
  return {
    failed:   after.filter(c => c.ok === false && newlyFailing(c)),
    restored: after.filter(c => c.ok === true  && prior.get(c.id)?.ok === false),
  }
}
