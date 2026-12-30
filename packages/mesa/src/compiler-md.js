/**
 * @frontierjs/mesa-compiler-md — Markdown + frontmatter compiler for Mesa.
 *
 * Compiles a .md file to the same output as compile() from compiler.js.
 * Returns the same ctx shape plus ctx.frontmatter, ctx.layout, ctx.markdownHTML.
 *
 * Pipeline:
 *   1. Parse frontmatter (--- block)
 *   2. Extract <script> block if present
 *   3. Protect Mesa block directives with HTML comment placeholders
 *      (Mesa components pass through naturally via allowDangerousHtml)
 *   4. Run unified / remark-gfm / rehype
 *   5. Restore placeholders
 *   6. Reconstruct as .mesa source and feed to compile()
 */

import { parse as parseModule } from 'acorn'
import { glow }        from '@frontierjs/toolbelt/glow'
import { frontmatterPositions, parseFrontmatter, splitFrontmatter } from '@frontierjs/toolbelt/frontmatter'
import { closingBrace, compile, locFileOf, makeLocator, parseText } from './compiler.js'
import { MARK_PATTERN, follow, markAt, markWhole, readPlaces, rewriter, stripMarks } from './md-places.js'
import { TARGETS } from './host/targets.js'
import { missingPeer } from './optional-peer.js'

const MD = 'Compiling a .md file'
const MD_PEERS = 'unified remark-parse remark-gfm remark-rehype rehype-slug rehype-stringify'
const [{ unified }, { default: remarkParse }, { default: remarkGfm }, { default: remarkRehype },
  { default: rehypeSlug }, { default: rehypeStringify }] = await Promise.all([
  import('unified').catch(missingPeer('unified', MD, MD_PEERS)),
  import('remark-parse').catch(missingPeer('remark-parse', MD, MD_PEERS)),
  import('remark-gfm').catch(missingPeer('remark-gfm', MD, MD_PEERS)),
  import('remark-rehype').catch(missingPeer('remark-rehype', MD, MD_PEERS)),
  import('rehype-slug').catch(missingPeer('rehype-slug', MD, MD_PEERS)),
  import('rehype-stringify').catch(missingPeer('rehype-stringify', MD, MD_PEERS)),
])

// ─── Script block ─────────────────────────────────────────────────────────────

// A `.md` body is content. Exactly one <script> may appear in it and it must be
// the first thing after the frontmatter — that one is the component's instance
// script, and nothing else is code.
//
// The match used to be unanchored: the FIRST <script> found anywhere, at any
// depth, in any paragraph, was hoisted into the component factory and deleted
// from the output. A static build then imported that module under Bun with full
// filesystem, network and `process` access, and the page it produced looked
// clean. Any pipeline prerendering authored or imported Markdown — a docs
// directory, a CMS export, a contributed post — executed it.
const LEADING_SCRIPT_RE = /^\s*<script([^>]*)>[\s\S]*?<\/script>/
const ANY_SCRIPT_RE     = /<script([^>]*)>[\s\S]*?<\/script>/gi

// `type` says whether a browser would run the block, but Mesa's compiler parses
// whatever <script> it finds as JavaScript regardless. So a non-JS type is not a
// safe passenger either — `<script type="application/ld+json">` left in the body
// reaches the compiler and dies as a script parse error somewhere further down.
// One rule covers both: a `.md` body carries no <script> but the leading one,
// and that one has to be JavaScript.
const JS_SCRIPT_TYPES = new Set([
  '', 'module', 'text/javascript', 'application/javascript',
  'text/ecmascript', 'application/ecmascript',
])

function scriptTypeOf(attrs) {
  const m = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || '')
  return (m ? (m[1] ?? m[2] ?? m[3]) : '').trim().toLowerCase()
}

function refusal(attrs, why) {
  return `<script${attrs}> in a Markdown body: ${why}. A .md carries one leading ` +
    '<script> block, which is the component\'s script; put anything else in a ' +
    'layout or a .mesa component.'
}

/**
 * Extract the leading <script> block from a Markdown body.
 *
 * Returns { script, body, errors } — `errors` names every <script> refused, and
 * a refused block is removed from the body so it can neither run nor reach the
 * Mesa compiler as a second script.
 */
function extractScript(body) {
  const errors = []
  let script   = ''
  let rest     = body

  const lead = LEADING_SCRIPT_RE.exec(body)
  if (lead) {
    rest = body.slice(lead[0].length)
    if (JS_SCRIPT_TYPES.has(scriptTypeOf(lead[1]))) {
      script = lead[0].trimStart()
    } else {
      errors.push(refusal(lead[1], 'a leading block is compiled as JavaScript, so it may not declare another type'))
    }
  }

  const spans = rest.search(ANY_SCRIPT_RE) < 0 ? [] : codeSpans(rest)
  return { script, body: refuseScripts(rest, spans, errors), errors, bodyStart: lead ? lead[0].length : 0 }
}

/**
 * Remove every <script> that starts outside `spans`, naming each in `errors`.
 *
 * A match that starts in a code span resumes after THAT SPAN, not after the
 * match: a sample holding only `<script>` pairs with the next `</script>` in the
 * file, and stepping over the pair would step over a live block. `<Script>` is
 * a component as it is in a `.mesa` file, and only its opening tag is stepped
 * over; any other casing is the HTML element.
 */
function refuseScripts(src, spans, errors) {
  const re = new RegExp(ANY_SCRIPT_RE)
  let out  = ''
  let from = 0
  for (let m; (m = re.exec(src));) {
    const code = spans.find(([start, end]) => m.index >= start && m.index < end)
    if (code) {
      re.lastIndex = code[1]
      continue
    }
    if (m[0].startsWith('<Script')) {
      re.lastIndex = m.index + '<Script'.length
      continue
    }
    errors.push(refusal(m[1], 'only the block before any content is the component\'s script'))
    out += src.slice(from, m.index)
    from = re.lastIndex
  }
  return out + src.slice(from)
}

/**
 * The `[start, end]` offsets of the fenced, indented and inline code in a body,
 * as the Markdown parser reads them. A pattern for a fence would disagree with
 * the parser somewhere, and each disagreement is a script that runs (FJS-834).
 */
function codeSpans(body) {
  return spansOf(body, ['code', 'inlineCode'])
}

