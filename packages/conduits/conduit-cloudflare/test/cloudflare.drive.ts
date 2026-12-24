// test/cloudflare.drive.ts — the connector against the sink. No fixture.
// What only this drive asks: a 200 whose envelope says it failed is a
// failure; a batch is all or nothing; a lost response on a batch is
// indeterminate and the zone re-read shows the write landed; the same batch
// sent twice makes two records, because Cloudflare honors no key. And the
// halves basecamp lifted in: a delete guarded like a set, a Configuration
// Rule kept last, a 403 naming the grant, the Workers an account runs.

import { createConduit, createStaticResolver } from '@frontierjs/conduit'
import { results, report, control, DRIVE_RESILIENCE } from '@frontierjs/conduit/testing'
import { startCfSink, EMPTY_TOKEN, BROKEN_ZONE, ACCOUNT_ID, ACCOUNT_NAME, USER_TOKEN, EXPIRED_TOKEN, NO_READ_TOKEN } from '../sink.ts'
import { cloudflareTarget, bindSend, verify, account, tokenStatus, checkToken, zones, zone, records, batch, setRecords, deleteRecords, strictOrigin, verifyWorkers, accounts, workers, workerVersions, workerDeployments, CloudflareError, type Send } from '../src/index.ts'

const { got, t } = results()
const sink = startCfSink()
const ctl = control(sink.url.replace(/\/client\/v4$/, ''))
const conduit = createConduit({ credentials: createStaticResolver({ CF: 'cfat_devtoken', CF_EMPTY: EMPTY_TOKEN, CF_BAD: 'nope', CF_USER: USER_TOKEN, CF_EXPIRED: EXPIRED_TOKEN, CF_NOREAD: NO_READ_TOKEN }), ...DRIVE_RESILIENCE })
for (const [accountId, ref] of [['a', 'CF'], ['empty', 'CF_EMPTY'], ['bad', 'CF_BAD'], ['user', 'CF_USER'], ['expired', 'CF_EXPIRED'], ['noread', 'CF_NOREAD']]) await conduit.register(cloudflareTarget({ accountId, ref, address: sink.url }))
// Nothing listens here: the connection itself fails.
await conduit.register(cloudflareTarget({ accountId: 'dead', ref: 'CF', address: 'http://127.0.0.1:1/client/v4' }))
const as = (accountId: string) => bindSend(conduit, `provider:cloudflare:${accountId}`)
const send = bindSend(conduit, 'provider:cloudflare:a')
const seen = () => ctl.seen() as unknown as Promise<{ requests: { method: string; path: string; status: number }[] }>
const failure = async (fn: () => Promise<unknown>) => { try { await fn(); return null } catch (e) { return e instanceof CloudflareError ? { kind: e.failure.kind, code: e.failure.code, retryable: e.failure.retryable, retryAfterMs: e.failure.retryAfterMs, scope: e.failure.scope } : { threw: String(e) } } }
const owns = (r: { comment: string | null }) => (r.comment ?? '').startsWith('app:')

