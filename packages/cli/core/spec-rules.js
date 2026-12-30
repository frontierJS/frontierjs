/*
 * spec-rules.js — the rule ids of `spec/`, and what cites them.
 *
 * An entry under `spec/` states each rule after an `r[entry.group.name]` tag,
 * and everything else names a rule by that id: another entry in backticks, a
 * case in `vectors.json` under `rule` (`FJS-D2646`). An id nobody defined reads
 * exactly like one that resolves, so this grades the three ways one goes wrong:
 * issued twice, spelled outside the form, or cited with nothing behind it.
 *
 * Pure: it is handed each entry's text and cases and answers findings. The
 * reader of the tree is `specRuleId` in `checks/repo.js`.
 */

const DEFINED = /r\[([^\]\s]+)\]/g
const SEGMENT = /^[a-z][A-Za-z0-9]*$/

/** 1-based line of `index` in `text`. */
function lineAt(text, index) {
  return text.slice(0, index).split('\n').length
}

/** Every `r[id]` in an entry's text, in order: `{ id, line }`. */
function definedRules(text) {
  return [...text.matchAll(DEFINED)].map(m => ({ id: m[1], line: lineAt(text, m.index) }))
}

/** Why `id` is not a rule id of `entry`, or null when it is one. */
function malformed(id, entry) {
  const segments = id.split('.')
  if (segments[0] !== entry)
    return `starts with \`${segments[0]}\`, and a rule of this entry starts with its folder, \`${entry}\``
  if (segments.length < 2)
    return 'names the entry and no rule in it'
  const bad = segments.find(s => !SEGMENT.test(s))
  if (bad !== undefined)
    return `holds the segment \`${bad}\`, and a segment is camelCase letters and digits`
  return null
}

/** Backticked tokens in `text` shaped like a rule of one of `entries`: `{ id, line }`. */
function citedRules(text, entries) {
  const cited = []
  for (const m of text.matchAll(/`([A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)+)`/g)) {
    if (!entries.includes(m[1].split('.')[0])) continue
    cited.push({ id: m[1], line: lineAt(text, m.index) })
  }
  return cited
}

/**
 * Findings over every entry. `entries` is `[{ name, file, text, vectorsFile,
 * cases }]`, `cases` being `[{ id, rule }]` for the cases that name a rule.
 */
export function specRuleFindings(entries) {
  const findings = []
  const names    = entries.map(e => e.name)
  const owner    = new Map()

  for (const entry of entries) {
    for (const { id, line } of definedRules(entry.text)) {
      const why = malformed(id, entry.name)
      if (why) {
        findings.push({ file: entry.file, line, message: `\`r[${id}]\` ${why}.` })
        continue
      }
      if (owner.has(id)) {
        findings.push({ file: entry.file, line,
          message: `\`r[${id}]\` is issued twice. A citation of it now names two rules, and which one a ` +
                   `reader lands on is the order they searched in — give the second rule an id of its own.` })
        continue
      }
      owner.set(id, entry.name)
    }
  }

  // A citation may stop at a group — `envelope.window` — and names every rule under it.
  const resolves = id => owner.has(id) || [...owner.keys()].some(k => k.startsWith(id + '.'))

  for (const entry of entries) {
    for (const { id, line } of citedRules(entry.text, names)) {
      if (resolves(id)) continue
      findings.push({ file: entry.file, line,
        message: `cites the rule \`${id}\`, and no entry under \`spec/\` issues it. The rule was renamed or ` +
                 `withdrawn — cite what replaced it, or drop the citation.` })
    }
    for (const c of entry.cases ?? []) {
      if (resolves(c.rule)) continue
      findings.push({ file: entry.vectorsFile, line: 1,
        message: `the case \`${c.id}\` names the rule \`${c.rule}\`, and no entry under \`spec/\` issues it.` })
    }
  }

  return findings
}
