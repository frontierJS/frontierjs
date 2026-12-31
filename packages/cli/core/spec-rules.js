/*
 * spec-rules.js — the rule ids of `spec/`, and what cites them.
 *
 * An entry under `spec/` states each rule after an `r[entry.group.name]` tag,
 * and everything else names a rule by that id: another entry in backticks, a
 * case in `vectors.json` under `rule` (`FJS-D2646`). An id nobody defined reads
 * exactly like one that resolves, so this grades the ways one goes wrong:
 * issued twice, spelled outside the form, or cited with nothing behind it.
 *
 * It grades the cases against the rules too. A case naming no rule and a rule
 * no case names both read as covered, so every case names one by its own id
 * (a group would cover rules no case touches), and a rule with
 * no case is listed under `unpinned` in its entry's `vectors.json`, where a
 * stale line is an error as well.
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

/** `id` is `name`, or a rule beneath the group `name`. */
function under(id, name) {
  return id === name || id.startsWith(name + '.')
}

/** Every well-formed id issued once, to `{ entry, line }`; the rest become findings. */
function issuedRules(entries, findings) {
  const issued = new Map()
  for (const entry of entries) {
    for (const { id, line } of definedRules(entry.text)) {
      const why = malformed(id, entry.name)
      if (why) {
        findings.push({ file: entry.file, line, message: `\`r[${id}]\` ${why}.` })
        continue
      }
      if (issued.has(id)) {
        findings.push({ file: entry.file, line,
          message: `\`r[${id}]\` is issued twice. A citation of it now names two rules, and which one a ` +
                   `reader lands on is the order they searched in — give the second rule an id of its own.` })
        continue
      }
      issued.set(id, { entry: entry.name, line })
    }
  }
  return issued
}

/** The first case, in any entry, naming the rule `id`. */
function caseNaming(id, entries) {
  for (const entry of entries) {
    for (const c of entry.cases ?? []) {
      if (c.rules.includes(id)) return c
    }
  }
  return null
}

/** Why a case may not name `rule`, or null when it is a rule some entry issues. */
function unnameable(rule, issued) {
  if (issued.has(rule)) return null
  // A group would count every rule beneath it as pinned, the ones no case touches included.
  if ([...issued.keys()].some(id => under(id, rule)))
    return `names \`${rule}\`, which is a group of rules. A case names each rule it pins by its own id`
  return `names the rule \`${rule}\`, and no entry under \`spec/\` issues it`
}

/** What is wrong between one entry's rules and the cases: unnamed, unlisted, or listed and stale. */
function coverageFindings(entry, entries, issued) {
  const findings = []
  const unpinned = entry.unpinned ?? []

  for (const c of entry.cases) {
    if (c.rules.length) continue
    findings.push({ file: entry.vectorsFile, line: 1,
      message: `the case \`${c.id}\` names no rule. A case nobody can trace to a sentence is a test of the ` +
               `implementation that wrote it — give it \`rule\`, the id of the rule it pins.` })
  }

  for (const [id, at] of issued) {
    if (at.entry !== entry.name || unpinned.includes(id) || caseNaming(id, entries)) continue
    findings.push({ file: entry.file, line: at.line,
      message: `\`r[${id}]\` is named by no case, and \`unpinned\` in this entry's vectors.json does not ` +
               `list it. Name it under \`rule\` in the case that pins it, or list it.` })
  }

  for (const id of unpinned) {
    if (issued.get(id)?.entry !== entry.name) {
      findings.push({ file: entry.vectorsFile, line: 1,
        message: `\`unpinned\` lists \`${id}\`, and this entry issues no rule by that id.` })
      continue
    }
    const c = caseNaming(id, entries)
    if (!c) continue
    findings.push({ file: entry.vectorsFile, line: 1,
      message: `\`unpinned\` lists \`${id}\`, and the case \`${c.id}\` names it. Drop it from the list.` })
  }

  return findings
}

/**
 * Findings over every entry. `entries` is `[{ name, file, text, vectorsFile,
 * cases, unpinned }]`: `cases` is `[{ id, rules }]` for every case of the
 * entry's vectors file and absent where it has none, `unpinned` the ids that
 * file lists.
 */
export function specRuleFindings(entries) {
  const findings = []
  const names    = entries.map(e => e.name)
  const issued   = issuedRules(entries, findings)

  // A citation may stop at a group — `envelope.window` — and names every rule under it.
  const resolves = name => [...issued.keys()].some(id => under(id, name))

  for (const entry of entries) {
    for (const { id, line } of citedRules(entry.text, names)) {
      if (resolves(id)) continue
      findings.push({ file: entry.file, line,
        message: `cites the rule \`${id}\`, and no entry under \`spec/\` issues it. The rule was renamed or ` +
                 `withdrawn — cite what replaced it, or drop the citation.` })
    }
    if (!entry.cases) continue
    for (const c of entry.cases) {
      for (const rule of c.rules) {
        const why = unnameable(rule, issued)
        if (why) findings.push({ file: entry.vectorsFile, line: 1, message: `the case \`${c.id}\` ${why}.` })
      }
    }
    findings.push(...coverageFindings(entry, entries, issued))
  }

  return findings
}
