// src/cron.ts
// Cron parser and scheduler.
// Based on original implementation — supports *, exact, every (*/n),
// between (1-5), in (1,3,5), named days (MON/monday/mo), and timezones.
//
// A schedule in a named zone crosses two boundaries a year where the wall clock
// is not a function of real time, and what happens there is `FJS-D144`: a
// FIXED-TIME schedule fires once per calendar day whatever the clock does, and a
// WILDCARD schedule follows the new wall clock. The two need different machinery
// and the carve-out is the reason — see § Firing below.

// ─── Parser ───────────────────────────────────────────────────────────────────

// The grammar is `@frontierjs/toolbelt/cron` and may be nowhere else: junction's
// `app.scheduler` parses the same expressions and the two disagreed about what
// several of them meant (`FJS-767`). What stays here is the half that is not the
// grammar — a named zone, and the wall-clock walk across a daylight boundary.

import { parseCron, cronMatches } from '@frontierjs/toolbelt/cron'
import type { CronFields } from '@frontierjs/toolbelt/cron'
import { isZoneName, partsIn } from '@frontierjs/toolbelt/datetime'

type FieldKey = 'minutes' | 'hours' | 'date' | 'month' | 'day'
// The kit's own type, not a restatement of it: the fields now carry which were
// written as a star, and a local `Record` would drop that on the way through.
type CronConfig = CronFields

// ─── Date → field map ─────────────────────────────────────────────────────────

// A schedule with no zone runs on the HOST's clock, and the kit takes no such
// default, so this is where that choice is stated. Read per call: a test that
// sets TZ after import must not be answered by the zone at import.
function zoneOf(timeZone?: string): string {
  return timeZone ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
}

function getDateMap(date: Date, timeZone?: string): Record<FieldKey, number> {
  const p = partsIn(date, zoneOf(timeZone))
  // Cron's day of week counts Sunday as 0; the kit's is ISO, Sunday 7.
  return { minutes: p.minute, hours: p.hour, date: p.day, month: p.month, day: p.weekday % 7 }
}

// ─── Validate ─────────────────────────────────────────────────────────────────

export interface ValidateResult {
  isValid: boolean
  date:    Date | undefined
}

export interface ValidateOptions {
  timeZone?: string
  /**
   * Walk forward to find the next valid date.
   * Pass true for default (60 * 24 = 1440 minutes = 1 day),
   * or a number for a custom lookahead window in minutes.
   */
  findNext?: boolean | number
}

function validate(
  cronConfig: CronConfig,
  date:       Date,
  options:    ValidateOptions = {},
): ValidateResult {
  const { findNext, timeZone } = options

  // Normalize to minute boundary
  date.setSeconds(0, 0)

  const dateMap = getDateMap(date, timeZone)

  const isValid = cronMatches(cronConfig, dateMap)

  // A lookahead of 0 is a search of no minutes, not a request for none.
  if (findNext !== undefined && findNext !== false) {
    const limit   = findNext === true ? 60 * 24 : findNext
    const next    = new Date(date)
    let   count   = limit
    let   step    = 1

    while (count >= step) {
      // Minutes of REAL time, not local ones. `setMinutes(getMinutes()+1)`
      // reads and writes the host's wall clock, so across a fall-back the step
      // can cross an ambiguous hour and skip sixty candidate minutes the
      // schedule should have been asked about — and the zone this search is
      // FOR is `timeZone` below, never the host's.
      next.setTime(next.getTime() + step * 60_000)
      count -= step
      const map = getDateMap(next, timeZone)

      if (cronMatches(cronConfig, map)) return { isValid: false, date: new Date(next) }
      step = skipAhead(cronConfig, map)
    }

    return { isValid: false, date: undefined }
  }

  return { isValid, date: isValid ? date : undefined }
}

