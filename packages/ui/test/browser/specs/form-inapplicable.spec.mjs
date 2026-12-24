/*
 * form-inapplicable.spec.mjs — a control its row's type does not have.
 *
 * `@check("type = 'todo' OR owner IS NULL")` refuses any value on another type,
 * so a box for it can only fail. The answer is in the record, and the failure
 * only a browser sees is what is left behind: a box hidden with a value under it
 * sends that value, and the refusal has nowhere on screen to go.
 *
 * Coming BACK is asserted for the reason form-required-where asserts it, and for
 * one more: what was typed must still be there, since hiding is not clearing.
 */
export const name = 'Form — a column another type has'
export const covers = ['forms/Form']

const shown = (sel) => `String(!!document.querySelector(${JSON.stringify(sel)}))`

async function set(t, sel, value) {
  await t.evaluate(`
    const el = document.querySelector(${JSON.stringify(sel)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('input',  { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  `)
}
const submit = (t, form) => t.evaluate(`document.querySelector('${form} form').requestSubmit(); return true;`)

export async function run(t) {
  await t.mount('form-inapplicable')

  /* ── what is drawn follows the type ───────────────────────────────────── */

  t.is(await t.evaluate('return ' + shown('#edit [name=size]')), 'true', 'a heading has a size')
  t.is(await t.evaluate('return ' + shown('#edit [name=owner]')), 'false', 'and no owner')
  t.is(await t.evaluate('return ' + shown('#edit [name=note]')), 'true', 'a column every type has is drawn')

  await set(t, '#edit [name=size]', '0')
  await set(t, '#edit [name=type]', 'todo')
  await t.eventually(shown('#edit [name=owner]'), 'true', 'picking to-do draws the owner')
  t.is(await t.evaluate('return ' + shown('#edit [name=size]')), 'false', 'and takes the size away')
  t.is(await t.evaluate('return ' + shown('#edit fieldset')), 'false', 'with the section that held nothing else')

  await set(t, '#edit [name=type]', 'heading')
  await t.eventually(shown('#edit [name=size]'), 'true', 'going back draws the size again')
  t.is(await t.evaluate(`return document.querySelector('#edit [name=size]').value`), '0', 'holding what was typed')

  /* ── what is sent is what the row may hold ────────────────────────────── */

  // The 0 left under the hidden box breaks `minimum: 1`. Validated, it refuses
  // the submit with a message no box on screen can show.
  await set(t, '#edit [name=type]', 'todo')
  await t.eventually(shown('#edit [name=owner]'), 'true', 'to-do again')
  await set(t, '#edit [name=owner]', 'ann')
  await submit(t, '#edit')
  await t.eventually('window.kitSent().length', 1, 'the form saves over a hidden invalid value')
  t.is(await t.evaluate('return JSON.stringify(window.kitSent()[0])'),
    JSON.stringify({ id: 'b-1', type: 'todo', size: null, owner: 'ann', note: 'hi' }),
    'and sends null for the column this type does not have')

  /* ── a create names the defaulted column it must not have ─────────────── */

  await submit(t, '#create')
  await t.eventually('window.kitSent().length', 2, 'the create saves')
  t.is(await t.evaluate('return String(window.kitSent()[1].owner)'), 'null',
    'with null for a defaulted column, which the database would otherwise fill in')

  /* ── a hand-written control cannot be undrawn, so it is locked ────────── */

  t.is(await t.evaluate(`return document.querySelector('#hand [name=owner]').disabled`), true, 'the owner is locked')
  t.is(await t.evaluate(`return document.querySelector('#hand [name=size]').disabled`), false, 'the size is not')
}
