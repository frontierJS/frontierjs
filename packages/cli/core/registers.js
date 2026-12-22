// ─── registers.js — the three registers, read as one document ────────────────
//
// `ISSUES.md` is what is wrong, `DECISIONS.md` is what is settled, `IDEAS/` is
// what is not started. Three files in three shapes, and until now each reader
// re-derived its own: `repo-map.js` carried a regex per register, and a row it
// failed to match rendered a SMALLER register rather than an error.
//
// This is the one owner of "what does a register record look like". Everything
// that wants the registers — the map, the atlas, `register:check`, an editor —
// asks here and gets the same JSON.
//
// ── Source form ──────────────────────────────────────────────────────────────
//
// Three shapes on purpose: `IDEAS/` is a markdown file per record with
// frontmatter for what must be typed, `ISSUES.md` stays one table (`FJS-D743`),
// and `DECISIONS.md` a run of dated paragraphs. Each record carries `form` —
// `frontmatter`, `table`, `heading` or `prose` — so a reader that needs a typed
// field knows which parser produced it rather than guessing from the id.
//
// ── What is derived and what is declared ─────────────────────────────────────
//
// Declared: id, status, dates, severity, package. Those cannot be read out of
// prose without guessing, which is what frontmatter is for.
//
// Derived: `refs` (every `<PREFIX>-###` and `[[id]]` the body cites) and `files`
// (every repo-relative markdown link). A record does not restate them, because
// a declared list and the prose that already names them drift, and the prose is
// the half somebody reads.
//
// ── Where they are, and whose ids they hold ──────────────────────────────────
//
// `package.json` at the project root declares both:
//
//     "registers": { "prefix": "FJS" }                    // files at the root
//     "registers": { "prefix": "ELA", "dir": ".project" }
//
// Not `.fli.json`, which is also `findProjectRoot`'s marker: one at a
// monorepo's root would claim every nested app beneath it. An undeclared
// prefix reads every issue row and ruling as unparsed, which `register:check`
// refuses by name, rather than guessing one.

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { stateDir } from './paths.js'
import { basename, dirname, join, relative, resolve }      from 'node:path'
import { fileURLToPath } from 'node:url'

import { splitFrontmatter } from './compiler.js'
import { withGuard } from './guard.js'

export const REGISTERS_VERSION = 1

// ─── vocabularies ─────────────────────────────────────────────────────────────
//
// A register field is only worth typing if a value outside the set is an error
// rather than a shrug. These are the sets; `register:check` is what enforces
// them. Anything unrecognized is kept verbatim and reported, never coerced —
// silently mapping an unknown status onto a known one is how a register starts
// lying.

// `ruled` and `needs a ruling` are the two a decision-shaped row carries; the
// register writes neither of them down, they are read off whether the claim has
// been struck through.
export const ISSUE_STATUS = ['open', 'stale?', 'contested', 'ruled', 'needs a ruling', 'closed']
export const SEVERITY     = ['S1', 'S2', 'S3', 'S4']

// What a RULING may say about itself, and it is a short list because being in
// `DECISIONS.md` is already the statement that it was decided. Stamping 180 of
// 182 headings `accepted` would restate the file's own name once per ruling and
// leave the exception — the ruling that has since stopped being true — reading
// exactly like the rule (`FJS-D196`).
//
// `superseded-by` a later ruling replaced it wholesale · `amended-by` a later
// ruling changed part of it and the rest still governs · `withdrawn` it was
// taken back and nothing replaced it. **Absence means in force**, which is the
// state of nearly every row and is why it is the one that costs nothing to
// write. `proposed` is not here: an undecided question lives in `ISSUES.md`
// § Needs a decision or a paper's `## Open questions` (`core/decisions.js`),
// so it has no referent in this file.
export const RULING_STATUS = ['superseded-by', 'amended-by', 'withdrawn']

// The lifecycle a proposal is on, plus the two shapes that are on no lifecycle.
// `PHILOSOPHY.md` §VII is the rule and this is what enforces it.
//
// `proposed` decided or merely argued, nothing built · `partial` some of it
// ships and the rest is still the design · `shipped` built, kept for the
// argument · `superseded-by` a later paper or ruling replaced it ·
// `withdrawn` argued and declined. Then `reading`, a reading of the tree
// rather than a proposal, which carries a date and is cited as behavior by
// nobody, and `index`, derived from the others and authoritative over none.
//
// `idea`, `proposal` and `argued` were the earlier spellings of the first and
// last of these, and each let a settled question read as open.
export const IDEA_STATUS = [
  'proposed',
  'partial',
  'shipped',
  'superseded-by',
  'withdrawn',
  'reading',
  'index'
]

// ─── layout ───────────────────────────────────────────────────────────────────

const PREFIX_SHAPE = /^[A-Z][A-Z0-9]*$/

/**
 * Where `root`'s registers live and the id prefix they are written under.
 * `dir` is absolute; `prefix` is null when undeclared or malformed, and
 * `declared` keeps what was written so a refusal can quote it.
 */
