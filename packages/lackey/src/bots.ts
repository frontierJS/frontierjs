// A bot answers a thread in place of the app's own assistant, acting for the
// person: a call goes through only where BOTH may make it (`FJS-D2589`). The
// pair is `app.withDelegate`'s and is built here for each turn and each
// decision, never kept: what a row holds is the bot's id alone.
//
// Every failure to build it refuses. Falling back to the person would hand the
// bot their whole reach, and the assistant would read a thread it did not hold.

import type { App } from '@frontierjs/junction'
import { isDelegated, standingsOf } from '@frontierjs/toolbelt/gate'
import { LackeyError } from './errors.ts'
import type { AgentConfig, LackeyBot, LackeyNarrow, LackeyState, Principal } from './state.ts'

/** One sentence for a bot removed, one no longer offered to this person and one that never was. */
export const BOT_GONE = 'That bot is not available to you. Start a new conversation.'
const noBot = () => new LackeyError(BOT_GONE, 'refused')

/** Refuses a caller who is already a pair: a bot asks no bot, and decides no card. */
export function refuseBotCaller(user: unknown): void {
  if (isDelegated(user)) throw new LackeyError('A bot cannot use the assistant for somebody. The person can do it themselves.', 'refused')
}

/** The bots this person may ask, read from the app each time and checked: a malformed one throws rather than being dropped. */
export async function botsFor(st: LackeyState, person: Principal): Promise<LackeyBot[]> {
  if (!st.bots) return []
  const list = await st.bots(person)
  if (!Array.isArray(list)) throw new TypeError(`[lackey] bots answers a list of { id, name, about?, narrow? }, got ${typeof list}`)
  const seen = new Set<string>()
  return list.map(b => {
    const id = b?.id == null ? '' : String(b.id)
    if (!id || typeof b.name !== 'string' || !b.name.trim()) throw new TypeError('[lackey] bots: each bot needs an id and a name')
    if (b.narrow !== undefined && typeof b.narrow !== 'function') throw new TypeError(`[lackey] bots: ${b.name}'s narrow is a function (tool, principal) => boolean, got ${typeof b.narrow}`)
    if (seen.has(id)) throw new TypeError(`[lackey] bots: two bots share the id ${id}`)
    seen.add(id)
    return { id, name: b.name.trim(), ...(b.about ? { about: b.about } : {}), ...(b.narrow ? { narrow: b.narrow } : {}) }
  })
}

/** What the panel is told of a bot. */
export const botView = (b: LackeyBot) => ({ id: b.id, name: b.name, about: b.about ?? null })

/** Who answers a turn: the principal every call in it runs as, the words the model is given, and the bot, or null for the app's own assistant. */
export interface Answerer {
  user:  Principal
  agent: AgentConfig
  bot:   LackeyBot | null
}

/**
 * Who answers in a thread held with `botId`, or with the app's own assistant
 * where it is null. The bots and the bot's own standing are both read afresh.
 */
export async function answererFor(app: App, st: LackeyState, person: Principal, botId: string | null): Promise<Answerer> {
  refuseBotCaller(person)
  if (botId === null) return { user: person, agent: st.agent, bot: null }
  try {
    const bot = (await botsFor(st, person)).find(b => b.id === botId)
    if (!bot) throw noBot()
    const user = await app.withDelegate(person as never, bot.id) as unknown as Principal
    return { user, agent: { ...st.agent, name: bot.name, about: bot.about ?? null, isBot: true }, bot }
  } catch (e) {
    if (e instanceof LackeyError) throw e
    // The person reads one sentence; an operator needs the reason (no such User, not a bot, a support episode, the app's function throwing).
    console.error(`[lackey] bot ${botId} cannot answer`, e)
    throw noBot()
  }
}

/** The person of a pair, alone. Only the read-only questions in `src/tools.ts` ask anything as them. */
export function personOf(pair: Principal): Principal {
  const both = standingsOf(pair)
  if (!both) throw new TypeError('[lackey] a bot\'s turn holds no pair')
  return both[0] as Principal
}

/** The app's `narrow` and then the bot's own: a tool stays only where both keep it. */
export function narrowOf(app: LackeyNarrow | null, bot: LackeyBot | null): LackeyNarrow | null {
  const own = bot?.narrow
  if (!own || !app) return own ?? app
  return async (tool, principal) => await app(tool, principal) === true && await own(tool, principal) === true
}

// ─── what a bot is not shown ─────────────────────────────────────────────────

/** Put first in a result, so a cut at the length cap cannot remove it. No number: how many is what the bot may not know. */
export const PARTIAL_NOTE  = 'Note from the app: some records are hidden from this bot, so this result is partial. Tell the person that your view is limited.'
export const UNSURE_NOTE   = 'Note from the app: it could not be checked whether records are hidden from this bot, so this result may be partial. Tell the person that.'
export const botMayNot     = (name: string) => `This bot may not use ${name} for this. The person may do it themselves in the app. Tell them so, and do not guess at what it would have answered.`
export const SIDE_UNKNOWN  = '(The app did not say whether the limit is the bot\'s or the person\'s, and a record it did not find may only be hidden from this bot. Do not say it does not exist.)'

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const idOf = (v: unknown) => isObject(v) && v.id != null ? String(v.id) : null

/**
 * Does the person's answer to one query hold records the bot's lacks? Asked of
 * totals, rows by id, the rows inside an include, and figures. A field the bot
 * is not shown is no hidden record, so text and a missing scalar say nothing.
 */
export function hidesRecords(bot: unknown, person: unknown): boolean {
  if (Array.isArray(person)) {
    if (!Array.isArray(bot)) return person.some(isObject)
    if (person.length > bot.length) return true
    const byId = new Map(bot.map(r => [idOf(r), r] as const))
    return person.some((row, i) => {
      const id = idOf(row)
      if (id === null) return hidesRecords(bot[i], row)
      return !byId.has(id) || hidesRecords(byId.get(id), row)
    })
  }
  if (isObject(person)) {
    if (!isObject(bot)) return idOf(person) !== null
    return Object.keys(person).some(k => hidesRecords(bot[k], person[k]))
  }
  return typeof person === 'number' && typeof bot === 'number' && person !== bot
}