function spansOf(body, types) {
  const spans = []
  const walk = (node) => {
    if (types.includes(node.type))
      spans.push([node.position.start.offset, node.position.end.offset])
    for (const child of node.children ?? []) walk(child)
  }
  walk(unified().use(remarkParse).use(remarkGfm).parse(maskRawNames(body).src))
  return spans
}

/**
 * In the developer's script block, `export const name` and `export let name`
 * without initializers are valid Mesa but invalid JS (acorn rejects const).
 * Add `= undefined` so the Mesa compiler can parse them.
 */
function fixUninitialized(script) {
  return script.replace(
    /\b(export\s+(?:const|let|var)\s+[a-zA-Z_$][a-zA-Z0-9_$]*)(\s*(?:[,;\n]|$))/g,
    (m, decl, end) => {
      // Skip if it already has an initializer ( = something )
      if (/=/.test(m)) return m
      return `${decl} = undefined${end}`
    }
  )
}

// ─── Placeholder system ───────────────────────────────────────────────────────

// Block-level Mesa directives get wrapped in <p> by remark.
// Replace them with HTML comments (block-level, preserved by rehype).
// Inline expressions ({title}, {count}, etc.) survive Markdown intact.

const PLACEHOLDER_RE = /<!--MESA:(\d+)(?:\n[ \t]*\.)*-->/g

// What a filler line opens with, or it leaves the list item or quote around it.
const LINE_LEAD = /^[ \t]*(?:(?:>|(?:[-*+]|\d+[.)])(?=[ \t]))[ \t]*)*/
const lineLead = (src, at) =>
  LINE_LEAD.exec(src.slice(src.lastIndexOf('\n', at - 1) + 1, at))[0].replace(/[^>\t]/g, ' ')

// A held piece inside a quote carries the quote's `>` on each later line.
const unquoted = (text, lead) => {
  const depth = lead.split('>').length - 1
  return depth ? text.replace(new RegExp(`\\n(?:[ \\t]*>[ \\t]?){0,${depth}}`, 'g'), '\n') : text
}

