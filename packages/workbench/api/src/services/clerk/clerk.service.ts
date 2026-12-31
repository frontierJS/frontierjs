// src/services/clerk/clerk.service.ts
// Clerk's repo (`domain/clerk/clerk.ts`): a private git repo of markdown at
// CLERK_DIR. Nothing is copied into the database; every read reads the files
// again. The reads write nothing. The proposal methods (`domain/clerk/ingest.ts`)
// are the only writers: `ingest` saves a fetched page under `sources/` and
// starts a Claude run that may edit `journal/`, `wiki/` and `index.md` and never
// commits; `keep` starts the same kind of run over a chat answer, with no
// source; `accept` makes the one commit, `discard` leaves a clean tree. The chat
// (`domain/clerk/chat.ts`) starts runs whose own writes are such a proposal too;
// a command that changes something waits on the owner's answer (`FJS-D2652`).
//
// Gated at ADMINISTRATOR like the scratchpad: it is the owner's own files, and
// a path or a URL comes from the browser.
//
//   GET /clerk  overview   the repo's dir, whether it is there, today, the days that have a journal, the index text
//   GET /clerk  today      today's journal -> { date, path, exists, text }; no file is exists: false
//   GET /clerk  day        { date } one journal day, the same shape
//   GET /clerk  page       { path } one .md file by repo-relative path -> { path, kind, text, body, meta, title }; 400 outside the repo, 404 when absent
//   GET /clerk  search     { query } ripgrep, fixed strings -> { query, hits: [{ path, line, snippet }], truncated }
//   GET /clerk  neighbors  { path } a wiki page's up, down and same, each { name, path, title, type, missing }
//   POST /clerk ingest     { url } fetch the page into sources/ and start the run, answering at once -> { state, source, ... }; 400 for a bad URL, a dirty tree or an ingest already open
//   GET /clerk  ingestStatus  the open proposal, an ingest or a keep -> { state: idle | fetching | running | done | failed, kind: ingest | ask, url, title, source, elapsedMs, error, reply, turn }, `turn` being the chat turn an ask came from
//   GET /clerk  review     the finished proposal's changed files, each { path, status, diff, content, truncated, stray }, beside its reply
//   POST /clerk accept     one commit of the changed paths and the source -> { commit, files }; 400 on a stray path or a refused commit (the hook's output); the subject is `ingest: <title>` or `ask: <question>`
//   POST /clerk discard    restore tracked changes, delete the proposal's new files -> { clean, left }
//   POST /clerk ask        { question, computer, channelExternalId, rootExternalId } ask the repo and the chosen folders, or with computer: true search the whole machine without Basecamp, answering at once; the first question starts the thread and a follow-up resumes it -> the chat; 400 for an empty question or an answer still being written. With a channel (and a thread's root) it was typed to `@clerk` there: the run is told the newest posts, and the thread is that place's own
//   GET /clerk  chat       the open thread -> { running, place, turns: [{ id, question, computer, state: running | done | failed | interrupted, answer, error, steps, elapsedMs }] }; read from logs/clerk-chat.ndjson, so it survives a restart
//   POST /clerk newChat    close the thread (stopping an answer in progress) and start empty -> the chat
//   GET /clerk  chats      every chat, the last used first -> { chats: [{ id, title, questions, at, open }] }
//   POST /clerk openChat   { id } put a past chat back on the screen; the next question continues it -> the chat; 400 while an answer is being written
//   POST /clerk forgetChat { id } delete a chat for good, from the log and from Claude Code's own files -> { chats }; 400 while a kept answer waits for review
//   GET /clerk  folders      the folders the chat may read beside the repo -> { folders: [{ path, missing }] }
//   GET /clerk  browseFolder { path } a folder's subfolders for the picker, the home folder without a path -> { path, parent, dirs: [{ name, path }], refusal }
//   POST /clerk addFolder    { path } let the chat read a folder -> { folders }; 400 for the home folder, a hidden one, or one already covered
//   POST /clerk removeFolder { path } take it back -> { folders }
//   POST /clerk answerAsk  { request, behavior: allow | deny } answer the command waiting in the chat -> the chat; 400 once it is no longer waiting
//   GET /clerk  skills     the Claude Code skills and what the chat may do with each -> { skills: [{ name, description, mode, program, modes }] }
//   POST /clerk setSkill   { name, mode: off | read | ask | free } -> { skills }; 400 for a skill not on disk or a mode it does not take
//   POST /clerk keep       { turn } file that turn's answer: a run resuming its session proposes a journal line and maybe a wiki page -> the open proposal; reviewed and Accepted as an ingest; 400 for a dirty tree or a proposal already open
//   GET /clerk  actions    the open action items, the last check of each source, the running check, and `me`, the caller's name -> { items, checks, status, me }; people's words, drawn as plain text
//   POST /clerk checkActions  { source: messages | basecamp } start a check and answer at once -> { state, source, elapsedMs, ... }; 400 while one runs, 502 is a failure read from `actions.status`
//   POST /clerk settleAction  { id, to: done | dismissed | open } close or undo an item; a to-do of the owner's is dismissed, never done here
//   POST /clerk actionToJournal  { id } one `## Open` line in today's journal as its own commit -> { commit, path }; 400 for a dirty tree, an open proposal or an item already added
//   GET /clerk  actionTodoPlaces  Basecamp's projects -> { projects: [{ id, name }] }
//   GET /clerk  actionTodoLists   { projectId } -> { lists: [{ id, name }] }
//   POST /clerk actionTodo   { id, projectId, listId, title } one Basecamp to-do holding the link; made once per item -> { appUrl }
//   GET /clerk  recap        the newest saved recap and the running write -> { recap, status, me }
//   POST /clerk writeRecap   one tool-less run over the saved items, reminders and recent journal, answering at once -> status; 400 while one runs, a failed run saves nothing and is read from `recap.status`