export function registerLayout(root) {
  const declared = declaredRegisters(root) ?? {}
  const prefix   = typeof declared.prefix === 'string' && PREFIX_SHAPE.test(declared.prefix) ? declared.prefix : null
  return {
    root,
    dir:      resolve(root, typeof declared.dir === 'string' ? declared.dir : '.'),
    prefix,
    declared: declared.prefix ?? null,
    ids:      idPatterns(prefix),
  }
}

/**
 * The nearest directory at or above `start` whose `package.json` declares
 * `registers`. A command run from `packages/cli` or `api/` means the project's
 * registers, not the package's.
 */
export function findRegisterRoot(start) {
  let dir = resolve(start)
  while (true) {
    if (declaredRegisters(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function declaredRegisters(root) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    return pkg.registers && typeof pkg.registers === 'object' ? pkg.registers : null
  } catch { return null }
}

/**
 * Every id-shaped pattern, built from one prefix. `any` is an issue or a
 * ruling id, `ruling` a ruling id alone. With no prefix both match nothing,
 * so the shape counters in `unparsedRecords` report every record.
 */
export function idPatterns(prefix) {
  const any    = prefix ? `${prefix}-D?\\d+` : '(?!)'
  const ruling = prefix ? `${prefix}-D\\d+`  : '(?!)'
  return {
    any, ruling,
    anyRe:      new RegExp(`^${any}$`, 'i'),
    rulingRe:   new RegExp(`^${ruling}$`, 'i'),
    issueRow:   new RegExp(`^\\|\\s*(<a\\s[^>]*>\\s*<\\/a>\\s*)?\`?${prefix ?? '(?!)'}-`),
    heading:    new RegExp(`^###\\s+(?:<a\\s+id="[^"]*"><\\/a>)?\\s*(\\d{4}-\\d{2}-\\d{2})\\s*·\\s*\`?(${ruling})\`?\\s*[—–-]\\s*(.*)$`),
    ruledLead:  new RegExp(`^\\*\\*(\\d{4}-\\d{2}-\\d{2})\\s*·\\s*(?:\`?(${ruling})\`?\\s*[—–-]\\s*)?`),
  }
}

// ─── the document ─────────────────────────────────────────────────────────────

/**
 * Every register, read off `root`. Missing files are absent rather than fatal —
 * a consuming app has no `IDEAS/`, and a reader that invents one is worse than
 * a reader that reports none.
 *
 * `sources` is which of them were actually there, and it is the half a caller
 * cannot derive from the counts: an empty register and a register that is not
 * at this root produce the same three empty lists, so a reader that only counts
 * records reports a clean sheet for a wrong directory.
 */
/**
 * Run a register write holding the one guard every writer of these registers
 * shares. A writer reads the file, edits it and writes it back, so two at once
 * keep only the second write and both mint the same next id. Keyed on where
 * `ISSUES.md` really is, since a fix-loop lane writes the main tree's through a
 * link from its own worktree.
 */
export function withRegisterGuard(root, fn) {
  let issues = join(registerLayout(root).dir, 'ISSUES.md')
  try { issues = realpathSync(issues) } catch {}
  const key = createHash('sha1').update(issues).digest('hex').slice(0, 16)
  return withGuard(join(stateDir(), `register-${key}.guard`), fn, 60_000)
}

/**
 * Why no record can be read or minted at `root`, or null when one can — `so`
 * finishes the sentence. Every verb asks before it reads a row: the reader is
 * keyed to the prefix, and without one each lookup misses and reports the id
 * as absent.
 */
export function requirePrefix(root, so = 'no row can be read') {
  const { prefix, declared } = registerLayout(root)
  if (prefix) return null
  return `package.json declares no usable registers.prefix${declared ? ` (${JSON.stringify(declared)} is not [A-Z][A-Z0-9]*)` : ''}, so ${so}`
}

/** The issue record `id` names, by its own id or an alias, or null. */
export function findIssue(doc, id) {
  const want = String(id ?? '').trim().toUpperCase()
  return doc.issues.find(r => r.id.toUpperCase() === want || (r.aliases ?? []).some(a => a.toUpperCase() === want)) ?? null
}

/**
 * Every issue row whose title is `title`, case and surrounding space aside,
 * open rows first. A feeder files a failing unit under one fixed title and asks
 * this before filing: an open row is amended, a closed one cited, none filed.
 */
export function issuesTitled(doc, title) {
  const want = fold(title)
  const hits = doc.issues.filter(r => fold(r.title) === want)
  return [...hits.filter(r => !r.closed), ...hits.filter(r => r.closed)]
}

const fold = s => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

export function readRegisters(root) {
  const layout = registerLayout(root)
  const { issues, decisions, ideas, unparsed } = cachedParse(layout, () => {
    const issues    = readIssues(layout)
    const decisions = readDecisions(layout)
    const ideas     = readIdeas(layout)
    return { issues, decisions, ideas, unparsed: unparsedRecords(layout, [...issues, ...decisions]) }
  })

  return {
    version: REGISTERS_VERSION,
    root,
    dir:     layout.dir,
    prefix:  layout.prefix,
    declaredPrefix: layout.declared,
    sources: registerSources(root),
    issues,
    decisions,
    ideas,
    ids: indexById([...issues, ...decisions, ...ideas]),
    unparsed,
  }
}

// ─── the parse cache ──────────────────────────────────────────────────────────
//
// This repo's registers take over a second to parse and are read on every
// `fli find`, `fli done` and refused register read. The parse is kept under
// `~/.fli/registers/` and is valid while every file it read, and this reader's
// own source, has the size and mtime it had. Below `CACHE_FROM` bytes a parse
// is quicker than loading the cache, and a test's temp register leaves nothing
// behind. A cache that cannot be read or written is a parse, never an error.

export const CACHE_FROM = 512 * 1024

const READER_SOURCES = ['registers.js', 'compiler.js'].map(n => fileURLToPath(new URL(n, import.meta.url)))

function cachedParse(layout, parse) {
  const files = registerFiles(layout)
  const stats = files.map(f => { try { const s = statSync(f); return [f, s.size, s.mtimeMs] } catch { return [f, -1, 0] } })
  if (stats.reduce((n, [, size]) => n + Math.max(size, 0), 0) < CACHE_FROM) return parse()

  const stamp = JSON.stringify([REGISTERS_VERSION, ...stats, ...READER_SOURCES.map(f => { const s = statSync(f); return [s.size, s.mtimeMs] })])
  const file  = join(stateDir(), 'registers', `${createHash('sha1').update(resolve(layout.root)).digest('hex').slice(0, 16)}.json`)
  try {
    const hit = JSON.parse(readFileSync(file, 'utf8'))
    if (hit.stamp === stamp) return hit.parsed
  } catch {}

  const parsed = parse()
  try {
    mkdirSync(dirname(file), { recursive: true })
    // Renamed into place, so a session reading as another writes never sees half a file.
    writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify({ stamp, parsed }))
    renameSync(`${file}.${process.pid}.tmp`, file)
  } catch {}
  return parsed
}

/** Every file the readers above open, so a change to any of them is a new parse. */
function registerFiles({ root, dir }) {
  const ideas   = join(dir, 'IDEAS')
  const listed  = d => { try { return readdirSync(d).filter(n => n.endsWith('.md')).sort().map(n => join(d, n)) } catch { return [] } }
  return [join(root, 'package.json'), ...['ISSUES.md', 'ISSUES_ARCHIVE.md', 'DECISIONS.md'].map(n => join(dir, n)), ...listed(ideas), ...listed(join(ideas, 'shipped'))]
}

/**
 * Every line that has a record's SHAPE and produced no record.
 *
 * `sources` separates *this root keeps no register* from *this register is
 * empty*; this separates *empty* from *unreadable*. The reader is keyed to one
 * id prefix, so a register written under another one parses to nothing and
 * every rule below then passes over a file none of them could see — `0 open ·
 * ✓ every register agrees with itself` over a table of live defects. Counted
 * rather than parsed, because minting a record out of a line the reader
 * rejected is guessing at the thing the report exists to name.
 *
 * `IDEAS/` is not scanned: it is file-per-record and reads its id out of
 * frontmatter, so it carries no prefix to be keyed to.
 */
export function unparsedRecords({ root, dir }, records) {
  const parsed = new Set(records.map(r => `${r.file}:${r.line}`))
  const out    = []

  const scan = (name, shape) => {
    const file = join(dir, name)
    if (!existsSync(file)) return

    const rel = relative(root, file)
    let fence = false
    let lineNo = 0

    for (const line of readFileSync(file, 'utf8').split('\n')) {
      lineNo++
      // Same rule as every reader here: a register documents its own format,
      // and the example in the fence is a record in every way but being one.
      if (/^\s*```/.test(line)) { fence = !fence; continue }
      if (fence) continue
      if (!shape.test(line)) continue
      if (parsed.has(`${rel}:${lineNo}`)) continue
      out.push({ file: rel, line: lineNo, text: line.trim().slice(0, 120) })
    }
  }

  scan('ISSUES.md',         ISSUE_ROW_SHAPE)
  scan('ISSUES_ARCHIVE.md', ISSUE_ROW_SHAPE)
  scan('DECISIONS.md',      HEADING_SHAPE)

  return out
}

/**
 * The register files this root actually holds, in the order they are read.
 * Asked of the tree rather than inferred from what parsed, because a register
 * that exists and holds nothing is a project at the start and a register that
 * is absent is a caller in the wrong place.
 */
export const REGISTER_FILES = Object.freeze(['ISSUES.md', 'ISSUES_ARCHIVE.md', 'DECISIONS.md', 'IDEAS'])

export function registerSources(root) {
  const { dir } = registerLayout(root)
  return REGISTER_FILES.filter(name => existsSync(join(dir, name)))
}

/**
 * `id → record`, and the duplicates alongside it. An id is the register's
 * primary key and the rule is that it resolves in exactly one place — which
 * until now was prose at the top of `ISSUES.md` and enforced by nobody.
 */
function indexById(records) {
  const byId  = new Map()
  const byKind = new Map()
  const duplicates = []

  for (const r of records) {
    if (!r.id) continue
    const key = r.id.toLowerCase()
    if (!byId.has(key)) byId.set(key, r)

    // An alias resolves to the same record. A merged row retires both ids at
    // once, and a comment written against either one is still a live citation.
    for (const alias of r.aliases ?? []) {
      const a = alias.toLowerCase()
      if (!byId.has(a)) byId.set(a, r)
    }

    // A collision only means an id was REUSED when both records are the same
    // kind. An `FJS-D##` legitimately appears twice across kinds — as the
    // question, filed in `ISSUES.md`, and as the ruling that answers it — and
    // grading that pair would fire on every decision the project has taken.
    const kindKey = `${r.kind}:${key}`
    if (byKind.has(kindKey)) duplicates.push({ id: r.id, kind: r.kind, at: place(r), also: place(byKind.get(kindKey)) })
    else byKind.set(kindKey, r)
  }

  return { byId, duplicates }
}

/**
 * A ruling's declared status, read off the line under its heading.
 *
 * `**Status:** superseded-by [`FJS-D111`](#fjs-d111)`, and nothing further down
 * counts: a register is read by scanning headings, so a retirement announced in
 * paragraph nine is one the reader has already walked past — which is how five
 * of these came to be marked in prose alone and cited as live anyway. Scanned
 * over the first few lines rather than the first, since a heading is usually
 * followed by a blank one.
 *
 * An unrecognized word is KEPT and reported by `register:check`, never coerced:
 * mapping it onto a known one silently is how a register starts lying.
 */
function declaredStatus(bodyLines, ids) {
  for (const line of bodyLines.slice(0, 4)) {
    const m = line.match(/^\s*\*\*Status:\*\*\s*(\S+)(.*)$/)
    if (!m) continue
    const rest = m[2] ?? ''
    return {
      status:      m[1].replace(/[.,:]$/, ''),
      // What replaced it, where the status names something. A RULING usually,
      // and an issue where a shipped fix moved a ruling's premise without anyone
      // writing a new one — `FJS-690` narrowed what `FJS-D74` ruled and closed
      // with no ruling id, and forcing one into existence for every such fix is
      // ceremony. What the reader needs is a citation they can follow, and both
      // are that. Graded as a citation like any other, so a status pointing at
      // an id no register holds is `unknown-ref`.
      supersededBy: (rest.match(new RegExp(ids.any)) ?? [null])[0],
    }
  }
  return {}
}

/** Where a record is, for a message somebody has to act on. */
function place(r) {
  return { file: r.file, line: r.line ?? null }
}

// ─── issues ───────────────────────────────────────────────────────────────────
//
// Read in the legacy table form: `## S1 — blockers` sections over rows whose
// first cell is the id. Half the rows lead with their own `<a id>` anchor so a
// ruling can cite them, which is why the id is stripped rather than matched
// whole — a bare `| FJS-` test skipped every anchored row.
//
// § Closed rows and `ISSUES_ARCHIVE.md` are read too, marked `closed: true`.
// The map only ever wanted the open ones, but "does this id exist anywhere" is
// the question a check asks, and it cannot be answered from a file that stops
// at the first closed row.

// `idPatterns().issueRow` with the PREFIX taken out of it. Nothing is read off this — it
// is what `unparsedRecords` counts against the strict one, so a register
// written under another prefix reads as unparsed rather than as empty. A pass
// over a register the reader could not see is the one answer this must not
// give, and it was the answer: an `ACME-1` table graded `0 open · ✓`.
const ISSUE_ROW_SHAPE = /^\|\s*(?:<a\s[^>]*>\s*<\/a>\s*)?`?[A-Z][A-Z0-9]*-D?\d+/

/** Every issue row in `ISSUES.md` and its archive, read off `registerLayout(root)`. */
export function readIssues({ root, dir, ids }) {
  const out = []

  for (const name of ['ISSUES.md', 'ISSUES_ARCHIVE.md']) {
    const file = join(dir, name)
    if (!existsSync(file)) continue

    const src     = readFileSync(file, 'utf8')
    const archive = name === 'ISSUES_ARCHIVE.md'
    let section   = null
    let lineNo    = 0
    let fence     = false
    // Which column of the table in hand holds the DATE, read off that table's
    // own header rather than assumed — the open tables and § Closed put it in
    // different places, and the header is where each says so. `null` until a
    // header has been seen, so a stray row above one is not graded.
    let dateColumn = null
    // How wide the table in hand is. A row with MORE cells than this renders
    // truncated — the excess is dropped, silently, which for § Closed took the
    // citations off 137 rows.
    let headWidth  = null
    // § Closed writes area and claim in one `Title` cell, `litestone · cli —
    // **claim**`, where an open table gives each its own. Read as an area
    // column, every closed row's package was its whole title.
    let areaInTitle = false

    for (const line of src.split('\n')) {
      lineNo++
      // Same rule as the rulings: a fenced block is content, never a record.
      if (/^\s*```/.test(line)) { fence = !fence; continue }
      if (fence) continue

      const heading = line.match(/^##\s+(.+?)\s*$/)
      if (heading) { section = heading[1]; dateColumn = null; headWidth = null; areaInTitle = false; continue }

      // A table header. Every issue table names its date column, and which one
      // it is IS the table's shape: `Verified` while a row is open, `Closed`
      // once it is not.
      if (/^\|\s*Id\s*\|/i.test(line)) {
        const head = splitRow(line).map(c => c.toLowerCase())
        const at   = head.findIndex(c => c === 'verified' || c === 'closed')
        dateColumn = at === -1 ? null : at
        headWidth  = head.length
        areaInTitle = head[1] === 'title'
        continue
      }

      if (!ids.issueRow.test(line)) continue

      const cells = splitRow(line)
      if (cells.length < 4) continue

      const closed = archive || /^Closed/i.test(section ?? '')
      // A ruled row keeps its place and is rewritten AROUND its answer: the
      // claim struck through, the ruling bold after it. Reading the row whole
      // publishes the name that lost as if it were the live question.
      const live  = cells[2].replace(/~~[\s\S]*?~~/g, ' ')
      const ruled = live !== cells[2] || /\*\*Ruled\b/i.test(cells[2])
      const wide  = cells.length >= 6
      // A cell boundary is a segment boundary: joined on a space, a Detail whose
      // first segment is `env: timing` follows the date, and no segment parser sees it.
      const body  = cells.slice(2).join(' · ')
      // A closed row with no ` — ` ahead of its bold claim names no area, and
      // its cell is all claim — the claim may hold a dash of its own.
      const bold  = cells[1].indexOf('**')
      const found = areaInTitle ? cells[1].indexOf(' — ') : -1
      const dash  = bold !== -1 && found > bold ? -1 : found
      const area  = areaInTitle ? (dash === -1 ? '' : cells[1].slice(0, dash)) : cells[1]
      const claim = areaInTitle ? cells[1].slice(dash === -1 ? 0 : dash + 3) : live.trim() ? live : cells[2]

      // An id cell may hold more than one — `FJS-029 · FJS-137` is one row that
      // two defects were merged into, and the row says so: *one defect, not
      // two*. The first is the record's id and the rest are ALIASES for it, so
      // a comment citing either still resolves and neither becomes a dangling
      // reference to a record that was never split out.
      const rowIds = splitPkg(cells[0].replace(/<a\s[^>]*>\s*<\/a>/g, '').replace(/`/g, ''))

      out.push({
        kind:     'issue',
        id:       rowIds[0] ?? '',
        aliases:  rowIds.slice(1),
        pkg:      splitPkg(plain(area)),
        title:    firstClaim(claim),
        status:   closed ? 'closed' : wide ? plain(cells[3]) : ruled ? 'ruled' : 'needs a ruling',
        severity: severityOf(section ?? ''),
        section:  section ?? null,
        verified: wide ? plain(cells[4]) : '',
        closed,
        body:     plain(body),
        raw:      line.trim(),
        refs:     refsIn(body, ids),
        files:    linkedFiles(cells[cells.length - 1]),
        form:     'table',
        file:     relative(root, file),
        line:     lineNo,
        anchor:   anchorIn(cells[0]),
        // Does this row line up with the table it is in? The header declares the
        // shape and these three answer it. Both failures are silent: a row
        // NARROWER than its header is a row from another table, and the reader
        // below infers a shape from the cell count and hands it a status nobody
        // wrote; a row WIDER has every excess cell dropped when the file is
        // rendered, which for § Closed is where the citations live.
        dateColumn,
        headWidth,
        columns:  cells.length,
      })
    }
  }

  return out
}

