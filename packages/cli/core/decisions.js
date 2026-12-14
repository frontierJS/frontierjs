// ─── decisions.js — what is waiting on the owner ─────────────────────────────
//
// An undecided question lives in one of two places. `ISSUES.md` § Needs a
// decision holds the ones with an id; an IDEAS paper's `## Open questions`
// holds the ones argued inside a proposal, which is where nearly all of them
// are. This reads both and says, per question, whether it is RULED, DECIDABLE
// or OPEN. Nothing is copied into a third list: a question stays in its paper,
// and answering it strikes it there.
//
// ── Decidable is a shape, not a judgement ───────────────────────────────────
//
// A question is decidable when its bullet carries lettered options and a
// recommendation:
//
//     - **Omit `@encrypted` columns from a scoped view, or expose them?** prose
//       - **A** — omit them, and report the omission
//       - **B** — expose the ciphertext
//       - **Recommend A** — a view that leaks nothing is the default a caller expects
//
// Without options it is OPEN: somebody has to do the work of finding the
// choices before the owner can make one, and that is a different queue from
// *pick one*. Ruled is the paper's existing convention, a struck bold lead
// followed by `**Answered …**`.
//
// ── Where the id comes from ─────────────────────────────────────────────────
//
// An issue row has one. A paper's bullet does not, so its id is the paper's id
// and a slug of the question — stable while the question's wording is, which
// is the same promise a heading anchor makes.
//
// Plain ESM, node or bun, and no dependency but `@frontierjs/toolbelt` — the
// frontmatter kit, through `compiler.js` — same rule as its neighbors.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join, relative }              from 'node:path'

import { readRegisters, registerLayout } from './registers.js'
import { extractFrontmatter }             from './compiler.js'

// A paper arguing its own questions under a numbered or qualified heading is
// still arguing them — `## 9. Open questions`, `## The open question worth
// settling early`.
export const QUESTIONS_HEADING = /^##\s+(?:\d+\.\s+)?(?:the\s+)?open questions?\b/i

// A paper whose argument was replaced or declined has no live questions.
const MOOT_STATUS = new Set(['superseded-by', 'withdrawn'])

const TOP_BULLET  = /^(?:[-*]|\d+\.)\s+(.*)$/
const WRAPPED     = /^\s+(?![-*]\s)\S/
const OPTION      =/^\s+[-*]\s+\*\*([A-Z])\*\*\s*[—–:-]\s*(.+)$/
// A recommendation's bold says more than its letter as often as not — `A's
// first half now`, `C, then A`, `C1`. Read narrower, the line failed this and
// was folded into the option above it as a wrapped line, so the question showed
// no recommendation and a pick of `A` ruled all of A (`FJS-2792`). The letter is
// what a pick is compared against; the qualifier is what the ruling must keep.
const RECOMMEND   = /^\s+[-*]\s+\*\*Recommend(?:ed)?\b:?\s*(.*?)\*\*\s*(?:[—–:-]\s*)?(.*)$/
const REC_LETTER  = /^([A-Z])(?![A-Za-z])/
// `A (confidence 2)` and `A, low confidence` grade the advice, not the pick;
// kept in the bold, a pick of A ruled as `A (confidence 2).` with A's words lost (`FJS-4808`).
const CONFIDENCE  = /(?:\s*\(\s*(?:(?:low|medium|high)\s+)?confidence\b[^)]*\)|,\s*(?:(?:low|medium|high)\s+)?confidence(?:\s+\d+)?)$/i
export const QUESTION_ID = /\b[A-Z][A-Z0-9]*-D\d+\b/g
// A paper that rules by hand writes `Ruled \`FJS-D…\`` right after the lead,
// struck or not; read later in the prose it is a citation, not a ruling.
const RULED_LEAD  = /^[\s.—–:-]*Ruled\s+`?[A-Z][A-Z0-9]*-D\d+/

// ─── the read ─────────────────────────────────────────────────────────────────

/**
 * Every question the registers hold, ruled ones included, in file order.
 *
 * Each is `{ id, source, file, line, question, body, state, options,
 * recommend, paper }` where `body` is the bullet's prose after the question,
 * `state` is `ruled` · `decidable` · `open`, `options` is `[{ letter, text }]`
 * and `recommend` is `{ letter, qualifier, why }` or null — `qualifier` is the
 * whole bold when it says more than the letter (`A's first half now`), null
 * when it does not. `unread` lists the `**Recommend` lines naming no letter,
 * which `register:check` fails.
 */
