// test/server/ask-prompt.test.ts — an ask's words. `contentPrompt` is also in the
// cli (`packages/cli/core/edit-prompt.js`), which basecamp's own ask imports, so
// a drift between the two fails here.

import { describe, expect, test } from 'bun:test'
import * as cli from '../../../cli/core/edit-prompt.js'
import { LOCKED_KEYS } from '../../src/editable.js'
import { ASK_EFFORT_TEXT, askPrompt, COMPONENT_RULES, CONTENT_RULES, contentPrompt, formRules, isFormAsk } from '../../server/ask-prompt.ts'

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
  test("is the cli's, word for word, with and without a page and locked keys", () => {
    expect(CONTENT_RULES).toBe(cli.CONTENT_RULES)
    for (const input of INPUTS) expect(contentPrompt(input as never)).toBe(cli.contentPrompt(input as never))
  })

  test("with components open it is the cli's prompt plus one paragraph, after the locked keys and before the page", () => {
    for (const input of INPUTS) {
      const mine = askPrompt(input as never, OPEN)
      expect(mine.split(COMPONENT_RULES)).toHaveLength(2)
      expect(mine.replace(`${COMPONENT_RULES}\n\n`, '')).toBe(cli.contentPrompt(input as never))
    }
    const keys = askPrompt({ request: 'x', locked: ['layout'], page: { path: '/', files: [{ path: 'content/a.md', text: 'A' }] } }, OPEN)
    expect(keys.indexOf('Leave these front-matter keys')).toBeLessThan(keys.indexOf(COMPONENT_RULES))
    expect(keys.indexOf(COMPONENT_RULES)).toBeLessThan(keys.indexOf('I asked while looking at the page'))
  })

  test("runs at the cli's effort for a words-only change", () => {
    expect(ASK_EFFORT_TEXT).toBe(cli.editEffort('text'))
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

  test("is not in the shared rules, so the cli's copy stays comparable", () => {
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