import { createService, BadRequest, NotFound, $ } from '@frontierjs/junction'
import { LEVELS }                                  from '@frontierjs/litestone'
import { neighbors, overview, readDay, readPage, readToday, search } from '../../domain/clerk/clerk.ts'
import { createChat }                                                   from '../../domain/clerk/chat.ts'
import { readRoom }                                                      from '../../domain/clerk/room.ts'
import { createIngest }                                                from '../../domain/clerk/ingest.ts'
import { createFolders }                                               from '../../domain/clerk/folders.ts'
import { createSkills }                                                from '../../domain/clerk/skills.ts'
import { createActions, personName }                                    from '../../domain/clerk/actions.ts'
import { createRecap }                                                 from '../../domain/clerk/recap.ts'
import { permalinkOf }                                                  from '../../providers/chat/index.ts'

// A GET carries its arguments as data or as reserved query keys, as the git service reads them.
const arg = (key: string) => (($.data ?? {}) as Record<string, unknown>)[key] ?? ($.reserved as Record<string, unknown> | undefined)?.[key]

const answer = <T extends object>(out: T | { refused: string } | { missing: string }): T => {
  if ('refused' in out) throw new BadRequest(out.refused)
  if ('missing' in out) throw new NotFound(out.missing)
  return out
}

/** The Basecamp program's failures say what to run; they reach the page as a refusal, not a crash. */
const viaProgram = <T>(p: Promise<T>): Promise<T> => p.catch((e: any) => { throw new BadRequest(e?.message ?? String(e)) })

const READ  = { read: true, gate: LEVELS.ADMINISTRATOR } as const
const WRITE = { gate: LEVELS.ADMINISTRATOR } as const

const ingest = createIngest()
const folders = createFolders()
const skills = createSkills()
const chat   = createChat({
  skills: () => skills.enabled(),
  folders: () => folders.readable(),
  offer:  path => folders.offer(path),
  grant:  path => folders.add(path),
  draft:  input => ingest.draft(input),
  keep:   input => ingest.keep(input),
  filing: () => { const s = ingest.status(); return s.state !== 'idle' && s.kind === 'ask' },
})
const actions = createActions({ journal: line => ingest.journalLine(line) })

const recap = createRecap()

const db = (): any => $.db

/** The caller's own id on the chat server, or empty when they have not linked it. */
async function myProfile (): Promise<string> {
  const member = await db().asSystem().member.findUnique({ where: { id: Number($.user?.id ?? 0) }, select: { profileExternalId: true } })
  return member?.profileExternalId ?? ''
}

/** The caller's name as the checks show a person, so the page can put their own group first. */
async function me (): Promise<string> {
  const member = await db().asSystem().member.findUnique({ where: { id: Number($.user?.id ?? 0) }, select: { nick: true, profileExternalId: true } }).catch(() => null)
  const profile = member?.profileExternalId ? await db().profile.findFirst({ where: { externalId: member.profileExternalId } }).catch(() => null) : null
  return profile ? personName(profile) : (member?.nick ?? '')
}

