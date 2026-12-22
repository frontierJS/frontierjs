// ─── decide.js — answering a question the registers hold ─────────────────────
//
// The one writer behind `fli register:decide` and `fli gui`'s decisions panel.
// A pick does three things and they are one act: a ruling is prepended to its
// `DECISIONS.md` section under the next free `<PREFIX>-D` id, the question is struck
// in its paper with that id beside it, and `register:check` grades the result.
// A write that makes the registers disagree with themselves is put back and
// refused, so neither file is ever left half answered.
//
// `settle` is the same act for a question an existing ruling already answers:
// the strike alone, citing that ruling, and no new id — a pick would mint a
// second ruling saying what the first one says.
//
// A bullet whose lead names an open row in `ISSUES.md` § Needs a decision is
// that row's question, argued where it has room for options (`fli file --sev
// decision`). Answering it closes the row in the same act, and a pick takes the
// row's id rather than the next one: the row reserved it. Every `blocked by`
// naming the row is dropped in the same write, since a ruled question blocks
// nothing and `register:check` warns on the marker (`FJS-D2180`).
//
// `file` names the one file a question is argued in, for a plan outside
// `IDEAS/` — an app's `PLAN.md` is no register source, so `readDecisions` never
// sees its `Q` bullets. The file is read through `paperQuestions`, the parse
// `parsePlan` uses, so the id a plan shows is the id answered here.
//
// ── What it refuses ─────────────────────────────────────────────────────────
//
// A question with no options (there is nothing to pick), one already ruled, an
// option letter the question does not carry, a section `DECISIONS.md` does not
// have, and a pick AGAINST the recommendation with no reason given. The last is
// the only judgement here: following the paper's recommendation is an argument
// already written down, and overruling it without saying why leaves a ruling
// whose reason nobody can recover.
//
// Both acts hold `withRegisterGuard`, as `file`/`close`/`amend` do: a pick reads
// `DECISIONS.md`, mints the next id and writes it back, so two at once keep one
// ruling and issue its id twice. The guard is not reentrant — a caller must not
// take it around these.
//
// Zero dependencies, plain ESM, node or bun — same rule as its neighbors.

import { existsSync, readFileSync, readdirSync }                from 'node:fs'
import { basename, join, relative, resolve, sep }              from 'node:path'

import { paperQuestions, readDecisions, rulingSections, QUESTION_ID } from './decisions.js'
import { extractFrontmatter }        from './compiler.js'
import { moveToClosed }                from './close.js'
import { blockedBy }                   from './next.js'
import { checkedEdit, isoDate }    from './register-edit.js'
import { readRegisters, registerLayout, withRegisterGuard, requirePrefix } from './registers.js'

const WHY_MAX = 2000

// A lead naming its row (`FJS-D470 — Does it?`) says the id once; the heading already does.
const LEAD_ID = /^`?[A-Z][A-Z0-9]*-D\d+`?\s*[—–:-]\s*/

/**
 * Rule on one question.
 *
 * Answers `{ ok: true, ruling, files }` or `{ ok: false, reason }` — a refusal
 * is an answer rather than a throw, because both callers show it to a person.
 */
export function decide(opts) {
  return withRegisterGuard(opts.root, () => decideUnguarded(opts))
}

