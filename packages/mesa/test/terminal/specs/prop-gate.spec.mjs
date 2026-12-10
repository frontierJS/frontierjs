/*
 * prop-gate — `fixtures/PropGate.mesa` passes `Card` a prop computed by a
 * call over `b` beside a plain `count={a}` and a callback prop.
 *
 * A green run pins that each prop re-runs on its own triggers alone: the
 * terminal emitter once pushed every prop from one effect, so a click that
 * moved `a` re-ran `label(b)` too, and the callback reached the child as a
 * new function on every push.
 */
export const name = 'prop-gate'

export async function run(t) {
  const PropGate = await t.compile('PropGate')
  await t.mount(PropGate, {}, { height: 12 })

  let frame = await t.frame()
  t.expectFrame(frame, ['B0 run 1 (0)', 'Pick', 'Bump'], 'the call ran once at mount')

  await t.tab()
  await t.enter()
  frame = await t.frame()
  t.expectFrame(frame, ['B0 run 1 (1)'], 'a sibling prop moved and the call did not re-run')

  await t.tab()
  await t.enter()
  frame = await t.frame()
  t.expectFrame(frame, ['B1 run 2 (1)'], 'its own trigger moved and it re-ran once')
}
