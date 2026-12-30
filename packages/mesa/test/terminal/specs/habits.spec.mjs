/*
 * habits — `fixtures/Habit*.mesa`: what a browser does without being told,
 * done on a terminal too.
 */
export const name = 'habits'

export async function run(t) {
  const log = []
  const push = (v) => log.push(v)

  // ─── fields ───
  const handle = await t.mount(await t.compile('HabitFields'), { log: push }, { width: 40, height: 16 })
  const field = () => handle.renderer.currentFocusedRenderable
  await t.settle()
  await t.tab()
  await t.type('zz')
  await t.press('BACKSPACE')
  t.is(field().value, 'ro', 'a readonly input takes no typing and no deleting')
  await t.tab()
  await t.type('qwer')
  t.is(field().value, 'qw', 'maxlength stops the typing')
  await t.tab()
  await t.press('BACKSPACE')
  t.is(field().plainText, '-', 'a half-typed number stays in the box')
  await t.click('empty')
  await t.settle()
  t.ok(!(await t.frame()).includes('n is -'), 'and the bound value is empty')
  await t.click('off')
  t.is(log.length, 0, 'a button in a disabled fieldset does not click')
  await t.click('unlock')
  await t.tab({ shift: true })
  let seen = null
  for (let i = 0; i < 8 && !seen; i++) { await t.tab(); if (field().value === 'ro') seen = field() }
  await t.type('z')
  t.is(seen?.value, 'roz', 'readonly lifted, it types; the disabled fieldset was never a Tab stop')

  const { writeFileSync, rmSync } = await import('node:fs')
  const good = `${(await import('node:os')).tmpdir()}/mesa-habit-${process.pid}.txt`
  writeFileSync(good, 'x')
  let file
  for (let i = 0; i < 10; i++) { await t.tab(); if (field().files) { file = field(); break } }
  await t.paste(good)
  await t.enter()
  await t.eventually(() => file.files.length === 1, 'a good path is read')
  for (let i = 0; i < file.plainText.length + good.length; i++) file.deleteCharBackward()
  await t.paste('/no/such/file')
  await t.enter()
  await t.eventually(() => file.placeholder.startsWith('no file'), 'a bad path says so')
  await t.tab()
  await new Promise((r) => setTimeout(r, 20))
  t.is(file.files.length, 1, 'and leaving the field keeps the earlier choice')
  rmSync(good)

  // ─── presses ───
  log.length = 0
  let followed = 0
  const pressed = await t.mount(await t.compile('HabitPress'), { log: push }, { width: 40, height: 20 })
  t.tui.followLinks(pressed.renderer, () => followed++)
  await t.settle()
  await t.hover('plain')
  t.ok(log.includes('move'), 'the window hears a move over plain text')
  log.length = 0
  await t.click('plain')
  t.is(log.join(), 'down,window', 'and a press there')
  log.length = 0
  await t.click('icon')
  t.is(followed, 1, 'a press on a clickable child of a link follows it')
  log.length = 0
  await t.click('save')
  t.ok(log.includes('save') && log.includes('submit'), 'and of a button submits its form')
  log.length = 0
  await t.click('more')
  t.ok((await t.frame()).includes('hidden words'), 'and of a summary opens it')
  log.length = 0
  await t.click('save', 2)
  t.ok(!log.includes('save') && !log.includes('submit') && log.includes('down'), 'a right press is a mousedown and no click')
  await t.click('OK')
  await t.settle()
  t.ok(!(await t.frame()).includes('[ OK ]'), 'a method="dialog" submit closes its dialog')

  // ─── events ───
  log.length = 0
  const events = await t.mount(await t.compile('HabitEvents'), { log: push }, { width: 40, height: 10 })
  await t.settle()
  await t.press('F1')
  t.is(log.at(-1), 'F1', 'a function key is named as a browser names it')
  await t.tab()
  log.length = 0
  await t.tab()
  t.is(log.filter((v) => v !== 'Tab').join(), 'second', 'focusout names where focus goes')
  log.length = 0
  await t.tab({ shift: true })
  t.ok(log.includes('came:second'), 'and focus where it came from')
  const doc = t.tui.pageOf(events.renderer)
  await t.press('\x1b[6~')
  t.ok(doc.scrollTop > 0, 'PageDown in a one-line field turns the page')

  // ─── the top level ───
  await t.mount(await t.compile('HabitTop'))
  await t.settle()
  const frame = await t.frame()
  t.expectFrame(frame, ['Hello World, bye'], 'top-level text and inline tags share a line')
  t.ok(frame.includes('Two'), 'a numeric select value chooses the option with that text')

  // ─── markup ───
  const m = t.tui.markupText
  t.is(m('<li>Item<ul><li>Sub</li></ul></li>'), 'Item\nSub', 'an opening block breaks the line')
  t.is(m('Intro<p>para</p>'), 'Intro\npara', 'text before a paragraph is its own line')
  t.is(m('<tr><td>a</td><td>b</td></tr>'), 'a b', 'cells are apart')
  t.is(m('<figcaption>cap</figcaption>text'), 'cap\ntext', 'every block tag counts')
  t.is(m('one<br><br>two'), 'one\n\ntwo', 'two breaks leave an empty line')
  t.is(m('<p>a<br></p><p>b</p>'), 'a\nb', 'a break ending a block adds none')
  t.is(m('x<pre>a\n  b\n</pre>y'), 'x\na\n  b\ny', 'a <pre> in markup keeps its white space')
  t.is(m(' <b>x</b> '), ' x ', 'edge spaces stay for the text beside')
}