function decideUnguarded({ root, id, pick, why = '', section, file, dry = false, today = new Date() }) {
  const q = findQuestion(root, id, file)
  if (q?.reason)              return q
  if (!q)                     return refuse(`no question has the id ${id}${file ? ` in ${file}` : ''}`)
  if (q.state === 'ruled')    return refuse(`${id} is already ruled`)
  if (q.state !== 'decidable') return refuse(`${id} has no options to pick from — write them into ${q.file} first`)

  const letter = String(pick ?? '').trim().toUpperCase()
  const option = q.options.find(o => o.letter === letter)
  if (!option) return refuse(`${id} offers ${q.options.map(o => o.letter).join(', ')}, not ${letter || 'nothing'}`)

  if (!rulingSections(root).includes(section)) {
    return refuse(`DECISIONS.md has no section named ${JSON.stringify(section ?? '')}`)
  }

  // A qualified recommendation (`A's first half now`) rules part of its option,
  // and which part is prose only a person can restate. Taken as written, the
  // pick recorded all of A — the half held back included (`FJS-2792`).
  const reason    = oneParagraph(why)
  const qualified = q.recommend?.letter === letter ? q.recommend.qualifier : null
  const followed  = q.recommend?.letter === letter && !qualified
  if (!reason && qualified) {
    return refuse(`the recommendation is "${qualified}", not ${letter} whole, so --why has to say what of ${letter} is ruled`)
  }
  if (!reason && !followed) {
    return refuse(q.recommend
      ? `${letter} is not the recommendation (${q.recommend.qualifier ?? q.recommend.letter}), so the ruling has to say why`
      : `${id} carries no recommendation, so the ruling has to say why`)
  }
  if (reason.length > WHY_MAX) return refuse(`the reason is ${reason.length} characters; ${WHY_MAX} is the limit`)

  const noPrefix = requirePrefix(root, 'there is no id to issue')
  if (noPrefix) return refuse(noPrefix)
  const { dir, prefix } = registerLayout(root)

  const date     = isoDate(today)
  const row      = heldRow(root, q)
  const ruling   = row?.id ?? `${prefix}-D${nextDecisionNumber(root)}`
  const decPath  = join(dir, 'DECISIONS.md')
  const paperAbs = join(root, q.file)
  const before   = { dec: readFileSync(decPath, 'utf8'), paper: readFileSync(paperAbs, 'utf8') }

  const answer = qualified ? trimStop(qualified) : `${option.letter} — ${trimStop(option.text)}`
  const struck = strikeQuestion(before.paper, q, { date, ruling, answer })
  if (!struck) return refuse(`${q.file}:${q.line} no longer starts with the question's bold lead — reread it`)

  // The link is written INTO `DECISIONS.md`, so it is relative to that file.
  const link  = relative(dir, paperAbs)
  const entry = rulingEntry({ q, link, option, qualified, ruling, date, reason: reason || q.recommend.why, written: !reason })
  const dec   = insertRuling(before.dec, section, entry)
  const close = row && closeRow(root, row, `Ruled [\`${ruling}\`](DECISIONS.md#${ruling.toLowerCase()}): **${letter}** — ${trimStop(option.text)}.`, today)
  if (close?.reason) return refuse(close.reason)

  const files = ['DECISIONS.md', ...new Set([q.file, ...(close?.files ?? [])])]
  if (dry) return { ok: true, dry: true, ruling, date, question: q.question, pick: letter, closed: row?.id ?? null, files }

  const done = checkedEdit(root, 'ruling', write => {
    write(decPath, dec)
    write(paperAbs, struck)
    for (const [abs, text] of close?.writes ?? []) write(abs, text)
  })
  if (!done.ok) return done
  if (done.snapshot) files.push(relative(root, done.snapshot))

  return { ok: true, ruling, date, question: q.question, pick: letter, closed: row?.id ?? null, files }
}

/**
 * Strike a question an existing ruling already answers — `decide --by`.
 *
 * Only the paper is written: the ruling is already in `DECISIONS.md`, and a
 * second one saying the same thing would be a second origin for it. Options are
 * not required, since a question that was settled before anybody framed it is
 * the common case. The reason rule is `decide`'s: a recommendation that names
 * the ruling is an argument already written down, and anything else says why.
 *
 * Answers `{ ok: true, ruling, question, files }` or `{ ok: false, reason }`.
 */
export function settle(opts) {
  return withRegisterGuard(opts.root, () => settleUnguarded(opts))
}

function settleUnguarded({ root, id, by, why = '', file, dry = false, today = new Date() }) {
  const q = findQuestion(root, id, file)
  if (q?.reason)           return q
  if (!q)                  return refuse(`no question has the id ${id}${file ? ` in ${file}` : ''}`)
  if (q.state === 'ruled') return refuse(`${id} is already ruled`)

  const ruling = String(by ?? '').trim().toUpperCase()
  const found  = readRegisters(root).decisions.find(d => d.id.toUpperCase() === ruling)
  if (!found) return refuse(`DECISIONS.md has no ruling ${ruling || '(none named)'}`)
  if (found.status === 'withdrawn') return refuse(`${found.id} is withdrawn, so it settles nothing`)
  if (found.status === 'superseded-by') {
    return refuse(`${found.id} is superseded${found.supersededBy ? ` by ${found.supersededBy} — settle by that one` : ''}`)
  }

  const reason = oneParagraph(why)
  const cited  = q.recommend?.why && new RegExp(`\\b${found.id}\\b`, 'i').test(q.recommend.why)
  if (!reason && !cited) {
    return refuse(`${id}'s recommendation does not name ${found.id}, so --why has to say how it answers the question`)
  }
  if (reason.length > WHY_MAX) return refuse(`the reason is ${reason.length} characters; ${WHY_MAX} is the limit`)

  const paperAbs = join(root, q.file)
  const before   = readFileSync(paperAbs, 'utf8')
  const struck   = strikeQuestion(before, q, { date: isoDate(today), ruling: found.id, answer: trimStop(reason || q.recommend.why) })
  if (!struck) return refuse(`${q.file}:${q.line} no longer starts with the question's bold lead — reread it`)

  const row   = heldRow(root, q)
  const close = row && closeRow(root, row, `Answered by [\`${found.id}\`](DECISIONS.md#${found.id.toLowerCase()}), an existing ruling.`, today)
  if (close?.reason) return refuse(close.reason)

  const files = [...new Set([q.file, ...(close?.files ?? [])])]
  if (dry) return { ok: true, dry: true, ruling: found.id, question: q.question, closed: row?.id ?? null, files }

  const done = checkedEdit(root, 'strike', write => {
    write(paperAbs, struck)
    for (const [abs, text] of close?.writes ?? []) write(abs, text)
  })
  if (!done.ok) return done

  return { ok: true, ruling: found.id, question: q.question, closed: row?.id ?? null, files }
}

