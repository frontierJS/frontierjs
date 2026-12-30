/*
 * host-targets — `fixtures/HostTargets.mesa`: what the terminal runtime owes
 * that only a painted frame shows (`FJS-5112`): a summary written in a block,
 * a button named by its label, a dim that comes off, a select leaving a
 * disabled choice, a listener destroyed mid-event, and the mount's own
 * focus and disposal.
 */
export const name = 'host-targets'

export async function run(t) {
  const Component = await t.compile('HostTargets')
  await t.mount(Component, {}, { width: 40, height: 30 })
  await t.settle()
  let frame = await t.frame()
  t.expectFrame(frame, ['More'], 'a summary inside a block heads its <details>')
  t.expectFrame(frame, ['Shut'], 'a button with text in an element paints that')
  t.ok(!frame.includes('Close dialog'), 'and not its label beside it')
  t.ok(!frame.includes('true'), 'a bare text attribute paints no word')

  await t.click('flip')
  t.expectFrame(await t.frame(), ['Fold'], 'a changed aria-label is painted')

  t.ok(await t.attributesAt('faint'), 'muted text is dim')
  await t.click('mute')
  t.is(await t.attributesAt('faint'), 0, 'and is not once the class goes')

  t.tui.focusPrev()
  await t.settle()
  t.tui.focusNext()
  await t.press('x')
  t.expectFrame(await t.frame(), ['heard last'], 'a listener destroyed by an earlier one does not run')
  await t.press('x')
  t.expectFrame(await t.frame(), ['heard last last'], 'and takes no other listener with it')

  const first = await t.mount(Component, {}, { width: 60, height: 30 })
  await t.settle()
  t.expectFrame(await t.frame(), ['three'], 'the select starts on its disabled choice')
  // The select is the last control, so backwards from nothing is one step to it.
  t.tui.focusPrev()
  await t.settle()
  await t.press('ARROW_DOWN')
  t.expectFrame(await t.frame(), ['four'], 'Down from a disabled choice goes on, not back to the first')
  const held = first.renderer.currentFocusedRenderable
  t.tui.sideOf(first.renderer)
  t.tui.focusPane(first.renderer, 'page')
  t.ok(first.renderer.currentFocusedRenderable === held, 'the page returns to what held focus before the pane')

  const handle = await t.mount(Component, {}, { width: 40, height: 60 })
  const second = t.tui.mount(Component, { renderer: handle.renderer })
  await t.settle()
  handle.dispose()
  await t.settle()
  t.expectFrame(await t.frame(), ['More', 'faint'], 'disposing one mount leaves a later one in the same parent')
  second.dispose()
}
