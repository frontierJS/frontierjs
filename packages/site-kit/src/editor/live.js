// src/editor/live.js — a change shown on the page before it is saved (`FJS-D1399`).
//
// Words only: the preview carries no compiler, so an element changes only when
// the new words render as plain text the way the old ones did, and only an
// element that already shows the old words, as its whole text or as its one
// text node beside child elements. Anything else waits for the preview
// to rebuild, and is counted as waiting so the editor can say so rather than
// show a guess.

import { isKickerText, marksText } from '../../config/prose.js'
import { LOC, OURS } from './pick.js'

// Markdown that makes something other than plain words: inline syntax anywhere
// (emphasis, code, a link, raw HTML, a Mesa expression, an entity, an
// autolink), or a block's opening marker at the start of a line.
const INLINE = /[*_`[\]<{}\\~]|&#?\w+;|https?:\/\/|www\./
const OPENS  = /^(?: {4}|\t|\s*(?:[#=|>]|[-+*](?:\s|$)|\d+[.)](?:\s|$)))/m

/** Text as a page shows it: whitespace collapsed. */
export const words = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/** Whether prose `next` renders as plain words in the element `old` rendered as. */
export const plainSwap = (old, next) =>
  !INLINE.test(next) && !OPENS.test(next) && !marksText(next) && isKickerText(words(old)) === isKickerText(words(next))

// The editor's styles live in its shadow root and cannot reach the page, so
// the rule hiding the words under the inline textarea is adopted by the page.
const UNDER = 'data-fjs-editor-under'
let underSheet

/** Hides `el`'s words while a textarea lies over them, or shows them again. */
export function hideWords(el, on) {
  if (!underSheet) {
    underSheet = new CSSStyleSheet()
    underSheet.replaceSync(`[${UNDER}], [${UNDER}] * { color: transparent !important; -webkit-text-fill-color: transparent !important; text-shadow: none !important }`)
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, underSheet]
  }
  el.toggleAttribute(UNDER, on)
}

const quoted = (v) => v.replace(/["\\]/g, '\\$&')

/**
 * Where an element shows `old` as words a swap may replace: the element itself
 * when it is a leaf showing them, or, when it holds child elements, its one
 * direct text node showing them (`<h3><span>02</span>Tell us</h3>`), so the
 * children stay. Null when no text node, or more than one, shows them.
 * @param {Element} el
 * @param {string} old
 * @returns {Element | Text | null}
 */
export function wordsIn(el, old) {
  if (!el.children.length) return words(el.textContent) === old ? el : null
  const own = [...el.childNodes].filter((n) => n.nodeType === 3 && words(n.textContent) === old)
  return own.length === 1 ? own[0] : null
}

// The leaves a change is shown in: stamped by `loc` exactly, or at `path:line`,
// and showing the old words now. The preview is the draft as of its last
// build, so a line a save has since moved still lands when one element in the
// file shows those words.
function leaves({ loc, path, line, old }) {
  const all = (sel) => [...document.querySelectorAll(sel)]
    .filter((el) => !el.closest(OURS)).map((el) => wordsIn(el, old)).filter(Boolean)
  if (loc) return all(`[${LOC}="${quoted(loc)}"]`)
  const at = all(`[${LOC}^="${quoted(`${path}:${line}:`)}"]`)
  if (at.length) return at
  const anywhere = all(`[${LOC}^="${quoted(`${path}:`)}"]`)
  return anywhere.length === 1 ? anywhere : []
}

/**
 * What the page shows of the changes being typed. `show` replaces whatever it
 * showed before; `keep` lets the shown words stay once they are saved;
 * `restore` puts the page back.
 */
export function liveWords() {
  const was = new Map()
  const restore = () => {
    // An element or a text node: either takes its words back the same way.
    for (const [el, text] of was) el.textContent = text
    was.clear()
  }
  return {
    /**
     * @param {{ loc?: string, path?: string, line?: number, old: string, next: string, plain?: boolean }[]} changes
     * @returns {number} how many wait for the rebuild
     */
    show(changes) {
      restore()
      let waiting = 0
      for (const c of changes) {
        const els = c.plain === false ? [] : leaves(c)
        if (!els.length) waiting++
        for (const el of els) { was.set(el, el.textContent); el.textContent = c.next }
      }
      return waiting
    },
    keep() { was.clear() },
    restore,
  }
}

/**
 * Whether the preview serves a save yet, read off `drafts.list`'s preview for
 * the draft each time it is polled: `building`, `ready` or `failed`. A refresh
 * before `ready` shows the page without the change, which reads as lost.
 *
 * A save queues its commit, but a build already running finishes first and
 * reports `ready` on the head before it; so a commit seen before the save's
 * own is older, and only a build of the save's commit, or of one seen after
 * it, has the change.
 * @param {string} saved the commit the save answered with
 * @returns {(preview: { state: string, commit: string, built: string | null } | null) => 'building' | 'ready' | 'failed'}
 */
export function rebuildOf(saved) {
  const older = new Set()
  let seen = false
  const past = (c) => c === saved || (seen && !older.has(c))
  return (p) => {
    if (!p) return 'building'
    if (p.commit === saved) seen = true
    else if (!seen) older.add(p.commit)
    if (p.state === 'ready' && p.built === p.commit && past(p.built)) return 'ready'
    if (p.state === 'failed' && past(p.commit)) return 'failed'
    return 'building'
  }
}

// A front-matter line: the page shows its value, not the key.
const KEYED   = /^\s*[\w-]+:\s+(.*)$/
const unquote = (v) => /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v

// A raw-HTML line (`<p class="gold-text">…</p>`) whose tags did not change and
// whose words changed in one place: the page shows those words alone, in the
// element the tags make, so they are what is compared and swapped. Without
// this every ask on such a line waits for the rebuild.
const TAG = /(<[^>]*>)/
function innerWords(was, now) {
  const a = was.split(TAG)
  const b = now.split(TAG)
  if (a.length < 3 || a.length !== b.length) return null
  if (a.some((s, i) => i % 2 && s !== b[i])) return null
  const moved = a.map((s, i) => i).filter((i) => a[i] !== b[i])
  return moved.length === 1 ? [a[moved[0]], b[moved[0]]] : null
}

function lineChange(path, was, now) {
  const a = KEYED.exec(was.text)
  const b = KEYED.exec(now)
  const [old, next] = a && b ? [unquote(a[1]), unquote(b[1])] : innerWords(was.text, now) ?? [was.text, now]
  return { path, line: was.line, old: words(old), next: words(next), plain: plainSwap(old, next) }
}

/**
 * The lines a file's diff changed, each placed at its line in the file the
 * preview was built from. A run of removed lines followed by as many added
 * ones pairs line for line; any other run (a line added or removed alone) is
 * one change the page cannot place.
 * @param {string} path
 * @param {string} hunks the file's unified diff from its first `@@`
 * @returns {{ changes: { path: string, line: number, old: string, next: string, plain: boolean }[], unplaced: number }}
 */
export function hunkChanges(path, hunks) {
  const changes = []
  let unplaced = 0
  let line = 0
  let dels = []
  let adds = []
  const flush = () => {
    if (dels.length && dels.length === adds.length) dels.forEach((d, i) => changes.push(lineChange(path, d, adds[i])))
    else if (dels.length || adds.length) unplaced++
    dels = []; adds = []
  }
  for (const l of String(hunks ?? '').split('\n')) {
    const at = /^@@ -(\d+)/.exec(l)
    if (at) { flush(); line = Number(at[1]); continue }
    if (!line || l.startsWith('\\')) continue
    if (l[0] === '-') { if (adds.length) flush(); dels.push({ line, text: l.slice(1) }); line++ }
    else if (l[0] === '+') adds.push(l.slice(1))
    else { flush(); line++ }
  }
  flush()
  return { changes, unplaced }
}

/** A body's blocks, the runs of non-blank lines, each with the 0-based line it opens on. */
export function blocks(body) {
  const out = []
  body.split('\n').forEach((text, index) => {
    if (!text.trim()) return
    const last = out.at(-1)
    if (last && last.end === index - 1) { last.text += '\n' + text; last.end = index }
    else out.push({ index, end: index, text })
  })
  return out
}

/**
 * The blocks that changed between two bodies. The blocks the two share at the
 * start and at the end are the same ones; between them, equal counts pair
 * block for block, and anything else (a block added, removed, split or joined)
 * is one change the page cannot place.
 * @returns {{ changes: { index: number, old: string, next: string }[], unplaced: number }}
 */
export function changedBlocks(before, after) {
  const a = blocks(before)
  const b = blocks(after)
  let head = 0
  while (head < a.length && head < b.length && a[head].text === b[head].text) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail].text === b[b.length - 1 - tail].text) tail++
  const was = a.slice(head, a.length - tail)
  const now = b.slice(head, b.length - tail)
  if (was.length !== now.length) return { changes: [], unplaced: 1 }
  return { changes: was.map((w, i) => ({ index: w.index, old: w.text, next: now[i].text })), unplaced: 0 }
}
