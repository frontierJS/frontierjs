// test/server/ask-tools.test.ts — an ask's two tools over a map of files: every
// command, what each refuses, and that a refused write leaves the map alone.

import { describe, expect, test } from 'bun:test'
import { ASK_TOOLS, askTools, SEARCH_MAX_HITS, VIEW_MAX_CHARS } from '../../server/ask-tools.ts'
import { editableRules } from '../../server/editable.ts'

const HOME = '---\ntitle: Home\nlayout: wide\n---\n\nOpen 8am to 5pm.\nCall us at 8am.\n'
const start = () => new Map([
  ['content/routes/index.md', HOME],
  ['content/routes/about.md', '---\ntitle: About\n---\n\nWe charge $5.\n'],
  ['content/blocks/Hero.mesa', '<h1>Hello</h1>\n'],
  ['content/settings/theme.css', 'body {}\n'],
])

function over({ components = false, files = start() } = {}) {
  const tools = askTools(files, editableRules({ components }))
  return { files, search: tools.search, edit: (command: string, input = {}) => tools.str_replace_based_edit_tool({ command, ...input }) }
}

test('the request names a handler for every tool, and no other', () => {
  expect(ASK_TOOLS.map((t) => t.name).sort()).toEqual(Object.keys(askTools(new Map(), editableRules())).sort())
})

describe('view', () => {
  test('numbers a file, and a range by its own lines', () => {
    const { edit } = over()
    expect(edit('view', { path: 'content/routes/index.md' })).toStartWith('1: ---\n2: title: Home')
    expect(edit('view', { path: 'content/routes/index.md', view_range: [6, 7] })).toBe('6: Open 8am to 5pm.\n7: Call us at 8am.')
    expect(edit('view', { path: 'content/routes/index.md', view_range: [7, -1] })).toBe('7: Call us at 8am.\n8: ')
  })
  test('lists a folder, and everything from the root', () => {
    const { edit } = over()
    expect(edit('view', { path: '/content/routes/' })).toBe('content/routes/about.md\ncontent/routes/index.md')
    expect(edit('view', { path: '/' }).split('\n')).toHaveLength(4)
  })
  test('refuses a path outside the map and a range the file does not have', () => {
    const { edit } = over()
    for (const path of ['/etc/passwd', 'content/../package.json', 'content/rout']) expect(() => edit('view', { path })).toThrow('File not found')
    for (const view_range of [[0, 2], [5, 2], [99, 100], ['a', 'b'], 'x']) expect(() => edit('view', { path: 'content/routes/index.md', view_range })).toThrow('the file has 8 lines')
  })
  test('cuts a long file and says so, and a long range too', () => {
    const files = new Map([['content/long.md', `${'word '.repeat(20)}\n`.repeat(2000)]])
    const { edit } = over({ files })
    const whole = edit('view', { path: 'content/long.md' })
    expect(whole).toEndWith('(cut here: ask for a view_range to read on)')
    const range = edit('view', { path: 'content/long.md', view_range: [1, -1] })
    expect(range).toEndWith('(cut here: ask for fewer lines)')
    expect(range.length).toBeLessThan(VIEW_MAX_CHARS + 100)
  })
})

describe('str_replace', () => {
  test('replaces one exact passage, and keeps a dollar sign as written', () => {
    const { edit, files } = over()
    edit('str_replace', { path: '/content/routes/about.md', old_str: '$5', new_str: "$& or $1 or $'" })
    expect(files.get('content/routes/about.md')).toEndWith("We charge $& or $1 or $'.\n")
  })
  test('without new_str it deletes', () => {
    const { edit, files } = over()
    edit('str_replace', { path: 'content/routes/index.md', old_str: '\nCall us at 8am.' })
    expect(files.get('content/routes/index.md')).toEndWith('Open 8am to 5pm.\n')
  })
  test('says so when the text is missing, there twice, empty or not text', () => {
    const { edit, files } = over()
    const at = { path: 'content/routes/index.md', new_str: 'x' }
    expect(() => edit('str_replace', { ...at, old_str: 'nowhere' })).toThrow('No match found')
    expect(() => edit('str_replace', { ...at, old_str: '8am' })).toThrow('Found 2 matches')
    expect(() => edit('str_replace', { ...at, old_str: '' })).toThrow('No match found')
    expect(() => edit('str_replace', at)).toThrow('old_str is required')
    expect(() => edit('str_replace', { ...at, old_str: 'Open', new_str: 5 })).toThrow('new_str is required')
    expect(files).toEqual(start())
  })
})

