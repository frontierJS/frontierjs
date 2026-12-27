/*
 * image-compare.spec.mjs — ImageCompare, two pictures and a divider.
 *
 * What only a browser can say: the two pictures share one box, a real pointer
 * moves the split and keeps moving it past the edge, and the keys move the same
 * one.
 */
export const name = 'ImageCompare'
export const covers = ['display/ImageCompare']

const now = `document.querySelector('#pair [role=slider]').getAttribute('aria-valuenow')`
const clip = `getComputedStyle(document.querySelector('#pair .fjs-image-compare-after')).clipPath`
const box = (sel) => `
  const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
  return { x: r.x, y: r.y, width: r.width, height: r.height }
`

export async function run(t) {
  await t.mount('image-compare')

  const pair = await t.evaluate(box('#pair'))
  t.is(pair.width + 'x' + pair.height, '640x360', 'the box takes the picture\'s shape')
  t.is(JSON.stringify(await t.evaluate(box('#pair .fjs-image-compare-after'))), JSON.stringify(pair), 'the second picture lies over the first')
  t.is(await t.evaluate(`return ${now}`), '50', 'it starts where it was told')
  t.is(await t.evaluate(`return ${clip}`), 'inset(0px 0px 0px 50%)', 'and the second picture is cut there')

  /* ── a press jumps the divider, and a drag carries it ─────────────────── */

  const at = (p) => ({ x: pair.x + pair.width * p, y: pair.y + 100 })
  await t.drag(at(0.3), at(0.2), { release: false })
  await t.eventually(now, '20', 'the split follows the pointer')
  t.is(await t.evaluate(`return document.querySelector('#pair').classList.contains('dragging')`), true, 'and says it is being dragged')
  await t.drag(at(0.2), { x: pair.x + pair.width + 200, y: pair.y + 100 }, { press: false })
  await t.eventually(now, '100', 'past the edge it stops at 100')
  t.is(await t.evaluate(`return document.querySelector('#pair').classList.contains('dragging')`), false, 'the release ends it')

  /* ── the keys move the same divider ───────────────────────────────────── */

  t.is(await t.evaluate(`return document.activeElement.getAttribute('aria-label')`), 'Compare the sink', 'the press focused the control')
  for (const [key, want] of [['Home', '0'], ['ArrowRight', '5'], ['ArrowRight', '10'], ['ArrowLeft', '5'], ['End', '100'], ['ArrowRight', '100']]) {
    await t.press(key)
    await t.eventually(now, want, `${key} → ${want}`)
  }

  /* ── the caption shows the second picture ─────────────────────────────── */

  await t.clickAt('#pair .fjs-image-compare-caption')
  await t.eventually(now, '4', 'the caption button reveals it')
}
