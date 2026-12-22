/*
 * multiselect-parity.spec.mjs — the collapse chip, and what the events say.
 *
 * `FJS-397` items (3) and (4). Both are things the Svelte component this one
 * replaced had and this one did not: a long selection grew the control down
 * the page, and `onchange` was the only signal, so a caller could see that the
 * selection was now X and never what MOVED — recoverable only by keeping a
 * copy of the previous value and diffing it.
 *
 * The event assertions are ordered, not just present. `oncreate` firing after
 * `onadd` would mean a listener persisting a minted option sees the selection
 * change first, which is the wrong way round for anything writing it to a
 * server before the form is saved.
 */
export const name = 'MultiSelect — collapse and events'
export const covers = ['forms/MultiSelect']

const log      = `document.querySelector('#events-log').textContent.trim()`
const pills    = (id) => `[...document.querySelectorAll('${id} .pill')]`
const summary  = `document.querySelector('#collapse .fjs-multiselect-summary')`

export async function run(t) {
  await t.mount('multiselect-parity')

  /* ── a value no option names ──────────────────────────────────────────── */

  // A `String[]` column opened for edit: the clear button drew, so the control
  // knew it held two values, and no token said which (FJS-1963).
  t.is(await t.evaluate(`
    return [...document.querySelectorAll('#typed .pill')].map(p => p.textContent.trim()).join(',');
  `), 'Estimate,Repeat', 'a stored value with no option behind it still draws its token')

  /* ── collapse ─────────────────────────────────────────────────────────── */

  // Five selected, collapseAfter={4}: one chip standing for all of them, and
  // none of the tokens it replaced.
  t.is(await t.evaluate(`return ${summary}?.textContent.trim() ?? null;`), '5 selected',
    'past the threshold the tokens collapse to one chip that counts them')

  t.is(await t.evaluate(`return ${pills('#collapse')}.filter(p => !p.classList.contains('fjs-multiselect-summary')).length;`), 0,
    'and no individual token is rendered beside it')

  // A button, not a styled span — it is the only way back and a keyboard has
  // to reach it.
  t.is(await t.evaluate(`return ${summary}?.tagName;`), 'BUTTON',
    'the chip is focusable, being the only route back to the tokens')

  await t.clickAt('#collapse .fjs-multiselect-summary')
  await t.eventually(`${pills('#collapse')}.length`, 5,
    'clicking it expands to every token')
  t.is(await t.evaluate(`return ${summary} === null;`), true,
    'and the chip goes away while expanded')

  /* ── the events ───────────────────────────────────────────────────────── */

  // Add by clicking an option.
  await t.evaluate(`
    document.querySelector('#events input').focus();
    await waitSettled('body');
  `)
  await t.evaluate(`
    const opt = document.querySelector('#events .fjs-multiselect-option');
    opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    opt.click();
    await waitSettled('body');
  `)

  t.is(await t.evaluate(`return ${log};`), 'add:email change:1',
    'an add reports the value that arrived, then the new selection')

  // Remove by its own close button.
  await t.evaluate(`
    document.querySelector('#events .pill-close').click();
    await waitSettled('body');
  `)
  t.is(await t.evaluate(`return ${log};`), 'add:email change:1 remove:email change:0',
    'a remove reports the value that left')

  // allowNew mints a value: create fires BEFORE add, so a listener persisting
  // the option has it before anything reacts to the selection.
  await t.evaluate(`
    const input = document.querySelector('#events input');
    input.focus();
    await waitSettled('body');
  `)
  await t.type('brand new')
  await t.press('Enter')

  await t.eventually(log, 'add:email change:1 remove:email change:0 create:brand new add:brand new change:1',
    'a minted value reports create before add')

  /* ── number mode mints only a decimal number ──────────────────────────── */

  // Typed after a good one, so a control that refuses everything cannot pass.
  await t.evaluate(`
    document.querySelector('#numbers input').focus();
    await waitSettled('body');
  `)
  for (const text of ['3', 'abc', '0x1F']) {
    await t.type(text)
    await t.press('Enter')
    await t.evaluate(`
      const input = document.querySelector('#numbers input');
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitSettled('body');
    `)
  }
  await t.eventually(`document.querySelector('#counts').textContent.trim()`, '[3]',
    'number mode refuses a new item that is not a decimal number')
  t.is(await t.evaluate(`return ${pills('#numbers')}.map(p => p.textContent.trim()).join(',')`), '3',
    'and draws no chip for one')

  /* ── a search's answer is listed ──────────────────────────────────────── */

  // The answer was written into the option map in place, and the list is
  // derived from that map, so the server was asked and nothing was drawn.
  await t.evaluate(`
    document.querySelector('#searched input').focus();
    await waitSettled('body');
  `)
  await t.type('ze')
  await t.eventually(
    `[...document.querySelectorAll('#searched .fjs-multiselect-option')].map(o => o.textContent.trim()).join(',')`,
    'Zeta (ze)', 'the rows a search answered are listed')

  /* ── a search that matched something the label does not say ────────────── */

  const beyond = `[...document.querySelectorAll('#beyond .fjs-multiselect-option')].map(o => o.textContent.trim()).join(',')`
  await t.evaluate(`
    document.querySelector('#beyond input').focus();
    await waitSettled('body');
  `)
  await t.type('na')
  await t.evaluate(`await new Promise(r => setTimeout(r, 100));`)
  await t.type('vy')
  await t.eventually(beyond, 'Navy Pier,Grace Hopper,Hyman Rickover',
    'rows the server matched on another column are listed, in its order, after the label matches')
  await t.eventually(`document.querySelector('#answered').textContent.includes('navy,na')`, 'true',
    'the slower query typed over answers last')
  t.is(await t.evaluate(`await waitSettled('body'); return ${beyond};`), 'Navy Pier,Grace Hopper,Hyman Rickover',
    'and neither adds its rows nor takes these away')

  // `x` is answered with nothing, so rows held from `navy` would show here.
  await t.type('x')
  await t.eventually(`document.querySelector('#beyond [role=listbox]')?.textContent.trim()`, 'No options',
    'an answer is listed only for the words it was asked for')

  /* ── a search that failed ─────────────────────────────────────────────── */

  // An unhandled rejection fails this spec on its own, as a page error.
  const failedList = `document.querySelector('#failed [role=listbox]')?.textContent.trim()`
  const failedHint = `(document.querySelector('#failed .field-hint')?.textContent.trim() ?? '')`
  const ask = async (text) => {
    await t.evaluate(`
      const input = document.querySelector('#failed input');
      input.focus();
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await waitSettled('body');
    `)
    await t.type(text)
  }
  await ask('zz')
  await t.eventually(failedList, 'Options could not be loaded — search is down',
    'a search that failed says so in the list, not that nothing matched')
  t.is(await t.evaluate(`return ${failedHint};`), 'Options could not be loaded — search is down',
    'and in the hint, where every picker says it')

  // The control: a search that matched nothing must still read as that.
  await ask('none')
  await t.eventually(failedList, 'No options', 'a search that matched nothing still says No options')
  t.is(await t.evaluate(`return ${failedHint};`), '', 'and the failure before it is gone from the hint')
}
