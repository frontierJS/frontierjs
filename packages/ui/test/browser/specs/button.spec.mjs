/*
 * button.spec.mjs -- Button's <a> branch.
 *
 * `FJS-4586`: onclick is a declared prop, so it is not in $attributes, and
 * only the <button> branch wired it. `<Button href onclick>` rendered a link
 * whose click called nothing, which is the shape of a row link that opens a
 * panel on a plain click and keeps its href for a modified one.
 */
export const name   = 'Button with an href'
export const covers = ['forms/Button']

const clicks = `document.querySelector('#clicks').textContent`

export async function run(t) {
  await t.mount('button')

  t.is(await t.evaluate(`return document.querySelector('#stage #link').tagName;`), 'A',
    'an href renders a link')

  await t.clickAt('#stage #link')
  await t.eventually(clicks, '1', 'a click on the link calls its onclick')
  t.is(await t.evaluate(`return location.hash;`), '',
    'the handler cancelled the navigation it was handed')

  // The <button> branch drops a click while loading; the link must not differ.
  await t.clickAt('#stage #busy')
  t.is(await t.evaluate(`return ${clicks};`), '1', 'a loading link does not call its onclick')

  // A small size is a smaller box, not only smaller type (FJS-D1090).
  const box = (id) => t.evaluate(`const r = document.querySelector('#${id}').getBoundingClientRect(); return { w: r.width, h: r.height };`)
  const md = await box('md')
  const big = []
  for (const id of ['sm', 'xs', 'sm-typed', 'sm-link']) {
    const b = await box(id)
    if (!(b.h < md.h && b.w < md.w - 1)) big.push(`#${id} ${b.w} x ${b.h}`)
  }
  t.is(big.join(', '), '', 'a small Button is a smaller box than an md one')

  // The page outlives the spec, and the loading link did navigate.
  await t.evaluate(`history.replaceState(null, '', location.pathname + location.search); return true;`)
}
