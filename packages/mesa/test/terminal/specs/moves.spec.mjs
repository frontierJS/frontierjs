/*
 * moves — `fixtures/Moves.mesa`: a keyed row that moves after a block in it
 * opened or closed, a row changed in place, and an option whose value is
 * `false` or `null` (`FJS-5111`).
 *
 * A row's nodes were listed when it was built, so a reversed list left an
 * opened block behind and put a closed one back.
 */
export const name = 'moves'

const rows = (frame) => frame.split('\n').map((l) => l.trim()).filter((l) => /^(row|more) /.test(l)).join(' / ')

export async function run(t) {
  await t.mount(await t.compile('Moves'), {}, { width: 40, height: 16 })
  await t.settle()
  const click = async (label) => { await t.click(label); return t.frame() }
  t.expectFrame(await t.frame(), ['No ', 'Nobody'], 'an option may stand for false or null')

  await click('open')
  t.is(rows(await click('reverse')), 'row two / more 2 / row one / more 1', 'a row takes a block that opened since with it')

  t.is(rows(await click('open')), 'row two / row one', 'the blocks close where they moved to')
  t.is(rows(await click('reverse')), 'row one / row two', 'a closed block does not come back when the row moves')

  t.is(rows(await click('edit')), 'row NEW / row two', 'items = items draws a row changed in place')
}
