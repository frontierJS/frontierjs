// screens/words.js — what the site screens say, apart from drawing it.
//
// A client meets drafts, previews and publishing. The words of the people who
// build the site (git, branches, hosting) are for whoever the app calls
// `technical`, and everyone else is given a sentence of this file's instead.
// `team` is who that client asks for help, as the app names them.

import { format, resolveWall } from '@frontierjs/toolbelt/datetime'
import { slug } from '@frontierjs/toolbelt/inflect'

const TECHNICAL = /\b(git|branch|commit|cloudflare|worker|remote|repository)/i

/** Which screen, and that the app named its team: no word this package could put there is true of every app. */
export function assertTeam(screen, team) {
  if (!team) throw new TypeError(`${screen} needs \`team\`, who a client asks for help: <${screen} team="Acme" … />`)
}

/** The server's own words where this person can use them, `fallback` where they cannot. */
export const plain = (words, fallback, technical) => words && (technical || !TECHNICAL.test(words)) ? words : fallback

/** A build or a release that has not ended: a draft's preview by its `state`, a release by its `outcome`. */
export const isOnItsWay = (run) => ['queued', 'building'].includes(run?.state) || ['queued', 'running'].includes(run?.outcome)

const PREVIEW = {
  queued:   ['muted',   'Getting ready'],
  building: ['warning', 'Building'],
  ready:    ['success', 'Ready'],
  failed:   ['danger',  'Could not build'],
}

/** A preview's pill, `[tone, words]`. */
export const previewPill = (preview) => preview ? PREVIEW[preview.state] ?? PREVIEW.queued : ['muted', 'Not built yet']

// Keyed by the step names server/publish.ts records.
const STOPPED = {
  'Validate':         (team) => `The changes could not be checked against the live site. Someone at ${team} needs to look at this before it can go live.`,
  'Merge':            () => 'The changes could not be combined with what is on the live site.',
  'Build and deploy': () => 'The website could not be built, so nothing was put live.',
  'Advance branch':   (team) => `The new version is live, but the last step of recording it did not finish. Someone at ${team} will tidy this up.`,
}

/** Where a failed release stopped. */
export const stoppedWords = (release, team) => STOPPED[release?.step]?.(team) ?? 'Something went wrong while putting these changes live.'

/** False once the new version was up when it stopped. */
export const isLiveUnchanged = (release) => release?.step !== 'Advance branch'

/** Who asked for a release, to the person reading; '' when nobody is named. */
export const publisher = (release, me) => !release?.by ? '' : release.by === me?.id ? 'you' : release.byName ?? ''

/** What a release changed, in pages. */
export const changedWords = (files) => files.length === 1 ? '1 page changed' : `${files.length} pages changed`

/** Why the editor did not open, for the person who pressed Edit. */
export function handoffRefusal(err, team) {
  if ([403, 404].includes(err?.status)) return `You do not have access to edit this website. Ask ${team} to give you access.`
  if (/not a preview/i.test(err?.message ?? '')) return 'This preview does not belong to this website, so it cannot be edited from here. Open the editor from the Edit button on this website\'s own preview.'
  return 'The editor could not be opened. Close this window and press Edit on the preview again.'
}

// ─── scheduling ──────────────────────────────────────────────────────────────
//
// A time is chosen and read in a named zone: the browser's, or the one a
// schedule was made in.

/** The `list` answer's schedules; none where the app does not schedule. */
export const schedulesIn = (answer) => answer?.canSchedule ? answer.schedules ?? [] : []

/** The date and time boxes for an instant, read in `timeZone`. */
export const boxesFor = (at, timeZone) => ({ date: format(at, 'YYYY-MM-DD', { timeZone }), time: format(at, 'hh:mm', { timeZone }) })

/**
 * What the date and time boxes say in `timeZone`: `{ publishAt }`, or why not in
 * `{ refused }`, or null until both are filled. A time the clocks skip is
 * refused, never moved; one they repeat is the first of the two.
 */
export function chosenInstant(date, time, timeZone) {
  const d = /^(\d{4})-(\d\d)-(\d\d)$/.exec(date ?? '')
  const t = /^(\d\d):(\d\d)/.exec(time ?? '')
  if (!d || !t) return null
  const wall = { year: +d[1], month: +d[2], day: +d[3], hour: +t[1], minute: +t[2] }
  let at
  try { at = resolveWall(wall, timeZone)[0] } catch { return { refused: 'That is not a date and time. Check both.' } }
  return at === undefined
    ? { refused: `There is no ${t[1]}:${t[2]} on that day in ${timeZone}, because the clocks go forward. Choose another time.` }
    : { publishAt: new Date(at).toISOString() }
}