// ─── decisions ────────────────────────────────────────────────────────────────
//
// A ruling is a `###` heading under its section's `##`:
//
//     ### <a id="fjs-d06"></a>2026-08-16 · `FJS-D06` — the claim
//
// which is what gives a ruling an exact end, a deep link and an id a code
// comment can cite. Before that it was a bold run with no boundary at all and
// an id one time in three, so a body ran to whatever started next and four
// fifths of the settled register could not be named.
//
// **The legacy form is still read.** A project that has not migrated has its
// rulings as bold leads, and the id — where it has one — is written in one of
// three places: before the claim, in a parenthetical after it, or as `Closes
// <id>` on the line below. A ruling with no id at all is recorded with
// `id: null` and a slug for an anchor rather than skipped, because reporting
// the gap is the parser's job and minting an id is a decision.

// The heading with the id taken out of it; `ISSUE_ROW_SHAPE`'s counterpart and
// read by nothing but `unparsedRecords`. The prose form carries no prefix and
// already parses under any, so only the migrated form needs one.
const HEADING_SHAPE = /^###\s+(?:<a\s+id="[^"]*"><\/a>)?\s*\d{4}-\d{2}-\d{2}\s*·/

function readDecisions({ root, dir, ids }) {
  const file = join(dir, 'DECISIONS.md')
  if (!existsSync(file)) return []

  const lines = readFileSync(file, 'utf8').split('\n')
  const out   = []
  let section = null
  let open    = null
  let fence   = false

  const close = (endLine) => {
    if (!open) return
    const bodyLines = lines.slice(open.line + 1, endLine)
    const body = lines.slice(open.line, endLine).join('\n')
    open.record.body  = plain(body).trim()
    open.record.raw   = body.trim()
    open.record.refs  = refsIn(body, ids)
    open.record.files = linkedFiles(body)
    open.record.livesIn = livesIn(body)
    open.record.enforcedBy = enforcedBy(body)
    Object.assign(open.record, declaredStatus(bodyLines, ids))
    out.push(open.record)
    open = null
  }

  lines.forEach((line, i) => {
    // A register documents its own format, and the example is a ruling in every
    // way but being one. A fenced block is content, never a record.
    if (/^\s*```/.test(line)) { fence = !fence; return }
    if (fence) return

    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) { close(i); section = heading[1]; return }

    const ruled = line.match(ids.heading)
    if (ruled) {
      close(i)
      const [, date, id, claim] = ruled
      open = {
        line: i,
        record: {
          kind: 'decision', id, date, section,
          title:   plain(claim).trim(),
          amended: /\*\*Amended\b|~~/.test(line),
          form:    'heading',
          file:    relative(root, file),
          line:    i + 1,
          anchor:  id.toLowerCase(),
        },
      }
      return
    }

    const ruling = line.match(ids.ruledLead)
    if (!ruling) return
    close(i)

    const [, date, inlineId] = ruling
    // The claim runs to the end of the bold run, which may wrap several lines —
    // read off the joined text rather than off this line, which is usually only
    // its opening clause.
    const opening = lines.slice(i, i + 8).join(' ')
    const title   = firstClaim(`**${opening.slice(ruling[0].length)}`)
    const id = inlineId ?? trailingId(opening, ids)

    open = {
      line: i,
      record: {
        kind:    'decision',
        id:      id ?? null,
        date,
        section,
        title,
        amended: /\*\*Amended\b|~~/.test(line),
        form:    'prose',
        file:    relative(root, file),
        line:    i + 1,
        anchor:  id ? id.toLowerCase() : slug(`${date}-${title}`),
      },
    }
  })

  close(lines.length)
  return out
}

/**
 * A ruling's own id where it is written AFTER the claim rather than before it.
 * Three spellings are in use and all three mean the same thing:
 *
 *     **…claim.** (`FJS-D36`, closing `FJS-047`.)
 *     **…claim.** (`FJS-D30`.)
 *     **…claim.**
 *     Closes `FJS-D07`; fixes `FJS-004`.
 *
 * Only a `FJS-D` id can be the ruling's own — the issue ids beside it are what
 * the ruling FIXES — and only the first one, because the rest are what it
 * closes. `Closes` names a decision-QUESTION filed in `ISSUES.md`, and the
 * question and the ruling that answers it share an id by design.
 */
function trailingId(opening, ids) {
  const after = opening.match(/\*\*\s*(?:\(|Closes\b)[^*]{0,80}/)
  if (!after) return null
  return (after[0].match(new RegExp(`(${ids.ruling})`)) || [])[1] ?? null
}

// ─── ideas ────────────────────────────────────────────────────────────────────
//
// The only register that is already a file per record, and now the only one
// whose typed fields are declared rather than read out of prose. The `**Status:
// …**` line stays in the body — it says WHAT was built and what was not, which
// no enum can carry — and `status:` in the frontmatter is the normalized half
// a filter and a check can use.
//
// A file with no frontmatter is still read: title off the `# ` heading, status
// and dates left empty. Migration is therefore additive, and a paper somebody
// drops in without frontmatter appears in the register rather than vanishing.

function readIdeas({ root, dir: registerDir, ids }) {
  const dir = join(registerDir, 'IDEAS')
  if (!existsSync(dir)) return []

  const ranks = ideaRanks(dir)
  const out   = []

  // A shipped paper moves to `IDEAS/shipped/` and stays a record: an id it
  // reserved must still resolve, or a citation to it reads as dangling.
  const shipped = join(dir, 'shipped')
  const names   = [
    ...readdirSync(dir).filter(n => n.endsWith('.md')),
    ...(existsSync(shipped) ? readdirSync(shipped).filter(n => n.endsWith('.md')).map(n => join('shipped', n)) : []),
  ].sort()

  for (const name of names) {
    const raw          = readFileSync(join(dir, name), 'utf8')
    const { meta, body } = splitFrontmatter(raw, join(dir, name))
    const id           = meta.id || basename(name, '.md')

    out.push({
      kind:    'idea',
      id,
      title:   headingTitle(body) || id,
      status:  meta.status || '',
      dated:   meta.dated   || '',
      revised: meta.revised || '',
      // What the overview ranks it, where it ranks it at all. The overview is
      // itself declared derived, so a paper it has never heard of is normal.
      rank:    ranks.get(basename(name)) ?? null,
      body:    plain(body),
      refs:    refsIn(body, ids),
      files:   linkedFiles(body),
      form:    Object.keys(meta).length ? 'frontmatter' : 'heading',
      file:    join(relative(root, dir), name),
      line:    1,
      anchor:  id,
    })
  }

  return out
}

/**
 * `overview.md`'s ranked rows, keyed by the paper each cites. The rank is the
 * first cell (`0.1`, `4.12`) and the source is the last — a backticked
 * filename, sometimes with a section number after it.
 */
function ideaRanks(dir) {
  const out = new Map()

  for (const row of readOverviewRows(dir)) {
    if (!row.rank) continue
    const source = row.cells[row.cells.length - 1].match(/`([\w-]+\.md)`/)
    if (source && !out.has(source[1])) out.set(source[1], row.rank)
  }

  return out
}

const RANK = /^\d+\.\d+[a-z]?$/

/**
 * Every table row of `overview.md` under a `| # |` header, in file order. The
 * ranked rows are read by `ideaRanks`, `repo-map`, `repo-rings` and the frame
 * loop, so the owner of what a row IS is here and the grader
 * (`register-check.js`) asks it rather than splitting the file again.
 *
 * `rank` is null when the first cell is not one — such a row is invisible to
 * every reader, which is what the grader reports. `headWidth` is the cell
 * count of the `| # |` header the row sits under, null when it sits under none;
 * `section` is the `## ` heading above it, which is where a wave is named.
 */
export function readOverviewRows(dir) {
  const file = join(dir, 'overview.md')
  if (!existsSync(file)) return []

  const out = []
  let headWidth = null
  let section   = null

  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) section = heading[1]
    if (!/^\s*\|/.test(line)) { headWidth = null; return }

    const cells = splitRow(line)
    if (cells[0] === '#') { headWidth = cells.length; return }
    if (cells.every(c => /^:?-+:?$/.test(c))) return

    // A ranked row outside any `| # |` table is still a row to the readers; a
    // rankless one outside a table is some other table's.
    const rank = RANK.test(cells[0]) ? cells[0] : null
    if (headWidth == null && !rank) return

    out.push({
      rank,
      cells,
      headWidth,
      section,
      file: join('IDEAS', 'overview.md'),
      line: i + 1,
    })
  })

  return out
}

// ─── reading markdown ─────────────────────────────────────────────────────────

/**
 * A table row's cells. Splits on unescaped pipes only — a `\|` inside a cell is
 * content, and an inline code span may legitimately hold one.
 */
export function splitRow(line) {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim())
}