export function readDecisions(root) {
  const ideas  = ideaQuestions(root)
  const argued = new Set(ideas.filter(q => q.state !== 'ruled').flatMap(q => q.question.match(QUESTION_ID) ?? []))
  return [...ideas, ...issueQuestions(root).filter(q => !argued.has(q.id))]
}

/**
 * The ones a person can answer now, and the ones waiting on work first.
 *
 * `settled` is the third kind: an open question whose recommendation names a
 * live ruling as already answering it — `fli decide <id> --by <ruling>` takes
 * it with no new id. Each is `{ ...question, by }`, and it is not in `open`.
 */
export function openDecisions(root) {
  const all  = readDecisions(root)
  const live = liveRulings(root)
  const by   = new Map(all.filter(q => q.state === 'open').map(q => [q.id, settledBy(q, live)]).filter(([, r]) => r))
  return {
    decidable: all.filter(q => q.state === 'decidable'),
    settled:   all.filter(q => by.has(q.id)).map(q => ({ ...q, by: by.get(q.id) })),
    open:      all.filter(q => q.state === 'open' && !by.has(q.id)),
    ruled:     all.filter(q => q.state === 'ruled').length,
  }
}

/** Ruling ids a question may still be settled by — neither withdrawn nor superseded. */
export function liveRulings(root) {
  return new Set(readRegisters(root).decisions.filter(d => !d.status || d.status === 'amended-by').map(d => d.id))
}

/**
 * The live ruling an OPEN question's recommendation names, or null. A
 * decidable question is not settled whatever its recommendation cites: it has
 * options somebody wrote to be picked between.
 */
export function settledBy(q, live) {
  if (q.state !== 'open' || !q.recommend?.why) return null
  return (q.recommend.why.match(QUESTION_ID) ?? []).find(id => live.has(id)) ?? null
}

/**
 * The `##` sections of `DECISIONS.md` a ruling may be filed under — every one
 * but the section that points back at the queue.
 */
