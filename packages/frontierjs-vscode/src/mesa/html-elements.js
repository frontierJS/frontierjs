/**
 * HTML element completions for `.mesa` markup: `ul` offers `<ul></ul>`.
 *
 * Emmet suggests nothing here for anyone whose global
 * `emmet.showExpandedAbbreviation` is not `always`, and no setting this package
 * can ship changes that (docs/hazards.md), so the plain element is ours to offer.
 */

const vscode = require('vscode')
const { CompletionItem, CompletionItemKind, SnippetString } = vscode

const PAIRED = `a abbr address article aside audio b blockquote body button canvas caption cite
  code colgroup data datalist dd del details dfn dialog div dl dt em fieldset figcaption figure
  footer form h1 h2 h3 h4 h5 h6 head header hgroup html i iframe ins kbd label legend li main map
  mark menu meter nav noscript object ol optgroup option output p picture pre progress q rp rt
  ruby s samp search section select slot small span strong sub summary sup svg table tbody td
  template textarea tfoot th thead time title tr u ul var video`.split(/\s+/)

const VOID = 'area base br col embed hr img input link meta source track wbr'.split(' ')

// What an element is nearly always written with
const ATTRIBUTES = {
  a:     ' href="$1"',
  img:   ' src="$1" alt="$2"',
  input: ' type="${1:text}"',
  label: ' for="$1"',
  link:  ' rel="$1" href="$2"',
}

const RAW_BLOCK = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi

/**
 * Is the END of `text` in markup — not in a script, a style, a comment, an open
 * tag or a `{…}` expression?
 *
 * Reads from the top of the file: a tag's attributes and an expression both
 * wrap, so the caret's own line cannot answer.
 */
function endsInMarkup(text) {
  // A closed block is dropped; an open one runs to the end and owns the caret
  for (const block of text.matchAll(RAW_BLOCK)) {
    const reachesEnd = block.index + block[0].length === text.length
    if (reachesEnd && !/(-->|<\/(script|style)\s*>)$/i.test(block[0])) return false
  }
  const markup = text.replace(RAW_BLOCK, '')

  let inTag = false
  let depth = 0
  let quote = ''
  for (let i = 0; i < markup.length; i++) {
    const char = markup[i]
    if (quote) {
      if (char === '\\' && depth) i++
      else if (char === quote) quote = ''
      continue
    }
    // An apostrophe in prose opens nothing
    if ((inTag || depth) && (char === '"' || char === "'" || (depth && char === '`'))) quote = char
    else if (char === '{') depth++
    else if (char === '}') depth = Math.max(0, depth - 1)
    else if (depth) continue
    else if (char === '<' && /[a-z/]/i.test(markup[i + 1] ?? '')) inTag = true
    else if (char === '>') inTag = false
  }
  return !inTag && !depth && !quote
}

/** Emmet answers for `.mesa` already, and two rows for one `ul` is worse than one. */
function emmetAnswers() {
  const emmet = vscode.workspace.getConfiguration('emmet')
  return emmet.get('showExpandedAbbreviation') === 'always'
    && emmet.get('includeLanguages')?.mesa === 'html'
    && !emmet.get('excludeLanguages')?.includes('mesa')
}

function elementItem(name) {
  const open = `<${name}${ATTRIBUTES[name] ?? ''}>`
  const item = new CompletionItem(name, CompletionItemKind.Property)
  item.detail = 'HTML element'
  item.insertText = new SnippetString(VOID.includes(name) ? `${open}$0` : `${open}$0</${name}>`)
  return item
}

/**
 * The elements starting with the word at the caret, or none.
 *
 * Only where the word opens its line or follows a tag: every word of a
 * paragraph would otherwise raise the list.
 */
function elementCompletions(document, position) {
  const before = document.lineAt(position.line).text.slice(0, position.character)
  const word = before.match(/(?:^\s*|>\s*)([a-z][a-z0-9]*)$/)?.[1]
  if (!word || emmetAnswers()) return []
  if (!endsInMarkup(document.getText().slice(0, document.offsetAt(position)))) return []

  return [...PAIRED, ...VOID].filter(name => name.startsWith(word)).map(elementItem)
}

module.exports = { elementCompletions }