/** The first `# ` heading's text, which is where a paper states its title. */
function headingTitle(body) {
  const m = body.match(/^#\s+(.+?)\s*$/m)
  if (!m) return ''
  // `# Idea — Live queries: …` — the prefix is the register's own word for the
  // file, not part of what the paper is called.
  return plain(m[1]).replace(/^(Idea|Oracle)\s*[—–-]\s*/, '')
}

/**
 * The claim a record opens with: the first bold run, which is how every row and
 * every ruling is written — a claim in bold, then the measurement.
 */
export function firstClaim(text = '') {
  const bold = text.match(/\*\*([\s\S]+?)\*\*/)
  const claim = bold ? bold[1] : text
  return plain(claim).replace(/\s+/g, ' ').trim()
}

/**
 * Every register id a body cites, `[[FJS-011]]` and bare `FJS-011` alike —
 * the word boundary finds both. The
 * graph is derived from where the prose actually names an id, so there is no
 * declared list to keep in sync with the sentence that already says it.
 */
function refsIn(text = '', ids) {
  const out = new Set()
  for (const [, id] of text.matchAll(new RegExp(`\\b(${ids.any})\\b`, 'gi'))) out.add(id.toUpperCase())
  return [...out].sort()
}

/**
 * Repo-relative paths out of markdown links. A `#fjs-d04` anchor is a
 * cross-reference to another record, an `http` link is somebody else's tree,
 * and a `#L134` fragment is a line inside a file that is still the same file.
 * Code is not a link: `mod[v](ctx, app)` in a span would read as one to `ctx, app`.
 */
export function linkedFiles(text = '') {
  const out = new Set()
  const prose = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')

  for (const [, target] of prose.matchAll(/\]\(([^)]+)\)/g)) {
    const path = target.split('#')[0].trim()
    if (!path || /^[a-z]+:/i.test(path)) continue
    out.add(path)
  }

  return [...out].sort()
}