export function rulingSections(root) {
  const file = join(registerLayout(root).dir, 'DECISIONS.md')
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n')
    .map(l => l.match(/^##\s+(.+?)\s*$/)?.[1])
    .filter(s => s && !/^Open\b/i.test(s))
}

// ─── IDEAS ────────────────────────────────────────────────────────────────────

/** Every question the IDEAS papers argue, ruled ones included — `readDecisions` without the issue rows. */
export function ideaQuestions(root) {
  const ideas = join(registerLayout(root).dir, 'IDEAS')

  // A paper that shipped can still hold a question nobody ruled, and moving the
  // file must not drop it from the queue.
  const papers = [ideas, join(ideas, 'shipped')]
    .filter(d => existsSync(d))
    .flatMap(d => readdirSync(d).filter(n => n.endsWith('.md')).sort().map(n => join(d, n)))

  const out = []
  for (const path of papers) {
    const rel  = relative(root, path)
    const text = readFileSync(path, 'utf8')
    const meta = extractFrontmatter(text, path)
    if (MOOT_STATUS.has(meta.status)) continue
    const paper = { id: meta.id || basename(path).replace(/\.md$/, ''), status: meta.status || '', file: rel }
    out.push(...paperQuestions(text, { paper, rel }))
  }
  return out
}

/**
 * The questions one paper's `## Open questions` holds, in order — the per-file
 * half of `ideaQuestions`, exported so a plan (`plan.js`) reads its `Q` bullets
 * through the same parse rather than a second one. `paper` is
 * `{ id, status, file }`; `rel` is the path the questions are reported at.
 */
export function paperQuestions(text, { paper, rel = paper.file } = {}) {
  const lines = text.split('\n')
  const out   = []
  const seen  = new Map()
  let inside  = false
  let fence   = false
  let current = null

  const close = () => {
    if (!current) return
    out.push(finish(current))
    current = null
  }

  let joinedTo = -1

  lines.forEach((line, i) => {
    if (i <= joinedTo) return
    if (/^\s*```/.test(line)) { fence = !fence; return }
    if (fence) return

    if (/^##\s/.test(line)) { close(); inside = QUESTIONS_HEADING.test(line); return }
    if (!inside) return

    const top = line.match(TOP_BULLET)
    if (top && !/^\s/.test(line)) {
      close()
      // A lead that wraps is read off the whole sentence, never its first line.
      let text = top[1]
      let wrap = i + 1
      while (wrap < lines.length && WRAPPED.test(lines[wrap]) && !OPTION.test(lines[wrap]) && !RECOMMEND.test(lines[wrap])) {
        text += ' ' + lines[wrap].trim()
        wrap++
      }
      joinedTo = wrap - 1
      const lead = questionLead(text)
      const base = `${paper.id}:${slug(lead.question)}`
      const n    = (seen.get(base) ?? 0) + 1
      seen.set(base, n)
      current = {
        id:        n === 1 ? base : `${base}-${n}`,
        source:    'idea',
        file:      rel,
        line:      i + 1,
        lines:     wrap - i,
        question:  lead.question,
        struck:    lead.struck,
        text:      [lead.rest],
        options:   [],
        recommend: null,
        unread:    [],
        paper,
      }
      return
    }
    if (!current) return

    const rec = line.match(RECOMMEND)
    if (rec) {
      const bold   = rec[1].trim().replace(/[.,;:]+$/, '').replace(CONFIDENCE, '').replace(/[.,;:]+$/, '')
      const letter = bold.match(REC_LETTER)?.[1]
      // Its wrapped lines go nowhere: on the option above, they are that option's words.
      if (!letter) { current.unread.push({ line: i + 1, text: line.trim() }); current.last = { why: '' }; return }
      current.recommend = { letter, qualifier: bold === letter ? null : bold, why: rec[2].trim() }
      current.last = current.recommend
      return
    }

    const opt = line.match(OPTION)
    if (opt) { const o = { letter: opt[1], text: opt[2].trim() }; current.options.push(o); current.last = o; return }

    // A wrapped line belongs to whatever it is indented under: the last option
    // or recommendation when there is one, the question's own prose otherwise.
    if (/^\s+\S/.test(line)) {
      if (current.last?.text !== undefined)     current.last.text += ' ' + line.trim()
      else if (current.last?.why !== undefined) current.last.why  += ' ' + line.trim()
      else current.text.push(line.trim())
    }
  })
  close()
  return out
}

function finish(q) {
  const body  = q.text.join(' ').trim()
  const ruled = q.struck || /\*\*Answered\b/.test(body) || RULED_LEAD.test(body)
  const state = ruled ? 'ruled' : q.options.length >= 2 ? 'decidable' : 'open'
  const { text, last, struck, ...rest } = q
  return { ...rest, body, state }
}

// `**Question?** prose` → the bold lead, and the prose after it. A bullet with
// no bold lead is still a question; its first sentence stands in, so a paper
// written in plainer prose is queued rather than dropped.
function questionLead(text) {
  const struck = text.match(/^~~\*\*(.+?)\*\*~~/) ?? text.match(/^~~(.+?)~~/)
  if (struck) return { question: struck[1].trim(), struck: true, rest: text.slice(struck[0].length) }
  const bold = text.match(/^\*\*(.+?)\*\*/)
  if (bold) return { question: bold[1].trim(), struck: false, rest: text.slice(bold[0].length) }
  const first = text.split(/(?<=[.?])\s/)[0]
  return { question: first.trim(), struck: false, rest: text.slice(first.length) }
}

// ─── ISSUES ───────────────────────────────────────────────────────────────────
//
// A row's question cell is a paragraph and has nowhere to hold options, so a
// row is always OPEN here. Its options belong in the paper its Detail links,
// where they become a bullet this reader can offer — and once a live bullet's
// lead names the row's id, the row is that bullet and is not queued again
// (`readDecisions`). Queued twice, it read as *no options yet* beside the
// bullet that had them. A ruled bullet does not hide its row, so a row the
// ruling never closed stays in sight.

function issueQuestions(root) {
  return readRegisters(root).issues
    .filter(r => !r.closed && r.severity === 'decision')
    .map(r => ({
      id:        r.id,
      source:    'issue',
      file:      r.file,
      line:      r.line,
      question:  firstSentence(r.title ?? ''),
      body:      '',
      state:     'open',
      options:   [],
      recommend: null,
      unread:    [],
      paper:     null,
    }))
}

// ─── helpers ──────────────────────────────────────────────────────────────────

export function slug(text) {
  return text.toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '')
}

function firstSentence(text) {
  const s = String(text).replace(/\s+/g, ' ').trim()
  const m = s.match(/^(.{20,240}?[.?])(\s|$)/)
  return m ? m[1] : s.slice(0, 240)
}
