// lib/idle.js -- work a screen can draw without, done after it has drawn: one job
// a task, so a click or a key lands between two of them. WebKit (the desktop
// shell) has no requestIdleCallback, so these are timers.

const FIRST_MS = 120   // long enough for the screen that queued the work to paint

const jobs = new Set()
// biome-ignore lint/correctness/noUnusedVariables: `??=` below reads it, so one timer is armed at a time
let timer = null

function next() {
  timer = null
  const [job] = jobs
  if (!job) return
  jobs.delete(job)
  // Armed before the job runs: one that throws must not strand the rest.
  if (jobs.size) timer = setTimeout(next, 0)
  job()
}

/** Run `fn` once, soon, after what is on its way to the screen. Answers its cancel. */
export function whenDrawn(fn) {
  const job = () => fn()
  jobs.add(job)
  timer ??= setTimeout(next, FIRST_MS)
  return () => { jobs.delete(job) }
}