// ─── the question ─────────────────────────────────────────────────────────────

// Every register source, or the one file named — refused when that file is not
// a markdown file inside the root, since the strike writes it.
function findQuestion(root, id, file) {
  if (file == null || file === '') return named(readDecisions(root), id)
  const rel = String(file).trim()
  const abs = resolve(root, rel)
  if (!abs.startsWith(resolve(root) + sep) || !rel.endsWith('.md')) return refuse(`${rel} is not a markdown file inside ${root}`)
  if (!existsSync(abs)) return refuse(`there is no ${rel}`)
  const text  = readFileSync(abs, 'utf8')
  const at    = relative(root, abs)
  const meta  = extractFrontmatter(text, abs)
  const paper = { id: meta.id || basename(abs).replace(/\.md$/, ''), status: meta.status || '', file: at }
  return named(paperQuestions(text, { paper, rel: at }), id)
}

// A paper question's id is a slug, but `fli decisions` prints the FJS-D a lead
// names as its heading, so that name finds it too. The slug wins; of several
// leads naming one id, a question still open is the one meant.
function named(questions, id) {
  const exact = questions.find(q => q.id === id)
  if (exact) return exact
  const want = String(id ?? '').trim().toUpperCase()
  if (!want) return null
  const leads = questions.filter(q => q.source === 'idea' && q.question.match(/^`?([A-Z][A-Z0-9]*-D\d+)`?\s*[—–:-]/)?.[1] === want)
  return leads.find(q => q.state !== 'ruled') ?? leads[0] ?? null
}

// ─── the row a question answers ────────────────────────────────────────────────

// The open § Needs a decision row the question's lead names, if any.
function heldRow(root, q) {
  const named = new Set((q.question.match(QUESTION_ID) ?? []).map(id => id.toUpperCase()))
  if (!named.size) return null
  return readRegisters(root).issues.find(r => !r.closed && r.severity === 'decision' && named.has(r.id.toUpperCase())) ?? null
}

// The row's move to § Closed, with the `blocked by` marker naming it dropped
// from every row it held (`FJS-D2180`): left, each is a `blocked-by-closed`
// warning owed a hand edit. Computed now and written by the caller alongside
// its other files, so one register:check grades them together.
function closeRow(root, row, how, today) {
  const texts = new Map()
  const read  = abs => texts.get(abs) ?? readFileSync(abs, 'utf8')
  const id    = row.id.toUpperCase()

  // Before the move, so each held row's line number is still its own.
  for (const held of readRegisters(root).issues) {
    if (held.closed || !blockedBy(held).includes(id)) continue
    const abs   = join(root, held.file)
    const lines = read(abs).split('\n')
    const at    = held.line - 1
    if (!lines[at]?.includes(held.id)) return { reason: `${held.file}:${held.line} no longer reads as ${held.id}'s row — reread it` }
    lines[at] = lines[at].replace(new RegExp(`\\s*·?\\s*\\bblocked by\\s+\`?${id}\`?(?!\\d)`, 'gi'), '')
    texts.set(abs, lines.join('\n'))
  }

  const abs   = join(root, row.file)
  const moved = moveToClosed(read(abs), row, how, today)
  if (moved.reason) return { reason: moved.reason }
  texts.set(abs, moved.text)
  return { writes: [...texts], files: [...texts.keys()].map(f => relative(root, f)) }
}

