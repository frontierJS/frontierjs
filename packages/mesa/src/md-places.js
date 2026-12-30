/**
 * md-places.js — where each piece of a compiled Markdown page was written.
 *
 * A `.md` file is rewritten several times before Markdown reads it, rebuilt as
 * HTML, and assembled into a Mesa template with a script of its own, so an
 * offset into that template says nothing about the file. Two halves carry it:
 *
 *   rewriter()   — each rewrite before Markdown records its edits, so an offset
 *                  in what Markdown read goes back to one in the file.
 *   markAt() /   — a marker written into the HTML beside each piece says which
 *   readPlaces()   offset of the file follows it; the finished template has them
 *                  taken out and answers for any offset in it.
 */

// A private-use codepoint, as BRACE_ESCAPE in compiler-md.js, so no author text
// can collide with it.
const SIGN = '\uE0F2'
const MARK_SOURCE = `${SIGN}(\\d+)(!?)${SIGN}`
const MARK = new RegExp(MARK_SOURCE, 'g')

/** What a pattern reading the HTML allows before a tag. */
export const MARK_PATTERN = `(?:${SIGN}\\d+!?${SIGN})?`

/** The text after this was copied from `offset` in the file. */
export const markAt = (offset) => `${SIGN}${offset}${SIGN}`

/** The text after this was generated for what stands at `offset`. */
export const markWhole = (offset) => `${SIGN}${offset}!${SIGN}`

export const stripMarks = (text) => text.replace(MARK, '')

/**
 * One pass of replacements over `src`, in order. `done()` answers the new text
 * and `back(offset)`, an offset in it as one in `src`.
 */
export function rewriter(src) {
  const edits = []
  let text = ''
  let from = 0
  return {
    replace(start, end, by) {
      text += src.slice(from, start)
      edits.push({ at: text.length, to: text.length + by.length, start, end })
      text += by
      from = end
    },
    done() {
      const back = (offset) => {
        const edit = edits.findLast((e) => e.at <= offset)
        if (!edit) return offset
        if (offset >= edit.to) return offset - edit.to + edit.end
        return Math.min(edit.start + (offset - edit.at), edit.end)
      }
      return { text: text + src.slice(from), back }
    },
  }
}

const lineStart = (text, i) => text.lastIndexOf('\n', i - 1) + 1

/**
 * Where `text[i]` stands in `file`, for a `text` copied from `file` at `from`.
 * A copy out of a quote or a list has lost what each later line opens with, so
 * past a line break the two are lined up on the first character that is content.
 */
export function follow(file, from, text, i) {
  const breaks = text.slice(0, i).split('\n').length - 1
  if (!breaks) return Math.min(from + i, file.length)
  let line = from
  for (let k = 0; k < breaks; k++) {
    const next = file.indexOf('\n', line)
    if (next < 0) return file.length
    line = next + 1
  }
  const start = lineStart(text, i)
  const written = text.slice(start, i)
  if (file.startsWith(written, line)) return line + written.length
  const indent = /^[ \t]*/.exec(written)[0].length
  const prefix = /^[ \t>]*/.exec(file.slice(line))[0].length
  return Math.min(line + prefix + written.length - indent, file.length)
}

// What the HTML spells in more characters than the file did.
const asInFile = (text) => text.replace(/ data-fjs-loc="[^"]*"/g, '').replaceAll('&#123;', '\\{')

/**
 * The template with its markers taken out, and `at(offset)`: an offset in the
 * result as one in `file`.
 */
export function readPlaces(marked, file) {
  const runs = [{ at: 0, offset: 0, whole: true }]
  let text = ''
  let from = 0
  for (const m of marked.matchAll(MARK)) {
    text += marked.slice(from, m.index)
    runs.push({ at: text.length, offset: Number(m[1]), whole: m[2] === '!' })
    from = m.index + m[0].length
  }
  text += marked.slice(from)
  const at = (offset) => {
    const run = runs.findLast((r) => r.at <= offset)
    if (run.whole) return run.offset
    const copied = asInFile(text.slice(run.at, offset))
    return follow(file, run.offset, copied, copied.length)
  }
  return { text, at }
}
