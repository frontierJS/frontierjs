/*
 * hidden — the `hidden` attribute takes no space, paints nothing and holds no
 * focus, whether it is static or follows state.
 */
export const name = 'hidden'

export async function run(t) {
  await t.mount(await t.compile('Hidden'))
  const before = await t.frame()
  t.ok(!before.includes('static') && !before.includes('inner') && !before.includes('run'), 'hidden elements paint nothing')
  t.ok(before.split('\n')[0].includes('toggle'), 'a hidden paragraph takes no row')

  await t.tab()
  await t.tab()
  await t.enter()
  const shown = await t.frame()
  t.expectFrame(shown, ['toggle', 'inner', 'line run end', 'after'], 'Tab skips the hidden button, and showing paints it')

  await t.enter()
  const again = await t.frame()
  t.ok(!again.includes('inner') && !again.includes('run'), 'hiding again takes them off')
}
