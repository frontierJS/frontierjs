/*
 * editor.mjs — the owner's editor without a browser: its `.mesa` files compile,
 * `live.js` swaps words on a page (happy-dom), and `reload.js` decides when the
 * page may reload itself and what comes back after.
 *
 * Run: node test/editor.mjs
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseJs } from 'acorn'
import { Window } from 'happy-dom'
// The workspace's compiler, not node_modules' snapshot (see blocks.mjs).
import { compileSource } from '../../mesa/src/compiler.js'
import { hunkChanges, liveWords, wordsIn } from '../src/editor/live.js'
import { filesCount } from '../src/editor/palette.js'
import { RELOADED, RESTORE, isIdle, mayReload, planReload, saveNeedsReload, takeRestore } from '../src/editor/reload.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

// ─── every editor file compiles ──────────────────────────────────────────────
for (const name of ['Editor.mesa', 'Ask.mesa', 'Field.mesa', 'Inline.mesa']) {
  try {
    const ctx = await compileSource(readFileSync(join(ROOT, 'src/editor', name), 'utf8'), { filename: name })
    parseJs(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
    const warned = (ctx.warnings ?? []).map((w) => w.code ?? w.message ?? String(w))
    check(`${name} compiles to parseable JS`, true)
    if (warned.length) console.log(`    warnings: ${warned.join(', ')}`)
  } catch (err) {
    check(`${name} compiles to parseable JS`, false, err.message)
  }
}

// ─── live.js on a page ───────────────────────────────────────────────────────
{
  const window = new Window({ url: 'http://preview.test/' })
  globalThis.document = window.document
  const page = (html) => { document.body.innerHTML = html }

  const PATH = 'content/blocks/BookingForm.mesa'
  const H3 = `<h3 data-fjs-loc="${PATH}:547:13" class="sect"><span aria-hidden="true" data-fjs-loc="${PATH}:547:30" class="num">02</span>Tell us about your home</h3>`
  const asked = hunkChanges(PATH, ['@@ -547,1 +547,1 @@',
    '-  <h3 class="sect"><span class="num" aria-hidden="true">02</span>Tell us about your home</h3>',
    '+  <h3 class="sect"><span class="num" aria-hidden="true">02</span>Share some details!</h3>'].join('\n'))
  check("the reported line reduces to its words", JSON.stringify(asked.changes.map((c) => [c.line, c.old, c.next, c.plain]))
    === '[[547,"Tell us about your home","Share some details!",true]]', JSON.stringify(asked))

  {
    page(H3)
    const span = document.querySelector('span')
    const live = liveWords()
    const waiting = live.show(asked.changes)
    const h3 = document.querySelector('h3')
    check('words beside a child element swap (the reported h3)', waiting === 0 && h3.textContent === '02Share some details!', `${waiting} ${h3.textContent}`)
    check('the child element is left alone', h3.firstElementChild === span && span.textContent === '02' && span.getAttribute('class') === 'num')
    live.restore()
    check('restore puts the text node back', h3.textContent === '02Tell us about your home' && h3.firstElementChild === span)
  }
  {
    // Inline's optimistic show goes through the same swap, by its exact stamp.
    page(H3)
    const live = liveWords()
    const waiting = live.show([{ loc: `${PATH}:547:13`, old: 'Tell us about your home', next: 'Share some details!', plain: true }])
    check("a hand edit's show by stamp swaps the text node too", waiting === 0 && document.querySelector('h3').textContent === '02Share some details!')
  }
  {
    page(`<p data-fjs-loc="${PATH}:3:1">Hi <b>there</b> Hi</p>`)
    const live = liveWords()
    const waiting = live.show([{ path: PATH, line: 3, old: 'Hi', next: 'Hello', plain: true }])
    check('two text nodes showing the old words wait', waiting === 1 && document.querySelector('p').textContent === 'Hi there Hi')
    check('wordsIn names no node for two matches', wordsIn(document.querySelector('p'), 'Hi') === null)
  }
  {
    page(`<p data-fjs-loc="${PATH}:11:1" class="gold-text">SEO</p>`)
    const tag = hunkChanges(PATH, ['@@ -11,1 +11,1 @@', '-<p class="gold-text">SEO</p>', '+<p class="blue-text">SEO</p>'].join('\n'))
    const waiting = liveWords().show(tag.changes)
    check('a tag change waits', waiting === 1 && document.querySelector('p').getAttribute('class') === 'gold-text')
  }
  {
    page(`<p data-fjs-loc="content/routes/index.md:5:1">Open daily</p>`)
    const live = liveWords()
    const waiting = live.show([{ path: 'content/routes/index.md', line: 5, old: 'Open daily', next: 'Open every day', plain: true }])
    check('a plain element still swaps as before', waiting === 0 && document.querySelector('p').textContent === 'Open every day')
  }
  {
    page(`<p data-fjs-loc="content/routes/index.md:5:1">Open <em>daily</em></p>`)
    const waiting = liveWords().show([{ path: 'content/routes/index.md', line: 5, old: 'Open daily', next: 'Open every day', plain: true }])
    check('words split across a child still wait', waiting === 1)
  }
  {
    page(`<div data-fjs-editor-ui><h3 data-fjs-loc="${PATH}:547:13"><span>02</span>Tell us about your home</h3></div>`)
    check("the editor's own elements are never swapped", liveWords().show(asked.changes) === 1)
  }
  await window.happyDOM.close()
}

// ─── reload.js ───────────────────────────────────────────────────────────────
{
  check('idle with nothing open or typed', isIdle({}))
  check('an unsaved form or inline edit is not idle', !isIdle({ unsaved: true }))
  check('typed words in the Ask box are not idle', !isIdle({ typed: 'make it blue' }))
  check('only spaces typed is idle', isIdle({ typed: '  \n' }))
  check('a running ask is not idle', !isIdle({ running: true }))

  const store = () => {
    const m = new Map()
    return { getItem: (k) => m.has(k) ? m.get(k) : null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }
  }
  check('a rebuild with no commit never reloads', !mayReload(null, 'dev', null))

  const s = store()
  check('the first rebuild of a commit reloads', planReload(s, { draft: 'dev', commit: 'c1', asking: true, picking: true }))
  check(`${RELOADED} holds draft@commit`, s.getItem(RELOADED) === 'dev@c1')
  check('the same commit never reloads twice', !planReload(s, { draft: 'dev', commit: 'c1', asking: true }))
  const back = takeRestore(s, 'dev')
  check(`${RESTORE} brings the Ask panel back`, back?.asking === true && back.picking === true && back.commit === 'c1', JSON.stringify(back))
  check('the restore applies once', takeRestore(s, 'dev') === null)
  check('after the reload the same commit still never reloads', !planReload(s, { draft: 'dev', commit: 'c1' }) && s.getItem(RESTORE) === null)
  check('a later commit reloads again', planReload(s, { draft: 'dev', commit: 'c2', asking: false, picking: false }))
  check("another draft's restore is not applied, and is dropped", takeRestore(s, 'other') === null && s.getItem(RESTORE) === null)

  const broken = { getItem: () => null, setItem: () => { throw new Error('quota') }, removeItem() {} }
  check('storage that refuses a write never reloads', !planReload(broken, { draft: 'dev', commit: 'c1' }))
  check('no storage never reloads', !planReload(null, { draft: 'dev', commit: 'c1' }) && takeRestore(null, 'dev') === null)
  check('a hand save whose words showed at once never reloads', !saveNeedsReload({ waiting: 0 }))
  check('a hand save that left one change waiting reloads', saveNeedsReload({ waiting: 1 }))
  check('a component saved whole in the code form reloads', saveNeedsReload({ waiting: 0, unshown: true }))
  check('no save, no reload', !saveNeedsReload(null) && !saveNeedsReload({}))

  // The bar's count: components apart only when the server lists them.
  const listed = ['content/routes/index.md', 'content/routes/about.md', 'content/blocks/BookingForm.mesa']
  check('no code answer counts every file as a page', filesCount(listed, null) === '3 pages' && filesCount(listed.slice(0, 1)) === '1 page')
  check('an empty code answer reads as before', filesCount(listed, []) === '3 pages')
  check('listed components are counted apart', filesCount(listed, ['content/blocks/BookingForm.mesa']) === '2 pages, 1 component', filesCount(listed, ['content/blocks/BookingForm.mesa']))
  check('plural components', filesCount([...listed, 'content/blocks/Hero.mesa'], ['content/blocks/BookingForm.mesa', 'content/blocks/Hero.mesa']) === '2 pages, 2 components')

  const junk = store(); junk.setItem(RESTORE, '{not json')
  check('a garbled restore is dropped', takeRestore(junk, 'dev') === null && junk.getItem(RESTORE) === null)
}

if (failed.length) {
  console.log(`\n${failed.length} failed`)
  process.exit(1)
}
console.log('\nall passed')
