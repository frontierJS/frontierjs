// test/digitalocean.drive.ts — the connector against the sink. No fixture.
// What only this drive asks: dollars become minor units with the currency's
// exponent (84.005 → 8401, not 8400.5); a create is `starting` with no
// address; a 404 is `gone` and a destroy twice is still true; a 2xx with no
// id is `indeterminate`, not `refused`; a lost create is a `timeout` that says
// it is indeterminate, and the tag finds the machine.

import { createConduit, createStaticResolver } from '@frontierjs/conduit'
import { results, report, control, DRIVE_RESILIENCE } from '@frontierjs/conduit/testing'
import { startDoSink } from '../sink.ts'
import { digitaloceanTarget, bindSend, catalog, machine, create, destroy, list, verify, DigitalOceanError,
  powerOff, addTags, sshKey, backups, setBackups, reservedIps, reservedIp, reserveIp, assignIp, releaseIp, toSize, RESERVED_EGRESS } from '../src/index.ts'

const { got, t } = results()
const sink = startDoSink(), ctl = control(sink.url)
const slow = startDoSink({ token: 'dop_v1_other', bootMs: 50 })
const conduit = createConduit({ credentials: createStaticResolver({ DO: 'dop_v1_devtoken', DO_BAD: 'dop_v1_nope', DO_SLOW: 'dop_v1_other' }), ...DRIVE_RESILIENCE })
await conduit.register(digitaloceanTarget({ accountId: 'a', ref: 'DO', address: sink.url }))
await conduit.register(digitaloceanTarget({ accountId: 'bad', ref: 'DO_BAD', address: sink.url }))
await conduit.register(digitaloceanTarget({ accountId: 'slow', ref: 'DO_SLOW', address: slow.url }))
await conduit.register(digitaloceanTarget({ accountId: 'slowDefault', ref: 'DO', address: slow.url }))
const send = bindSend(conduit, 'provider:digitalocean:a')
const failure = async (fn: () => Promise<unknown>) => { try { await fn(); return null } catch (e) { return e instanceof DigitalOceanError ? { kind: e.failure.kind, id: e.failure.id, retryable: e.failure.retryable, retryAfterMs: e.failure.retryAfterMs, indeterminate: e.failure.indeterminate, reset: typeof e.failure.rateLimitReset } : { threw: String(e) } } }
const seen = () => ctl.seen() as unknown as Promise<{ requests: { method: string; path: string }[] }>
const spec = { name: 'web-1', region: 'nyc3', size: 's-1vcpu-1gb', image: 'ubuntu-24-04-x64', userData: '#cloud-config', tags: ['fleet', 'fleet:server:s1'] }

