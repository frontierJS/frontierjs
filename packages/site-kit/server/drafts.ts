// server/drafts.ts — the drafts service: what the on-page editor and an app's own
// screens call to change a site (`FJS-D1227`).
//
//   GET  /drafts  sites  the sites the caller may edit, with their role
//   GET  /drafts  list   { appId } — the site's open drafts, newest first, its last publish, and
//                        whether it has a first release (`hasRelease`); its schedules, whether it can
//                        be scheduled (`canSchedule`), and where a new post goes (`newPost`, null for none)
//   POST /drafts  open   { appId, name } — a draft branched from the site's branch
//   POST /drafts  post   { appId, title, timeZone? } — a draft holding one new post, from the site's template
//   GET  /drafts  files  { appId, draft } — the markdown and components an owner may edit on it: { files, code }, code the `.mesa` subset
//   GET  /drafts  read   { appId, draft, path } — one file as a form, with the blob a save names; a component as its whole `body`, `kind: 'code'`
//   POST /drafts  save   { appId, draft, path, blob, body?, values?, message? } — one commit, pushed
//                        (a component: `body` is the whole new text, and `values` is refused)
//   POST /drafts  save   { appId, draft, path, text: { line, old, next } } — the words clicked on the preview, swapped
//   POST /drafts  arrange { appId, draft, path, blob, act, line? } — a list entry on that line, or the
//                         collection item `path` is, moved earlier or later, copied or removed
//   POST /drafts  photo  { appId, draft, path, blob, key, alt, photo? } — a front-matter photo's words, and with
//                         `photo` (a file) a new photo beside the old one, one commit
//   POST /drafts  preview { appId, draft } — build its preview again
//   POST /drafts  ask     { appId, draft, request, page? } — a model's edit of the draft's content, run as a job
//   GET  /drafts  asked   { appId, draft } — the draft's last ask, the lines a kept one changed, and the draft's preview
//   POST /drafts  discard { appId, draft } — that ask's answer dismissed
//   POST /drafts  undo    { appId, draft } — the ask's commit reverted on the draft
//   POST /drafts  ready  { appId, draft } — tell whoever holds `publish` the draft is waiting (the `edit` role)
//   POST /drafts  publish { appId, draft, timeZone? } — merge, build, deploy (the `publish` role)
//   POST /drafts  schedule { appId, draft, head, publishAt, timeZone } — publish that version at that time
//                         (the `publish` role); asked again, the draft's new time or its new version
//   POST /drafts  unschedule { appId, draft } — that called off (the `publish` role)
//   POST /drafts  firstRelease { appId } — the production branch, deployed and recorded (an administrator)
//   GET  /drafts  history { appId } — the site's live releases, newest first, each with what it shipped
//   POST /drafts  revert  { appId, release } — a draft undoing one publish
//   POST /drafts  handoff { appId, returnTo, challenge } — a one-time code for the site's preview
//   POST /drafts  redeem  { appId, code, verifier } — that code, for a key reaching only drafts
//
// The editor on a preview is older than this file: a site carries the site-kit
// it was built with, so every method the editor calls keeps accepting the last
// released editor's arguments.
//
// Every method starts at `Sites.open`, which answers the site and the caller's
// role. What an owner may write is asked by path and again of the file the edit
// produces (`editable.ts`). A component is opened, read and saved whole, with no
// form; arrange and photo are markdown's.
//
// A text edit carries no blob: the preview was built from some earlier head,
// and the old words found in the block its stamp names are the check that the
// edit still means what the owner saw (`@frontierjs/toolbelt/textedit`). A
// stamp inside the front matter names a value a block drew (`FJS-D1231`), and
// is a `field` edit of the value written on that line.
//
// Arrange is the lists (`FJS-D1403`–`FJS-D1405`): with a `line`, the entry of a
// front-matter list written there; without one, the file itself as an item of
// its collection, whose reorder writes `order:` on each item it moves.
//
// A photo is a front-matter value naming one of the site's photos (`FJS-D1407`),
// its words the path's `?text=` (`FJS-D1406`). An upload lands beside the photo
// it replaces, and the old file stays, since another page may still name it.
//
// **A preview signs in through a handoff** (`FJS-D1357`). `handoff` takes the
// preview's address and a PKCE challenge, and the address must be one this
// site's previews were recorded at, or a code would go to whoever asked.
// `redeem` is the preview's own POST of code and verifier, and answers an API
// key scoped to `drafts` that lapses in hours. Each method still asks `open`,
// so a key outliving its grant reaches nothing.
//
// **The key reaches the one site it was minted for.** A component on a preview
// page can read the key of whoever signs in there, an administrator included.
// The code carries the scope `drafts:site:<appId>`, and a key caller is
// answered only the site its scope names, with the 404 a stranger gets. A
// session, and a key issued whole, are held to no site.
//
// History is derived: the site's successful releases, and git's diff between
// each and the one before it. Revert takes the `edit` role, since it only opens
// a draft; it undoes a publish and never a developer's deploy.

