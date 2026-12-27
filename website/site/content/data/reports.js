// site/content/data/reports.js — the research reports, read off website/reports/.
//
// One folder per report: `report.json` says what it is and how it judges, and
// each `YYYY-MM-DD.json` beside it is one edition. The files are written by the
// reports skill's `site.py`, which keeps the private half of a report out.
//
// This repo is public and so is the page, so a field this file does not name
// fails the build. Reading only the known ones would hide the leak: the private
// text would still be committed.

import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { REPORT_ICONS } from './report-icons.js'

const BASE = join(dirname(fileURLToPath(import.meta.url)), '../../../reports')

const LONG = new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' })
const longDate = (iso) => LONG.format(new Date(iso + 'T00:00:00Z'))

const KINDS = {
  trial: 'Randomized trial', study: 'Measured study', vendor: 'Vendor figure',
  official: 'Official source', survey: 'Survey', press: 'Press or blog',
}
const READS = { full: 'read directly', abstract: 'abstract only', excerpt: 'second-hand excerpt' }

const FIELDS = {
  report:  ['title', 'icon', 'about', 'rhythm', 'steps', 'board', 'rule', 'verdicts', 'parts', 'topics'],
  verdict: ['id', 'name', 'rank', 'tone'],
  part:    ['id', 'name', 'nav'],
  name:    ['id', 'part', 'name'],
  edition: ['date', 'window', 'headline', 'summary', 'callouts', 'actions', 'notes', 'topics'],
  action:  ['part', 'do', 'text'],
  topic:   ['verdict', 'point', 'step', 'figure', 'label', 'finding', 'catch', 'why', 'sources'],
  source:  ['title', 'url', 'year', 'kind', 'read', 'says'],
}

function only(shape, value, where) {
  const extra = Object.keys(value).filter((k) => !FIELDS[shape].includes(k))
  if (extra.length) throw new Error(`${where}: ${extra.join(', ')} may not be published. Write the file with the reports skill's site.py`)
}

export function checkReport(conf, where) {
  only('report', conf, where)
  if (!Object.hasOwn(REPORT_ICONS, conf.icon)) throw new Error(`${where}: no icon "${conf.icon}" in data/report-icons.js`)
  conf.verdicts.forEach((v) => only('verdict', v, `${where} verdict ${v.id}`))
  conf.parts.forEach((p) => only('part', p, `${where} part ${p.id}`))
  conf.topics.forEach((t) => only('name', t, `${where} topic ${t.id}`))
}

