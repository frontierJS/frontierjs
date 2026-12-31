// server/ask-prompt.ts — the words an ask says to Claude.
//
// Basecamp's own ask still says the words in `packages/cli/core/edit-prompt.js`,
// for Claude Code's tools, until it moves here (`IDEAS/ask-on-the-api.md` 3.2).
//
// A change here has no test of its quality: `IDEAS/ask-on-the-api.md` 2.5 is the
// asks to run by hand.
//
// `COMPONENT_RULES` is said only by an app that opens components (`editable.ts`):
// the shared rules' "words" and "markdown" are not the whole of what a run may
// touch there.

import { posix } from 'node:path'

/** A site owner's ask: the rules the run is held to in words; the grade holds it to them in fact. */
export const CONTENT_RULES = [
  'I own this website and asked for a change to its words. Its content is the markdown under content/: each file is a page, a block of a page or an item of a collection, with its front matter between the --- lines and its prose after them.',
  'Make the change with the text editor tool\'s str_replace. Use its create only to add a new file beside ones like it, such as a new item in a collection. You may change files under content/ and nowhere else.',
  'Where I asked for something everywhere, look through every file before deciding there are no more. Make the smallest change that does what I asked, in the style of the file you are in.',
  'Reply in two or three short lines a person who does not code can read: what you changed, and on which pages.',
].join('\n\n')

const SENDS_NOTHING = 'Do not add a script that loads from another website, and do not add anything that sends data anywhere.'

/**
 * What the run may do with the site's components. Wording follows the
 * cli's `EDIT_KINDS` (style, layout, behavior), which say what to change and
 * what to leave alone.
 */
export const COMPONENT_RULES = [
  'The .mesa files under content/ are the site\'s components: its blocks and layouts, which draw the pages from the markdown. You may change them when my request is about how a part of the site looks, is laid out or behaves, and not only about its words.',
  'Before changing one, read it and one or two of its neighbours in the same folder, and follow their patterns. Change as little as possible, and leave alone what I did not ask about. You cannot run or build anything here, so keep the syntax exactly as the existing files use it.',
  `${SENDS_NOTHING} When you changed a component rather than words, say so in your reply in plain words, and say which part of the site it changes.`,
].join(' ')

/**
 * For an ask about a form on a site that has the form kit: `COMPONENT_RULES`
 * with "sends nothing" become "only through the kit", then the kit's own guide,
 * read from the site's own copy.
 */
export const formRules = (guide: string): string =>
  [
    COMPONENT_RULES.replace(
      SENDS_NOTHING,
      'Do not add a script that loads from another website. A form sends data only through the form kit described below, and nothing else on the site sends data anywhere.',
    ),
    'My request is about a form. You may add a component for it under content/blocks/, and a page under content/routes/ to show it on. Read content/settings/theme.css for how the site looks, and do not change it: a change to it is refused whole. Ask me for nothing you can choose sensibly yourself, and say in your reply what you chose.',
    `<form-kit-guide>\n${guide.trim()}\n</form-kit-guide>`,
  ].join('\n\n')

/**
 * Whether an ask is about a form: its words say so, or a component on the page
 * it was asked from is made with the kit. `shown` is those files' whole text,
 * since a form is often too long to go into the prompt.
 */
export const isFormAsk = (kit: { package: string, guide: string }, request: string, shown: readonly string[] = []): boolean =>
  /\b(?:forms?|calculators?)\b/i.test(request) || shown.some((text) => text.includes(`${kit.package}/${posix.dirname(kit.guide)}/`))

/** The model an ask runs on (`FJS-D2656`). */
export const ASK_MODEL = 'claude-opus-5-6'

/** The effort an ask about a form runs at: it writes a component, not a sentence. */
export const ASK_EFFORT_FORM = 'high'

/** The effort a content ask runs at: a words-only change. */
export const ASK_EFFORT_TEXT = 'low'

export interface PromptPage {
  path: string
  files: { path: string; text: string | null }[]
}

// An ask is typed on a page and says "it" or "this" about what is on it. A
// file past the caller's budget comes as `text: null` and is named.
function pageLine(page: PromptPage | null | undefined): string | null {
  if (!page?.files?.length) return null
  const whole = page.files.filter((f) => f.text != null)
  const named = page.files.filter((f) => f.text == null).map((f) => f.path)
  return [
    `I asked while looking at the page at ${page.path}. When my words say "it" or "this", or do not say where, they mean something on this page. These are the files it shows, its own first, as they are now. Find the change in them before searching, and look through the other files only when I asked for something everywhere or the change is not here.`,
    named.length ? `The page also shows ${named.join(', ')}, too long to include here: read them when the change is not in the files below.` : null,
    ...whole.map((f) => `<file path="${f.path}">\n${f.text}\n</file>`),
  ]
    .filter(Boolean)
    .join('\n\n')
}

/** An owner's ask: the rules, the front-matter keys to leave alone, the page it was asked on, the request. */
export function contentPrompt(
  {
    request,
    locked = [],
    page = null,
  }: {
    request: string
    locked?: readonly string[]
    page?: PromptPage | null
  },
  extra: string | null = null,
): string {
  const keep = locked.length
    ? `Leave these front-matter keys exactly as they are wherever a file has them at the top level: ${locked.join(', ')}. They decide how the site looks, and a change to one is refused whole.`
    : null
  return [CONTENT_RULES, keep, extra, pageLine(page), `The change: ${String(request ?? '').trim().slice(0, 4000)}`].filter(Boolean).join('\n\n')
}

/** What an ask says to the model: with `components`, their rules after the locked keys, or the form's when a guide is given. */
export const askPrompt = (input: Parameters<typeof contentPrompt>[0], { components, guide = null }: { components: boolean, guide?: string | null }): string =>
  contentPrompt(input, !components ? null : guide ? formRules(guide) : COMPONENT_RULES)