import { $, BadRequest, Conflict, createService, Forbidden, LEVELS, NotFound, refuseDelegated, Unauthorized, type IAuth } from '@frontierjs/junction'
import { isZoneName } from '@frontierjs/toolbelt/datetime'
import { parseFrontmatter, splitFrontmatter } from '@frontierjs/toolbelt/frontmatter'
import { locateText } from '@frontierjs/toolbelt/textedit'
import { byOrder } from '../src/collection.js'
import { ACTS, applyEdit, applyPhoto, arrangeCollection, collectionOf, formOf, mediaFolder, photoName } from '../src/editable.js'
import { ASK_MAX_REQUEST, askBusy, askMessage, askPage, askStatuses, askStreamFor, dropAsk, markAsk, queueAsk, type AskStatus } from './ask.ts'
import { CheckoutError, StaleDraft, type Author, type FileChange } from './checkout.ts'
import { inTurn, type Engine } from './engine.ts'
import type { SiteJobs } from './jobs.ts'
import { checkedSvg, isSvg, PhotoRefused, reencodePhoto } from './photo.ts'
import { newPostOf, postDate, stampPosts, startPost } from './posts.ts'
import { isSitePreviewOrigin, settledPreviews } from './previews.ts'
import { releasedCommit, releaseInFlight } from './publish.ts'
import { isOpen, openSchedule, type Schedules } from './schedules.ts'
import type { Caller, SiteRole, SystemSite } from './sites.ts'

type Granted = SystemSite & { role: SiteRole }

const ARGS = ['appId', 'draft', 'path'] as const

/** How old a fetch `list` reuses may be: the tab polls every two seconds while a build runs. */
const LIST_FETCH_MS = 5000

/** Releases `history` answers — a site's recent past, which is what an owner undoes. */
const HISTORY = 20

/** How long a preview's key works: a sitting, not a standing credential. */
const EDIT_KEY_MS = 8 * 60 * 60 * 1000

/** The soonest a publish is scheduled for: nearer than this it is Publish. */
const SOONEST_MS = 60_000

/** A date and time that says which instant it is: with no offset it would be read in the server's zone. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/

const MAX_TITLE = 200

const SCOPE = { read: 'drafts:read', write: 'drafts:write' }
const EDIT_SCOPES = Object.values(SCOPE)

/** The scope that ties an editor's key to one site; junction tolerates scopes a method does not name. */
const SITE_SCOPE = 'drafts:site:'
const siteScope = (appId: string) => `${SITE_SCOPE}${appId}`

/**
 * Whether the caller's API key is tied to a site other than `appId`. A key
 * issued with scopes and none naming a site is tied to none, so it reaches
 * none. A session, and a key issued whole, are held to no site.
 */
function keyRefuses(appId: string): boolean {
  const user = $.user as { authMethod?: string; scopes?: string[] } | null | undefined
  if (user?.authMethod !== 'apiKey' || !user.scopes?.length) return false
  return !user.scopes.includes(siteScope(appId))
}

const ASK_STATE: Record<AskStatus['state'], string> = {
  queued: 'is still running',
  running: 'is still running',
  answered: 'changed nothing',
  failed: 'kept nothing',
  kept: 'is kept',
  undone: 'was kept and undone',
}

type Handoffs = Required<Pick<IAuth, 'issueHandoff' | 'redeemHandoff' | 'createApiKey' | 'revokeApiKey'>>

function handoffs(): Handoffs {
  const auth = $.app.auth
  if (!auth?.issueHandoff || !auth.redeemHandoff) throw new BadRequest('the configured auth provider has no handoff, so a preview cannot sign in')
  return auth as Handoffs
}

const SPENT = 'That sign-in has been used or has run out — press Edit on the preview again'

/** A named argument, off the body or, on a GET, the query. */
function arg(name: string): string {
  const v = (($.data ?? {}) as Record<string, unknown>)[name] ?? ($.reserved as Record<string, unknown>)[name]
  if (typeof v !== 'string' || !v) throw new BadRequest(`${name} is required`)
  return v
}

/** The zone the call names, or null where it names none. */
function zoneArg(): string | null {
  const zone = ($.data as { timeZone?: unknown } | undefined)?.timeZone
  if (zone === undefined || zone === null) return null
  if (!isZoneName(zone)) throw new BadRequest(`'${String(zone).slice(0, 60)}' is not a time zone — one is named like America/Denver`)
  return zone
}

function signedIn(): void {
  // The preview's redemption is how it gets a session at all.
  if ($.method === 'redeem') return
  if (!($.me as { id?: string } | null | undefined)?.id) throw new Unauthorized('Sign in to edit a site')
}

/** A refusal from git or from the draft, as the status a screen can act on. */
async function checkout<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof StaleDraft) throw new Conflict(err.message)
    if (err instanceof CheckoutError) throw new BadRequest(err.message)
    throw err
  }
}

/** A save's `text`, the words a click on the preview changed, or null when the save is a form's. */
function textEdit(data: { body?: unknown; values?: unknown; text?: unknown }): { line: number; old: string; next: string } | null {
  if (data.text === undefined) return null
  const t = data.text as { line?: unknown; old?: unknown; next?: unknown } | null
  if (typeof t !== 'object' || t === null || !Number.isInteger(t.line) || typeof t.old !== 'string' || typeof t.next !== 'string')
    throw new BadRequest("text is { line, old, next } — the stamp's line, the words the page showed, and the new words")
  if (data.body !== undefined || data.values !== undefined) throw new BadRequest('a save is a text edit or a form, not both')
  return { line: t.line as number, old: t.old, next: t.next }
}

