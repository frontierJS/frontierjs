// The plugin's state on the app object, under one symbol rather than as
// enumerable properties: an `_db` on the app serializes, enumerates and reads as
// part of the app's surface.

import type { App, ToolClass } from '@frontierjs/junction'
import type { Tool, ToolUseBlock } from '@frontierjs/conduit-anthropic'
import type { AnswerOptions } from '@frontierjs/mcp'

/**
 * The app's guard on what Lackey offers (`FJS-4765`), handed to mcp on every
 * answer Lackey asks for, so a tool it removes is neither listed nor callable
 * here while the app's own `/mcp` route still offers it.
 */
export type LackeyNarrow = NonNullable<AnswerOptions['narrow']>

/** The app's `mask`, handed to mcp beside `narrow`: what the model may read of a tool's answer. */
export type LackeyMask = NonNullable<AnswerOptions['mask']>

/**
 * `Symbol.for`, not `Symbol`: two copies of this package in one dependency tree
 * must find one state, or the second copy's loop cannot see the first's db.
 */
export const STATE = Symbol.for('frontierjs.lackey.state')

/** One of the app's bots, as `lackey({ bots })` answers it. */
export interface LackeyBot {
  /** The bot's `User` id: whose standing is graded beside the person's. */
  id:      string
  /** As the person sees it, and as they type it after `@`. */
  name:    string
  /** What it does, in one sentence the model reads first in place of the app's `about`. */
  about?:  string
  /** Which of its tools it is offered, after the app's own `narrow`. It only removes. */
  narrow?: LackeyNarrow
}

/** `lackey({ bots })`: the bots this person may ask. Asked on every send and every decision. */
export type LackeyBots = (person: Principal) => LackeyBot[] | Promise<LackeyBot[]>

/** What the prompt and the request read from the app's options, defaults filled. */
export interface AgentConfig {
  name:     string
  about:    string | null
  model:    string
  timeZone: string
  routes:   Record<string, string>
  /** This is one of the app's bots, whose reach is not the person's. */
  isBot?:   boolean
}

/** Every cap the loop reads. Tests shrink them on the state; no app option sets them. */
export interface Limits {
  /** Model requests in one turn before it stops and says so. */
  turnIterations: number
  /** Characters of a message the person sends. */
  messageChars:   number
  maxTokens:      number
  /** Characters of one tool result the model is sent; past it the text is cut with a note. */
  toolResultChars: number
  /** How long one person's tool list is reused before it is read from mcp again. */
  toolCacheMs:    number
  /** How long a parked call waits for the person before Approve is refused as expired. */
  approvalTtlMs:  number
  /** How long one tool call may go unanswered. mcp itself waits up to 10 minutes on a queued job, so a lower cap would cut off a call that is working. */
  toolCallMs:     number
  /** How long a call still running at a Stop has to hand over its real result. */
  stopGraceMs:    number
  /** Turns one person may have running at once in this process, resumed approvals included: each is paid for. */
  activeTurns:    number
}

export const LIMITS: Limits = { turnIterations: 12, messageChars: 8_000, maxTokens: 16_000, toolResultChars: 16_000, toolCacheMs: 60_000, approvalTtlMs: 24 * 60 * 60 * 1000, toolCallMs: 15 * 60_000, stopGraceMs: 1_000, activeTurns: 3 }

/**
 * The person a turn runs as, whole: the principal the caller was handed, claims
 * and all. Re-resolving one from its id would drop the claims a gate reads.
 */
export type Principal = { id: string | number; [claim: string]: unknown }

/** A tool as mcp offered it, with the class it published. The class is for Lackey's own reading and is stripped before the model sees the tool. */
export type OfferedTool = Tool & { class?: ToolClass }

export interface ToolOutcome {
  content:  string
  isError?: boolean
  /** Nobody waited for the answer, so the call may have taken effect. */
  unknown?: boolean
}

/** The tools a person sees and the call that runs one as them; `src/tools.ts` answers it over mcp. */
export interface LackeyTools {
  /** `bot` is who is acting where `user` is a pair, for its own `narrow`. */
  list(user: Principal, bot?: LackeyBot | null): Promise<OfferedTool[]>
  /** `approved` only on the run that follows the person's Approve: it widens the classes mcp accepts to the offered ones. */
  call(user: Principal, use: ToolUseBlock, signal: AbortSignal, opts?: { approved?: boolean; bot?: LackeyBot | null }): Promise<ToolOutcome>
}

export type LackeyEvent = { type: string; userId: string; threadId: number; [k: string]: unknown }
export type LackeyListener = (event: LackeyEvent) => void

/**
 * A dev turn's approve-class `can_use_tool`, held open while the person
 * decides. `approved` is the one state in which the dev route lets this call
 * through, and the route moves it to `used` as it does: an approval runs once.
 */
export interface HeldCard {
  /** sha256 of the bearer of the turn that holds it: only that turn's calls can use it. */
  key:       string
  threadId:  number
  toolUseId: string
  /** The tool's name without `mcp__app__`, as the approval row and mcp name it. */
  name:      string
  /** The card's input, which the person saw and which an allow sends back unchanged. */
  args:      unknown
  status:    'pending' | 'approved' | 'used' | 'declined'
  /** Set before a decision's first await, so a second decision finds it taken. */
  deciding:  boolean
  answer(behavior: 'allow' | 'deny'): void
}

/** The dev door's own state (`src/dev.ts`); never set by an app option. */
export interface DevState {
  /** sha256 of a live dev turn's bearer token -> that turn's principal, and the bot in it. Deleted when the turn ends, however it ends. */
  tokens:  Map<string, { user: Principal; bot: LackeyBot | null }>
  /** The program `Session` spawns. Tests point it at a fake; nothing else sets it. */
  command: string
  /** The folder `claude` runs in; null is the per-app cache folder `devCwd` names. */
  cwd:     string | null
  /** approvalId -> its held card. Only memory: a restart loses every card, and `decide` expires what it finds orphaned. */
  held:    Map<number, HeldCard>
}

export interface LackeyState {
  db:        unknown   // Litestone client, duck-typed
  agent:     AgentConfig
  limits:    Limits
  tools:     LackeyTools
  /** `lackey({ narrow })`, or null: the dev route hands it to mcp as the tools seam does. */
  narrow:    LackeyNarrow | null
  /** `lackey({ mask })`, or null, passed the same way. */
  mask:      LackeyMask | null
  /** `lackey({ bots })`, or null for an app with its own assistant alone. */
  bots:      LackeyBots | null
  /** threadId -> the abort of the turn running there. One turn per thread. */
  turns:     Map<number, AbortController>
  /** userId -> how many turns that person has running or starting, against `activeTurns`. */
  slots:     Map<string, number>
  /** Every detached turn, so shutdown can wait for its rows to land. */
  inflight:  Set<Promise<unknown>>
  listeners: Set<LackeyListener>
  dev:       DevState
}

type LackeyApp = App & { [STATE]?: LackeyState }

export function setState(app: App, state: LackeyState): void {
  (app as LackeyApp)[STATE] = state
}

/** Read the plugin's state, or say which plugin is missing. */
export function stateOf(app: App): LackeyState {
  const state = (app as LackeyApp)[STATE]
  if (!state) {
    throw new Error(
      '[lackey] this app has no lackey state: ' +
      'app.configure(lackey({ db })) has not run on it.'
    )
  }
  return state
}
