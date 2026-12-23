// shared/notices.ts -- what the API's bell and phone ping and the page's desktop
// notification judge a chat post by alike: quiet hours, and a post cut to one line. Pure, imported by both sides as #shared/notices.ts, so a
// desktop notification cannot ring through a window the phone keeps quiet.

export interface QuietWindow {
  isEnabled:  boolean
  /** 0 (Sunday) to 6, the day the window STARTS on. */
  days:       number[]
  fromMinute: number
  toMinute:   number
  timezone:   string
}

/** The weekday and minute past midnight `now` reads as in `timezone`. */
function wallClock (now: Date, timezone: string): { day: number, minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(now)
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? ''
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  return { day, minute: Number(get('hour')) * 60 + Number(get('minute')) }
}

/**
 * Whether `now` falls inside the window. A window whose end is before its
 * start runs past midnight, and its early-morning half belongs to the day
 * before: Friday 22:00 to 07:00 holds Saturday 03:00 but not Sunday 03:00
 * unless Saturday is also a day. Equal ends are a whole day. An unreadable
 * zone holds nothing, so a bad row never silences the phone.
 */
export function inQuietHours (w: QuietWindow | null | undefined, now: Date): boolean {
  if (!w?.isEnabled || !Array.isArray(w.days) || w.days.length === 0) return false
  let clock: { day: number, minute: number }
  try { clock = wallClock(now, w.timezone) } catch { return false }
  if (clock.day < 0) return false
  const { fromMinute: from, toMinute: to } = w
  if (from === to) return w.days.includes(clock.day)
  if (from < to) return w.days.includes(clock.day) && clock.minute >= from && clock.minute < to
  if (clock.minute >= from) return w.days.includes(clock.day)
  if (clock.minute < to) return w.days.includes((clock.day + 6) % 7)
  return false
}

/** Plain text for a bell line and a lock screen: markdown marks dropped, one line, at most `max` characters. */
export function excerpt (message: string, max = 140): string {
  const plain = message
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`>#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > max ? `${plain.slice(0, max - 1).trimEnd()}…` : plain
}

/**
 * What of the post a notification row may hold. The row lives in the main
 * database and on the phone's lock screen, so a private room's or a DM's text
 * stays out; the title still says who and where. A desktop notification is
 * neither stored nor pushed, so DesktopNotices.mesa shows `excerpt` itself.
 */
export function noticeExcerpt (roomType: string, message: string): string {
  return roomType === 'open' ? excerpt(message) : ''
}