/**
 * What a ruling's `*Lives in:*` paragraph names in code spans — `{ token,
 * symbols }`, the symbols being the spans in a parenthesis straight after it.
 * Only code spans: a bare `VOCABULARY.md (Page, Layout)` names terms, and
 * reading prose for a path is the checker for arbitrary prose this is not.
 */
function livesIn(body = '') {
  const out = []
  for (const para of labelled(body, 'Lives in')) {
    for (const [, token, group] of para.matchAll(/`([^`]+)`(?:\s*\(([^)]*)\))?/g)) {
      const symbols = [...(group ?? '').matchAll(/`([^`]+)`/g)].map(s => s[1])
      out.push({ token, symbols })
    }
  }
  return out
}

/**
 * What a ruling's `*Enforced by:*` paragraph claims fails when it is broken —
 * `{ kind, at, title, covers }`, the entries `resolveEnforcer` resolves:
 *
 *     *Enforced by:* `packages/x/test/y.test.js` § the test's title (covers: the
 *     refusal) · `check-rule-id` (covers: …) · phase `hygiene` (covers: …)
 *
 * A path is a `test` and a bare kebab id a `rule`; `phase` and `drive` are said
 * in words, since their names look like either. `covers:` is spelled out because
 * a test's title may itself end in a parenthesis.
 *
 * `null` is a ruling with no line, `[]` is one that says `none`. A claim this
 * cannot read is an entry with a null `kind` and its text in `at`: dropped, it
 * would read as `none`.
 */