// What the editor lists and opens. A photo changes through the page that shows it, and a component is opened whole.
const OPENS = /\.(md|txt|mesa)$/

/**
 * A component's words swapped where a click on the preview stamped `line`: the
 * old words must occur exactly once on that line of the file, or the click does
 * not say which of them was meant.
 */
function swapInCode(text: string, { line, old, next }: { line: number; old: string; next: string }): string {
  const lines = text.split('\n')
  const here = lines[line - 1]
  const where = `Those words cannot be changed on their own here: open the file and change it there`
  if (here === undefined || !old) throw new BadRequest(`${where} (they are not on line ${line} any more)`)
  const at = here.indexOf(old)
  if (at === -1) throw new BadRequest(`${where} (they are not on line ${line} any more)`)
  if (here.indexOf(old, at + old.length) !== -1) throw new BadRequest(`${where} (they are on line ${line} more than once)`)
  lines[line - 1] = here.slice(0, at) + next + here.slice(at + old.length)
  return lines.join('\n')
}

async function photoOf(upload: File) {
  const bytes = new Uint8Array(await upload.arrayBuffer())
  try {
    return isSvg(upload) ? checkedSvg(bytes) : await reencodePhoto(bytes)
  } catch (err) {
    throw err instanceof PhotoRefused ? new BadRequest(err.message) : err
  }
}

/** The caller. `signedIn` has refused a call with nobody in it. */
const caller = (): Caller => $.me as unknown as Caller