try {
  t('verify.threeTokens', { good: await verify(send), empty: await verify(bindSend(conduit, 'provider:cloudflare:empty')), bad: await verify(bindSend(conduit, 'provider:cloudflare:bad')) })

  // The token reads. An account-owned token verifies at the account's endpoint,
  // a user-owned one at the user's, and each endpoint refuses the other kind.
  t('account.readsIdAndName', await account(send, ACCOUNT_ID))
  t('account.withoutTheGrantIsAuthFailed', await failure(() => account(as('noread'), ACCOUNT_ID)))
  t('tokenStatus.eachKindAtItsOwnEndpoint', { account: await tokenStatus(send, ACCOUNT_ID), user: await tokenStatus(as('user')), expired: await tokenStatus(as('expired'), ACCOUNT_ID) })
  t('tokenStatus.wrongEndpointForTheKindIsNull', { accountTokenAtUser: await tokenStatus(send), userTokenAtAccount: await tokenStatus(as('user'), ACCOUNT_ID), badToken: await tokenStatus(as('bad'), ACCOUNT_ID) })

  // The composed check: a name, or one of three readings, or a throw.
  const check = (who: string, id = ACCOUNT_ID) => checkToken(as(who), id).then(c => c.ok ? c : { ok: c.ok, reason: c.reason })
  t('checkToken.eitherKindOfGoodTokenGivesTheName', { account: await check('a'), user: await check('user') })
  t('checkToken.refusedOutright', await check('bad'))
  t('checkToken.notActiveIsNotRefused', await check('expired'))
  t('checkToken.worksButCannotReadTheAccount', { noGrant: await check('noread'), wrongIdOnUserToken: await check('user', 'acct-other') })
  await ctl.reset(); await ctl.arm({ down: true })
  t('checkToken.serverErrorThrowsRatherThanMarkingBad', await failure(() => checkToken(send, ACCOUNT_ID)))
  await ctl.reset(); await ctl.arm({ rateLimit: { retryAfter: 1 } })
  t('checkToken.rateLimitIsNotAVerdict', { check: await check('a'), mark: (await seen()).requests.length })
  t('checkToken.unreachableThrows', (await failure(() => checkToken(as('dead'), ACCOUNT_ID)))?.kind)

  await ctl.reset()
  const zs = await zones(send)
  t('zones.walksPages', { count: zs.length, pagesFetched: (await seen()).requests.length, names: zs.map(z => z.name) })
  t('zone.missing', await failure(() => zone(send, 'zone-nope')))

  t('records.200ThatIsAFailure', await failure(() => records(send, BROKEN_ZONE)))

  await ctl.reset(); await ctl.arm({ lyingPages: true })
  t('records.lyingTotalPagesIsCapped', { ...(await failure(() => records(send, 'zone-example'))), pages: (await seen()).requests.length })

  // setRecords: a set holding somebody else's record is refused before any send.
  await ctl.reset()
  const foreign = await failure(() => setRecords(send, 'zone-shop', [{ type: 'A', name: 'www.shop.test', content: '192.0.2.99', comment: 'app:domain:d9' }], owns))
  t('setRecords.unownedSetRefusedBeforeSending', { ...foreign, batchesSent: (await seen()).requests.filter(r => r.path.endsWith('/batch')).length })

  const set1 = await setRecords(send, 'zone-example', [{ type: 'CNAME', name: 'example.test', content: 'ingress-1.fleet.test', proxied: true, comment: 'app:domain:dom-1' }], owns)
  await ctl.reset()
  const set2 = await setRecords(send, 'zone-example', [{ type: 'CNAME', name: 'example.test', content: 'ingress-2.fleet.test', proxied: true, comment: 'app:domain:dom-1' }], owns)
  t('setRecords.unchangedIsNoRequestChangedIsOneBatch', { keptId: set1[0]?.id, replaced: set2[0]?.content, batches: (await seen()).requests.filter(r => r.path.endsWith('/batch')).length })

  // A batch is all or nothing: a clash on the second post leaves the first unmade.
  const before = (await records(send, 'zone-shop')).length
  const clash = await failure(() => batch(send, 'zone-shop', { posts: [{ type: 'TXT', name: 'shop.test', content: 'x' }, { type: 'CNAME', name: 'www.shop.test', content: 'elsewhere.test' }] }))
  t('batch.allOrNothing', { ...clash, after: (await records(send, 'zone-shop')).length - before })

  // Lost response: indeterminate, and the zone shows the write landed.
  await ctl.reset(); await ctl.arm({ lost: true })
  const lost = await failure(() => batch(send, 'zone-pending', { posts: [{ type: 'TXT', name: 'pending.test', content: 'lost' }] }))
  const landed = (await records(send, 'zone-pending')).filter(r => r.content === 'lost').length
  t('batch.lostResponseIsIndeterminateAndLanded', { ...lost, landed, attempts: (await seen()).requests.filter(r => r.path.endsWith('/batch')).length })

  // The same batch twice is two records. Cloudflare ignores a key, so the
  // connector sends none and the drive asserts none went out.
  await ctl.reset()
  await batch(send, 'zone-pending', { posts: [{ type: 'TXT', name: 'pending.test', content: 'dup' }] })
  await batch(send, 'zone-pending', { posts: [{ type: 'TXT', name: 'pending.test', content: 'dup' }] })
  t('batch.duplicateMakesTwo', { dups: (await records(send, 'zone-pending')).filter(r => r.content === 'dup').length })

  t('zone.carriesItsAccount', (await zone(send, 'zone-example')).account)
  // An app's own send that drops `validate` still meets the envelope.
  const bare: Send = req => { const { validate: _v, ...rest } = req; return send(rest) }
  t('records.200ThatIsAFailureWithoutValidate', await failure(() => records(bare, BROKEN_ZONE)))

  await ctl.reset()
  await setRecords(send, 'zone-shop', [{ type: 'A', name: 'lb.shop.test', content: '198.51.100.2', comment: 'app:domain:d1' }], owns)
  const gone = await deleteRecords(send, 'zone-shop', [{ type: 'A', name: 'lb.shop.test' }], owns)
  const refusedDelete = await failure(() => deleteRecords(send, 'zone-shop', [{ type: 'MX', name: 'shop.test' }], owns))
  t('deleteRecords.ownedGoneForeignRefused', { gone: gone.map(r => r.content), left: (await records(send, 'zone-shop')).filter(r => r.name === 'lb.shop.test').length, refused: refusedDelete?.kind, mxLeft: (await records(send, 'zone-shop')).filter(r => r.type === 'MX').length })
  // A ref naming its comment matches only that record, so a foreign one beside it is no reason to refuse.
  await setRecords(send, 'zone-example', [{ type: 'MX', name: 'mail.example.test', content: 'mx2.mail.test', comment: 'app:domain:d2' }], owns)
  t('deleteRecords.commentedRefIsUnguarded', (await deleteRecords(send, 'zone-example', [{ type: 'MX', name: 'mail.example.test', comment: 'app:domain:d2' }], owns)).length)

  await ctl.reset()
  const first = await strictOrigin(send, 'zone-example', 'App.Example.test', 'app:domain:d1')
  const again = await strictOrigin(send, 'zone-example', 'app.example.test', 'app:domain:d1')
  await strictOrigin(send, 'zone-example', 'other.example.test', 'app:domain:d3')
  const moved = await strictOrigin(send, 'zone-example', 'app.example.test', 'app:domain:d1')
  t('strictOrigin.createsKeepsAndKeepsLast', { first: first.changed, again: again.changed, sameRule: again.rule === first.rule, movedLast: moved.changed && moved.rule === first.rule,
    calls: (await seen()).requests.map(r => r.method).join(' ') })
  t('strictOrigin.403NamesTheGrant', await failure(() => strictOrigin(bindSend(conduit, 'provider:cloudflare:bad'), 'zone-example', 'app.example.test', 'x')))

  t('workers.verify', { good: await verifyWorkers(send), empty: await verifyWorkers(bindSend(conduit, 'provider:cloudflare:empty')), bad: await verifyWorkers(bindSend(conduit, 'provider:cloudflare:bad')) })
  t('workers.accounts', await accounts(send))
  t('workers.list', (await workers(send, ACCOUNT_ID)).map(w => `${w.name}:${w.kind}:${w.lastDeployedFrom}`))
  t('workers.versions', (await workerVersions(send, ACCOUNT_ID, 'harbor-edge', 1)).map(v => ({ id: v.id, number: v.number, message: v.message, triggeredBy: v.triggeredBy })))
  t('workers.deployments', (await workerDeployments(send, ACCOUNT_ID, 'harbor-edge')).map(d => ({ source: d.source, message: d.message, versions: d.versions })))
  t('workers.missingIsMissing', await failure(() => workerDeployments(send, ACCOUNT_ID, 'nope')))

  await ctl.reset(); await ctl.arm({ rateLimit: { retryAfter: 1 } })
  const t0 = Date.now(); const z2 = await zones(send)
  t('rateLimited.getIsReplayedAfterWait', { ok: z2.length > 0, waited: Date.now() - t0 >= 1000 })
  await ctl.arm({ rateLimit: { retryAfter: 1 } })
  t('rateLimited.batchIsHandedToCaller', await failure(() => batch(send, 'zone-pending', { posts: [{ type: 'TXT', name: 'pending.test', content: 'rl' }] })))
} catch (e) {
  console.error('\nThe drive threw:', (e as Error).stack); got.__threw = String((e as Error).message)
} finally { sink.stop(); await conduit.destroy() }