/**
 * How many minutes forward the next candidate can be, given this one failed.
 *
 * A search one minute at a time costs a zone lookup per minute, which made a
 * weekly schedule's next run take seconds to answer and a monthly one fall off
 * the end of the horizon (`FJS-1283`). A day the expression cannot match is left
 * for its last hour and an hour it cannot match for its next one; only inside a
 * matching hour are minutes walked.
 *
 * The day and hour tests are the grammar's own, asked with the finer fields
 * pinned to a value the expression accepts, so the day-of-month / day-of-week
 * rule stays in `@frontierjs/toolbelt/cron` rather than being restated here.
 *
 * A jump is REAL minutes aimed at a wall-clock :00, so it is exact only while a
 * daylight transition happens on the hour and moves the clock by an hour or
 * less — which every rule in the zone database does. Day jumps stop an hour
 * short of midnight for that hour: a 23-hour day would otherwise land at 01:00
 * and step over the next day's first hour.
 */
function skipAhead(cronConfig: CronConfig, map: Record<FieldKey, number>): number {
  const minute = cronConfig.minutes.values().next().value as number
  const hour   = cronConfig.hours.values().next().value as number
  const dayOk  = cronMatches(cronConfig, { ...map, minutes: minute, hours: hour })
  if (!dayOk && map.hours < 23) return (23 - map.hours) * 60 - map.minutes
  const hourOk = dayOk && cronMatches(cronConfig, { ...map, minutes: minute })
  return hourOk ? 1 : 60 - map.minutes
}

// ─── Public parse ─────────────────────────────────────────────────────────────

export function parseCronExpr(
  line:    string,
  date:    Date,
  options: ValidateOptions = {},
): ValidateResult {
  if (date instanceof Date && Number.isNaN(date.getTime())) {
    return { isValid: false, date: undefined }
  }
  const config = parseCron(line)
  // validate() steps the date it is given, and this one is the caller's.
  return validate(config, new Date(date), options)
}

/**
 * Returns the next Date this expression will fire, or null if not within lookahead.
 *
 * A year by default, because every expression the grammar accepts fires at
 * least once a year except one naming February 29th — which answers null in
 * three years of four. A week left a monthly schedule reading as none at all.
 */
export function nextFireTime(
  expr:     string,
  from:     Date = new Date(),
  options:  { timeZone?: string; lookaheadMinutes?: number } = {},
): Date | null {
  const result = parseCronExpr(expr, new Date(from), {
    timeZone: options.timeZone,
    findNext: options.lookaheadMinutes ?? 60 * 24 * 366,
  })
  return result.date ?? null
}

// ─── The wall clock as an identity ────────────────────────────────────────────
//
// A fire is named by the wall clock it belongs to rather than by the instant it
// happened at, because the two disagree exactly where this matters: on the
// autumn boundary one wall-clock minute is two instants, and a fire named by the
// instant is two fires. `wallMinute` reads the local clock and returns it as
// minutes since the epoch AS IF IT WERE UTC — a naive count, comparable and
// stable, and the same number in every process reading the same zone, which is
// what lets two instances collapse to one dispatch (see CronSchedule.fn).

function wallMinute(date: Date, timeZone?: string): number {
  const p = partsIn(date, zoneOf(timeZone))
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) / 60_000
}

/**
 * Is this expression asking for a PARTICULAR moment in the day?
 *
 * Vixie cron's own carve-out, and it is load-bearing rather than a nicety: a
 * fixed-time job means *once a day, at that time*, so it must be compensated
 * across a boundary; a wildcard job means *every hour* and is already right,
 * because following the new wall clock is what it asked for. Measured before
 * this was written — `30 * * * *` fires 25 times on a 25-hour local day, which
 * is correct, and compensating it would take one of them away.
 *
 * A `*` ANYWHERE in the minute or hour field disqualifies, `*\/5` included. That
 * is the rule as cron states it, and the reading is the honest one: a schedule
 * with a step in the hour has no single time to move.
 */
export function isFixedTime(expr: string): boolean {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) return false
  return !fields[0].includes('*') && !fields[1].includes('*')
}

