/*
 * screens.mjs — the two screens an app mounts (`./screens/*.mesa`) without a
 * browser: they compile and ship, name no app, and what they say to a client
 * holds no builder's word. Drawing them over a real server is the app's drive:
 * Mojo's `verify:website`.
 *
 * Run: node test/screens.mjs
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseJs } from 'acorn'
// The workspace's compiler, not node_modules' snapshot (see blocks.mjs).
import { compileSource } from '../../mesa/src/compiler.js'
import { assertTeam, handoffRefusal, isLiveUnchanged, isOnItsWay, plain, previewPill, publisher, stoppedWords,
  boxesFor, chosenInstant, confirmation, isGoingNow, nextTime, postAddress, scheduleOf, schedulesIn, scheduleView, upcoming, whenWords } from '../screens/words.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(join(ROOT, path), 'utf8')

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

// ─── the files ───────────────────────────────────────────────────────────────
const pkg = JSON.parse(read('package.json'))
check('the package ships screens/ and exports each .mesa in it', pkg.files.includes('screens') && pkg.exports['./screens/*.mesa'] === './screens/*.mesa')

for (const file of readdirSync(join(ROOT, 'screens'))) {
  const text = read(`screens/${file}`)
  const app = /mojo|kobami|basecamp|\bELA\b/i.exec(text)
  check(`${file} names no app`, !app, app?.[0])
  if (!file.endsWith('.mesa')) continue
  try {
    const warned = []
    const ctx = await compileSource(text, { filename: file, warning: (w) => warned.push(w.message ?? String(w)) })
    parseJs(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
    const said = [...(ctx.analysis?.errors ?? []), ...warned]
    check(`${file} compiles clean to parseable JS`, !said.length, said.join('; '))
  } catch (err) {
    check(`${file} compiles clean to parseable JS`, false, err.message)
  }
}

// ─── the words ───────────────────────────────────────────────────────────────
const refused = (() => { try { assertTeam('SiteScreen', ''); return '' } catch (err) { return err.message } })()
check('a screen with no team is refused by name', refused.includes('SiteScreen needs `team`'), refused)

const BUILDERS = 'spa.example has no Cloudflare account connected'
check("a builder's words reach only a technical person", plain(BUILDERS, 'Sorry', false) === 'Sorry' && plain(BUILDERS, 'Sorry', true) === BUILDERS)
check('any other refusal is said as it is', plain('That draft was published', 'Sorry', false) === 'That draft was published' && plain(undefined, 'Sorry', true) === 'Sorry')

check('a preview or a release that has not ended is on its way',
  [{ state: 'queued' }, { state: 'building' }, { outcome: 'queued' }, { outcome: 'running' }].every(isOnItsWay)
  && ![null, { state: 'ready' }, { state: 'failed' }, { outcome: 'succeeded' }, { outcome: 'failed' }].some(isOnItsWay))
check('a preview has a pill in every state, and before its first', previewPill(null)[1] === 'Not built yet' && previewPill({ state: 'failed' })[0] === 'danger')

// A step renamed there would fall to the generic sentence here, and a release
// that went live would be reported as leaving the site unchanged.
// A step is named where it is taken, or by a constant.
const publishSource = read('server/publish.ts')
const named = Object.fromEntries([...publishSource.matchAll(/const ([A-Z]+)\s*=\s*'([^']+)'/g)].map((m) => [m[1], m[2]]))
const steps = [...new Set([...publishSource.matchAll(/step\((?:'([^']+)'|([A-Z]+)\b)/g)].map((m) => m[1] ?? named[m[2]]).filter(Boolean))]
const generic = stoppedWords(null, 'Acme')
check('every step a release can stop at has its own words', steps.length > 3 && steps.every((step) => stoppedWords({ step }, 'Acme') !== generic), steps.join(', '))
check('only the step after the deploy says the site changed', steps.filter((step) => !isLiveUnchanged({ step })).join() === 'Advance branch', steps.join(', '))

check('a publisher is you, a name, or nobody', publisher({ by: 'a' }, { id: 'a' }) === 'you' && publisher({ by: 'b', byName: 'Kim' }, { id: 'a' }) === 'Kim' && publisher({ by: null }, null) === '')
check('a sign-in refused says why', handoffRefusal({ status: 404, message: 'x' }, 'Acme').includes('Ask Acme')
  && handoffRefusal({ status: 400, message: 'https://x is not a preview of this site' }, 'Acme').includes('does not belong')
  && handoffRefusal(new Error('offline'), 'Acme').includes('Close this window'))

// ─── scheduling and New post ─────────────────────────────────────────────────
const DENVER = 'America/Denver'
const now    = Date.parse('2026-12-31T12:00:00Z')
const draft  = { name: 'Spring offer', head: 'h2' }
const plan   = (more) => ({ id: 's1', draft: draft.name, head: 'h1', publishAt: '2027-01-04T14:00:00.000Z', timeZone: DENVER, by: 'a', byName: 'Kim', state: 'waiting', release: null, reason: null, changed: false, ...more })
const view   = (more, canPublish = true, me = { id: 'a' }) => scheduleView(plan(more), { me, canPublish, technical: false, team: 'Acme', now })
const controls = (v) => ['change', 'cancel', 'confirm', 'again'].filter((k) => v[k]).join()

check('schedule: the boxes are read in the zone shown',
  chosenInstant('2027-01-04', '07:00', DENVER)?.publishAt === '2027-01-04T14:00:00.000Z'
  && chosenInstant('2027-07-05', '07:00', DENVER)?.publishAt === '2027-07-05T13:00:00.000Z'
  && chosenInstant('2027-01-04', '07:00', 'Asia/Kolkata')?.publishAt === '2027-01-04T01:30:00.000Z'
  && chosenInstant('2027-01-04', '', DENVER) === null)
const skipped = chosenInstant('2027-03-14', '02:30', DENVER)
check('schedule: a time the clocks skip is refused, not moved', !skipped.publishAt && skipped.refused.includes('There is no 02:30'), JSON.stringify(skipped))
check('schedule: a repeated time is the first of the two', chosenInstant('2027-11-07', '01:30', DENVER).publishAt === '2027-11-07T07:30:00.000Z')
check('schedule: the time is said with its zone, and another year named',
  whenWords('2026-01-05T14:00:00Z', DENVER, Date.parse('2026-01-01T12:00:00Z')) === 'Mon 5 Jan, 7:00 AM (America/Denver)'
  && whenWords('2027-01-04T14:00:00Z', DENVER, now) === 'Mon 4 Jan 2027, 7:00 AM (America/Denver)', whenWords('2027-01-04T14:00:00Z', DENVER, now))
check('a scheduled draft says when and who, and offers a new time or cancel',
  view({}).line === 'Goes live Mon 4 Jan 2027, 7:00 AM (America/Denver) · scheduled by you' && controls(view({})) === 'change,cancel', view({}).line)
const boxes = boxesFor(plan({}).publishAt, DENVER)
check("change time: the boxes start at the schedule's time in its own zone, and send it back unmoved",
  boxes.date === '2027-01-04' && boxes.time === '07:00' && chosenInstant(boxes.date, boxes.time, DENVER).publishAt === plan({}).publishAt)
check('cancel: offered for a waiting and a late one, never once it is going live',
  view({}).cancel && view({ state: 'missed' }).cancel && !view({ state: 'due' }).cancel && !view({ release: 'r1' }).cancel && !view({ state: 'failed' }).cancel)
check('due, or with a release, is going live now with no controls',
  [{ state: 'due' }, { release: 'r1' }, { state: 'missed', release: 'r1' }].every((m) => view(m).kind === 'now' && view(m).line.startsWith('Going live now') && !controls(view(m))))

const edited = view({ changed: true })
check("an edit by somebody who may not publish asks to be confirmed", edited.confirm && edited.warning.includes('until you confirm it'))
check('confirm approves the version shown, at the time it had',
  JSON.stringify(confirmation(plan({ changed: true }), draft)) === JSON.stringify({ draft: 'Spring offer', head: 'h2', publishAt: plan({}).publishAt, timeZone: DENVER }))
check('no confirm and no warning otherwise, whatever the heads say', !view({ head: 'old' }).confirm && !view({ head: 'old' }).warning)

const only = [{}, { changed: true }, { state: 'failed' }, { state: 'missed' }, { state: 'due' }].map((m) => view(m, false, { id: 'b' }))
check('an edit-only person sees the times and no controls',
  only.every((v) => !controls(v)) && only[0].line.includes('7:00 AM (America/Denver) · scheduled by Kim') && only[1].warning.includes('someone who can publish'))

const stopped = view({ state: 'failed', reason: 'whoever scheduled it may no longer publish this website' })
check('a failed one gives its reason and can be scheduled again',
  stopped.reason === 'Whoever scheduled it may no longer publish this website.' && stopped.pill[0] === 'danger' && controls(stopped) === 'again', stopped.reason)
check("a failed one's builder words are not shown", !view({ state: 'failed', reason: BUILDERS }).reason.includes('Cloudflare'))
check('a missed one with no reason still says it has not gone live', view({ state: 'missed' }).reason === 'It has not gone live yet.' && view({ state: 'missed' }).again)

const two = [plan({ id: 'x', state: 'failed' }), plan({ id: 'y' })]
check("a draft's open schedule is shown before its failed one, which is not upcoming",
  scheduleOf(two, draft.name).id === 'y' && scheduleOf(two, 'Other') === null && upcoming(two).map((s) => s.id).join() === 'y')
const at = Date.parse(plan({}).publishAt)
check('the page asks at the next time, and keeps asking while one is going live',
  nextTime([plan({}), plan({ publishAt: '2027-01-02T00:00:00Z' })], now) === Date.parse('2027-01-02T00:00:00Z') && nextTime([plan({ state: 'failed' })], now) === null
  && !isGoingNow(plan({}), now) && isGoingNow(plan({}), at + 1000) && !isGoingNow(plan({}), at + 3_600_000)
  && isGoingNow(plan({ state: 'due' }), at + 3_600_000) && !isGoingNow(plan({ state: 'failed' }), at))

check('New post says the address it will have', postAddress('/', 'Five ways to clean!') === '/five-ways-to-clean'
  && postAddress('/blog/', 'Hello') === '/blog/hello' && postAddress(null, 'Hello') === '' && postAddress('/', '!!') === '')

check('nothing new where the server offers neither', !schedulesIn({ canSchedule: false, schedules: [plan({})] }).length && !schedulesIn({}).length
  && !upcoming(schedulesIn({})).length && postAddress(undefined, 'Hello') === '')
const screen = read('screens/SiteScreen.mesa')
check('the screen draws New post only where there is one, and Schedule only where it can',
  /\{#if newPost\}\s*<Button[^>]*data-new-post /.test(screen) && screen.includes('{#if canSchedule && (!view || view.again)}'))
const hooks = ['schedule', 'schedule-form', 'schedule-yes', 'scheduled', 'schedule-changed', 'schedule-confirm', 'unschedule', 'upcoming', 'new-post']
const unhooked = hooks.filter((h) => !new RegExp(`data-${h}[\\s={>]`).test(screen))
check('the screen carries every hook a drive presses', !unhooked.length, unhooked.join(', '))

if (failed.length) {
  console.error(`\n${failed.length} failed`)
  process.exit(1)
}