export function checkEdition(ed, where) {
  only('edition', ed, where)
  ed.actions.forEach((a) => only('action', a, `${where} action`))
  for (const [id, t] of Object.entries(ed.topics)) {
    only('topic', t, `${where} ${id}`)
    for (const s of t.sources) {
      only('source', s, `${where} ${id} source`)
      if (!/^https?:\/\//.test(s.url)) throw new Error(`${where} ${id}: a source link must be http or https`)
    }
  }
}

const json = async (path) => JSON.parse(await readFile(path, 'utf8'))

/** Every report with its editions, newest first. */
export async function loadReports() {
  const dirs = (await readdir(BASE, { withFileTypes: true })).filter((e) => e.isDirectory())
  const reports = await Promise.all(dirs.map(async ({ name }) => {
    const conf = await json(join(BASE, name, 'report.json'))
    checkReport(conf, `reports/${name}/report.json`)
    const files = (await readdir(join(BASE, name))).filter((f) => /^\d{4}-\d\d-\d\d\.json$/.test(f)).sort().reverse()
    const editions = await Promise.all(files.map(async (f) => {
      const ed = await json(join(BASE, name, f))
      checkEdition(ed, `reports/${name}/${f}`)
      return ed
    }))
    return { id: name, conf, editions }
  }))
  return reports.filter((r) => r.editions.length)
    .sort((a, b) => b.editions[0].date.localeCompare(a.editions[0].date) || a.conf.title.localeCompare(b.conf.title))
}

function movement(conf, before, id, topic) {
  if (!before) return ''
  const was = before.topics[id]
  if (!was) return 'New topic'
  if (was.verdict === topic.verdict) return ''
  const of = (v) => conf.verdicts.find((x) => x.id === v)
  const [now, then] = [of(topic.verdict)?.rank, of(was.verdict)?.rank]
  const name = of(was.verdict)?.name ?? was.verdict
  return now == null || then == null ? `Was ${name}` : `${now > then ? 'Up' : 'Down'} from ${name}`
}

/** One edition as a page draws it; no `date` is the newest. */
export async function loadEdition(id, date) {
  const report = (await loadReports()).find((r) => r.id === id)
  if (!report) throw new Error(`no report publishes at /reports/${id}/`)
  const { conf, editions } = report
  const at = date ? editions.findIndex((e) => e.date === date) : 0
  const ed = editions[at]
  if (!ed) throw new Error(`${id} has no edition dated ${date}`)
  const before = editions[at + 1]

  const topics = conf.topics.filter((t) => ed.topics[t.id]).map((t) => {
    const topic = ed.topics[t.id]
    const verdict = conf.verdicts.find((v) => v.id === topic.verdict)
    if (!verdict) throw new Error(`reports/${id}/${ed.date}.json ${t.id}: no verdict "${topic.verdict}"`)
    return {
      ...topic, id: t.id, part: t.part, name: t.name,
      mark: verdict.name, tone: verdict.tone ?? '',
      moved: movement(conf, before, t.id, topic),
      sources: topic.sources.map((s) => ({ ...s, how: `${KINDS[s.kind]}, ${READS[s.read]}` })),
    }
  })
  const ranked = conf.verdicts.flatMap((v) => topics.filter((t) => t.verdict === v.id))
  const sources = topics.flatMap((t) => t.sources)

  return {
    id, title: conf.title, icon: conf.icon, rhythm: conf.rhythm, stepsTitle: conf.steps, boardTitle: conf.board, rule: conf.rule,
    date: ed.date, when: longDate(ed.date), latest: at === 0,
    headline: ed.headline, summary: ed.summary, window: ed.window, notes: ed.notes,
    since: before ? `${topics.filter((t) => t.moved).length} of ${topics.length} verdicts moved or were added since ${longDate(before.date)}.` : '',
    evidence: `${sources.length} citations, ${sources.filter((s) => s.read !== 'excerpt').length} of them opened and read by us.`,
    callouts: ed.callouts.map((c) => {
      const topic = topics.find((t) => t.id === c)
      if (!topic) throw new Error(`reports/${id}/${ed.date}.json callouts: no topic "${c}"`)
      return topic
    }),
    board: conf.verdicts.map((v) => ({ id: v.id, name: v.name, tone: v.tone ?? '', topics: topics.filter((t) => t.verdict === v.id) })),
    parts: conf.parts.map((p) => ({
      ...p,
      actions: ed.actions.filter((a) => a.part === p.id),
      topics: ranked.filter((t) => t.part === p.id),
    })),
    editions: editions.map((e) => ({ date: e.date, when: longDate(e.date), headline: e.headline, current: e.date === ed.date })),
  }
}

/** The list at /reports/. */
export async function listReports() {
  return (await loadReports()).map(({ id, conf, editions }) => {
    const [ed] = editions
    const marks = Object.values(ed.topics).map((t) => t.verdict)
    return {
      id, title: conf.title, icon: conf.icon, about: conf.about, rhythm: conf.rhythm,
      headline: ed.headline, date: ed.date, when: longDate(ed.date),
      counts: conf.verdicts
        .map((v) => ({ name: v.name, tone: v.tone ?? '', n: marks.filter((m) => m === v.id).length }))
        .filter((c) => c.n),
    }
  })
}

export const reportHead = ({ data: d }) => ({
  title: `${d.title}${d.latest ? '' : `, ${d.when}`} — FrontierJS`,
  description: `${d.headline}. ${d.summary}`,
})
