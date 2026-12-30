/**
 * Which stamped paths click-to-source opens. The stamp is app-controlled and
 * ends on the editor's command line, so the refusals matter as much as the opens.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest'
import { inspectClientSource } from '../mesa-vite/inspect-client.js'
import { LOC_ATTR } from '../src/compiler.js'

const fetched = vi.fn(async () => ({}))

beforeAll(() => {
  vi.stubGlobal('fetch', fetched)
  // eslint-disable-next-line no-new-func
  new Function(inspectClientSource({ root: '/app' }))()
})
afterAll(() => { vi.unstubAllGlobals(); delete window.__fjsInspect })
beforeEach(() => { fetched.mockClear(); document.body.innerHTML = '' })

function altClick(loc) {
  const el = document.createElement('p')
  el.setAttribute(LOC_ATTR, loc)
  document.body.append(el)
  for (const type of ['mousemove', 'click']) {
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, composed: true, cancelable: true, altKey: true }))
  }
  return fetched.mock.calls.map(([url]) => new URL(url, 'http://x').searchParams.get('file'))
}

describe('click-to-source', () => {
  it.each([
    'src/routes/index.mesa:1:1',
    'src/routes/servers/[id].mesa:3:5',
    'src/routes/docs/[...slug].mesa:3:5',
    'src/routes/(app)/home.mesa:3:5',
    'src/My Pages/@me+you.md:3:5',
    'src/routes/café.mesa:3:5',
  ])('opens %s', (loc) => {
    expect(altClick(loc)).toEqual(['/app/' + loc])
  })

  it.each([
    '/etc/passwd.md:1:1',
    '../outside.mesa:1:1',
    'src/../../outside.mesa:1:1',
    'src/a.mesa;rm.mesa:1:1',
    'src/$(id).mesa:1:1',
    'src/a`id`.mesa:1:1',
    'src/a&b.mesa:1:1',
    'src\\..\\a.mesa:1:1',
    'src/a\nb.mesa:1:1',
    'src/secrets.env:1:1',
  ])('refuses %j', (loc) => {
    expect(altClick(loc)).toEqual([])
  })
})