/**
 * How a fire's number is spelled in its dispatch id: an epoch minute stands
 * alone, a wall-clock minute goes behind the zone it was read in. The rule and
 * the zone can both change while the old fires are still rows, and a bare number
 * would make 09:00 in New York the same key as the hourly fire of 05:00 there,
 * or as 09:00 in London. No zone stated reads `local` rather than the host's own,
 * so two instances on one queue agree however each host spells its zone.
 */
export function fireParts(rule: { cron: string; timeZone?: string }, fireMinute: number): Array<string | number> {
  return isFixedTime(rule.cron) ? [rule.timeZone ?? 'local', fireMinute] : [fireMinute]
}

/**
 * Past this, a jump is a CLOCK CORRECTION rather than daylight saving, and
 * nothing is replayed. Vixie's number. Without it an NTP step, a suspended
 * laptop or a container that was paused replays every fire it slept through.
 */
const CORRECTION_MINUTES = 180

// ─── Scheduler ────────────────────────────────────────────────────────────────

export interface CronSchedule {
  name:      string
  cron:      string
  timeZone?: string
  /**
   * Declared `() => void`, not `() => void | Promise<void>`, on purpose.
   * TypeScript only discards a returned value when the expected return type is
   * exactly `void`; the union makes any handler that returns something — e.g.
   * `() => caravan.dispatch(...)`, which resolves a job id — a type error.
   * `async` functions still assign fine here, and _tick() awaits the result.
   *
   * The argument is the MINUTE the fire belongs to, and it is handed over rather
   * than read inside the fire because it is what makes the fire nameable across
   * processes: this scheduler is in-process with no coordination, so two
   * instances on one jobs.db both fire, and the only thing that can make the
   * second one a no-op is a dispatch id both compute the same way.
   *
   * Which minute depends on what the schedule asked for. A wildcard schedule
   * gets the epoch minute — it wanted whatever the clock now says. A fixed-time
   * schedule gets the WALL-CLOCK minute (`wallMinute`), because on the autumn
   * boundary one wall clock is two instants and the epoch minute would name the
   * same daily fire twice. Both are numbers and both are stable across
   * processes, but they are two number LINES and a wall minute is one per zone:
   * a rule changed from one to the other would name its next fires with numbers
   * the old rule used hours ago. So the id is `fireParts`, never this alone.
   */
  fn:        (fireMinute: number) => void
}

export interface CronSchedulerOptions {
  /**
   * The clock. Absent, it is the wall clock.
   *
   * Injectable because the behavior that matters most here happens on two days
   * a year, and a suite that cannot move the clock can only assert the parser.
   * That is precisely what the suite did assert, which is how `FJS-525` sat in
   * the firing path with four green `timeZone` tests above it.
   */
  now?: () => Date
}

export class CronScheduler {
  private _now:        () => Date
  private _schedules:  CronSchedule[] = []
  private _timer:      ReturnType<typeof setInterval> | null = null
  private _lastMinute: number = -1
  // Per fixed-time schedule, the last wall-clock minute considered. It is the
  // whole of the boundary behavior: the walk from it to now runs FORWARD over
  // the local clock, so a skipped hour is still in the walk and a repeated one
  // is not. Keyed by name because two schedules may be in two zones.
  private _lastWall:   Map<string, number> = new Map()
  // Per fixed-time schedule, the wall-clock minutes whose fire FAILED. The mark
  // has already moved past them and never moves back, so without this a daily
  // fire whose insert met a locked jobs.db was lost until tomorrow.
  private _owed:       Map<string, Set<number>> = new Map()

  constructor(options: CronSchedulerOptions = {}) {
    this._now = options.now ?? (() => new Date())
  }

  /** Throw if `add` would refuse this schedule, for a caller with its own state to write first. */
  check(schedule: Omit<CronSchedule, 'fn'>): void {
    // Validate at registration time — fail fast, naming the job as well as the
    // expression. The expression alone is not enough to find the declaration
    // once it can live in any *.job.ts file rather than in one call in app.ts.
    try {
      parseCron(schedule.cron)
    } catch (err) {
      throw new Error(`[Caravan] job "${schedule.name}": ${(err as Error).message}`)
    }
    // The zone too. Unasked here, an unknown one is first read by the tick, where
    // it throws out of the interval: a dead process, naming no job.
    if (schedule.timeZone != null && !isZoneName(schedule.timeZone))
      throw new Error(
        `[Caravan] job "${schedule.name}": "${schedule.timeZone}" is not a time zone — ` +
        `state an IANA name like America/New_York, or UTC`
      )
  }

