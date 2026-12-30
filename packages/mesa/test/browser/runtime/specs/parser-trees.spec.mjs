/*
 * parser trees — where the browser's HTML parser builds a tree the source does
 * not spell: the `<tbody>` it puts around a bare `<tr>`, and the namespace
 * markup inside an `<svg>` takes. happy-dom does neither, so a compiled walk
 * that is one level off threw at mount with a green unit suite.
 */
export const name = 'parser trees'
export const covers = ['implied-tbody', 'html-in-svg']

export async function run(t) {
  await t.mount('parser-trees')
  const read = () => t.evaluate(`
    const text = (s) => [...document.querySelectorAll(s)].map((n) => n.textContent.trim()).join();
    const box = (s) => document.querySelector(s)?.getBoundingClientRect().width ?? null;
    return {
      plain: text('#plain td'), listed: text('#listed td'), bodies: document.querySelectorAll('#listed > tbody').length,
      stray: document.querySelectorAll('table > tr').length,
      circle: box('#art circle'), rect: box('#art rect'),
    };
  `)

  let page = await read()
  t.is(page.plain, '2,4', 'a <tr> straight in a <table> mounts and binds')
  t.is(page.listed, 'a,b', 'so do {#each} rows after a <thead>')
  t.is(page.circle, 8, '{@html} in an <svg> draws')

  await t.evaluate(`document.querySelector('#stage button, button').click(); await new Promise((r) => setTimeout(r, 30)); return {};`)
  page = await read()
  t.is(page.plain, '3,9', 'the cells follow their state')
  t.is(page.listed, 'a,b,c,more', 'a new row and an {#if} row land in order')
  t.is(page.bodies + '/' + page.stray, '1/0', 'inside the one <tbody>')
  t.is(page.circle, 18, 'the svg markup is drawn again')
  t.is(page.rect, 5, 'as is markup in a block inside the <svg>')
}