export function draftsService(engine: Engine, jobs: SiteJobs) {
  const { core, dir, rules, sites } = engine
  const { isCode, pathRefusal } = rules

  /** The site the caller may edit with their role, or a 404 that says nothing about one they may not. */
  async function grantedSite(): Promise<Granted> {
    const appId   = arg('appId')
    const opened  = keyRefuses(appId) ? null : await sites.open(appId, caller())
    const site    = opened && await sites.system(opened.site.id)
    if (!site) throw new NotFound(`No site '${appId}' you may edit`)
    return { ...site, role: opened.role }
  }

  /** The draft the call names, as the remote holds it now. */
  async function draftOf(site: Granted) {
    const draft = arg('draft')
    const found = (await checkout(() => core.listDrafts(site))).find((d) => d.name === draft)
    if (!found) throw new NotFound(`no draft named ${draft} — it may have been published or deleted`)
    return found
  }

  const queuePreview = (site: string, draft: string, head: string) => jobs.queuePreview($.app, { site, draft, by: caller().id }, head)

  /** After every save of a draft: its schedule follows it, and its preview is built. */
  const draftMoved = (site: string, draft: string, head: string) => jobs.draftMoved($.app, { site, draft, by: caller().id }, head)

  const previewsOf = (site: string) => settledPreviews(dir, site, () => jobs.cutOffPreviews($.app, site))

  /** Each person's name by id. Never an email: a history is read by people who may not see one. */
  async function namesOf(ids: (string | null)[]): Promise<Map<string, string | null>> {
    const want = [...new Set(ids.filter((id): id is string => !!id))]
    return new Map(want.length ? (await sites.people(want)).map((p) => [p.id, p.name || null]) : [])
  }

  /** The caller as a commit names them. */
  async function author(): Promise<Author> {
    const [p] = await sites.people([caller().id])
    return { name: p?.name || p?.email || 'Unknown', email: p?.email ?? '' }
  }

  /** The site's last release as a screen shows it: its outcome, the draft, who asked, and where it stopped. */
  async function lastPublish(site: Granted) {
    const [row] = await sites.releases(site.id).list({ limit: 1 })
    if (!row) return null
    const { id, outcome, draft, commit, by, step, output } = row
    const byName = by ? (await namesOf([by])).get(by) ?? null : null
    return { id, outcome, draft, commit, by, byName, step, output, at: row.finishedAt ?? row.startedAt ?? row.createdAt }
  }

  /** Queue a release of the site: a draft's publish, or with none its first. `ready` is asked once nothing is in its way. */
  function queueRelease(site: Granted, draft: string | null, ready?: (publisher: Author) => Promise<unknown>) {
    return inTurn(engine, site.id, async () => {
      const releases = sites.releases(site.id)
      const running  = await releaseInFlight(releases)
      if (running) throw new Conflict(`a release of this site is already ${running.outcome} — publish once it finishes`)
      const publisher = await author()
      await ready?.(publisher)
      const release = await releases.queue({ draft, by: caller().id })
      await jobs.dispatchPublish($.app, { site: site.id, release: release.id, publisher })
      if (draft) await dropSchedule(site.id, draft)
    })
  }

  /** A draft published by hand is not published again at its time. */
  async function dropSchedule(site: string, draft: string) {
    if (!engine.schedules) return
    try {
      const open = await openSchedule(engine.schedules, site, draft)
      if (open) await engine.schedules.cancel(open.id)
    } catch (err) {
      // The release is on its way, so the call has succeeded.
      engine.log.warn('a draft was published by hand and its schedule could not be cancelled', { site, draft, error: (err as Error).message })
    }
  }

  function publisherOnly(site: Granted): void {
    if (site.role !== 'publish')
      throw new Forbidden('Publishing this site takes the publish role — ask whoever runs it to publish, or to grant it')
  }

  function schedulesHere(): Schedules {
    if (!engine.schedules) throw new BadRequest('Scheduling is not set up here — publish the draft yourself when it is time')
    return engine.schedules
  }

  /** The site's schedules as a screen shows them. A failed one whose draft is gone was settled some other way. */
  async function schedulesOf(site: string, drafts: { name: string, head: string }[]) {
    const heads = new Map(drafts.map((d) => [d.name, d.head]))
    const every = (await engine.schedules?.list(site) ?? []).filter((s) => isOpen(s) || heads.has(s.draft))
    const names = await namesOf(every.map((s) => s.by))
    return every.map((s) => ({
      ...s,
      byName: names.get(s.by) ?? null,
      // Its own release moves the draft, which nobody edited.
      changed: s.release === null && heads.get(s.draft) !== s.head,
    }))
  }

  /** The draft's last ask, in one of `states`, or a refusal saying what it is instead. */
  function askIn(site: string, states: AskStatus['state'][]): { draft: string, ask: AskStatus } {
    const draft = arg('draft')
    const ask   = askStatuses(dir, site)[draft]
    if (!ask) throw new NotFound(`there is no ask on ${draft}`)
    if (!states.includes(ask.state)) throw new Conflict(`the ask on ${draft} ${ASK_STATE[ask.state]}`)
    return { draft, ask }
  }

  function editablePath(): string {
    const path = arg('path')
    const refused = pathRefusal(path) ?? (OPENS.test(path) ? null : `${path} is a photo, which changes through the page that shows it`)
    if (refused) throw new BadRequest(refused)
    return path
  }

  /** A path that is markdown or text: arrange and photo read a file's front matter, which a component has none of. */
  function markdownPath(what: string): string {
    const path = editablePath()
    if (isCode(path)) throw new BadRequest(`${path} is a component, and ${what} is for markdown pages — open it and change it there`)
    return path
  }

  return createService({
    name: 'drafts',
    scope: SCOPE,
    reservedQuery: [...ARGS],
    // VISITOR, anyone signed in: `Sites.open` is what refuses, and a level cannot
    // say which site. An editor may hold a grant on one site and no standing in
    // the app at all. A first release ships the developer's branch as it stands,
    // so it is an administrator's.
    methods: [
      { method: 'sites', read: true, gate: LEVELS.VISITOR },
      { method: 'site', read: true, gate: LEVELS.VISITOR },
      { method: 'list', read: true, gate: LEVELS.VISITOR },
      { method: 'files', read: true, gate: LEVELS.VISITOR },
      { method: 'read', read: true, gate: LEVELS.VISITOR },
      { method: 'open', gate: LEVELS.VISITOR },
      { method: 'post', gate: LEVELS.VISITOR },
      { method: 'save', gate: LEVELS.VISITOR },
      { method: 'arrange', gate: LEVELS.VISITOR },
      { method: 'photo', gate: LEVELS.VISITOR },
      { method: 'preview', gate: LEVELS.VISITOR },
      { method: 'ask', gate: LEVELS.VISITOR },
      { method: 'asked', read: true, gate: LEVELS.VISITOR },
      { method: 'discard', gate: LEVELS.VISITOR },
      { method: 'undo', gate: LEVELS.VISITOR },
      { method: 'ready', gate: LEVELS.VISITOR },
      { method: 'publish', gate: LEVELS.VISITOR },
      { method: 'schedule', gate: LEVELS.VISITOR },
      { method: 'unschedule', gate: LEVELS.VISITOR },
      { method: 'firstRelease', gate: LEVELS.ADMINISTRATOR },
      { method: 'history', read: true, gate: LEVELS.VISITOR },
      { method: 'revert', gate: LEVELS.VISITOR },
      { method: 'handoff', gate: LEVELS.VISITOR },
      { method: 'redeem', gate: LEVELS.STRANGER },
    ],

    async sites() {
      const mine = await sites.list(caller())
      return {
        sites: mine
          .filter((s) => !keyRefuses(s.id))
          .map(({ id, name, role }) => ({ id, name, role }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      }
    },

    /** One site and where it is live. No git, so it answers while the repository cannot be reached. */
    async site() {
      const { id, name, domain, role, isDomainAttached } = await grantedSite()
      const [last] = await sites.releases(id).list({ limit: 1, outcome: 'succeeded' })
      return { id, name, domain, role, live: last ? { url: last.url, isDomainAttached } : null }
    },

    async list() {
      const site = await grantedSite()
      const previews = previewsOf(site.id)
      const asks = askStatuses(dir, site.id)
      const drafts = await checkout(() => core.listDrafts(site, { maxAgeMs: LIST_FETCH_MS }))
      return {
        drafts: drafts.map((d) => ({ ...d, preview: previews[d.name] ?? null, ask: asks[d.name] ?? null })),
        published: await lastPublish(site),
        hasRelease: (await releasedCommit(sites.releases(site.id))) !== null,
        schedules: await schedulesOf(site.id, drafts),
        canSchedule: !!engine.schedules,
        newPost: await checkout(() => newPostOf(engine, site, LIST_FETCH_MS)),
      }
    },

    /** The caller, who holds only `edit`, says the draft is ready, and whoever may publish the site is told. */
    async ready() {
      const site = await grantedSite()
      if (site.role === 'publish') throw new BadRequest('You can publish this site yourself — press Publish on the draft')
      const found = await draftOf(site)
      if (!engine.draftWaiting) throw new BadRequest('Nobody is told of a waiting draft here — ask whoever publishes the site to look at it')
      const name = (await namesOf([caller().id])).get(caller().id) ?? null
      const told = await engine.draftWaiting({ site: { id: site.id, name: site.name }, draft: found.name, head: found.head, by: { id: caller().id, name } })
      return { draft: found.name, head: found.head, told }
    },

    async publish() {
      const site = await grantedSite()
      publisherOnly(site)
      const zone = zoneArg() ?? 'UTC'
      const found = await draftOf(site)
      // No preview of the dated post: the draft is on its way out.
      await queueRelease(site, found.name, (by) => checkout(() => stampPosts(engine, site, found.name, found.head, postDate(Date.now(), zone), by)))
      return { draft: found.name, published: await lastPublish(site) }
    },

    async schedule() {
      const site = await grantedSite()
      publisherOnly(site)
      const schedules = schedulesHere()
      const seen = arg('head')
      const said = arg('publishAt')
      const at   = INSTANT.test(said) ? Date.parse(said) : Number.NaN
      if (Number.isNaN(at)) throw new BadRequest('publishAt is a date and time with its offset, like 2027-01-05T07:00:00-07:00')
      if (at - Date.now() < SOONEST_MS) throw new BadRequest('Choose a time at least a minute from now, or publish it now')
      const timeZone = zoneArg()
      if (!timeZone) throw new BadRequest('timeZone is required')
      if ((await releasedCommit(sites.releases(site.id))) === null)
        throw new BadRequest('no release of this site is recorded, so what is live is unknown — an administrator makes its first release first')

      let dated: { draft: string, head: string } | null = null
      const set = () => inTurn(engine, site.id, async () => {
        const found = await draftOf(site)
        if (found.head !== seen) throw new Conflict(`${found.name} changed since you looked at it — look at it again, then schedule it`)
        const flight = await releaseInFlight(sites.releases(site.id))
        if (flight?.draft === found.name) throw new Conflict(`${found.name} is being published now`)

        // What is approved is what will ship, and that is the dated post.
        const by   = await author()
        const head = await checkout(() => stampPosts(engine, site, found.name, found.head, postDate(at, timeZone), by))
        if (head !== found.head) dated = { draft: found.name, head }
        const schedule = await schedules.set({ site: site.id, draft: found.name, head, publishAt: new Date(at).toISOString(), timeZone, by: caller().id })
        return { draft: found.name, head, schedule }
      })
      try {
        return await set()
      } finally {
        // Out of turn, which following a schedule takes for itself, and after the dated version is approved.
        const { draft, head } = (dated ?? {}) as { draft?: string, head?: string }
        if (draft && head) await draftMoved(site.id, draft, head)
      }
    },

    async unschedule() {
      const site = await grantedSite()
      publisherOnly(site)
      const schedules = schedulesHere()
      const draft = arg('draft')
      return inTurn(engine, site.id, async () => {
        const open = await openSchedule(schedules, site.id, draft)
        if (!open) throw new NotFound(`${draft} is not scheduled`)
        if (open.release) throw new Conflict(`${draft} is being published now, so it is too late to call it off`)
        await schedules.cancel(open.id)
        return { draft }
      })
    },

    async firstRelease() {
      const site = await grantedSite()
      const released = await releasedCommit(sites.releases(site.id))
      if (released) throw new Conflict(`this site already has a release (${released.slice(0, 7)}) — publish a draft instead`)
      await queueRelease(site, null)
      return { published: await lastPublish(site) }
    },

    async history() {
      const site = await grantedSite()
      // One more than is shown: the oldest shown is measured from it.
      const rows = await sites.releases(site.id).list({ limit: HISTORY + 1, outcome: 'succeeded' })
      const ranges = rows.slice(0, HISTORY).map((r, i) => ({ from: rows[i + 1]?.commit ?? null, to: r.commit as string }))
      const changes = await checkout(() => core.shipped(site, ranges))
      const names = await namesOf(rows.slice(0, HISTORY).map((r) => r.by))
      return {
        releases: rows.slice(0, HISTORY).map((r, i) => ({
          id: r.id,
          draft: r.draft,
          by: r.by,
          byName: r.by ? names.get(r.by) ?? null : null,
          at: r.finishedAt,
          commit: r.commit,
          ...changes[i],
          revertable: r.draft !== null,
        })),
      }
    },

    async revert() {
      const site = await grantedSite()
      const id = arg('release')
      const row = await sites.releases(site.id).get(id)
      if (!row || row.outcome !== 'succeeded' || !row.commit) throw new NotFound(`no release '${id}' of this site went live`)
      if (!row.draft) throw new BadRequest("that release was a developer's deploy, and its files are theirs — Revert undoes a publish")
      const draft = row.draft
      const commit = row.commit
      const by = await author()
      const opened = await checkout(() => core.revertDraft(site, commit, `revert ${draft}`, by, `Revert ${draft}`, pathRefusal))
      await queuePreview(site.id, opened.name, opened.head)
      return opened
    },

    async handoff() {
      // A key that could hand itself on would renew itself for as long as it was
      // used, and a support episode or an agent would mint past its own end.
      const user = $.user as { authMethod?: string; support?: unknown } | null
      if (user?.authMethod === 'apiKey') throw new Forbidden('A preview signs in from the app itself, not with a key')
      refuseDelegated($, user, 'open an edit session on a preview')
      const site = await grantedSite()
      let back: URL
      try {
        back = new URL(arg('returnTo'))
      } catch {
        throw new BadRequest('returnTo is not an address')
      }
      if (!isSitePreviewOrigin(dir, site.id, back.origin))
        throw new BadRequest(`${back.origin} is not a preview of this site — open Edit from the draft's own preview link`)
      const { code } = await handoffs()
        .issueHandoff(caller().id, { challenge: arg('challenge'), audience: back.origin, scopes: [...EDIT_SCOPES, siteScope(site.id)] })
        .catch((err: Error) => {
          throw new BadRequest(err.message)
        })
      back.hash = `fjs-edit=${encodeURIComponent(code)}`
      return { redirect: back.toString() }
    },

    async redeem() {
      const appId = arg('appId')
      const held = await handoffs().redeemHandoff(arg('code'), arg('verifier'))
      // The page that made the challenge redeems it; a code carried anywhere else is spent for nothing.
      const origin = ($.caller?.headers as Record<string, string> | undefined)?.origin
      if (!held || origin !== held.audience) throw new Unauthorized(SPENT)
      // The code was issued for one site; it is redeemed for that one and no other.
      if (!held.scopes.includes(siteScope(appId))) throw new Unauthorized(SPENT)
      const opened = await sites.open(appId, { id: held.userId })
      if (!opened) throw new Unauthorized(SPENT)
      const { site, role } = opened
      const [person] = await sites.people([held.userId])

      const expiresAt = new Date(Date.now() + EDIT_KEY_MS).toISOString()
      // Named for where it was made, so a list of the person's keys says what it is.
      const name = `Editing ${site.name} on ${new URL(held.audience).host} · ${crypto.randomUUID().slice(0, 8)}`
      const { key, id } = await handoffs().createApiKey(held.userId, { name, scopes: held.scopes, expiresAt: new Date(expiresAt) })
      try {
        await sites.recordKey?.(site, { id, key, name, userId: held.userId, scopes: held.scopes, expiresAt })
      } catch (err) {
        // Unrecorded, it would work for hours with nobody able to find it.
        await handoffs().revokeApiKey(id, { userId: held.userId })
        throw err
      }
      return { key, expiresAt, editor: { name: person?.name || person?.email }, site: { id: site.id, name: site.name }, role }
    },

    async open() {
      const site = await grantedSite()
      const opened = await checkout(() => core.openDraft(site, ($.data as { name?: unknown } | undefined)?.name))
      await queuePreview(site.id, opened.name, opened.head)
      return opened
    },

    async post() {
      const site = await grantedSite()
      const data = ($.data ?? {}) as { title?: unknown }
      const title = typeof data.title === 'string' ? data.title.replace(/\s+/g, ' ').trim() : ''
      if (!title) throw new BadRequest('Give the post a title')
      if (title.length > MAX_TITLE) throw new BadRequest(`A title is at most ${MAX_TITLE} characters`)
      const file = await checkout(() => startPost(engine, site, title, postDate(Date.now(), zoneArg() ?? 'UTC')))
      if ('refused' in file) throw new BadRequest(file.refused)
      // A draft's name starts with a letter, and "5 ways to…" is an ordinary title.
      const name = /^[a-z]/.test(file.slug) ? file.slug : `post-${file.slug}`
      const by = await author()
      const opened = await checkout(() => core.openDraftWith(site, name, file, by, `New post: ${title}`))
      await queuePreview(site.id, opened.name, opened.head)
      return { ...opened, path: file.path, address: file.address }
    },

    async preview() {
      const site = await grantedSite()
      const found = await draftOf(site)
      await queuePreview(site.id, found.name, found.head)
      return { draft: found.name, preview: previewsOf(site.id)[found.name] ?? null }
    },

    async ask() {
      const site = await grantedSite()
      const request = String((($.data ?? {}) as { request?: unknown }).request ?? '').trim()
      if (!request) throw new BadRequest('Say what to change')
      if (request.length > ASK_MAX_REQUEST) throw new BadRequest(`An ask is at most ${ASK_MAX_REQUEST} characters`)
      const page = askPage(rules, (($.data ?? {}) as { page?: unknown }).page)
      if (page && 'refused' in page) throw new BadRequest(page.refused)
      const stream = await askStreamFor(engine, site.id)
      if ('refused' in stream) throw new BadRequest(stream.refused)
      const found = await draftOf(site)
      if (askBusy(askStatuses(dir, site.id)[found.name])) throw new Conflict('an ask is already running on this draft — wait for it to finish')
      const ask = queueAsk(dir, site.id, found.name, { request, by: caller().id, commit: found.head, page })
      await jobs.dispatchAsk($.app, { site: site.id, draft: found.name, by: caller().id, author: await author() })
      return { draft: found.name, ask }
    },

    async asked() {
      const site = await grantedSite()
      const draft = arg('draft')
      // The editor polls this from the moment it opens, so "never asked" is an answer, not a 404.
      const ask = askStatuses(dir, site.id)[draft] ?? null
      const preview = previewsOf(site.id)[draft] ?? null
      if (ask?.state !== 'kept') return { draft, ask, diff: null, preview }
      return { draft, ask, diff: await checkout(() => core.diffTree(site, ask.commit!, ask.tree!)), preview }
    },

    async discard() {
      const site = await grantedSite()
      const { draft } = askIn(site.id, ['answered', 'failed', 'undone'])
      dropAsk(dir, site.id, draft)
      return { draft }
    },

    async undo() {
      const site = await grantedSite()
      const { draft, ask } = askIn(site.id, ['kept'])
      const by = await author()
      const saved = await checkout(() =>
        core.revertOnDraft(site, draft, ask.kept!, by, `Undo ${askMessage(ask.request).split('\n')[0]}`, pathRefusal),
      )
      markAsk(dir, site.id, draft, { state: 'undone' })
      await draftMoved(site.id, draft, saved.commit)
      return { draft, commit: saved.commit }
    },

    async files() {
      const site = await grantedSite()
      const draft = arg('draft')
      const files = await checkout(() => core.draftFiles(site, draft))
      const open = files.filter((p) => OPENS.test(p) && pathRefusal(p) === null)
      return { files: open, code: open.filter(isCode) }
    },

    async read() {
      const site = await grantedSite()
      const draft = arg('draft')
      const path = editablePath()
      const file = await checkout(() => core.readDraftFile(site, draft, path))
      // A component is its whole text: the editor's body, with no form around it.
      if (isCode(path)) return { path, blob: file.blob, head: file.head, body: file.text, bodyLine: 1, keys: [], entries: [], kind: 'code' }
      const folder = collectionOf(path)
      try {
        const form = formOf(file.text)
        if (!folder) return { path, blob: file.blob, head: file.head, ...form }
        const items = (await checkout(() => core.readDraftFolder(site, draft, folder)))
          .map((f) => ({ path: f.path, frontmatter: parseFrontmatter(f.text).frontmatter }))
          .sort(byOrder)
        const collection = { folder, index: items.findIndex((f) => f.path === path), count: items.length }
        return { path, blob: file.blob, head: file.head, ...form, collection }
      } catch (err) {
        throw new BadRequest(`${path} does not read, so a developer fixes it first: ${(err as Error).message}`)
      }
    },

    async save() {
      const site = await grantedSite()
      const draft = arg('draft')
      const path = editablePath()
      const data = ($.data ?? {}) as { blob?: unknown; body?: unknown; values?: unknown; text?: unknown; message?: unknown }
      const swap = textEdit(data)
      if (!swap && (typeof data.blob !== 'string' || !data.blob)) throw new BadRequest('blob is required — the file as you read it')
      if (data.body !== undefined && typeof data.body !== 'string') throw new BadRequest("body is the file's text below its front matter")
      if (data.values !== undefined && (typeof data.values !== 'object' || data.values === null || Array.isArray(data.values)))
        throw new BadRequest('values maps a front-matter key to its new value')

      const file = await checkout(() => core.readDraftFile(site, draft, path))
      if (!swap && file.blob !== data.blob) throw new Conflict(`${path} changed on this draft since you opened it — open it again`)
      const message = typeof data.message === 'string' && data.message.trim() ? data.message.trim() : `Edit ${path}`

      // A component is written whole: no front matter to split, no form to apply.
      if (isCode(path)) {
        if (data.values !== undefined) throw new BadRequest(`${path} is a component, which has no front-matter values — send its whole text as body`)
        let text: string
        if (swap) text = swapInCode(file.text, swap)
        else if (typeof data.body === 'string') text = data.body
        else throw new BadRequest(`body is required — the whole new text of ${path}`)
        if (!text.trim()) throw new BadRequest(`${path} cannot be saved empty — a component with nothing in it breaks the pages that use it`)
        const by = await author()
        const saved = await checkout(() => core.saveDraftFile(site, draft, { path, blob: file.blob, text, message }, by))
        const changed = saved.blob !== file.blob
        if (changed) await draftMoved(site.id, draft, saved.commit)
        return { path, ...saved, changed }
      }

      let body = data.body as string | undefined
      const { body: was } = splitFrontmatter(file.text)
      const off = file.text.length - was.length
      const field = swap && swap.line < file.text.slice(0, off).split('\n').length ? swap : undefined
      if (swap && !field) {
        const at = locateText(file.text, { ext: 'md', ...swap })
        if (at.why !== undefined) throw new BadRequest(`Those words cannot be changed on their own here: ${at.why}`)
        body = was.slice(0, at.start - off) + at.text + was.slice(at.end - off)
      }
      const edit = applyEdit(file.text, { body, values: data.values as Record<string, unknown> | undefined, field })
      if ('refused' in edit) throw new BadRequest(edit.refused)

      const by = await author()
      const saved = await checkout(() => core.saveDraftFile(site, draft, { path, blob: file.blob, text: edit.text, message }, by))
      const changed = saved.blob !== file.blob
      if (changed) await draftMoved(site.id, draft, saved.commit)
      return { path, ...saved, changed }
    },

    async arrange() {
      const site = await grantedSite()
      const draft = arg('draft')
      const path = markdownPath('arranging')
      const data = ($.data ?? {}) as { blob?: unknown; act?: unknown; line?: unknown }
      if (typeof data.blob !== 'string' || !data.blob) throw new BadRequest('blob is required — the file as you read it')
      if (typeof data.act !== 'string' || !ACTS.includes(data.act)) throw new BadRequest(`act is one of ${ACTS.join(', ')}`)
      if (data.line !== undefined && !Number.isInteger(data.line)) throw new BadRequest('line is the file line of the list entry')
      const act = data.act as 'earlier' | 'later' | 'copy' | 'remove'
      const by = await author()
      const verb = { earlier: 'Move', later: 'Move', copy: 'Copy', remove: 'Remove' }[act]
      const where = act === 'earlier' ? ' earlier' : act === 'later' ? ' later' : ''

      if (data.line !== undefined) {
        const file = await checkout(() => core.readDraftFile(site, draft, path))
        if (file.blob !== data.blob) throw new Conflict(`${path} changed on this draft since you opened it — open it again`)
        const line = data.line as number
        const entry = formOf(file.text)
          .entries.filter((e: { line: number; end: number }) => e.line <= line && line <= e.end)
          .pop()
        const edit = applyEdit(file.text, { entry: { line, act } })
        if ('refused' in edit) throw new BadRequest(edit.refused)
        const saved = await checkout(() =>
          core.saveDraftFile(
            site,
            draft,
            { path, blob: file.blob, text: edit.text, message: `${verb} '${entry?.label ?? 'an entry'}'${where} in ${path}` },
            by,
          ),
        )
        const changed = saved.blob !== file.blob
        if (changed) await draftMoved(site.id, draft, saved.commit)
        return { path, ...saved, changed }
      }

      const folder = collectionOf(path)
      if (!folder) throw new BadRequest(`${path} is not an item of a collection, so it is arranged by its entries' lines`)
      const files = await checkout(() => core.readDraftFolder(site, draft, folder))
      const mine = files.find((f) => f.path === path)
      if (!mine) throw new BadRequest(`${path} is not on the draft ${draft}`)
      if (mine.blob !== data.blob) throw new Conflict(`${path} changed on this draft since you opened it — open it again`)
      const plan = arrangeCollection(
        files.map((f) => ({ path: f.path, source: f.text })),
        { path, act },
      )
      if ('refused' in plan) throw new BadRequest(plan.refused)
      for (const w of plan.writes) {
        const refused = pathRefusal(w.path)
        if (refused) throw new BadRequest(refused)
      }
      const blobOf = new Map(files.map((f) => [f.path, f.blob]))
      const saved = await checkout(() =>
        core.saveDraftFiles(
          site,
          draft,
          {
            files: plan.writes.map((w: { path: string; text: string | null }) => ({ path: w.path, blob: blobOf.get(w.path) ?? null, text: w.text })),
            message: `${verb} ${path.slice(folder.length + 1)}${where} in ${folder.slice(folder.lastIndexOf('/') + 1)}`,
          },
          by,
        ),
      )
      const changed = plan.writes.length > 0
      if (changed) await draftMoved(site.id, draft, saved.commit)
      return { path: plan.path ?? path, commit: saved.commit, changed, ...(plan.path ? { copy: plan.path } : {}) }
    },

    async photo() {
      const site = await grantedSite()
      const draft = arg('draft')
      const path = markdownPath('a photo swap')
      const key = arg('key')
      const data = ($.data ?? {}) as { blob?: unknown; alt?: unknown; photo?: unknown }
      if (typeof data.blob !== 'string' || !data.blob) throw new BadRequest('blob is required — the file as you read it')
      if (typeof data.alt !== 'string') throw new BadRequest('alt is the words saying what the photo shows')
      if (data.photo !== undefined && !(data.photo instanceof Blob)) throw new BadRequest('photo is the file to upload')

      const file = await checkout(() => core.readDraftFile(site, draft, path))
      if (file.blob !== data.blob) throw new Conflict(`${path} changed on this draft since you opened it — open it again`)
      const was = formOf(file.text).keys.find((k: { key: string }) => k.key === key)?.photo
      if (!was) throw new BadRequest(`${key} is not one of the site's photos that this form writes`)

      const writes: FileChange[] = []
      let src: string | undefined
      if (data.photo) {
        const upload = data.photo as File
        const shot = await photoOf(upload)
        const folder = mediaFolder(shot.ext)
        const taken = new Set(await checkout(() => core.draftFiles(site, draft)))
        const name = photoName(upload.name, shot.ext, (n: string) => taken.has(`${folder}/${n}`))
        const refused = pathRefusal(`${folder}/${name}`)
        if (refused) throw new BadRequest(refused)
        src = `/${folder.slice('content/'.length)}/${name}`
        writes.push({ path: `${folder}/${name}`, blob: null, text: shot.bytes })
      }
      const edit = applyPhoto(file.text, { key, alt: data.alt, src })
      if ('refused' in edit) throw new BadRequest(edit.refused)
      writes.push({ path, blob: file.blob, text: edit.text })

      const by = await author()
      const saved = await checkout(() =>
        core.saveDraftFiles(
          site,
          draft,
          {
            files: writes,
            message: src ? `Photo for ${key} in ${path}` : `Words for the photo ${key} in ${path}`,
          },
          by,
        ),
      )
      const changed = saved.commit !== file.head
      if (changed) await draftMoved(site.id, draft, saved.commit)
      return { path, commit: saved.commit, changed, ...(src ? { photo: writes[0].path } : {}) }
    },

    hooks: {
      before: { all: [signedIn] },
    },
  })
}
