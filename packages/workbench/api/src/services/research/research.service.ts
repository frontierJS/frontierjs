// src/services/research/research.service.ts
// The recurring reports' focus, sources and finds (`domain/research/research.ts`).
// No model: the reports skill's own files are the record.
//
// Gated at ADMINISTRATOR like the scratchpad: it writes files on this machine
// and `search` starts `claude`, which spends the owner's quota.
//
//   reports    the reports, with counts of new finds, gaps and failing sources
//   read       { report } one report: focus, guide, watches, finds, coverage, updatedAt
//   saveFocus  { report, topics?, ignore?, watch?, guide?, base } 409 when a file changed since
//   test       { url } what a URL is: feed or page, title, count, or why it cannot be read
//   check      { report, watch? } check one source or all of them now
//   search     { report, topic } start one search; poll `read` until `searching` is ''
//   triage     { report, id | ids, status?, topic? } all of the ids or none
//   mute       { report, phrase } add to ignore and skip the new finds it matches
//   add        { report, title, url?, note?, topic? } a link or note by hand, kept

import { createService, BadRequest, Conflict, $ } from '@frontierjs/junction'
import { LEVELS }                                 from '@frontierjs/litestone'

const gate = LEVELS.ADMINISTRATOR
const input = () => ($.data ?? {}) as Record<string, any>

function answered<T> (out: T): Exclude<T, { refused: string } | { stale: string }> {
  const o = out as { refused?: string, stale?: string }
  if (o?.refused) throw new BadRequest(o.refused)
  if (o?.stale) throw new Conflict(o.stale)
  return out as Exclude<T, { refused: string } | { stale: string }>
}

export default createService({
  name: 'research',

  methods: [
    { method: 'reports', read: true, gate },
    { method: 'read',    read: true, gate },
    { method: 'test',    read: true, gate },
    { method: 'saveFocus', gate },
    { method: 'check',     gate },
    { method: 'search',    gate },
    { method: 'triage',    gate },
    { method: 'mute',      gate },
    { method: 'add',       gate },
  ],

  async reports()   { return $.app.research.reports() },
  async read()      { return answered(await $.app.research.read(input())) },
  async test()      { return answered(await $.app.research.test(input())) },
  async saveFocus() { return answered(await $.app.research.saveFocus(input())) },
  async check()     { return answered(await $.app.research.check(input())) },
  async search()    { return answered(await $.app.research.search(input())) },
  async triage()    { return answered(await $.app.research.triage(input())) },
  async mute()      { return answered(await $.app.research.mute(input())) },
  async add()       { return answered(await $.app.research.add(input())) },
})
