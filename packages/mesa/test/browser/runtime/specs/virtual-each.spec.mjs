/*
 * {#virtual each} — the window follows the array and the scroll without
 * laying the page out to find out where it is (FJS-4736).
 *
 * scrollTop and clientHeight force a synchronous layout whenever the DOM is
 * dirty. The list used to read both inside every render, which runs in the
 * flush that has just written the app's DOM: the list paid one layout, wrote
 * its rows and spacers, and the app's own next measurement paid another. Lathe
 * measured ~5.75 layouts a keystroke with this on the path.
 *
 * The reads are counted with getters on the scroller itself, because a count
 * of reads is deterministic where a layout count over CDP includes whatever
 * frame the browser happened to run. What a green spec pins: an array change
 * reads neither getter and still redraws the row; a scrollTop write in the
 * same tick as an array change is drawn at the new position once the scroll
 * event lands; a horizontal scroll reads scrollTop once (the FJS-4210 guard)
 * and rebuilds no row; and the scroll height never dips while rows are swapped,
 * which is what let WebKitGTK clamp a scroll at the bottom (FJS-4929).
 */
export const name = '{#virtual each} reads no layout on a change (FJS-4736)'
export const covers = ['virtual-each']

const rowText = `return [...document.querySelectorAll('#vl .vrow')].map(e => e.textContent).join(',');`
const firstRow = `document.querySelector('#vl .vrow')?.textContent`

export async function run(t) {
  // The list keeps its view height with a ResizeObserver, whose callback reads
  // clientHeight after the browser has laid out, so it forces nothing. When the
  // browser sends one is its own business: counted, a delivery that landed
  // after the counters were zeroed failed the last row on a busy machine
  // (FJS-4763). So a read inside a delivery is marked and not counted. The
  // list makes its observer a frame after mount when its first render was into
  // a detached fragment, so the marking class stays until the spec ends.
  await t.evaluate(`
    const Native = window.ResizeObserver;
    window.__inResize = false;
    window.ResizeObserver = class extends Native {
      constructor(deliver) {
        super((...args) => {
          window.__inResize = true;
          try { return deliver(...args) } finally { window.__inResize = false }
        });
      }
    };
    window.__restoreResizeObserver = () => { window.ResizeObserver = Native };
    return true;
  `)
  try {
    await drive(t)
  } finally {
    await t.evaluate(`window.__restoreResizeObserver(); return true;`)
  }
}

async function drive(t) {
  await t.mount('virtual-each')

  t.ok((await t.evaluate(rowText)).startsWith('0,1,2'), 'the window is drawn from the top')
  // Mounted detached, the list draws for the page's height until its connect
  // frame finds #vl. A change before that frame reads the scroller, rightly, so
  // the counters wait for the ten rows in view and the overscan (FJS-4737).
  await t.eventually(`document.querySelectorAll('#vl .vrow').length`, 15, 'and is sized by the scroller once connected')

  await t.evaluate(`
    const el = document.getElementById('vl');
    const proto = Element.prototype;
    const top = Object.getOwnPropertyDescriptor(proto, 'scrollTop');
    const height = Object.getOwnPropertyDescriptor(proto, 'clientHeight');
    window.__reads = { scrollTop: 0, clientHeight: 0 };
    window.__readBy = [];
    Object.defineProperty(el, 'scrollTop', {
      configurable: true,
      get() { window.__reads.scrollTop++; return top.get.call(this) },
      set(v) { top.set.call(this, v) },
    });
    Object.defineProperty(el, 'clientHeight', {
      configurable: true,
      get() {
        if (window.__inResize) return height.get.call(this)
        window.__reads.clientHeight++
        window.__readBy.push(new Error().stack.split('\\n').slice(2, 6).map((l) => l.trim()).join(' < '))
        return height.get.call(this)
      },
    });
    return true;
  `)

  // An array change under an unmoved window: the edited row redraws, and the
  // list asks the scroller nothing. The DOM is dirtied first, as the app's
  // own write before the change would.
  const change = await t.evaluate(`
    window.__reads.scrollTop = window.__reads.clientHeight = 0;
    document.getElementById('vl').style.paddingLeft = '1px';
    window.__vl.edit(1, 'one');
    for (let i = 0; i < 5; i++) await Promise.resolve();
    return { reads: { ...window.__reads }, text: document.querySelectorAll('#vl .vrow')[1].textContent };
  `)
  t.is(change.text, 'one', 'an array change redraws the row it changed')
  t.is(JSON.stringify(change.reads), JSON.stringify({ scrollTop: 0, clientHeight: 0 }),
    'and reads neither scrollTop nor clientHeight, so it forces no layout')

  // A programmatic scroll and an array change in one tick: the change draws
  // the window it knew, and the scroll event that follows moves it.
  await t.evaluate(`
    const el = document.getElementById('vl');
    el.scrollTop = 4000;
    window.__vl.edit(200, 'two hundred');
    return true;
  `)
  await t.eventually(`[...document.querySelectorAll('#vl .vrow')].some(e => e.textContent === 'two hundred')`, true,
    'a scrollTop written with an array change draws the new window once the scroll event lands')
  t.ok(!(await t.evaluate(rowText)).split(',').includes('0'), 'and the old window is gone')

  // Sideways: the guard reads scrollTop once and nothing is rebuilt.
  const before = await t.evaluate(`
    for (const r of document.querySelectorAll('#vl .vrow')) r.__stamp = r.textContent;
    window.__reads.scrollTop = window.__reads.clientHeight = 0;
    window.__readBy = [];
    window.__scrolled = 0;
    const el = document.getElementById('vl');
    el.addEventListener('scroll', () => window.__scrolled++, { once: true });
    el.scrollLeft = 500;
    return { first: ${firstRow} };
  `)
  await t.eventually(`window.__scrolled`, 1, 'a horizontal scroll fires its scroll event')
  const after = await t.evaluate(`
    const rows = [...document.querySelectorAll('#vl .vrow')];
    return { reads: { ...window.__reads }, readBy: window.__readBy, rebuilt: rows.filter(r => r.__stamp === undefined).length, first: ${firstRow} };
  `)
  t.is(after.first, before.first, 'a horizontal scroll leaves the window where it was')
  t.is(after.rebuilt, 0, 'and rebuilds no row')
  // A count says nothing about who read, so a failure carries the reader's
  // stack in what it got.
  const readers = after.readBy.length ? ' read by ' + after.readBy.join(' ; ') : ''
  t.is(JSON.stringify(after.reads) + readers, JSON.stringify({ scrollTop: 1, clientHeight: 0 }),
    'reading scrollTop once, in the scroll event, and clientHeight never')

  // Chrome never lays out mid-swap by itself, so the height is read there: after
  // each row leaves and before the spacers are written.
  await t.evaluate(`
    const el = document.getElementById('vl');
    const remove = Element.prototype.remove;
    window.__heights = [];
    Element.prototype.remove = function () {
      const row = this.classList.contains('vrow');
      remove.call(this);
      if (row) window.__heights.push(el.scrollHeight);
    };
    window.__restoreRemove = () => { Element.prototype.remove = remove };
    el.scrollTop = 20000;
    return true;
  `)
  await t.eventually(`window.__heights.length > 0`, true, 'a scroll to the bottom swaps rows')
  t.is(await t.evaluate(`window.__restoreRemove(); return Math.min(...window.__heights) >= 20000;`), true,
    'and the scroll height holds while they are swapped')
}
