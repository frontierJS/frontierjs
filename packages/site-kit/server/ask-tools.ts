// server/ask-tools.ts — the two tools an ask has: the Messages API's own text
// editor, and a search. Both work on a map of path to text, the draft's content
// as it was read, so there is no disk or shell behind a tool and a path outside
// the map does not exist.
//
// What a tool throws is what the model is told. It says what to do next, because
// the model reads it and tries again.

import type { EditableRules } from './editable.ts'

/** `text_editor_20250728` answers to this name and no other. */
const EDITOR = 'str_replace_based_edit_tool'

/** How much of a file `view` shows at once; the rest is read by lines. */
export const VIEW_MAX_CHARS = 60_000
/** How many matches a search lists. */
export const SEARCH_MAX_HITS = 200
/** How much of a matching line a search shows. */
const HIT_MAX_CHARS = 300

/** What the request's `tools` carries. */
export const ASK_TOOLS = [
  { type: 'text_editor_20250728', name: EDITOR },
  {
    name: 'search',
    description: 'Find a word or phrase in every file under content/. Case does not matter; it is plain text, not a pattern. Answers one line per match as path:line: text. Search for the shortest form that would catch every spelling, and search again for other spellings (8am, 8:00, 8 a.m.).',
    input_schema: {
      type: 'object' as const,
      properties: { text: { type: 'string' }, path: { type: 'string', description: 'A folder or file to look in; all of content/ when absent.' } },
      required: ['text'],
      additionalProperties: false,
    },
  },
]

type Input = Record<string, unknown>
type Files = Map<string, string>
type Write = (path: string, text: string) => void

/** Why an ask may not leave `path` as `now`, or null. The tools refuse a write by it, and the grade after the run refuses the run. */
export const writeRefusal = (rules: EditableRules, path: string, was: string | null, now: string | null): string | null =>
  rules.changeRefusal(path, was, now) ??
  (path.endsWith('.md') || rules.isCode(path) ? null : `${path} is a photo, which changes through the page that shows it`)

// The model writes a path from the root (`/content/x.md`) as often as not.
const cleanPath = (raw: unknown): string => (typeof raw === 'string' ? raw : '').replace(/^(\.?\/)+/, '').replace(/\/+$/, '')

const isUnder = (path: string, folder: string): boolean => !folder || folder === '.' || path === folder || path.startsWith(`${folder}/`)

function textInput(input: Input, key: string, { absent }: { absent?: string } = {}): string {
  const value = input[key] ?? absent
  if (typeof value !== 'string') throw new Error(`Error: ${key} is required, as text`)
  return value
}

function existing(files: Files, path: string): string {
  const text = files.get(path)
  if (text === undefined) throw new Error(`Error: File not found: ${path}`)
  return text
}

const numbered = (lines: string[], from = 1): string => lines.map((line, i) => `${from + i}: ${line}`).join('\n')

function view(files: Files, input: Input): string {
  const path = cleanPath(input.path)
  if (!files.has(path)) {
    const listed = [...files.keys()].filter((file) => isUnder(file, path)).sort()
    if (!listed.length) throw new Error(`Error: File not found: ${path}`)
    return listed.join('\n')
  }
  const text = existing(files, path)
  if (input.view_range == null) {
    if (text.length <= VIEW_MAX_CHARS) return numbered(text.split('\n'))
    return `${numbered(text.slice(0, VIEW_MAX_CHARS).split('\n'))}\n(cut here: ask for a view_range to read on)`
  }
  const lines = text.split('\n')
  const [first, last] = Array.isArray(input.view_range) ? input.view_range : []
  const end = last === -1 ? lines.length : Math.min(last, lines.length)
  if (!(first >= 1 && end >= first)) throw new Error(`Error: Invalid view_range: the file has ${lines.length} lines`)
  const shown = numbered(lines.slice(first - 1, end), first)
  return shown.length <= VIEW_MAX_CHARS ? shown : `${shown.slice(0, VIEW_MAX_CHARS)}\n(cut here: ask for fewer lines)`
}

function replaceText(files: Files, write: Write, input: Input): string {
  const path = cleanPath(input.path)
  const text = existing(files, path)
  const old  = textInput(input, 'old_str')
  // Absent is how the editor tool spells a deletion.
  const next = textInput(input, 'new_str', { absent: '' })
  const found = old ? text.split(old).length - 1 : 0
  if (found === 0) throw new Error('Error: No match found for replacement. Please check your text and try again.')
  if (found > 1) throw new Error(`Error: Found ${found} matches for replacement text. Please provide more context to make a unique match.`)
  // A function, because `$&` in a replacement string is a pattern and in an owner's words is a price.
  write(path, text.replace(old, () => next))
  return 'Successfully replaced text at exactly one location.'
}

function createFile(files: Files, write: Write, input: Input): string {
  const path  = cleanPath(input.path)
  const isNew = !files.has(path)
  write(path, textInput(input, 'file_text'))
  return isNew ? `Created ${path}` : `Replaced the whole of ${path}`
}

function insertText(files: Files, write: Write, input: Input): string {
  const path  = cleanPath(input.path)
  const lines = existing(files, path).split('\n')
  const after = input.insert_line
  if (typeof after !== 'number' || !Number.isInteger(after) || after < 0 || after > lines.length) throw new Error(`Error: Invalid insert_line: the file has ${lines.length} lines`)
  lines.splice(after, 0, ...textInput(input, 'insert_text').replace(/\n$/, '').split('\n'))
  write(path, lines.join('\n'))
  return `Inserted after line ${after}`
}

function search(files: Files, input: Input): string {
  const text = textInput(input, 'text').toLowerCase()
  if (!text) throw new Error('Error: text is required')
  const folder = cleanPath(input.path)
  const hits: string[] = []
  for (const path of [...files.keys()].sort()) {
    if (!isUnder(path, folder)) continue
    for (const [i, line] of existing(files, path).split('\n').entries()) {
      if (line.toLowerCase().includes(text)) hits.push(`${path}:${i + 1}: ${line.slice(0, HIT_MAX_CHARS)}`)
    }
  }
  if (!hits.length) return 'No matches.'
  if (hits.length <= SEARCH_MAX_HITS) return hits.join('\n')
  return `${hits.slice(0, SEARCH_MAX_HITS).join('\n')}\n(${hits.length - SEARCH_MAX_HITS} more: narrow the text or the path)`
}

const COMMANDS: Record<string, (files: Files, write: Write, input: Input) => string> = {
  view: (files, _write, input) => view(files, input),
  str_replace: replaceText,
  create: createFile,
  insert: insertText,
}

/** `ASK_TOOLS` over `files`, which they change in place. A write the grade would refuse is refused as it is made. */
export function askTools(files: Files, rules: EditableRules): Record<string, (input: Input) => string> {
  const before = new Map(files)
  const write: Write = (path, text) => {
    const why = writeRefusal(rules, path, before.get(path) ?? null, text)
    if (why) throw new Error(`Error: Not allowed, and the file is unchanged: ${why}`)
    files.set(path, text)
  }
  return {
    [EDITOR](input) {
      const command = String(input.command)
      if (!Object.hasOwn(COMMANDS, command)) throw new Error(`Error: Unknown command ${command}`)
      return COMMANDS[command](files, write, input)
    },
    search: (input) => search(files, input),
  }
}