// ─── the two edits ────────────────────────────────────────────────────────────

// The paper's own convention for an answered question: the bold lead struck and
// the answer, with its id, beside it. The argument under it stays, because it is
// why the question was hard. A bullet in plainer prose has no bold lead, and the
// reader queues it by its first sentence, so that sentence is what gets struck —
// emboldened, or the reader would not see it as ruled.
function strikeQuestion(src, q, { date, ruling, answer }) {
  const lines = src.split('\n')
  const i     = q.line - 1
  const n     = q.lines ?? 1
  if (i < 0 || i >= lines.length) return null
  // A wrapped lead is one sentence over several lines; the match crosses the breaks.
  const block = lines.slice(i, i + n).join('\n')
  const flex  = s => s.split(/\s+/).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+')
  const bold  = `**${q.question}**`
  const match = block.match(new RegExp(flex(bold))) ?? block.match(new RegExp(flex(q.question)))
  if (!match) return null
  const struck = block.slice(0, match.index) +
    `~~${bold}~~ **Answered ${date} (\`${ruling}\`): ${answer}.**` +
    block.slice(match.index + match[0].length)
  lines.splice(i, n, ...struck.split('\n'))
  return lines.join('\n')
}

// The reason's opening words say whether the pick was the recommendation, and
// they are the calibration record: with no recommended letter on a ruling that
// went against it, nothing can count how often the recommendations lose.
// `DECISIONS.md`'s header states the same three for a ruling written by hand.
function rulingEntry({ q, link, option, qualified, ruling, date, reason, written }) {
  const others = q.options.filter(o => o !== option)
    .map(o => `**${o.letter}** (${trimStop(o.text)})`).join(', ')
  const picked = qualified ? `**${option.letter}** was picked as the recommendation qualifies it (*${trimStop(qualified)}*)` : `**${option.letter}** was picked`
  const lead   = !q.recommend || qualified    ? ''
    : q.recommend.letter !== option.letter    ? `Against the recommendation (**${q.recommend.letter}**): `
    : written                                 ? `The paper's recommendation, taken as written: `
    :                                           'As recommended: '
  return [
    `### <a id="${ruling.toLowerCase()}"></a>${date} · \`${ruling}\` — ${trimStop(q.question.replace(LEAD_ID, ''))} — ${capitalize(trimStop(qualified ?? option.text))}.`,
    '',
    `Asked in [\`${q.file}\`](${link}) § Open questions. ${picked} over ${others || 'no other option'}.`,
    '',
    `${lead}${trimStop(reason)}.`,
    '',
  ]
}

// Newest first: a ruling goes directly under its section's heading.
function insertRuling(src, section, entry) {
  const lines = src.split('\n')
  const at    = lines.findIndex(l => l.trim() === `## ${section}`)
  let   i     = at + 1
  while (i < lines.length && lines[i].trim() === '') i++
  lines.splice(i, 0, ...entry)
  return lines.join('\n')
}

// ─── the id ───────────────────────────────────────────────────────────────────
//
// An id is issued once, anywhere a register can hold one — a ruling, an issue
// row, the archive, or a paper that reserved one before it was ruled. So the
// next is one past the highest seen in any of them.

export function nextDecisionNumber(root) {
  const { dir, prefix } = registerLayout(root)
  const files = ['DECISIONS.md', 'ISSUES.md', 'ISSUES_ARCHIVE.md'].map(f => join(dir, f))
  const ideas = join(dir, 'IDEAS')
  const id    = new RegExp(`${prefix}-D(\\d+)`, 'g')
  for (const d of [ideas, join(ideas, 'shipped')]) if (existsSync(d)) for (const n of readdirSync(d)) if (n.endsWith('.md')) files.push(join(d, n))

  let max = 0
  for (const f of files) {
    if (!existsSync(f)) continue
    for (const m of readFileSync(f, 'utf8').matchAll(id)) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

// ─── helpers ──────────────────────────────────────────────────────────────────

function refuse(reason) { return { ok: false, reason } }

// A reason is one paragraph of a ruling. A newline in it would let a caller
// start a heading, and a ruling's body is never structured by the person typing.
function oneParagraph(text) { return String(text ?? '').replace(/\s+/g, ' ').trim() }

function trimStop(text) { return String(text).trim().replace(/[.?!;:,]+$/, '') }

function capitalize(text) { return text.charAt(0).toUpperCase() + text.slice(1) }
