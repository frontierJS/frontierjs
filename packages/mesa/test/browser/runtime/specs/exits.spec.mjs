/*
 * exits — `$.fade` out of each block, with the browser running the transition.
 */
export const name = '{@attach} exits'
export const covers = ['attach-exit']

const BLOCKS = ['if', 'each', 'key', 'portal']

export async function run(t) {
  await t.mount('exits')
  await t.eventually(`getComputedStyle(document.querySelector('.if')).opacity`, '1', 'the entrance arrived')
  await t.eventually(`document.querySelector('#slid').style.height + document.querySelector('#slid').style.overflow`, '', 'a slide leaves no height behind')
  t.is(await t.evaluate(`return document.querySelector('#slid').style.opacity;`), '0.5', 'and arrives at the inline opacity')

  await t.evaluate(`await new Promise((r) => setTimeout(r, 500));`)
  const mid = await t.evaluate(`
    document.querySelector('#go').click();
    await new Promise((r) => setTimeout(r, 150));
    return ${JSON.stringify(BLOCKS)}.map((c) => Number(getComputedStyle(document.querySelector('.' + c) ?? document.head).opacity) * (document.querySelector('.' + c) ? 1 : -1));
  `)
  BLOCKS.forEach((block, i) => t.ok(mid[i] > 0 && mid[i] < 1, `${block}: part way through its fade`))

  t.is(await t.evaluate(`return ['if', 'portal'].map((c) => document.querySelector('.' + c).inert).join();`), 'true,true', 'a leaving element takes no press')
  await t.eventually(`[...document.querySelectorAll('.if, .each, .key, .portal')].map((e) => e.textContent).join()`, '2,2', 'and each is gone after it')
}