// A brace spelled as an entity is decoded by Markdown into a live `{path}`.
const WRITTEN_BRACE = /\\\{|&(?:#0*123|#[xX]0*7[bB]|lbrace|lcub);/g

// `at` answers an offset in the body as one in the file. `places` holds, for
// each entry of `map`, where it starts and ends there.
function protect(body, at, stamp) {
  const map = []
  const places = []
  const back = []
  const toFile = (offset) => at(back.reduceRight((o, step) => step(o), offset))
  const step = ({ text, back: undo }) => { back.push(undo); return text }
  // A held element spans as many lines as it was written on, or every
  // `data-fjs-loc` below it names a line above its own. No line is left blank:
  // inside a paragraph a blank one ends the comment.
  const store = (s, start, end, lead = '') => {
    const i = map.length
    map.push(unquoted(s, lead))
    places.push([toFile(start), toFile(end)])
    return `<!--MESA:${i}${`\n${lead}.`.repeat(s.split('\n').length - 1)}-->`
  }

  const escapes = rewriter(body)
  let samples = null
  for (const m of body.matchAll(WRITTEN_BRACE)) {
    // In code an entity is a sample, shown as written.
    if (m[0][0] === '&') {
      samples ??= codeSpans(body)
      if (samples.some(([start, end]) => m.index >= start && m.index < end)) continue
    }
    escapes.replace(m.index, m.index + m[0].length, BRACE_ESCAPE)
  }
  const masked = maskRawNames(step(escapes.done()))
  let src = step(holdTags(masked.src, store, stamp && ((text, start) => stampRawTags(text, (i) => stamp(toFile(start + i))))))

  // Block-level directives: lines whose trimmed content is ONLY a Mesa directive.
  // These are: {#if ...}, {:else}, {:else if ...}, {/if},
  //            {#each ...}, {/each}, {#await ...}, {:then ...}, {:catch ...}, {/await},
  //            {#snippet ...}, {/snippet}, {@html ...}
  // Match the whole line including leading/trailing whitespace.
  src = step(holdDirectiveLines(src, (directive, start, end, lead) => store(asWritten(directive), start, end, lead)))

  const attrs = []
  src = step(protectAttrBraces(src, attrs))
  return { protected: step(maskDirectives(src)), map, places, attrs, names: masked.names, toFile }
}

// Inside an expression `\\{` is JavaScript's, not the escape for a literal brace.
const asWritten = (code) => code.split(BRACE_ESCAPE).join('\\{')

// The end is the expression's own: `{#each items as { id } (id)}` holds a brace.
const DIRECTIVE_LINE = /^[ \t]*(?=\{[#/:@])/gm

function holdDirectiveLines(src, hold) {
  const out = rewriter(src)
  let from = 0
  let comments = null
  let items = null
  const within = (spans, i) => spans.some(([start, end]) => i >= start && i < end)
  for (const m of src.matchAll(DIRECTIVE_LINE)) {
    const start = m.index + m[0].length
    if (start < from) continue
    // A placeholder is a comment, and its `-->` would close the one around it.
    comments ??= src.includes('<!--') ? commentSpans(src, codeSpans(src)) : []
    if (within(comments, start)) continue
    const end = braceEnd(src, start)
    if (end < 0 || !/^[ \t]*(?:\r?\n|$)/.test(src.slice(end))) continue
    from = end + /^[ \t]*/.exec(src.slice(end))[0].length
    // Inside a list item the indent is what keeps the line in it. Outside one,
    // four spaces would make the placeholder a code block.
    items ??= m[0] ? spansOf(src, ['listItem']) : null
    const indented = m[0] && within(items, start)
    out.replace(indented ? start : m.index, from, hold(src.slice(start, end), start, end, indented ? m[0] : ''))
  }
  return out.done()
}

function restore(src, { map, places, attrs, names }) {
  src = hoistEachLists(src, map)
  src = src.replace(PLACEHOLDER_RE, (_, idx) => {
    const text = map[Number(idx)]
    if (text === undefined) return ''
    const [start, end] = places[Number(idx)]
    return markAt(start) + text + markAt(end)
  })
  // A list item's indent is gone by now, so a filler line is matched with any.
  for (const { token, lines, text } of attrs) {
    src = src.replace(new RegExp(`${token}(?:(?:\\n[ \\t]*:){${lines}})?`, 'g'), () => text)
  }
  return unmaskDirectives(unmaskNames(src, names))
}

// A directive inside a line of prose (`Hi {#if a && b}yes{/if}`) stays in the
// text Markdown reads, which escaped its `&` and `<` and read `a*b*c` as
// emphasis, so Mesa was handed an expression nobody wrote. Each such character
// crosses the Markdown step as a Unicode noncharacter, one for one, so columns
// are still the file's. Code keeps its characters: there the text is a sample.
const DIRECTIVE_OPEN = /\{[#:@][a-z]/g
const MARKDOWN_CHARS = '&<*_~|\\`[]@:.{'
const MASKED_IN_DIRECTIVE = /\uE0F1MESA_LBRACE\uE0F1|[&<*_~|\\`[\]@:.]/g
const MASKED_CHAR = /[\uFDD0-\uFDDD]/g
const maskChar = (c) => String.fromCharCode(0xFDD0 + MARKDOWN_CHARS.indexOf(c))

function maskDirectives(src) {
  const out = rewriter(src)
  if (src.search(DIRECTIVE_OPEN) < 0) return out.done()
  const code = codeSpans(src)
  let from = 0
  for (const m of src.matchAll(DIRECTIVE_OPEN)) {
    if (m.index < from || code.some(([start, end]) => m.index >= start && m.index < end)) continue
    const end = braceEnd(src, m.index)
    if (end < 0) continue
    const text = src.slice(m.index + 2, end)
    if (/\n[ \t]*\n/.test(text)) continue
    for (const e of text.matchAll(MASKED_IN_DIRECTIVE)) {
      const start = m.index + 2 + e.index
      out.replace(start, start + e[0].length, e[0] === BRACE_ESCAPE ? maskChar('\\') + maskChar('{') : maskChar(e[0]))
    }
    from = end
  }
  return out.done()
}

function unmaskDirectives(src) {
  return src.replace(MASKED_CHAR, (c) => MARKDOWN_CHARS[c.charCodeAt(0) - 0xFDD0])
}

// CommonMark reads `<script>`, `<style>`, `<pre>` and `<textarea>` in any case,
// so a component of that name opened a raw block and every line after it reached
// the page as source (FJS-5019). Each crosses the Markdown step under a name of
// the same width, so offsets and columns are still the file's. A dot is no part of
// a CommonMark tag name either, so `<Tabs.Panel>` was printed as text.
const RAW_NAME = /(<\/?)(Script|Style|Pre|Textarea|[A-Z]\w*(?:\.\w+)+)(?=[\s/>])/g

function maskRawNames(src) {
  const names = new Map()
  let n = 0
  const aliasOf = (name) => {
    let alias
    do alias = 'Z' + (n++).toString(36).padStart(name.length - 1, 'x')
    while (src.includes(alias))
    names.set(name, alias)
    return alias
  }
  return { src: src.replace(RAW_NAME, (_, open, name) => open + (names.get(name) ?? aliasOf(name))), names }
}

function unmaskNames(src, names) {
  for (const [name, alias] of names) src = src.split(alias).join(name)
  return src
}

// Two tags Markdown misreads, rewritten outside code and comments.
//   `<mesa:head>`  — a colon is no part of a CommonMark tag name, so it was an
//                    autolink: a link on the page and nothing in the head
//                    (FJS-5003). The whole element is held aside.
//   `<slot></slot>` — a pair alone on its line is a paragraph where `<slot />`
//                    is not, and so is `<Card></Card>` (FJS-5014). An empty pair
//                    becomes its self-closed spelling.
const HELD_TAG = /<\/?mesa:[\w-]+|^[ \t]*<(?:slot|[A-Z][\w.]*)(?=[\s>])/gm
const COMMENT_RE = /<!--[\s\S]*?-->/g

function commentSpans(src, code) {
  return [...src.matchAll(COMMENT_RE)]
    .filter((m) => !code.some(([start, end]) => m.index >= start && m.index < end))
    .map((m) => [m.index, m.index + m[0].length])
}

function holdTags(src, store, stamp) {
  const out = rewriter(src)
  if (src.search(HELD_TAG) < 0) return out.done()
  const code = codeSpans(src)
  const within = (spans, i) => spans.find(([start, end]) => i >= start && i < end)
  const inert = [...code, ...commentSpans(src, code)]
  // Closing tags of elements whose Markdown content is left to be converted.
  const closers = new Set()

  const re = new RegExp(HELD_TAG)
  for (let m; (m = re.exec(src));) {
    const start = m.index + m[0].indexOf('<')
    const skip = within(inert, start)
    if (skip) {
      re.lastIndex = Math.max(skip[1], re.lastIndex)
      continue
    }
    const name = m[0].trim().slice(1)
    if (name.startsWith('/')) {
      if (!closers.has(start)) continue
      const end = src.indexOf('>', start) + 1
      out.replace(start, end, store(src.slice(start, end), start, end, lineLead(src, start)))
      continue
    }
    const tag = scanTag(src, re.lastIndex)
    if (!tag) continue
    const closed = src[tag.end - 2] === '/'
    let element = closed ? null : name
    // A blank line after the opening tag sets the content apart as Markdown, as
    // it does in a <div>. A head holds no Markdown.
    if (element && name.startsWith('mesa:') && name !== 'mesa:head' && /^[ \t\r]*\n[ \t>]*\n/.test(src.slice(tag.end))) {
      const close = closeOf(src, tag.end, name)
      if (close) {
        closers.add(src.lastIndexOf('</', close - 1))
        element = null
      }
    }
    const edit = name.startsWith('mesa:')
      ? heldElement(src, start, tag.end, element, store, stamp)
      : closed ? null : selfClosed(src, start, tag.end, name)
    if (!edit) continue
    out.replace(start, edit.end, edit.text)
    re.lastIndex = edit.end
  }
  return out.done()
}

// The end of the closing tag that pairs with an opening one: the first of the
// same name closes a nested element.
function closeOf(src, from, name) {
  const pair = new RegExp(`<(/?)${name}(?=[\\s/>])`, 'g')
  pair.lastIndex = from
  let depth = 1
  for (let m; (m = pair.exec(src));) {
    const tag = scanTag(src, pair.lastIndex)
    if (!tag) continue
    pair.lastIndex = tag.end
    if (m[1]) depth--
    else if (src[tag.end - 2] !== '/') depth++
    if (!depth) return tag.end
  }
  return null
}

// With no closing tag the opening one is held alone, and Mesa names it unclosed.
function heldElement(src, start, tagEnd, name, store, stamp) {
  const end = name ? closeOf(src, tagEnd, name) ?? tagEnd : tagEnd
  const text = src.slice(start, end)
  return { end, text: store(stamp ? stamp(text, start) : text, start, end, lineLead(src, start)) }
}

function selfClosed(src, start, tagEnd, name) {
  const close = /[ \t]*<\/([\w.]+)[ \t]*>(?=[ \t\r]*(?:\n|$))/y
  close.lastIndex = tagEnd
  if (close.exec(src)?.[1] !== name) return null
  return { end: close.lastIndex, text: src.slice(start, tagEnd - 1).trimEnd() + ' />' }
}

// Markdown is converted before the loop exists, so `- {tag}` in a `{#each}`
// body is one item remark wraps in its own list, and every iteration repeated
// the list (FJS-4299). A body that is exactly one list is moved inside it, so
// the iterations write items into one list. A body with an `{:else}` or more
// than the list stays as written: the else branch is not an item.
const EACH_LIST_RE = /<!--MESA:(\d+)(?:\n[ \t]*\.)*-->\s*(?:\uE0F2\d+!\uE0F2)?<(ul|ol)(\s[^>]*)?>/g
const EACH_END_RE = /^\s*<!--MESA:(\d+)(?:\n[ \t]*\.)*-->/

function hoistEachLists(src, map) {
  EACH_LIST_RE.lastIndex = 0
  let m
  while ((m = EACH_LIST_RE.exec(src))) {
    if (!map[Number(m[1])]?.startsWith('{#each')) continue
    const tag = m[2]
    const bodyStart = m.index + m[0].length
    const close = listCloseOf(src, tag, bodyStart)
    if (close < 0) continue
    const after = close + `</${tag}>`.length
    const end = EACH_END_RE.exec(src.slice(after))
    if (!end || !/^\{\/each\s*\}$/.test(map[Number(end[1])] ?? '')) continue
    const open = `<${tag}${m[3] ?? ''}>`
    src = src.slice(0, m.index)
      + `${open}\n<!--MESA:${m[1]}-->` + src.slice(bodyStart, close) + `<!--MESA:${end[1]}-->\n</${tag}>`
      + src.slice(after + end[0].length)
    EACH_LIST_RE.lastIndex = m.index + open.length
  }
  return src
}

function listCloseOf(src, tag, from) {
  const re = new RegExp(`<(/?)${tag}(?:\\s[^>]*)?>`, 'g')
  re.lastIndex = from
  let depth = 1, m
  while ((m = re.exec(src))) if (!(depth += m[1] ? -1 : 1)) return m.index
  return -1
}

// CommonMark reads a tag only when every attribute is one it knows, and
// `{count}`, `{...props}` or an unquoted `={a + b}` is not, so the whole tag
// was escaped to prose and a component rendered as its own source (FJS-4261).
// Each such brace crosses the Markdown step as names CommonMark accepts, one
// per line it spans, so a line after it is still the file's. Block syntax
// is read before inline HTML, so a filler line of whitespace ends the
// paragraph and one of `___` is a rule; `:` starts no block.
const TAG_START = /<[A-Za-z][\w.:-]*/g

function protectAttrBraces(src, attrs) {
  const out = rewriter(src)
  let code = null
  TAG_START.lastIndex = 0
  for (let m; (m = TAG_START.exec(src));) {
    // A tag in code is a sample Markdown escapes. Held aside, its braces came
    // back unescaped and were live markup in the page.
    code ??= codeSpans(src)
    const sample = code.find(([start, end]) => m.index >= start && m.index < end)
    if (sample) {
      TAG_START.lastIndex = Math.max(sample[1], TAG_START.lastIndex)
      continue
    }
    const tag = scanTag(src, TAG_START.lastIndex)
    if (!tag) continue
    const indent = lineLead(src, m.index)
    for (const [start, end] of tag.odd) {
      const text = asWritten(src.slice(start, end))
      if (src[start - 1] === '=' && !/[\s"'=<>`]/.test(text)) continue
      const token = `:mesa-${attrs.length}:`
      const lines = unquoted(text, indent).split('\n')
      attrs.push({ token, lines: lines.length - 1, text: lines.join('\n') })
      out.replace(start, end, token + `\n${indent}:`.repeat(lines.length - 1))
    }
    TAG_START.lastIndex = tag.end
  }
  return out.done()
}

// The attribute names and `{…}` values of one tag that CommonMark cannot read, or null where no tag closes before a
// blank line — CommonMark reads none across one, so neither does this.
function scanTag(src, j) {
  const odd = []
  let quote = null
  for (; j < src.length; j++) {
    const c = src[j]
    if (c === '\n' && /^[ \t]*(\n|$)/.test(src.slice(j + 1, j + 80))) return null
    if (quote) { if (c === quote) quote = null; continue }
    if (c === '"' || c === "'") quote = c
    else if (c === '<') return null
    else if (c === '>') return { end: j + 1, odd }
    else if (c === '{') {
      const end = braceEnd(src, j)
      if (end < 0) return null
      odd.push([j, end])
      j = end - 1
    } else if (/\s/.test(src[j - 1]) && !/[\s/=]/.test(c)) {
      // `onclick|once`, `mask({'99/99'})`, `--gap`
      const end = nameEnd(src, j)
      if (!/^[a-zA-Z_:][\w.:-]*$/.test(src.slice(j, end))) odd.push([j, end])
      j = end - 1
    }
  }
  return null
}

function nameEnd(src, j) {
  let depth = 0
  for (; j < src.length; j++) {
    const c = src[j]
    if (c === '{') {
      const end = braceEnd(src, j)
      if (end < 0) return j
      j = end - 1
    } else if (c === '(') depth++
    else if (c === ')') depth--
    else if (depth <= 0 && /[\s=>/"'<]/.test(c)) return j
  }
  return j
}

// The offset past the `}` that closes the `{` at `j`, or -1, as `.mesa` reads it.
const braceEnd = (src, j) => closingBrace(src, j + 1) + 1 || -1

// ─── Markdown processor ───────────────────────────────────────────────────────

// Default (no user plugins) — singleton for performance. What belongs to one
// file (`file.data`) reaches the last plugin through the file.
const _defaultProcessor = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(holdUrlPaths)
  .use(remarkRehype, { allowDangerousHtml: true })
  .use(restoreUrlPaths)
  .use(slugHeadings)
  .use(placeNodes)
  .use(rehypeStringify, { allowDangerousHtml: true })

// remarkRehype percent-encodes a link's or an image's URL, braces included, so
// `[x](/u/{id})` was served as `/u/%7Bid%7D`. Each `{path}` is held behind a
// plain word while the rest is encoded. A brace that opens no path, and an
// escaped one, stay characters of the URL, as they do in prose (FJS-D213).
const URL_HOLD = /MESAURLPATH(\d+)X/g

function holdUrlPaths() {
  return (tree, file) => {
    const held = file.data.urlPaths = []
    const walk = (node) => {
      // An attribute takes any expression, and a title or alt is prose.
      for (const key of ['title', 'alt']) if (node[key]?.includes('{')) node[key] = proseBraces(node[key])
      if (node.url) {
        node.url = parseText(node.url.split(BRACE_ESCAPE).join('%7B'), { pathOnly: true }).parts
          .map((p) => (p.type === 'exp' ? `MESAURLPATH${held.push(p.value) - 1}X` : p.value)).join('')
      }
      node.children?.forEach(walk)
    }
    walk(tree)
  }
}

const proseBraces = (text) => parseText(text, { pathOnly: true }).parts
  .map((p) => (p.type === 'exp' ? `{${p.value}}` : p.value.split('{').join(BRACE_ESCAPE))).join('')

function restoreUrlPaths() {
  return (tree, file) => {
    const held = file.data.urlPaths
    const walk = (node) => {
      for (const name of ['href', 'src']) {
        const url = node.properties?.[name]
        if (typeof url === 'string') node.properties[name] = url.replace(URL_HOLD, (_, i) => `{${held[i]}}`)
      }
      node.children?.forEach(walk)
    }
    if (held.length) walk(tree)
  }
}

// rehypeSlug slugs the Markdown text, and Mesa fills `{path}` in later, so an
// interpolated heading was served with its variable name as the id
// (`see-how-company_name-can-help-you`) over words the reader sees differently
// (FJS-1500). Such a heading has no static slug and gets no id. rehypeSlug skips
// a heading that has one, so the held heading is given a placeholder for its
// run, which also keeps it from taking a slug a later duplicate would then miss.
// An escaped brace and a masked name are sentinels here, which would otherwise
// be slugged.
const HELD_ID = 'mesa-held-heading'
const HEADING = /^h[1-6]$/

function slugHeadings() {
  const slug = rehypeSlug()
  return (tree, file) => {
    const names = file.data.maskedNames ?? new Map()
    const held = []
    const swapped = []
    const walk = (node, inCode, heading) => {
      if (node.type === 'text' && heading) {
        if (!inCode && parseText(node.value, { pathOnly: true }).parts.some((p) => p.type === 'exp')) held.push(heading)
        const read = unmaskDirectives(unmaskNames(node.value.split(BRACE_ESCAPE).join('{'), names))
        if (read !== node.value) {
          swapped.push([node, node.value])
          node.value = read
        }
      }
      const isHeading = node.type === 'element' && HEADING.test(node.tagName)
      for (const child of node.children ?? []) {
        walk(child, inCode || node.tagName === 'code', isHeading ? node : heading)
      }
    }
    walk(tree, false, null)
    for (const h of held) h.properties.id = HELD_ID
    slug(tree)
    for (const h of held) delete h.properties.id
    for (const [node, value] of swapped) node.value = value
  }
}

/**
 * Build a processor with user-supplied remark/rehype plugins inserted
 * after the built-in plugins. User remark plugins run after remarkGfm;
 * user rehype plugins run after slugHeadings.
 *
 * Each entry in remarkPlugins/rehypePlugins is either:
 *   - a function (the plugin itself)
 *   - [plugin, options]  (plugin with options)
 */
function buildProcessor(remarkPlugins = [], rehypePlugins = []) {
  let p = unified()
    .use(remarkParse)
    .use(remarkGfm)

  for (const entry of remarkPlugins) {
    const [plugin, opts] = Array.isArray(entry) ? entry : [entry]
    p = opts !== undefined ? p.use(plugin, opts) : p.use(plugin)
  }

  p = p.use(holdUrlPaths)
       .use(remarkRehype, { allowDangerousHtml: true })
       .use(restoreUrlPaths)
       .use(slugHeadings)

  for (const entry of rehypePlugins) {
    const [plugin, opts] = Array.isArray(entry) ? entry : [entry]
    p = opts !== undefined ? p.use(plugin, opts) : p.use(plugin)
  }

  // Last, so it places what the user's plugins left standing.
  return p.use(placeNodes).use(rehypeStringify, { allowDangerousHtml: true })
}

// The template this Markdown becomes has lines of its own, so a stamp or an
// error naming one sent the reader to the wrong line of the file (FJS-1711,
// FJS-5074). Where a node was written is only known here, from the hast
// positions. A marker goes before everything Mesa can refuse: raw markup, a
// `{` in the text, and an element, which an unclosed tag around it names. Code
// is left alone, since the highlighter reads it and nothing in it is live.
function placeNodes() {
  return (tree, file) => {
    const { toFile, stamp } = file.data
    if (!toFile) return
    const src = String(file.value)
    const start = (node) => node.position?.start?.offset
    const rawAt = (node) => (i) => toFile(follow(src, start(node), node.value, i))

    const place = (node, inCode) => {
      if (node.type === 'element' && start(node) !== undefined && stamp && !isSlot(node.tagName))
        node.properties = { ...node.properties, [LOC_ATTR_PROP]: stamp(toFile(start(node))) }
      if (!node.children) return
      node.children = node.children.flatMap((child) => {
        place(child, inCode || node.tagName === 'code')
        if (start(child) === undefined || inCode || node.tagName === 'code') return [child]
        if (child.type === 'raw') {
          const at = rawAt(child)
          // A held piece is placed where it is put back, and a pattern there
          // reads the comment beside the list after it.
          const mark = child.value.startsWith('<!--MESA:') ? '' : markAt(at(0))
          child.value = mark + (stamp ? stampRawTags(child.value, (i) => stamp(at(i))) : child.value)
        }
        if (child.type === 'text') child.value = markBraces(child, src, toFile)
        // Nothing goes between a pre and its code: the highlighter reads the
        // two as one opening.
        if (child.type !== 'element' || child.tagName === 'code') return [child]
        return [{ type: 'raw', value: markWhole(toFile(start(child))) }, child]
      })
    }
    place(tree, false)
  }
}

// Markdown drops an escape and decodes an entity, so a column inside a text is
// not a column of the file. Each `{` is placed by its count instead; where an
// entity spelled one, the counts differ and the text's own start stands.
function markBraces(node, src, toFile) {
  if (!node.value.includes('{')) return node.value
  const { start, end } = node.position
  const written = [...src.slice(start.offset, end.offset).matchAll(/\{/g)].map((m) => start.offset + m.index)
  const pieces = node.value.split('{')
  if (written.length !== pieces.length - 1) return markWhole(toFile(start.offset)) + node.value
  return pieces.reduce((out, piece, i) => `${out}${markAt(toFile(written[i - 1]))}{${piece}`)
}

// Raw HTML in prose reaches the Mesa compiler as text, so its tags get the
// template's line unless they say otherwise. Each lowercase opening tag is
// stamped with `stampAt(i)`, the place of its `<` in `value`; a component tag
// and a `<slot>` make no element to stamp, and Mesa refuses any attribute on a
// slot, so a preview build of a layout holding one failed. A `>` inside a
// quoted value or a `{}` expression does not end a tag.
function stampRawTags(value, stampAt) {
  let out = ''
  let i = 0
  while (i < value.length) {
    if (value.startsWith('<!--', i)) {
      const end = value.indexOf('-->', i)
      const to = end < 0 ? value.length : end + 3
      out += value.slice(i, to)
      i = to
      continue
    }
    if (value[i] !== '<' || !/[a-z]/.test(value[i + 1] ?? '')) {
      out += value[i++]
      continue
    }
    const name = /^<[a-z][\w:-]*/.exec(value.slice(i))[0]
    let j = i + name.length
    let quote = null
    let depth = 0
    for (; j < value.length; j++) {
      const c = value[j]
      if (quote) { if (c === quote) quote = null }
      else if (c === '"' || c === "'") quote = c
      else if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '>' && depth <= 0) break
    }
    const tag = value.slice(i, j)
    if (isSlot(name.slice(1)) || /\sdata-fjs-loc[=\s>/]/.test(tag + '>')) {
      out += name + value.slice(i + name.length, j)
    } else {
      out += `${name} ${LOC_ATTR_PROP_NAME}="${stampAt(i)}"${value.slice(i + name.length, j)}`
    }
    i = j
  }
  return out
}
const isSlot = (tag) => tag === 'slot' || tag.startsWith('slot:')
const LOC_ATTR_PROP_NAME = 'data-fjs-loc'
const LOC_ATTR_PROP = 'dataFjsLoc'

async function markdownToHTML(src, { remarkPlugins, rehypePlugins, path, names, toFile, stamp } = {}) {
  const hasPlugins = (remarkPlugins?.length ?? 0) + (rehypePlugins?.length ?? 0) > 0
  const processor = hasPlugins ? buildProcessor(remarkPlugins, rehypePlugins) : _defaultProcessor
  // A bare string leaves `file.path` undefined, and a plugin cannot key on the
  // file it is compiling.
  return String(await processor.process({ value: src, data: { maskedNames: names, toFile, stamp }, ...(path ? { path } : {}) }))
}

// Whether a frontmatter key can be declared. `og-image` or `class` written into
// a declaration fails the whole page; such a key is read off `frontmatter`.
const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u

function isBindingName(name) {
  if (!IDENTIFIER.test(name)) return false
  try {
    parseModule(`export const ${name} = 0`, { ecmaVersion: 'latest', sourceType: 'module' })
    return true
  } catch {
    return false
  }
}

// ─── Frontmatter → export declarations ───────────────────────────────────────

// The names the script binds at its top level. A script that does not parse
// declares none here, and compile() reports it.
function declaredNames(script) {
  const names = new Set()
  let body
  try {
    ({ body } = parseModule(script, { ecmaVersion: 'latest', sourceType: 'module' }))
  } catch {
    return names
  }
  const bind = (node) => {
    if (!node) return
    if (node.type === 'Identifier') names.add(node.name)
    else if (node.type === 'ObjectPattern') for (const p of node.properties) bind(p.value ?? p.argument)
    else if (node.type === 'ArrayPattern') for (const el of node.elements) bind(el)
    else if (node.type === 'AssignmentPattern') bind(node.left)
    else if (node.type === 'RestElement') bind(node.argument)
  }
  for (const statement of body) {
    const node = statement.declaration ?? statement
    if (node.type === 'VariableDeclaration') for (const d of node.declarations) bind(d.id)
    else if (node.type === 'ImportDeclaration') for (const spec of node.specifiers) bind(spec.local)
    else bind(node.id)
  }
  return names
}

/**
 * Generate export declarations for frontmatter keys not already declared
 * in the developer's script block.
 * Inlines the actual frontmatter value as the default so the component works
 * standalone (REPL, direct render) without a parent passing props.
 * Declared as const because frontmatter values are immutable.
 */
function frontmatterToExports(fm, innerScript) {
  const declared = declaredNames(innerScript)

  return Object.keys(fm)
    .filter((k) => !declared.has(k) && isBindingName(k))
    .map((k) => `  export const ${k} = ${JSON.stringify(fm[k])}`)
    .join('\n')
}

// `[path, 'content/x.md:7:9']` for each text, number or yes/no the
// frontmatter holds, through `locLines` when the caller rewrote the file first.
function writtenAt(source, config) {
  const file = locFileOf(config)
  if (!file) return []
  return frontmatterPositions(source).map(({ path, line, column }) =>
    [path, `${file}:${config.locLines?.[line - 1] ?? line}:${column}`])
}

// ─── Fenced-code decoding ─────────────────────────────────────────────────────

const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' }
const ENTITY = /&(?:#[xX]([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g

/**
 * HTML-decode a fence body on its way to glow(), which re-encodes what it emits.
 *
 * ONE pass, never a chain of replaces: rehype writes `<` as `&#x3C;` and `&` as
 * `&#x26;`, so decoding the numeric forms first and the named ones second turns
 * a source line that literally reads `&lt;` (`&#x26;lt;` on the wire) into a
 * `<`, and the reader is shown something nobody wrote. A single pass cannot
 * decode its own output.
 */
function decodeEntities(str) {
  return str.replace(ENTITY, (whole, hex, dec, name) => {
    if (hex) return String.fromCodePoint(parseInt(hex, 16))
    if (dec) return String.fromCodePoint(parseInt(dec, 10))
    return name in NAMED ? NAMED[name] : whole
  })
}

// Carries `\{` across the Markdown step, which would otherwise strip the
// backslash as a CommonMark escape and hand Mesa a live `{…}`. A private-use
// codepoint, so no author text can collide with it.
const BRACE_ESCAPE = '\uE0F1MESA_LBRACE\uE0F1'

const LAYOUT_STYLE = new RegExp(
  `<!--[\\s\\S]*?-->|<mesa:head[\\s\\S]*?</mesa:head\\s*>|(${MARK_PATTERN}<style(?=[\\s>])[\\s\\S]*?</style>)`, 'g')

// ─── Layout ───────────────────────────────────────────────────────────────────

// A Vite id can carry a query after the extension.
const MD_BASE_NAME = /([^\\/]+)\.md(?:\?.*)?$/

// A brace or a tag is legal in a file name, and either one inside the literal
// ends the `{…}` it is written in.
const literalOf = (s) =>
  JSON.stringify(s).replace(/[<>{}]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)

/**
 * Wrap a Markdown body in the component its `layout:` names — mdsvex's
 * `layout`, which is how a Markdown block says what it is a block OF.
 *
 * Mesa owns the wrap and the caller owns the NAME: `layouts` maps a name to a
 * file, because where layouts live and which directory wins is a question for
 * the framework compiling the app (Sierra's `markdownLayouts`). Without a map,
 * `layout:` is metadata and nothing is wrapped — as before.
 *
 * The layout is handed every frontmatter key as a prop (the file's own values,
 * or whatever the parent passed over them), the parent's `class` and undeclared
 * attributes, and the body both ways a layout can read one: element children
 * for `<slot />`, the `children` prop for `{@render children?.()}`. Nothing
 * says which protocol a layout speaks, so it gets both (STATIC_RENDERING.md);
 * a `children`-prop layout is warned once that the element children went
 * unrendered, which is the runtime's own check and true.
 *
 * `file` is reserved: the Markdown file's base name, because two files sharing
 * one layout are otherwise indistinguishable to it.
 *
 * @returns {{ layoutImport: string, body: string, layoutError: string|null }}
 */
function wrapInLayout(html, frontmatter, layouts, path) {
  const name = frontmatter.layout
  if (!layouts || typeof name !== 'string' || name === '') {
    return { layoutImport: '', body: html, layoutError: null }
  }

  const file = Object.hasOwn(layouts, name) ? layouts[name] : null
  if (!file) {
    const known = Object.keys(layouts).sort()
    return {
      layoutImport: '',
      body: html,
      layoutError: `layout: ${name} names no layout. ` +
        (known.length ? `Known: ${known.join(', ')}.` : 'No layout directory holds any file.') +
        ' Write `layout: false` for a file that has none.',
    }
  }

  if (Object.hasOwn(frontmatter, 'file')) {
    return {
      layoutImport: '',
      body: html,
      layoutError: `frontmatter key \`file\`${path ? ` in ${path}` : ''}: ` +
        "`file` is the reserved prop a layout receives for the Markdown file's name. Rename the key.",
    }
  }

  // Mesa takes a <style> at the top level only, and the body is about to be inside
  // a snippet. One in the page's <mesa:head> stays there.
  const styles = []
  const content = html.replace(LAYOUT_STYLE, (m, style) => {
    if (!style) return m
    styles.push(m)
    return ''
  })

  const props = Object.keys(frontmatter)
    .filter((k) => k !== 'layout' && isBindingName(k))
    .map((k) => `${k}={${k}}`)
  const baseName = MD_BASE_NAME.exec(path ?? '')?.[1]
  if (baseName) props.push(`file={${literalOf(baseName)}}`)

  return {
    layoutImport: `  import MarkdownLayout from ${JSON.stringify(file)}`,
    body: [
      '{#snippet markdownBody()}',
      content,
      `${markWhole(0)}{/snippet}`,
      `<MarkdownLayout ${props.join(' ')} {class} {...$attributes} children={markdownBody}>{@render markdownBody()}</MarkdownLayout>`,
      ...styles,
    ].join('\n'),
    layoutError: null,
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

/**
 * Compile a .md file to the same output format as compile().
 *
 * @param {string} source   — raw .md file contents
 * @param {object} [config] — same options as compile(), plus:
 *   config.layouts {Record<string,string>} — layout name → file. With it, a
 *     `layout:` in the frontmatter wraps the body in that component, and a name
 *     it does not hold is a compile error. Without it, `layout:` wraps nothing.
 *     The layout receives every frontmatter key, and `file`, the base name of
 *     `config.filename`, so a `file:` key beside a `layout:` is a compile error.
 *   config.remarkPlugins / config.rehypePlugins — unified plugins; each sees
 *     `file.path` as `config.filename` (or `config.path`).
 * @returns {Promise<object>} ctx — same as compile(), plus:
 *   ctx.frontmatter  {object}       — parsed frontmatter values
 *   ctx.layout       {string|null}  — frontmatter.layout value
 *   ctx.markdownHTML {string}       — raw HTML from the Markdown step
 */
export async function compileMd(source, config = {}) {
  // 1. Frontmatter — toolbelt's reading, which is sierra's too, so the route's
  //    `page.meta` and this module's `frontmatter` are one object (FJS-1541).
  //    A refused block compiles as `{}` and says so, as sierra does (FJS-509).
  let frontmatter, afterFm, frontmatterError = null
  try {
    ({ frontmatter, body: afterFm } = parseFrontmatter(source))
  } catch (err) {
    frontmatter = {}
    afterFm = splitFrontmatter(source).body
    frontmatterError = `frontmatter ${err.message}`
  }

  // 2. Script block
  const { script: scriptBlock, body: mdBody, errors: scriptErrors, bodyStart } = extractScript(afterFm)

  // An offset in the file as the `line:column` a stamp holds, back through
  // `locLines` when the caller rewrote the file first: Sierra synthesizes a
  // four-line script block for an auto-import, and without the map every prose
  // stamp below it named a line four past its own. The stamp is dev-only.
  const locOn = config.loc ?? !!config.dev
  const fmEnd = source.endsWith(afterFm) ? source.length - afterFm.length : Math.max(0, source.indexOf(afterFm))
  const bodyAt = fmEnd + bodyStart
  const locate = makeLocator(source)
  const stamp = locOn && ((offset) => {
    const { line, column } = locate(offset)
    return `${config.locLines?.[line - 1] ?? line}:${column}`
  })
  const openTag = /^<script[^>]*>\s*/m.exec(scriptBlock)?.[0] ?? ''
  const innerScript = scriptBlock
    ? fixUninitialized(scriptBlock.slice(openTag.length).replace(/\s*<\/script>$/m, ''))
    : ''
  const innerAt = bodyAt - scriptBlock.length + openTag.length

  // 3. Protect block-level Mesa directives
  //     `\{` is the escape for a literal brace (FJS-D213), and CommonMark eats
  //     the backslash itself — `\{title}` reaches Mesa as `{title}` and
  //     interpolates. Carried across the Markdown step as a sentinel instead.
  const held = protect(mdBody, (offset) => bodyAt + offset, stamp)

  // 4. Markdown → HTML
  const rawHTML = await markdownToHTML(held.protected, {
    remarkPlugins: config.remarkPlugins,
    rehypePlugins: config.rehypePlugins,
    path: config.filename ?? config.path,
    names: held.names,
    toFile: held.toFile,
    stamp,
  })

  // 5. Restore
  const html = restore(rawHTML, held)

  // 5b. Syntax-highlight fenced code blocks that have a language tag,
  //     then escape { } inside all remaining <code> content so Mesa
  //     doesn't treat inline code as reactive expressions.
  const safeHtml = html
    // Fenced code blocks with a language: run glow(), wrap in <pre>
    // A dev build has stamped data-fjs-loc on both tags by now, and a pattern
    // that wants them bare leaves every fence plain in dev alone.
    .replace(/<pre((?: data-fjs-loc="[^"]*")?)><code(?: data-fjs-loc="[^"]*")? class="language-([^"]+)"(?: data-fjs-loc="[^"]*")?>([\s\S]*?)<\/code><\/pre>/g,
      (_, loc, lang, encoded) => {
        // rehype already HTML-encoded the content — decode before passing to glow
        // Restored BEFORE glow: the sentinel is plain text, and glow tokenizes
        // it apart, so restoring afterwards finds nothing to replace and the
        // sentinel is served to the reader.
        const code = decodeEntities(encoded).split(BRACE_ESCAPE).join('\\{')
        // Strip the class suffix rehype adds (e.g. "js mn3k01re1" → "js")
        const language = lang.split(' ')[0]
        const highlighted = glow(code.trimEnd(), { language, prefix: false, mark: false })
        return `<pre${loc}>${highlighted}</pre>`
      }
    )
    // Fenced code blocks without a language: just escape {}
    .replace(/<pre><code>([\s\S]*?)<\/code><\/pre>/g, (_, content) =>
      '<pre><code>' + content.split(BRACE_ESCAPE).join('\\{').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;') + '</code></pre>'
    )
    // Inline code: escape {}
    .replace(/<code((?:\s[^>]*)?)>([\s\S]*?)<\/code>/g, (_, attrs, content) =>
      `<code${attrs}>${content.split(BRACE_ESCAPE).join('\\{').replace(/\{/g, '&#123;').replace(/\}/g, '&#125;')}</code>`
    )
    // Outside code, the escaped brace becomes a character reference — the one
    // spelling of `{` that reaches the DOM as text and never opens a `{…}`.
    .split(BRACE_ESCAPE).join('&#123;')

  //     Code is escaped by now, so a <script> still standing is live whatever
  //     codeSpans made of it: the body was rewritten between the two parses.
  const inertHtml = refuseScripts(safeHtml, [], scriptErrors)

  // 5c. The component `layout:` names wraps the body (FJS-1493).
  const { layoutImport, body, layoutError } = wrapInLayout(inertHtml.trim(), frontmatter, config.layouts, config.filename ?? config.path)

  // 6. Build merged <script> block
  const fmExports = frontmatterToExports(frontmatter, innerScript)
  const mergedScript = [layoutImport, fmExports, innerScript && markAt(innerAt) + innerScript].filter(Boolean).join('\n\n').trim()

  // The frontmatter again, at MODULE scope. The exports above are props, which
  // only an instance can read, so a page listing a directory of `.md` files — a
  // collection — could render each body and read none of its fields: no
  // reviewer, no rating, nothing to sort by. mdsvex's `metadata`. A `.md` file
  // has no `<script module>` of its own (a second script is refused), so this
  // one cannot collide.
  //
  // A stamping build records where each value was written, so an element a
  // block draws from one (`{item.name}`) names that line and not the block's
  // (`FJS-D1231`). A host target's runtime has no stamps to give it; the
  // server's string mode writes them as the DOM path does.
  const stamps = !TARGETS[config.target] || TARGETS[config.target].mode === 'string'
  const written = locOn && stamps && !frontmatterError ? writtenAt(source, config) : []
  const moduleScript = written.length
    ? `<script module>\n  import { recorded as __mesaRecorded } from '@frontierjs/mesa/runtime'\n` +
      `  export const frontmatter = __mesaRecorded(${JSON.stringify(frontmatter)}, ${JSON.stringify(written)})\n</script>`
    : `<script module>\n  export const frontmatter = ${JSON.stringify(frontmatter)}\n</script>`

  const { text: mesaSource, at } = readPlaces([
    moduleScript,
    mergedScript ? `<script>\n${mergedScript}\n</script>` : '',
    body && markWhole(bodyAt) + body
  ]
    .filter(Boolean)
    .join('\n\n'), source)

  // 7. Compile as Mesa. In prose `{…}` is a bare path and nothing else
  //     (FJS-D213); `.mesa` is unchanged. `writtenIn` is what an error, a stamp
  //     and a source map name instead of this template.
  let ctx
  try {
    ctx = await compile(mesaSource, { ...config, writtenIn: { source, at }, pathInterpolation: true })
  } catch (e) {
    // Offsets into the template, which a reader would take for the file's.
    delete e.pos
    delete e.loc
    throw e
  }

  // 8. Attach metadata
  ctx.frontmatter  = frontmatter
  ctx.layout       = frontmatter.layout ?? null
  ctx.markdownHTML = stripMarks(inertHtml)

  if (frontmatterError) scriptErrors.unshift(frontmatterError)
  if (layoutError) scriptErrors.push(layoutError)
  if (scriptErrors.length) {
    ctx.analysis ??= {}
    ctx.analysis.errors ??= []
    ctx.analysis.errors.push(...scriptErrors)
    // Reported here as well as collected: compile() drains the error list to
    // `warning` as its last act, and these are pushed after it has returned, so
    // a caller watching only that channel would be told nothing.
    scriptErrors.forEach((e) => ctx.warning?.({ message: e }))
  }

  return ctx
}
