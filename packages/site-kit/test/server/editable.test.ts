// test/server/editable.test.ts — which files an owner may change, with an app's
// components opened and not (`FJS-D1226`).

import { describe, expect, test } from 'bun:test'
import { changeRefusal as siteChangeRefusal, pathRefusal as sitePathRefusal } from '../../src/editable.js'
import { editableRules } from '../../server/editable.ts'

const { changeRefusal, isCode, pathRefusal } = editableRules({ components: true })

const COMPONENTS = ['content/blocks/hero.mesa', 'content/layouts/Page.mesa', 'content/blocks/deep/er/Card.mesa']
const STILL_REFUSED = [
  'content/blocks/hero.js',
  'content/blocks/hero.ts',
  'content/theme.css',
  'content/media/logo.svg',
  'content/settings/site.js',
  'content/package.json',
  'package.json',
  'bun.lock',
  'src/x.mesa',
  'x.mesa',
  '/content/x.mesa',
  'content/../x.mesa',
  '../x.mesa',
  'content/./x.mesa',
  'content//x.mesa',
  'content/x.mesa/',
  'content',
  '',
]

describe("an app that opens components", () => {
  test('a .mesa under content/ is code, may be written, and may change in any way', () => {
    for (const path of COMPONENTS) {
      expect([path, isCode(path), pathRefusal(path)]).toEqual([path, true, null])
      expect(changeRefusal(path, null, '<h1>New</h1>')).toBeNull()
      expect(changeRefusal(path, '<h1>Was</h1>', null)).toBeNull()
      expect(changeRefusal(path, '<h1>Was</h1>', '<script>let x = 1</script>')).toBeNull()
    }
  })

  test("everything else is exactly the shared rule's answer", () => {
    for (const path of STILL_REFUSED) {
      expect([path, isCode(path)]).toEqual([path, false])
      expect(pathRefusal(path)).toBe(sitePathRefusal(path))
      expect(changeRefusal(path, 'a', 'b')).toBe(siteChangeRefusal(path, 'a', 'b'))
    }
    for (const path of ['content/routes/index.md', 'content/settings/robots.txt', 'content/media/photo.jpg', 'content/public/llms.txt']) {
      expect(isCode(path)).toBe(false)
      expect(pathRefusal(path)).toBeNull()
    }
    expect(pathRefusal('content/routes/index.md')).toBe(sitePathRefusal('content/routes/index.md'))
    expect(pathRefusal('content/public/booking.js')).toMatch(/developer's/)
  })

  test("a markdown file still has its locked keys, and a non-path is not code", () => {
    const was = '---\ntone: muted\n---\nHi\n'
    expect(changeRefusal('content/routes/a.md', was, was.replace('muted', 'danger'))).toBe(
      siteChangeRefusal('content/routes/a.md', was, was.replace('muted', 'danger')),
    )
    expect(changeRefusal('content/routes/a.md', was, was.replace('muted', 'danger'))).toMatch(/tone/)
    for (const v of [undefined, null, 5, {}]) expect(isCode(v)).toBe(false)
  })

  test('one that does not refuses a component as any other code', () => {
    const closed = editableRules()
    for (const path of COMPONENTS) {
      expect([path, closed.isCode(path)]).toEqual([path, false])
      expect(closed.pathRefusal(path)).toMatch(/developer's/)
    }
  })
})