  add(schedule: CronSchedule): void {
    this.check(schedule)

    // A name is a schedule, not a list of them. Registering the same name twice
    // used to fire the job twice a minute, and re-registering a handler is the
    // ordinary way a name is stated again.
    const existing = this._schedules.findIndex(s => s.name === schedule.name)
    const was      = this._schedules[existing]
    if (existing >= 0) this._schedules[existing] = schedule
    else               this._schedules.push(schedule)

    // A replaced schedule may name a different time or a different zone, so the
    // mark left by the old one describes a walk that no longer means anything.
    // Dropping it makes the next tick treat this schedule as freshly registered,
    // which fires the current minute and replays nothing. The same rule stated
    // again keeps its mark: the walk is the one already under way, and dropping
    // it loses a skipped hour's fire that is still owed.
    if (was?.cron !== schedule.cron || was.timeZone !== schedule.timeZone) {
      this._lastWall.delete(schedule.name)
      this._owed.delete(schedule.name)
    }
  }

  /**
   * Drop a schedule by name. Answers whether one was there.
   *
   * The counterpart `add` did not have. A schedule that comes from a DATABASE
   * ROW rather than from a `*.job.ts` file has a lifetime — the row is deleted,
   * or stops being a scheduled one — and with no way back the timer went on
   * firing for the rest of the process, dispatching work for a job nobody can
   * see. That is decidable here and nowhere else: the fire is the only thing
   * holding the name.
   */
  remove(name: string): boolean {
    const at = this._schedules.findIndex(s => s.name === name)
    if (at < 0) return false
    this._schedules.splice(at, 1)
    this._lastWall.delete(name)
    this._owed.delete(name)
    return true
  }

  start(): void {
    if (this._timer) return

    // Check every 10s — fast enough to never miss a minute
    this._timer = setInterval(() => this._tick(), 10_000)
    if (this._timer.unref) this._timer.unref()

    this._tick()
  }

