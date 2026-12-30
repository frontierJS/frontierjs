/*
 * input — what the driver presses, types and clicks lands where it was aimed.
 */
export const name = 'input — keys, line breaks, hidden and clipped targets, contenteditable'

export async function run(t) {
  const b = await t.openChrome()
  try {
    await b.navigate(t.origin)
    const reset = (html) => b.evaluate(`
      scrollTo(0, 0); window.hits = [];
      document.body.innerHTML = ${JSON.stringify(html)};
      document.body.onclick = (e) => window.hits.push(e.target.id);
      return true;
    `)

    await reset('<input id=i value=abc><textarea id=a></textarea><div id=e contenteditable>old text</div>')
    await b.clickAt('#i')
    await b.press('Home')
    await b.press('Delete')
    t.is(await b.evaluate(`return document.getElementById('i').value`), 'bc', 'Delete removes a character')
    await b.fill('#a', 'a\nb\r\nc')
    t.is(await b.evaluate(`return document.getElementById('a').value`), 'a\nb\nc', 'a line break is typed')
    await b.fill('#e', 'new')
    t.is(await b.evaluate(`return document.getElementById('e').textContent`), 'new', 'fill replaces editable text')

    await reset('<div style="height:100px;overflow:auto"><div style="height:300px"></div><button id=b>go</button></div>')
    await b.clickAt('#b')
    t.is(await b.evaluate(`return window.hits.join()`), 'b', 'a target clipped by an inner scroller is scrolled to')

    await reset('<style>html{scroll-behavior:smooth}</style><div style="height:3000px"></div><button id=s>go</button><div style="height:2000px"></div>')
    await b.clickAt('#s')
    t.is(await b.evaluate(`return window.hits.join()`), 's', 'a smooth-scrolling page is clicked where the target ends up')

    await reset('<button id=h hidden>go</button>')
    const refused = await b.clickAt('#h').then(() => '', (e) => e.message)
    t.ok(/has no box/.test(refused), 'clickAt on a hidden element is refused', refused)
    t.is(await b.evaluate(`return window.hits.length`), 0, 'and nothing was pressed')

    const dead = await b.navigate('http://127.0.0.1:1/').then(() => '', (e) => e.message)
    t.ok(/did not load/.test(dead), 'navigate to a refused port throws', dead)
  } finally { await b.close() }
}