function enforcedBy(body = '') {
  const paras = labelled(body, 'Enforced by')
  return paras.length ? paras.flatMap(p => enforcerEntries(p).flatMap(enforcer)) : null
}

const ENFORCER_HEAD = /^(?:(test|rule|phase|drive)\s+)?`([^`]+)`/

/** Split at a `·` that an entry follows, outside code spans and parentheses. */
function enforcerEntries(para) {
  const out = []
  let from = 0, depth = 0, code = false
  for (let i = 0; i < para.length; i++) {
    const c = para[i]
    if (c === '`') code = !code
    if (code) continue
    if (c === '(') depth++
    if (c === ')') depth = Math.max(0, depth - 1)
    if (c !== '·' || depth || !ENFORCER_HEAD.test(para.slice(i + 1).trimStart())) continue
    out.push(para.slice(from, i))
    from = i + 1
  }
  return [...out, para.slice(from)].map(e => e.trim())
}

function enforcer(text) {
  if (/^`?none\b/i.test(text)) return []

  const unread = at => ({ kind: null, at, title: null, covers: null })
  const [head, word, at] = text.match(ENFORCER_HEAD) ?? []
  const kind = word ?? enforcerKind(at)
  if (!kind) return [unread(text)]

  const rest  = text.slice(head.length)
  const open  = rest.search(/\(covers:/i)
  const close = open < 0 ? -1 : closingParen(rest, open)
  const said  = close < 0 ? rest : rest.slice(0, open)
  const entry = {
    kind, at,
    title:  said.match(/^\s*§\s*(.+?)[\s.]*$/)?.[1].replace(/^\*(.+)\*$/, '$1') ?? null,
    covers: close < 0 ? null : rest.slice(open, close).replace(/^\(covers:/i, '').trim() || null,
  }

  if (close < 0) return [entry]

  // A sentence may follow the entry. Anything else, there or before `covers:`,
  // is a second claim behind a separator that is not one.
  const between = entry.title === null ? said.trim() : ''
  const after   = rest.slice(close + 1).trim()
  const isSentence = after.startsWith('.') && !/\(covers:/i.test(after)
  const strays  = [between, isSentence ? '' : after].filter(Boolean)
  return [entry, ...strays.map(unread)]
}

function enforcerKind(at = '') {
  if (/\s/.test(at)) return null
  if (at.includes('/') || /\.\w+$/.test(at)) return 'test'
  return /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(at) ? 'rule' : null
}

function closingParen(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++
    if (text[i] === ')' && --depth === 0) return i
  }
  return -1
}

/**
 * The text after each `*Label:*` in a ruling, to the end of its paragraph or the
 * next label, whichever is first. A label in a code span is a ruling ABOUT the
 * label.
 */
function labelled(body, label) {
  const lines = body.split('\n')
  const lead  = new RegExp(`(?<!\`)\\*${label}:?\\*:?`, 'i')
  const out   = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(lead)
    if (!m) continue
    const para = [lines[i].slice(m.index + m[0].length)]
    for (let j = i + 1; j < lines.length && lines[j].trim(); j++) para.push(lines[j])
    out.push(para.join(' ').split(/(?<!`)\*[A-Z][\w ]*:\*/)[0].trim())
  }
  return out
}

/** The `<a id="…">` a row leads with, where it has one. */
function anchorIn(cell = '') {
  return (cell.match(/<a\s+id="([^"]+)"/) || [])[1] ?? ''
}

/** `cli · repo` is two packages written for a person to read. */
function splitPkg(text = '') {
  return text.split(/\s*·\s*/).map(s => s.trim()).filter(Boolean)
}

export function severityOf(section = '') {
  const m = section.match(/^(S[1-4])/)
  if (m) return m[1]
  if (/decision/i.test(section)) return 'decision'
  return 'other'
}

/**
 * A stable anchor for a record that has no id of its own. Derived from what the
 * record says, so it survives the file being reordered and changes when the
 * claim does — which is the honest behavior for a record nobody has named.
 */
function slug(text = '') {
  return plain(text).toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60)
}

/** Markdown stripped to its text, for a title, a search corpus or a diff. */
export function plain(md = '') {
  return md
    .replace(/<a\s[^>]*>\s*<\/a>/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    // A lone tilde is `~12k`, approximately; only a pair is markup.
    .replace(/~~/g, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
