/*
 * audit — PAGE_AUDIT reads what is rendered, and a Mesa area warning is an error.
 */
import { PAGE_AUDIT } from '../../../../src/drive.js'

export const name = 'audit — hidden landmarks do not count, [Mesa hydrate] warnings are errors'

export async function run(t) {
  const b = await t.openChrome()
  try {
    await b.navigate(t.origin)
    await b.evaluate(`
      document.documentElement.lang = 'en';
      document.body.innerHTML = '<a class="skip-link" href="#m">skip</a><main id=m tabindex=-1><h1>t</h1></main>'
        + '<main hidden><h1>x</h1></main><dialog><h1>d</h1><h3>e</h3></dialog>';
      console.warn('[Mesa hydrate] App.mesa: re-rendered the page');
      console.warn('[Mesanine] not ours');
      return true;
    `)
    t.is(JSON.stringify(await b.evaluate(`return ${PAGE_AUDIT}`)), '[]', 'a hidden main and a closed dialog are not counted')
    await b.evaluate(`return true`)
    t.is(b.errors.length, 1, 'the hydrate warning is collected and no other', b.errors.join(' | '))
    b.errors.length = 0
  } finally { await b.close() }
}