try {
  t('verify.goodAndBad', { good: await verify(send), bad: await verify(bindSend(conduit, 'provider:digitalocean:bad')) })
  const cat = await catalog(send)
  const c4 = cat.sizes.find(s => s.slug === 'c-4')!
  t('catalog.moneyIsMinorUnits', { price: c4.prices.nyc3, currency: c4.currency, regionsFromPrices: Object.keys(c4.prices), unavailable: cat.regions.find(r => r.slug === 'ams2')?.available, images: cat.images.length })

  const made = await create(send, spec)
  const young = await machine(send, made.providerServerId)
  await fetch(`${sink.url}/_sink/boot`, { method: 'POST', body: JSON.stringify({ id: made.providerServerId, ip: '203.0.113.50' }) })
  const up = await machine(send, made.providerServerId)
  t('create.startsWithNoAddressThenBoots', { young: young?.status, youngIp: young?.ipAddress, up: up?.status, upIp: up?.ipAddress, tags: up?.tags })
  t('list.byTag', { byIdentity: (await list(send, { tag: 'fleet:server:s1' })).length, fleet: (await list(send, { tag: 'fleet' })).length })

  t('create.refusedSizeNotInRegion', await failure(() => create(send, { ...spec, region: 'fra1', size: 'c-4' })))
  await ctl.arm({ createNoId: true })
  t('create.2xxWithNoIdIsIndeterminate', await failure(() => create(send, spec)))

  t('machine.404IsNull', { gone: await machine(send, '424242') })
  t('destroy.twiceIsTrue', { first: await destroy(send, made.providerServerId), second: await destroy(send, made.providerServerId), afterwards: await machine(send, made.providerServerId) })

  await ctl.reset(); await ctl.arm({ lost: true })
  const lost = await failure(() => create(send, { ...spec, name: 'lost-1', tags: ['fleet', 'fleet:server:lost'] }))
  const found = await list(send, { tag: 'fleet:server:lost' })
  t('create.lostIsIndeterminateAndTagFindsIt', { ...lost, attempts: (await seen()).requests.filter(r => r.method === 'POST').length, found: found.length })

  await ctl.reset(); await ctl.arm({ rateLimit: { retryAfter: 1 } })
  const t0 = Date.now(); const cat2 = await catalog(send)
  t('rateLimited.getIsReplayed', { ok: cat2.sizes.length > 0, waited: Date.now() - t0 >= 1000 })
  await ctl.arm({ rateLimit: { retryAfter: 1 } })
  t('rateLimited.createHandedToCaller', await failure(() => create(send, spec)))

  await create(send, spec)
  const createdBefore = sink.created.length
  sink.reset()
  const createdAfter = sink.created.length, fleet = (await list(send, { tag: 'fleet' })).length
  t('sink.resetEmptiesToTheSeed', { createdBefore, createdAfter, fleet, nextId: (await create(send, spec)).providerServerId, handleSaw: sink.created[0]?.user_data })

  const sendSlow = bindSend(conduit, 'provider:digitalocean:slow')
  const late = await create(sendSlow, spec), atCreate = (await machine(sendSlow, late.providerServerId))?.status
  await Bun.sleep(150)
  const booted = await machine(sendSlow, late.providerServerId)
  t('sink.tokenAndBootDelay', { tokenOption: await verify(sendSlow), defaultTokenRefused: !(await verify(bindSend(conduit, 'provider:digitalocean:slowDefault'))), atCreate, afterBoot: booted?.status, ip: booted?.ipAddress })

  // Lifted from basecamp's copy (FJS-D2429): each call below is one it made.
  sink.reset()
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIsink'
  const fp = await sshKey(send, { name: 'hub', publicKey: `${pub} hub@one` })
  const again = await sshKey(send, { name: 'hub', publicKey: `${pub} other-comment` })
  t('sshKey.addedOnceThenFoundByBody', { fp, again, posts: (await seen()).requests.filter(r => r.method === 'POST' && r.path === '/v2/account/keys').length })

  // FJS-4831: an old DSA key still on the account is one the box's sshd refuses.
  const dsa = 'ssh-dss AAAAB3NzaC1kc3MAAACBAPsink old@laptop'
  await send({ method: 'POST', path: '/v2/account/keys', body: { name: 'old', public_key: dsa } })
  const sentBefore = (await seen()).requests.length
  const old = await failure(() => sshKey(send, { name: 'hub', publicKey: dsa }))
  t('sshKey.dsaRefusedThoughTheAccountHoldsIt', { ...old, sent: (await seen()).requests.length - sentBefore, message: await sshKey(send, { name: 'hub', publicKey: dsa }).catch(e => (e as Error).message.includes('ssh-keygen -t ed25519')) })

  const keyed = await create(send, { ...spec, sshKeys: [fp], backups: { plan: 'weekly', hour: 4, weekday: 'MON' } })
  const wire = sink.created.at(-1)!
  t('create.keysAndBackupPolicyCrossTheWire', { ssh_keys: wire.ssh_keys, backups: wire.backups, backup_policy: wire.backup_policy, createdAt: typeof (await machine(send, keyed.providerServerId))?.createdAt, seedCreatedAt: (await machine(send, '901'))?.createdAt })

  const off = await backups(send, '901')
  const enabled = await setBackups(send, '901', { plan: 'daily', hour: 20 })
  const on = await backups(send, '901')
  t('backups.enableTakesOneAndReadsBack', { before: off?.enabled, enabled, after: on?.enabled, plan: on?.plan, hour: on?.hour, retentionDays: on?.retentionDays, taken: on?.taken.length, sameAgain: await setBackups(send, '901', { plan: 'daily', hour: 20 }), gone: await backups(send, '424242') })

  sink.holdBackups()
  await setBackups(send, '901', { plan: 'weekly', hour: 8, weekday: 'SUN' })
  const held = await backups(send, '901'); sink.settleBackups(); const settled = await backups(send, '901')
  sink.holdBackups(false)
  t('backups.heldChangeIsPendingUntilSettled', { pending: held?.pending, heldPlan: held?.plan, settledPending: settled?.pending, settledPlan: settled?.plan, weekday: settled?.weekday })

  t('backups.unheldPolicyRefusedBeforeSending', { ...(await failure(() => setBackups(send, '901', { plan: 'daily', hour: 3 }))), message: await setBackups(send, '901', { plan: 'daily', hour: 3 }).catch(e => (e as Error).message.includes('0, 4, 8, 12, 16, 20')) })

  sink.refuseScope('image:read')
  const denied = await backups(send, '901').catch(e => e as DigitalOceanError)
  sink.refuseScope(null)
  t('backups.403NamesTheScope', { kind: (denied as DigitalOceanError).failure?.kind, scope: (denied as DigitalOceanError).failure?.scope, said: String((denied as Error).message).endsWith('the token needs the image:read scope') })

  t('powerOff.offThen404IsFalse', { asked: await powerOff(send, keyed.providerServerId), status: (await machine(send, keyed.providerServerId))?.status, gone: await powerOff(send, '424242') })

  await addTags(send, '901', ['fleet:host', 'fleet:host'])
  t('addTags.makesTheTagThenTags', { found: (await list(send, { tag: 'fleet:host' })).map(m => m.providerServerId) })

  const ip = await reserveIp(send, 'nyc3')
  await assignIp(send, ip.ip, '901')
  const assigned = await reservedIp(send, ip.ip)
  const acrossRegions = await failure(async () => { const f = await reserveIp(send, 'fra1'); await assignIp(send, f.ip, '901') })
  await releaseIp(send, ip.ip)
  t('reservedIp.reserveAssignRelease', { fresh: ip.machineId, assigned: assigned?.machineId, region: assigned?.region, acrossRegions: acrossRegions?.kind, listed: (await reservedIps(send)).length, released: await reservedIp(send, ip.ip), releaseTwice: await releaseIp(send, ip.ip) })
  const unpriced = toSize({ slug: 's-free', vcpus: 1, memory: 512, disk: 10, regions: ['nyc3', 'fra1'] })
  t('catalog.unpricedSizeIsSoldNowhere', { regions: Object.keys(unpriced.prices), zeroPrice: toSize({ slug: 's-zero', price_monthly: 0, regions: ['nyc3'] }).prices.nyc3 })
  t('catalog.sizeArchIsX86', { arches: [...new Set((await catalog(send)).sizes.map(s => s.arch))] })
  const shN = Bun.spawnSync(['sh', '-n'], { stdin: new TextEncoder().encode(RESERVED_EGRESS) })
  t('reservedEgress.parsesAndReadsMetadata', { sh: shN.exitCode, stderr: shN.stderr.toString(), metadata: RESERVED_EGRESS.includes('md=http://169.254.169.254/metadata/v1'), anchor: RESERVED_EGRESS.includes('interfaces/public/0/anchor_ipv4/address') })
} catch (e) { console.error('\nThe drive threw:', (e as Error).stack); got.__threw = String((e as Error).message) }
finally { sink.stop(); slow.stop(); await conduit.destroy() }

