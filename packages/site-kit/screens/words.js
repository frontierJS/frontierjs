// screens/words.js — what the site screens say, apart from drawing it.
//
// A client meets drafts, previews and publishing. The words of the people who
// build the site (git, branches, hosting) are for whoever the app calls
// `technical`, and everyone else is given a sentence of this file's instead.
// `team` is who that client asks for help, as the app names them.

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