/** The mirror's address of a message item: its post id is in its key, its room in its path. */
async function linkOf (row: { key: string, url: string | null }): Promise<string | null> {
  const externalId = row.key.split(':')[1], channelExternalId = row.url?.split('/')[2]
  return externalId && channelExternalId ? permalinkOf($.app, { externalId, channelExternalId }) : null
}

export default createService({
  name: 'clerk',

  methods: [
    { method: 'overview',  ...READ },
    { method: 'today',     ...READ },
    { method: 'day',       ...READ },
    { method: 'page',      ...READ },
    { method: 'search',    ...READ },
    { method: 'neighbors', ...READ },
    { method: 'ingest',       ...WRITE },
    { method: 'ingestStatus', ...READ },
    { method: 'review',       ...READ },
    { method: 'accept',       ...WRITE },
    { method: 'discard',      ...WRITE },
    { method: 'ask',          ...WRITE },
    { method: 'chat',         ...READ },
    { method: 'newChat',      ...WRITE },
    { method: 'chats',        ...READ },
    { method: 'openChat',     ...WRITE },
    { method: 'forgetChat',   ...WRITE },
    { method: 'keep',         ...WRITE },
    { method: 'answerAsk',    ...WRITE },
    { method: 'skills',       ...READ },
    { method: 'setSkill',     ...WRITE },
    { method: 'folders',      ...READ },
    { method: 'browseFolder', ...READ },
    { method: 'addFolder',    ...WRITE },
    { method: 'removeFolder', ...WRITE },
    { method: 'actions',          ...READ },
    { method: 'checkActions',      ...WRITE },
    { method: 'settleAction',      ...WRITE },
    { method: 'actionToJournal',   ...WRITE },
    { method: 'actionTodoPlaces',  ...READ },
    { method: 'actionTodoLists',   ...READ },
    { method: 'actionTodo',        ...WRITE },
    { method: 'recap',             ...READ },
    { method: 'writeRecap',        ...WRITE },
  ],

  async overview ()  { return overview() },
  async today ()     { return readToday() },
  async day ()       { return answer(readDay(arg('date'))) },
  async page ()      { return answer(readPage(arg('path'))) },
  async search ()    { return answer(await search(arg('query'))) },
  async neighbors () { return answer(neighbors(arg('path'))) },

  async ingest ()       { return answer(await ingest.start(arg('url'))) },
  async ingestStatus () { return ingest.status() },
  async review ()       { return answer(await ingest.review()) },
  async accept ()       { return answer(await ingest.accept()) },
  async discard ()      { return answer(await ingest.discard()) },

  async ask () {
    const channel = arg('channelExternalId')
    const room = channel ? answer(await readRoom($.db, channel, arg('rootExternalId'), { me: await myProfile(), linkOf: post => permalinkOf($.app, post) })) : null
    return answer(await chat.ask(arg('question'), arg('computer') === true, room))
  },
  async chat ()    { return chat.status() },
  async newChat () { return chat.reset() },
  async chats ()   { return chat.list() },
  async openChat ()   { return answer(chat.open(arg('id'))) },
  async forgetChat () { return answer(await chat.forget(arg('id'))) },
  async keep ()    { return answer(await chat.keep(arg('turn')) as object) },

  async answerAsk () { return answer(chat.answerAsk(arg('request'), arg('behavior'))) },
  async skills ()    { return skills.list() },
  async setSkill ()  { return answer(skills.set(arg('name'), arg('mode'))) },

  async folders ()      { return folders.list() },
  async browseFolder () { return answer(folders.browse(arg('path'))) },
  async addFolder ()    { return answer(folders.add(arg('path'))) },
  async removeFolder () { return folders.remove(arg('path')) },

  async actions ()         { return { ...(await actions.list(db())), me: await me() } },
  async checkActions ()    { return answer(await actions.check(arg('source'), db())) },
  async settleAction ()    { return answer(await actions.settle(db(), arg('id'), arg('to'))) },
  async actionToJournal () { return answer(await actions.toJournal(db(), arg('id'))) },
  async actionTodoPlaces () { return { projects: await viaProgram(actions.todoPlaces()) } },
  async actionTodoLists ()  { return { lists: await viaProgram(actions.todoLists(arg('projectId'))) } },
  async recap ()      { return { ...(await recap.read(db())), me: await me() } },
  async writeRecap () { return answer(await recap.write(db(), await me())) },
  async actionTodo ()       { return answer(await actions.makeTodo(db(), arg('id'), { projectId: arg('projectId'), listId: arg('listId'), title: arg('title') }, linkOf)) },
})
