/*
 * {#virtual each} — the window drawn is the one in view wherever the list sits
 * in its scroller, and stays so when the scroller grows.
 *
 * The list counted scrollTop from its own first row, so one 2000px down the
 * page drew rows a hundred off and showed a blank view. Only a browser has the
 * layout that says so.
 */
export const name = '{#virtual each} draws the rows in view, wherever the list sits'
export const covers = ['virtual-each']

/** The rows a scroller shows: every one, when nothing in view is missing. */
const inView = (id) => `(() => {
  const box = document.getElementById('${id}').getBoundingClientRect();
  return [...document.querySelectorAll('#${id} .vp')]
    .filter((p) => { const r = p.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom })
    .map((p) => p.textContent).join(',');
})()`
const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i).join(',')
const scroll = (id, top) => `document.getElementById('${id}').scrollTop = ${top}; return true;`

export async function run(t) {
  await t.mount('virtual-place')

  // 200px of view, 60 of it the header.
  await t.eventually(inView('framed'), range(0, 6), 'rows start under a header')
  t.is(await t.evaluate(`
    const kids = [...document.getElementById('framed').children].filter((e) => e.tagName !== 'DIV');
    return kids[0].tagName + ' ' + kids.at(-1).tagName;
  `), 'HEADER FOOTER', 'and sit between the header and the footer')
  t.is(await t.evaluate(`return document.getElementById('framed').scrollHeight;`), 20090,
    'with the whole list between them')
  await t.evaluate(scroll('framed', 1060))
  await t.eventually(inView('framed'), range(50, 59), 'and scroll by their own offset, not the header\'s')
  await t.evaluate(scroll('framed', 30000))
  await t.eventually(inView('framed'), range(991, 999), 'down to the last row, over the footer')

  // The list starts 2007px down #outer: 2000 of page and a border.
  t.ok(await t.evaluate(`return document.querySelectorAll('#deep .vp').length < 30;`), 'a list below the view draws one window')
  await t.evaluate(scroll('outer', 2407))
  await t.eventually(inView('outer'), range(20, 29), 'a list far down an ancestor scroller draws the rows in view')

  await t.evaluate(`document.getElementById('outer').style.height = '800px'; return true;`)
  await t.eventually(inView('outer'), range(20, 59), 'and draws more when the scroller grows, with no scroll')

  // Two rows measured alone leave out the gap between rows.
  await t.evaluate(`window.__vp.grow(); return true;`)
  await t.eventually(`document.getElementById('grows').scrollHeight`, 30000,
    'a list grown from two rows measures its pitch again, gap and all')

  t.is(await t.evaluate(`return document.querySelectorAll('.vp').length < 150;`), true, 'and no list draws every row')
}