  stop(): void {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = null
    }
  }

  /**
   * Returns the next fire time for each registered schedule.
   *
   * This is the WALL CLOCK's own answer and it does not know about
   * compensation: on a spring boundary it reports the following day for a
   * schedule `_tickFixed` will in fact run just after the gap. Reporting, not
   * firing — and deliberately not a second implementation of the walk, because
   * two answers to *when does this fire* is worse than one that is a day out on
   * one day a year (`FJS-525`).
   */
  nextRuns(): Array<{ name: string; cron: string; nextRun: Date | null }> {
    const now = this._now()
    return this._schedules.map(s => ({
      name:    s.name,
      cron:    s.cron,
      nextRun: nextFireTime(s.cron, now, { timeZone: s.timeZone }),
    }))
  }

  get schedules(): CronSchedule[] {
    return [...this._schedules]
  }

  // ─── Firing ─────────────────────────────────────────────────────────────────
  //
  // The tick runs every 10s and does its work once a minute. What it does then
  // depends on what the schedule asked for (`FJS-D144`):
  //
  //   wildcard    — does the clock say this NOW? Following the new wall clock is
  //                 what `30 * * * *` asked for, and it is already right across
  //                 both boundaries: 25 fires on a 25-hour day.
  //   fixed time  — which wall-clock minutes have passed since the last look,
  //                 and does any of them match? One forward walk over the LOCAL
  //                 clock, which is where both boundary behaviors come from
  //                 rather than from a rule about either.
  //
  // Spring: the local clock goes 01:59 → 03:00, so the walk covers 02:00…02:59
  // and a 02:30 schedule fires once, just after the change. Autumn: the local
  // clock goes 01:59 → 01:00, so the walk is empty until it passes 01:59 again
  // and a 01:30 schedule does not re-run. Neither case is special-cased; both
  // fall out of walking a clock that is not monotonic.
  //
  // The walk also covers the ordinary reason a minute is missed — a blocked
  // event loop, a paused container — which the old *does the current minute
  // match* could not see at all.

  private _tick(): void {
    const now    = this._now()
    // Unique minute key — year*525960 overflows for nothing; just use epoch minutes
    const minute = Math.floor(now.getTime() / 60_000)

    if (minute === this._lastMinute) return
    this._lastMinute = minute

    for (const schedule of this._schedules) {
      if (isFixedTime(schedule.cron)) this._tickFixed(schedule, now)
      else                            this._tickWildcard(schedule, now, minute)
    }
  }

  private _tickWildcard(schedule: CronSchedule, now: Date, minute: number): void {
    const { isValid } = parseCronExpr(schedule.cron, new Date(now), {
      timeZone: schedule.timeZone,
    })
    if (isValid) this._fire(schedule, minute)
  }

  private _tickFixed(schedule: CronSchedule, now: Date): void {
    const nowWall = wallMinute(now, schedule.timeZone)
    const seen    = this._lastWall.get(schedule.name)

    // A failed fire is tried again under the minute it was FOR, so one that
    // another instance made meanwhile is the no-op a stated id already is. The
    // same three hours bound it: past them the clock was corrected, or the
    // moment is gone.
    const owed = this._owed.get(schedule.name)
    if (owed) {
      this._owed.delete(schedule.name)
      for (const wall of owed)
        if (Math.abs(nowWall - wall) <= CORRECTION_MINUTES) this._fire(schedule, wall)
    }

    // First look at this schedule, or a jump too large in either direction to be
    // daylight saving: adopt the clock and consider this minute alone. A freshly
    // registered schedule must not fire for the hours before it existed, and a
    // corrected clock must not fire for the hours it was wrong about.
    if (seen === undefined || Math.abs(nowWall - seen) > CORRECTION_MINUTES) {
      this._lastWall.set(schedule.name, nowWall)
      this._walk(schedule, nowWall - 1, nowWall)
      return
    }

    // The mark only ever moves FORWARD, and that is the whole of the autumn
    // behavior. The local clock going back IS the repeated hour; letting the
    // mark follow it down would walk that hour a second time, which is the
    // double fire this exists to stop — measured, and the first version of this
    // method had exactly that bug.
    if (nowWall <= seen) return

    this._lastWall.set(schedule.name, nowWall)
    this._walk(schedule, seen, nowWall)
  }

  /** Every wall-clock minute in (from, to] that the expression matches. */
  private _walk(schedule: CronSchedule, from: number, to: number): void {
    for (let wall = from + 1; wall <= to; wall++) {
      // A naive Date read in UTC IS the wall clock, so the existing validator
      // grades a minute that may never have happened as though it were an
      // instant — which is what lets the spring gap be walked at all.
      const { isValid } = parseCronExpr(schedule.cron, new Date(wall * 60_000), { timeZone: 'UTC' })
      if (isValid) this._fire(schedule, wall)
    }
  }

  private _fire(schedule: CronSchedule, fireMinute: number): void {
    const failed = (err: unknown): void => {
      console.error(`[Caravan] Cron "${schedule.name}" failed:`, err)
      // Only a fixed-time fire is owed: a wildcard schedule is never compensated
      // (`FJS-D144`). Nor is one removed or replaced while its fire was settling.
      if (!isFixedTime(schedule.cron) || !this._schedules.includes(schedule)) return
      const owed = this._owed.get(schedule.name) ?? new Set<number>()
      this._owed.set(schedule.name, owed.add(fireMinute))
    }
    try {
      // fn is declared `(minute) => void` (see CronSchedule) but may really
      // return a promise — recover it to attach rejection handling.
      const result = schedule.fn(fireMinute) as unknown
      if (result instanceof Promise) result.catch(failed)
    } catch (err) {
      failed(err)
    }
  }
}