describe('create and insert', () => {
  test('add a page, replace one, and add lines', () => {
    const { edit, files } = over()
    expect(edit('create', { path: '/content/routes/new.md', file_text: 'Hi\n' })).toBe('Created content/routes/new.md')
    expect(edit('create', { path: 'content/routes/new.md', file_text: 'One\nTwo\n' })).toBe('Replaced the whole of content/routes/new.md')
    edit('insert', { path: 'content/routes/new.md', insert_line: 1, insert_text: 'Middle\n' })
    edit('insert', { path: 'content/routes/new.md', insert_line: 0, insert_text: 'Zero' })
    expect(files.get('content/routes/new.md')).toBe('Zero\nOne\nMiddle\nTwo\n')
  })
  test('refuse a line past the end and a file that is not there', () => {
    const { edit } = over()
    for (const insert_line of [-1, 99, 1.5, '1', undefined]) expect(() => edit('insert', { path: 'content/routes/index.md', insert_line, insert_text: 'x' })).toThrow('Invalid insert_line')
    expect(() => edit('insert', { path: 'content/routes/no.md', insert_line: 0, insert_text: 'x' })).toThrow('File not found')
    expect(() => edit('create', { path: 'content/routes/no.md' })).toThrow('file_text is required')
  })
})

describe("a write that is the developer's is refused as it is made", () => {
  test.each([
    ['a stylesheet',        'content/settings/theme.css', 'body { color: red }'],
    ['a photo',             'content/media/a.jpg',        'x'],
    ['outside content',     'package.json',               '{}'],
    ['a climb out',         'content/../package.json',    '{}'],
    ['no path',             '',                           'x'],
    ['a locked key',        'content/routes/index.md',    HOME.replace('wide', 'narrow')],
    ['broken front matter', 'content/routes/index.md',    '---\ntitle: "Home\n---\n'],
    ['a component',         'content/blocks/Hero.mesa',   '<h1>Bye</h1>'],
  ])('%s', (_name, path, file_text) => {
    const { edit, files } = over()
    expect(() => edit('create', { path, file_text })).toThrow('Not allowed, and the file is unchanged')
    expect(files).toEqual(start())
  })
  test('a component is open where the app opens them', () => {
    const { edit, files } = over({ components: true })
    edit('create', { path: 'content/blocks/Hero.mesa', file_text: '<h1>Bye</h1>' })
    expect(files.get('content/blocks/Hero.mesa')).toBe('<h1>Bye</h1>')
  })
})

describe('search', () => {
  test('finds every line whatever its case, in one folder when asked', () => {
    const { search } = over()
    expect(search({ text: '8AM' })).toBe('content/routes/index.md:6: Open 8am to 5pm.\ncontent/routes/index.md:7: Call us at 8am.')
    expect(search({ text: 'title', path: '/content/routes/about.md' })).toBe('content/routes/about.md:2: title: About')
    expect(search({ text: 'title', path: 'content/rout' })).toBe('No matches.')
    expect(() => search({ text: '' })).toThrow('text is required')
  })
  test('stops listing at its limit and says how many are left', () => {
    const { search } = over({ files: new Map([['content/a.md', 'x\n'.repeat(SEARCH_MAX_HITS + 5)]]) })
    expect(search({ text: 'x' })).toEndWith('(5 more: narrow the text or the path)')
  })
})

test('a command the tool does not have is refused by name', () => {
  for (const command of ['undo_edit', 'constructor', 'undefined']) expect(() => over().edit(command)).toThrow(`Unknown command ${command}`)
})
