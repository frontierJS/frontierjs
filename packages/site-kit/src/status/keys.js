// src/status/keys.js — what the site status page reads off a route, exported as
// `@frontierjs/site-kit/status` so a preset's rule names the same two keys
// rather than a copy that drifts from the page (ksite's `buildout-frontmatter`).
//
// The names are ksite's, kept so a converted site's tracking still reads. A
// plain `status` would collide with Sierra's `status: draft`, which unpublishes
// the page.

export const STATUS_KEY = 'buildoutStatus'
export const NOTES_KEY = 'buildoutNotes'

// The review build's status page. A site route resolving here stops the build.
export const STATUS_PATH = '/site-status/'

// In the order the bar draws them. `done` is what counts as built: a page
// redirected or left to 404 needs no more work. N/A stays in the total, so a
// page nobody has marked keeps the bar short of 100%.
export const STATUSES = [
  { key: 'completed', label: 'Completed', done: true },
  { key: 'redirected', label: 'Redirected', done: true },
  { key: '404', label: '404', done: true },
  { key: 'started', label: 'Started', done: false },
  { key: 'new', label: 'New', done: false },
  { key: 'blocked', label: 'Blocked', done: false },
  { key: 'na', label: 'N/A', done: false },
]

/**
 * A front-matter value as its status key. Matched on the label case-blind, and
 * a missing or unknown value is N/A, so a typo is counted rather than dropped.
 * @param {unknown} value
 */
export function statusOf(value) {
  const word = String(value ?? '').trim().toLowerCase()
  return STATUSES.find((s) => s.label.toLowerCase() === word)?.key ?? 'na'
}

/**
 * Pages built, out of all of them, and the count per status.
 * @param {Array<{ status: string }>} pages
 */
export function progressOf(pages) {
  const counts = Object.fromEntries(STATUSES.map((s) => [s.key, 0]))
  for (const p of pages) counts[p.status]++
  const done = STATUSES.filter((s) => s.done).reduce((n, s) => n + counts[s.key], 0)
  const total = pages.length
  return { done, total, percent: total ? Math.round((done / total) * 100) : 0, counts }
}
