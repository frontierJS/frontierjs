// test/server/ask-prompt.test.ts — what an ask says, in which order, and the
// rules each kind of ask is given.

import { describe, expect, test } from 'bun:test'
import { LOCKED_KEYS } from '../../src/editable.js'
import { askPrompt, COMPONENT_RULES, CONTENT_RULES, contentPrompt, formRules, isFormAsk } from '../../server/ask-prompt.ts'

const OPEN = { components: true }
const KIT  = { package: '@acme/forms', guide: 'src/form/GUIDE.md' }

const INPUTS = [
  { request: 'Make the intro shorter' },
  { request: '  Change the hours on every page  ', locked: LOCKED_KEYS },
  { request: 'Fix "it"', locked: ['layout', 'tone'], page: { path: '/about/', files: [{ path: 'content/routes/about.md', text: '---\ntitle: About\n---\nWe are.' }] } },
  {
    request: 'Shorter',
    locked: LOCKED_KEYS,
    page: {
      path: '/',
      files: [
        { path: 'content/routes/index.md', text: null },
        { path: 'content/blocks/hero.md', text: 'Hello' },
      ],
    },
  },
  { request: 'x'.repeat(5000), page: { path: '/', files: [] } },
]

describe("the ask prompt", () => {
  test('names the tools the run has, and no others', () => {
    expect(CONTENT_RULES).toContain("the text editor tool's str_replace")
    for (const input of INPUTS) expect(askPrompt(input as never, OPEN)).not.toMatch(/\b(?:Edit|Write|Read|Grep|Glob|Bash) tool\b|\bUse Write\b/)
  })

  test('is the rules, the locked keys, the page and then the request, each once', () => {
    const words = contentPrompt({ request: '  Shorter ', locked: ['layout'], page: { path: '/', files: [{ path: 'content/a.md', text: 'A' }, { path: 'content/b.md', text: null }] } })
    const order = [CONTENT_RULES, 'Leave these front-matter keys exactly as they are wherever a file has them at the top level: layout.', 'I asked while looking at the page at /.', 'content/b.md, too long to include here', '<file path="content/a.md">\nA\n</file>', 'The change: Shorter']
    const at = order.map((part) => words.indexOf(part))
    expect(at).toEqual([...at].sort((a, b) => a - b))
    expect(at).not.toContain(-1)
    expect(words).toEndWith('The change: Shorter')
    expect(contentPrompt({ request: 'x'.repeat(5000), page: { path: '/', files: [] } })).toBe(`${CONTENT_RULES}\n\nThe change: ${'x'.repeat(4000)}`)
  })

  test('with components open it is the same prompt plus one paragraph, after the locked keys and before the page', () => {
    for (const input of INPUTS) {
      const open = askPrompt(input as never, OPEN)
      expect(open.split(COMPONENT_RULES)).toHaveLength(2)
      expect(open.replace(`${COMPONENT_RULES}\n\n`, '')).toBe(contentPrompt(input as never))
    }
    const keys = askPrompt({ request: 'x', locked: ['layout'], page: { path: '/', files: [{ path: 'content/a.md', text: 'A' }] } }, OPEN)
    expect(keys.indexOf('Leave these front-matter keys')).toBeLessThan(keys.indexOf(COMPONENT_RULES))
    expect(keys.indexOf(COMPONENT_RULES)).toBeLessThan(keys.indexOf('I asked while looking at the page'))
  })
})

describe('the paragraph about components', () => {
  test('says what a run may change, how, and what it must say and never add', () => {
    expect(COMPONENT_RULES).toContain('.mesa files under content/')
    expect(COMPONENT_RULES).toMatch(/blocks and layouts/)
    expect(COMPONENT_RULES).toMatch(/how a part of the site looks, is laid out or behaves/)
    expect(COMPONENT_RULES).toMatch(/one or two of its neighbours/)
    expect(COMPONENT_RULES).toMatch(/as little as possible/)
    expect(COMPONENT_RULES).toMatch(/cannot run or build anything/)
    expect(COMPONENT_RULES).toMatch(/another website/)
    expect(COMPONENT_RULES).toMatch(/sends? data anywhere/)
    expect(COMPONENT_RULES).toMatch(/changed a component rather than words, say so/)
  })

  test("is said only where the app opens components", () => {
    expect(CONTENT_RULES).not.toContain('.mesa')
    expect(contentPrompt({ request: 'x' })).not.toContain(COMPONENT_RULES)
    expect(askPrompt({ request: 'x' }, OPEN)).toContain(COMPONENT_RULES)
    expect(askPrompt({ request: 'x' }, { components: false })).toBe(contentPrompt({ request: 'x' }))
  })
})

describe('an ask about a form', () => {
  test('may send data through the kit alone, and carries its guide', () => {
    const rules = formRules('GUIDE WORDS')
    expect(COMPONENT_RULES).toContain('do not add anything that sends data anywhere')
    expect(rules).not.toContain('do not add anything that sends data anywhere')
    expect(rules).toMatch(/sends data only through the form kit/)
    expect(rules).toContain('<form-kit-guide>\nGUIDE WORDS\n</form-kit-guide>')
    expect(askPrompt({ request: 'x' }, { components: true, guide: 'GUIDE WORDS' })).toBe(contentPrompt({ request: 'x' }, rules))
  })

  test('is told by its words, or by a form on the page it was asked from', () => {
    for (const yes of ['Add a quote form', 'make both forms shorter', 'A price calculator']) expect(isFormAsk(KIT, yes)).toBe(true)
    for (const no of ['Change the information on this page', 'Tell people how we perform', 'Change the hours']) expect(isFormAsk(KIT, no)).toBe(false)
    expect(isFormAsk(KIT, 'Shorten step two', ["import { track } from '@acme/forms/src/form/index.js'"])).toBe(true)
    expect(isFormAsk(KIT, 'Shorten step two', ['<h1>Hi</h1>'])).toBe(false)
  })
})