/** 'Mon 5 Jan, 7:00 AM (America/Denver)', with the year when it is not this one. */
export function whenWords(at, timeZone, now = Date.now()) {
  const year = (instant) => format(instant, 'YYYY', { timeZone })
  const day  = year(at) === year(now) ? 'DDD D MMM' : 'DDD D MMM YYYY'
  return `${format(at, day + ', h:mm aa', { timeZone })} (${timeZone})`
}

/** The draft's schedule, an open one before a failed one, or null. */
export const scheduleOf = (schedules, draft) =>
  schedules.find((s) => s.draft === draft && s.state !== 'failed') ?? schedules.find((s) => s.draft === draft) ?? null

/** Where a schedule stands: 'waiting', 'now' (on its way), 'missed' or 'failed'. */
export const scheduleKind = (s) =>
  s.state === 'failed' ? 'failed' : s.release || s.state === 'due' ? 'now' : s.state === 'missed' ? 'missed' : 'waiting'

// How long after its time a schedule still marked waiting is asked about.
const LATE_MS = 5 * 60_000

/** Whether the page should keep asking: it is going live, or its time has just come. */
export function isGoingNow(s, now) {
  if (scheduleKind(s) === 'now') return true
  const late = now - Date.parse(s.publishAt)
  return s.state === 'waiting' && !s.changed && late >= 0 && late < LATE_MS
}

/** The next time, after `now`, that a waiting schedule comes up; null for none. */
export function nextTime(schedules, now) {
  const times = schedules.filter((s) => s.state === 'waiting').map((s) => Date.parse(s.publishAt)).filter((at) => at > now)
  return times.length ? Math.min(...times) : null
}

/** What is still going to go live, in the server's order. */
export const upcoming = (schedules) => schedules.filter((s) => s.state !== 'failed')

const SCHEDULE_PILL = {
  waiting: ['muted',   'Scheduled'],
  now:     ['warning', 'Going live now'],
  missed:  ['warning', 'Late'],
  failed:  ['danger',  'Did not go live'],
}

const sentence = (words) => words.charAt(0).toUpperCase() + words.slice(1).replace(/\.?$/, '.')

/**
 * One draft's schedule as the screen shows it: its words, and which controls
 * this person gets. `confirm` is offered only for a `changed` one, which the
 * server says of an edit by somebody who may not publish.
 */
export function scheduleView(s, { me, canPublish, technical, team, now = Date.now() }) {
  const kind = scheduleKind(s)
  const when = whenWords(s.publishAt, s.timeZone, now)
  const who  = publisher(s, me)
  const lead = { waiting: `Goes live ${when}`, now: 'Going live now', missed: `Was due to go live ${when}`, failed: `Was set to go live ${when}` }[kind]
  const fallback = kind === 'missed' ? 'It has not gone live yet.' : `Something went wrong, so it did not go live. ${team} can help.`
  const changed  = !!s.changed && (kind === 'waiting' || kind === 'missed')
  return {
    kind,
    pill: SCHEDULE_PILL[kind],
    line: who ? `${lead} · scheduled by ${who}` : lead,
    reason: kind === 'failed' || kind === 'missed' ? sentence(plain(s.reason, fallback, technical) || fallback) : '',
    warning: !changed ? ''
      : canPublish ? 'This was edited after it was scheduled. It will not go live until you confirm it.'
      : 'This was edited after it was scheduled. It will not go live until someone who can publish it confirms it.',
    // A missed time has passed, so it takes a new one and cannot be confirmed.
    confirm: canPublish && changed && kind === 'waiting',
    change:  canPublish && kind === 'waiting',
    again:   canPublish && (kind === 'failed' || kind === 'missed'),
    cancel:  canPublish && (kind === 'waiting' || kind === 'missed'),
  }
}

/** What `schedule` is sent to approve the draft as it now is, at the time it already has. */
export const confirmation = (schedule, draft) => ({ draft: draft.name, head: draft.head, publishAt: schedule.publishAt, timeZone: schedule.timeZone })

/** The address a post of this title will have, or '' where there is none to say. */
export function postAddress(under, title) {
  const name = under ? slug(title ?? '', { max: 80 }) : ''
  return name ? under + name : ''
}