process.exit(report(got, {
  'verify.threeTokens':                 { good: true, empty: false, bad: false },
  'account.readsIdAndName':             { id: ACCOUNT_ID, name: ACCOUNT_NAME },
  'account.withoutTheGrantIsAuthFailed': { kind: 'auth_failed', code: 9109, retryable: false },
  'tokenStatus.eachKindAtItsOwnEndpoint': { account: { id: 'tok-1', status: 'active', expiresOn: null, owner: 'account' }, user: { id: 'tok-1', status: 'active', expiresOn: null, owner: 'user' }, expired: { id: 'tok-1', status: 'expired', expiresOn: '2026-01-01T00:00:00Z', owner: 'account' } },
  'tokenStatus.wrongEndpointForTheKindIsNull': { accountTokenAtUser: null, userTokenAtAccount: null, badToken: null },
  'checkToken.eitherKindOfGoodTokenGivesTheName': { account: { ok: true, accountName: ACCOUNT_NAME, owner: 'account' }, user: { ok: true, accountName: ACCOUNT_NAME, owner: 'user' } },
  'checkToken.refusedOutright':         { ok: false, reason: 'refused' },
  'checkToken.notActiveIsNotRefused':   { ok: false, reason: 'inactive' },
  'checkToken.worksButCannotReadTheAccount': { noGrant: { ok: false, reason: 'noAccess' }, wrongIdOnUserToken: { ok: false, reason: 'noAccess' } },
  'checkToken.serverErrorThrowsRatherThanMarkingBad': { kind: 'server_error', code: 10000, retryable: true },
  'checkToken.rateLimitIsNotAVerdict':  { check: { ok: true, accountName: ACCOUNT_NAME, owner: 'account' }, mark: 3 },
  'checkToken.unreachableThrows':       'connection_failed',
  'zones.walksPages':                   { count: 4, pagesFetched: 2, names: ['example.test', 'shop.test', 'pending.test', 'broken.test'] },
  'zone.missing':                       { kind: 'missing', code: 7003, retryable: false },
  'records.200ThatIsAFailure':          { kind: 'refused', code: 1000, retryable: false },
  'records.lyingTotalPagesIsCapped':    { kind: 'refused', retryable: false, pages: 100 },
  'setRecords.unownedSetRefusedBeforeSending': { kind: 'refused', retryable: false, batchesSent: 0 },
  'setRecords.unchangedIsNoRequestChangedIsOneBatch': { keptId: 'rec-apex', replaced: 'ingress-2.fleet.test', batches: 1 },
  'batch.allOrNothing':                 { kind: 'conflict', code: 81053, retryable: false, after: 0 },
  'batch.lostResponseIsIndeterminateAndLanded': { kind: 'timeout', retryable: false, landed: 1, attempts: 1 },
  'batch.duplicateMakesTwo':            { dups: 2 },
  'rateLimited.getIsReplayedAfterWait': { ok: true, waited: true },
  'zone.carriesItsAccount':             ACCOUNT_ID,
  'records.200ThatIsAFailureWithoutValidate': { kind: 'refused', code: 1000, retryable: false },
  'deleteRecords.ownedGoneForeignRefused': { gone: ['198.51.100.2'], left: 0, refused: 'refused', mxLeft: 1 },
  'deleteRecords.commentedRefIsUnguarded': 1,
  'strictOrigin.createsKeepsAndKeepsLast': { first: true, again: false, sameRule: true, movedLast: true, calls: 'GET PUT GET GET POST GET PATCH' },
  'strictOrigin.403NamesTheGrant':      { kind: 'auth_failed', code: 10000, retryable: false, scope: 'Zone › Config Rules › Edit' },
  'workers.verify':                     { good: true, empty: false, bad: false },
  'workers.accounts':                   [{ id: ACCOUNT_ID, name: ACCOUNT_NAME }],
  'workers.list':                       ['harbor-edge:worker:wrangler', 'harbor-docs:site:dash'],
  'workers.versions':                   [{ id: 'v-2', number: 2, message: 'harbor-edge two', triggeredBy: 'upload' }],
  'workers.deployments':                [{ source: 'wrangler', message: 'ship v-1', versions: [{ id: 'v-1', percent: 100 }] }],
  'workers.missingIsMissing':           { kind: 'missing', code: 10007, retryable: false },
  'rateLimited.batchIsHandedToCaller':  { kind: 'rate_limited', code: 10000, retryable: true, retryAfterMs: 1000 },
}))