process.exit(report(got, {
  'verify.goodAndBad':                 { good: true, bad: false },
  'catalog.moneyIsMinorUnits':         { price: 8401, currency: 'USD', regionsFromPrices: ['nyc3'], unavailable: false, images: 2 },
  'create.startsWithNoAddressThenBoots': { young: 'starting', youngIp: null, up: 'running', upIp: '203.0.113.50', tags: ['fleet', 'fleet:server:s1'] },
  'list.byTag':                        { byIdentity: 1, fleet: 2 },
  'create.refusedSizeNotInRegion':     { kind: 'refused', id: 'unprocessable_entity', retryable: false, reset: 'undefined' },
  'create.2xxWithNoIdIsIndeterminate': { kind: 'indeterminate', indeterminate: true, retryable: false, reset: 'undefined' },
  'machine.404IsNull':                 { gone: null },
  'destroy.twiceIsTrue':               { first: true, second: true, afterwards: null },
  'create.lostIsIndeterminateAndTagFindsIt': { kind: 'timeout', indeterminate: true, retryable: false, reset: 'undefined', attempts: 1, found: 1 },
  'rateLimited.getIsReplayed':         { ok: true, waited: true },
  'rateLimited.createHandedToCaller':  { kind: 'rate_limited', id: 'too_many_requests', retryable: true, retryAfterMs: 1000, reset: 'number' },
  'sink.resetEmptiesToTheSeed':        { createdBefore: 1, createdAfter: 0, fleet: 1, nextId: '1000', handleSaw: '#cloud-config' },
  'sink.tokenAndBootDelay':            { tokenOption: true, defaultTokenRefused: true, atCreate: 'starting', afterBoot: 'running', ip: '203.0.113.100' },
  'sshKey.addedOnceThenFoundByBody':   { fp: 'sink:fp:1000', again: 'sink:fp:1000', posts: 1 },
  'sshKey.dsaRefusedThoughTheAccountHoldsIt': { kind: 'refused', retryable: false, reset: 'undefined', sent: 0, message: true },
  'create.keysAndBackupPolicyCrossTheWire': { ssh_keys: ['sink:fp:1000'], backups: true, backup_policy: { plan: 'weekly', hour: 4, weekday: 'MON' }, createdAt: 'string', seedCreatedAt: '2026-01-05T12:00:00Z' },
  'backups.enableTakesOneAndReadsBack': { before: false, enabled: true, after: true, plan: 'daily', hour: 20, retentionDays: 7, taken: 1, sameAgain: true, gone: null },
  'backups.heldChangeIsPendingUntilSettled': { pending: true, heldPlan: 'daily', settledPending: false, settledPlan: 'weekly', weekday: 'SUN' },
  'backups.unheldPolicyRefusedBeforeSending': { kind: 'refused', retryable: false, reset: 'undefined', message: true },
  'backups.403NamesTheScope':          { kind: 'auth_failed', scope: 'image:read', said: true },
  'powerOff.offThen404IsFalse':        { asked: true, status: 'off', gone: false },
  'addTags.makesTheTagThenTags':       { found: ['901'] },
  'catalog.unpricedSizeIsSoldNowhere': { regions: [], zeroPrice: 0 },
  'catalog.sizeArchIsX86':             { arches: ['x86'] },
  'reservedEgress.parsesAndReadsMetadata': { sh: 0, stderr: '', metadata: true, anchor: true },
  'reservedIp.reserveAssignRelease':   { fresh: null, assigned: '901', region: 'nyc3', acrossRegions: 'refused', listed: 1, released: null, releaseTwice: undefined },
}))
