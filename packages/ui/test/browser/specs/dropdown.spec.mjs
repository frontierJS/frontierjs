/*
 * dropdown.spec.mjs — DropdownMenu, DropdownItem, DropdownGroup, DropdownSeparator.
 *
 * Four components that had never been opened in a browser. Everything they add
 * over `@frontierjs/css` is behavior that only exists at runtime: a panel
 * portaled to <body> and positioned against the trigger's rect, a roving focus
 * walk over live DOM, click-away, Escape, and two ARIA attributes the component
 * writes onto markup the CALLER owns.
 *
 * None of that has a compile-time or render-time symptom. `example`'s
 * `verify:ui` opens a menu and reads its items, which is the shallowest of the
 * questions here — it never presses an arrow key, never closes by Escape, and
 * never asks where the panel ended up.
 *
 * The panel is portaled, so every selector is document-wide; one scoped to the
 * fixture finds nothing and reads as a menu that never opened.
 */
export const name = 'DropdownMenu'
export const covers = [
  'overlay/DropdownMenu', 'overlay/DropdownItem',
  'overlay/DropdownGroup', 'overlay/DropdownSeparator', 'overlay/DropdownSubmenu',
]

const items    = `[...document.querySelectorAll('[role=menu] [role=menuitem]')]`
const focused  = `document.activeElement?.textContent?.trim().replace(/\\s+/g, ' ')`

export async function run(t) {
  await t.mount('dropdown')

  /* ── closed, and announcing itself as closed ──────────────────────────── */

  t.is(await t.evaluate(`return document.querySelectorAll('[role=menu]').length;`), 0,
    'the menu starts closed')

  // The two attributes go on the caller's own button, not on the wrapper the
  // component renders — a wrapper is not focusable, so state announced there
  // is state nobody hears. This is the one place the component reaches into
  // markup it does not own, which is exactly why it is worth asserting.
  const closedAria = await t.evaluate(`
    const b = document.querySelector('#dd-trigger');
    return { haspopup: b.getAttribute('aria-haspopup'), expanded: b.getAttribute('aria-expanded') };
  `)
  t.is(closedAria.haspopup, 'menu', 'the trigger says it opens a menu')
  t.is(closedAria.expanded, 'false', 'and that the menu is closed')

  /* ── opening ──────────────────────────────────────────────────────────── */

  await t.clickAt('#dd-trigger')
  t.ok(await t.evaluate(`return await waitVisible('[role=menu]');`), 'clicking the trigger opens it')
  await t.eventually(`document.querySelector('#dd-trigger').getAttribute('aria-expanded')`, 'true',
    'and the trigger says so')

  // Portaled to <body>, which is the whole reason it escapes an
  // `overflow: hidden` ancestor.
  t.ok(await t.evaluate(`
    return document.querySelector('[role=menu]').closest('#stage') === null;
  `), 'the panel is portaled out of the component tree')

  // Positioned against the trigger's rect. This is the assertion that would
  // have caught a panel pinned at 0,0 — which is what happens if the frame
  // callback that measures it never runs.
  //
  // Settled first: the panel scales in, so a rect read mid-flight is the
  // transform's, off by a sub-pixel that changes every run.
  await t.evaluate(`return await waitSettled('body');`)
  const box = await t.evaluate(`
    const tr = document.querySelector('#dd-trigger').getBoundingClientRect();
    const p  = document.querySelector('.popover').getBoundingClientRect();
    return { panelTop: Math.round(p.top), triggerBottom: Math.round(tr.bottom),
             panelLeft: Math.round(p.left), triggerLeft: Math.round(tr.left) };
  `)
  t.ok(box.panelTop > box.triggerBottom && box.panelTop - box.triggerBottom < 24,
    `the panel sits just below the trigger (${box.triggerBottom} → ${box.panelTop})`)
  t.is(box.panelLeft, box.triggerLeft, 'and starts at its left edge, for bottom-start')

  /* ── what is in it ────────────────────────────────────────────────────── */

  t.is(await t.evaluate(`return ${items}.length;`), 4, 'every item is a menuitem')
  // A heading and a rule are not actions, and a keyboard walk that lands on
  // one is a walk that stops working.
  t.is(await t.evaluate(`return document.querySelectorAll('[role=menu] .navlist-label').length;`), 2,
    'a group heading is a heading, not an item')

  // The heading is the group's name and the rows are INSIDE the group. A
  // heading beside its rows names nothing, so a screen reader moving through
  // the menu is never told which section a row is in.
  t.is(await t.evaluate(`
    return [...document.querySelectorAll('[role=menu] [role=group]')].map((g) => {
      const name = document.getElementById(g.getAttribute('aria-labelledby'))?.textContent.trim();
      return name + ':' + [...g.querySelectorAll('[role=menuitem]')].map((i) => i.textContent.trim().replace(/\\s+/g, ' ')).join('|');
    }).join(';');
  `), 'Manage:Edit ⌘E|Settings|Coming soon;Danger zone:Delete',
  'each group is named by its heading and holds its own rows')
  t.is(await t.evaluate(`
    const hr = document.querySelector('[role=menu] hr');
    return hr && hr.getAttribute('role') === null && hr.matches(':not([role=menuitem])');
  `), true, 'a separator is a bare <hr>, which already means separator')

  t.is(await t.evaluate(`
    const a = [...document.querySelectorAll('[role=menu] a[role=menuitem]')];
    return a.length === 1 && a[0].getAttribute('href');
  `), '/settings/', 'an item with an href is a real link')

  /* ── the keyboard walk ────────────────────────────────────────────────── */

  // Asserted rather than assumed. Every arrow assertion below passes just as
  // well with focus left on the trigger — `indexOf(activeElement)` is -1 for
  // anything outside the list — so nothing here can see a menu that opened
  // without taking focus, which is what it did while `bind:this` sat on the
  // surface rather than on the list.
  await t.eventually(`document.activeElement?.getAttribute('role')`, 'menu',
    'opening moves focus into the panel')

  // Opening focuses the panel itself, so the first ArrowDown has to land on
  // the first item rather than on the second.
  await t.press('ArrowDown')
  await t.eventually(focused, 'Edit ⌘E', 'ArrowDown from a freshly opened menu lands on the first item')

  await t.press('ArrowDown')
  await t.eventually(focused, 'Settings', 'and walks down')

  // The disabled row is skipped, not focused-and-ignored: a focus stop that
  // does nothing reads as a menu that has frozen.
  await t.press('ArrowDown')
  await t.eventually(focused, 'Delete', 'and steps over the disabled row')

  await t.press('ArrowDown')
  await t.eventually(focused, 'Edit ⌘E', 'and wraps at the end')

  await t.press('ArrowUp')
  await t.eventually(focused, 'Delete', 'ArrowUp wraps backwards')

  /* ── ArrowUp from a freshly opened menu ───────────────────────────────── */

  await t.press('Escape')
  await t.evaluate(`await waitFor(() => !document.querySelector('[role=menu]')); return true;`)
  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)

  // The mirror of the first ArrowDown, and the case an index walk gets wrong:
  // focus is on the PANEL, so `indexOf(activeElement)` is -1 and stepping back
  // from -1 lands one before the end rather than on it.
  await t.press('ArrowUp')
  await t.eventually(focused, 'Delete', 'ArrowUp from a freshly opened menu lands on the LAST item')

  /* ── choosing ─────────────────────────────────────────────────────────── */

  // Driven from an ACTION row rather than the link one: Enter on an <a href>
  // navigates, which is the browser doing its job and the end of the page this
  // spec is running in.
  await t.press('Enter')
  await t.eventually(`document.querySelector('#chose').textContent`, 'delete',
    'Enter on a focused item runs it')
  await t.eventually(`document.querySelector('#runs').textContent`, '1', 'exactly once')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0,
    'and choosing closes the menu')

  // Focus goes back where it came from. Losing it to <body> after a menu
  // closes is the difference between a keyboard user carrying on and starting
  // over from the top of the page.
  t.ok(await t.evaluate(`return document.activeElement === document.querySelector('#dd-trigger');`),
    'and returns focus to the trigger')

  /* ── a disabled row is not a row ──────────────────────────────────────── */

  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.evaluate(`
    byText('[role=menu] [role=menuitem]', 'Coming soon').click();
    return true;
  `)
  await t.eventually(`document.querySelector('#runs').textContent`, '1',
    'clicking a disabled item runs nothing')
  t.is(await t.evaluate(`return document.querySelectorAll('[role=menu]').length;`), 1,
    'and does not close the menu')

  /* ── the ways out ─────────────────────────────────────────────────────── */

  // Click-away is a capture-phase listener on the window, heard before the
  // trigger's own click. Acting while the menu is closed, it would eat the
  // click that opened it.
  await t.clickAt('#stage')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0,
    'a click outside closes it')

  // A click-away onto a field is that field's focus to keep (`FJS-2894`); onto
  // bare page it hands focus back to the trigger.
  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.clickAt('#dd-outside-input')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0,
    'a click on another field closes it')
  t.ok(await t.evaluate(`return document.activeElement === document.querySelector('#dd-outside-input');`),
    'and focus stays on that field rather than returning to the trigger')

  // Closing a closed menu still hands focus to its trigger, so every click
  // on the page would pull focus to one.
  await t.clickAt('#stage')
  t.ok(await t.evaluate(`return !document.activeElement.matches('[aria-haspopup]');`),
    'a click while the menu is closed leaves focus off its trigger')

  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.press('Tab')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0,
    'Tab closes it rather than tabbing into a portal')

  // Tab moved focus to the next control on the page — the second menu's
  // trigger, a viewport below — and the browser scrolls focus into view. Every
  // coordinate click after this one would land off-screen otherwise, which
  // reads as a trigger that stopped responding.
  await t.evaluate(`window.scrollTo(0, 0); await new Promise(r => setTimeout(r, 50)); return true;`)

  // The trigger toggles. The click-away listener sees this click first and has
  // to let it through, or the second press would close and reopen in one go.
  //
  // The state about to be inverted is asserted first. An open that did not
  // happen turns the second click into an OPEN, and the two assertions after
  // it then report a broken toggle with nothing naming the click that went
  // missing — which is how FJS-331 read for as long as it was open.
  await t.clickAt('#dd-trigger')
  t.ok(await t.evaluate(`return await waitVisible('[role=menu]');`), 'the trigger opens it again')
  await t.eventually(`document.querySelector('#dd-trigger').getAttribute('aria-expanded')`, 'true',
    'and says so, before the toggle is asked to invert it')

  await t.clickAt('#dd-trigger')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0,
    'and a second click on the trigger closes it')
  await t.eventually(`document.querySelector('#dd-trigger').getAttribute('aria-expanded')`, 'false',
    'with the trigger saying so again')

  /* ── never painted where it used to be ────────────────────────────────── */

  // The panel is placed in a frame callback, so between `open` and that frame
  // x and y still hold the LAST open's placement. Painted there it appears
  // wherever the trigger used to be, and after a scroll that can be ON the
  // trigger: the click meant to close the menu then lands inside the panel,
  // where click-away deliberately lets it through, so the menu stays open and
  // nothing on screen says why. That is FJS-331, which read as a flaky
  // assertion because the frame is late only under load.
  //
  // Read at insertion through a MutationObserver — by the time a poll can see
  // the panel the frame has been and gone.
  await t.evaluate(`
    window.__ddPaint = null;
    new MutationObserver((recs) => {
      for (const r of recs) for (const n of r.addedNodes) {
        if (n.nodeType === 1 && n.classList?.contains('popover') && !window.__ddPaint)
          window.__ddPaint = { top: n.style.top, shown: getComputedStyle(n).visibility !== 'hidden' };
      }
    }).observe(document.body, { childList: true, subtree: true });
    window.scrollTo(0, 60);
    return true;
  `)
  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  const paint = await t.evaluate(`
    return { first: window.__ddPaint, top: document.querySelector('.popover').style.top };
  `)
  t.ok(!paint.first.shown || paint.first.top === paint.top,
    `the panel is not shown until it is placed (first ${paint.first.top}, placed ${paint.top})`)

  // An Escape a nested control already took is not the menu's (`FJS-3405`).
  await t.evaluate(`
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') e.preventDefault() }, { once: true });
    return true;
  `)
  await t.press('Escape')
  await t.evaluate(`await new Promise(r => setTimeout(r, 150)); return true;`)
  t.is(await t.evaluate(`return document.querySelectorAll('[role=menu]').length;`), 1,
    'an Escape already taken does not close the menu')
  await t.press('Escape')
  await t.eventually(`document.querySelectorAll('[role=menu]').length`, 0, 'and Escape closes it')

  /* ── it flips when there is no room below ─────────────────────────────── */

  // Driven from the second trigger, which sits near the bottom of a scrollable
  // page. The panel is `position: fixed`, so what decides the flip is where the
  // trigger sits in the VIEWPORT once scrolled there.
  const room = await t.evaluate(`
    window.scrollTo(0, document.documentElement.scrollHeight);
    await new Promise(r => setTimeout(r, 80));
    const tr = document.querySelector('#dd-low').getBoundingClientRect();
    return { below: Math.round(innerHeight - tr.bottom), scrolled: Math.round(scrollY) };
  `)
  // Assert the PREMISE before the behavior: a spacer shorter than the window
  // leaves room below, and then not flipping is the correct answer and the
  // check below proves nothing at all.
  t.ok(room.scrolled > 0 && room.below < 120,
    `the low trigger really is near the bottom (${room.below}px below it)`)

  await t.clickAt('#dd-low')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.evaluate(`return await waitSettled('body');`)
  t.ok(await t.evaluate(`
    const tr = document.querySelector('#dd-low').getBoundingClientRect();
    const p  = document.querySelector('.popover').getBoundingClientRect();
    return p.bottom <= tr.top + 1;
  `), 'with no room below, the panel opens above the trigger')
  await t.press('Escape')

  /* ── top-* is a preference, not a promise ─────────────────────────────── */

  // `top-start` was declared and never read: the side came from overflow
  // alone, so it opened below exactly like `bottom-start`. Here the first
  // trigger sits under a 6rem spacer, shorter than the menu, so asking for the
  // top has to fall back below rather than paint off the top of the viewport.
  await t.mount('dropdown', { placement: 'top-start' })
  await t.evaluate(`window.scrollTo(0, 0); return true;`)
  await t.clickAt('#dd-trigger')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.evaluate(`return await waitSettled('body');`)
  const fallback = await t.evaluate(`
    const tr = document.querySelector('#dd-trigger').getBoundingClientRect();
    const p  = document.querySelector('.popover').getBoundingClientRect();
    return { roomAbove: Math.round(tr.top), height: Math.round(p.height), below: p.top >= tr.bottom - 1 };
  `)
  t.ok(fallback.roomAbove < fallback.height,
    `the premise: the menu does not fit above (${fallback.roomAbove}px for ${fallback.height}px)`)
  t.ok(fallback.below, 'so top-start with no room above falls back below')
  await t.press('Escape')

  /* ── keep-open: a row that toggles must not shut the menu ─────────────── */

  // Every row closed its menu unconditionally, so a menu with a toggle in it
  // shut on each click. The row's own `keepOpen` wins; the menu's is the
  // default for rows that say nothing.
  const menuCount = `document.querySelectorAll('[role=menu]').length`
  const pressRow  = (text) => t.evaluate(`byText('[role=menu] [role=menuitem]', '${text}').click(); return true;`)
  const openMenu  = async (id) => {
    await t.evaluate(`document.querySelector('#${id}').scrollIntoView({ block: 'center' }); return true;`)
    await t.clickAt(`#${id}`)
    await t.evaluate(`return await waitVisible('[role=menu]');`)
  }

  await t.mount('dropdown')
  await openMenu('dd-keep')
  await pressRow('Toggle')
  await t.eventually(`document.querySelector('#chose').textContent`, 'toggle', 'a row in a keep-open menu runs')
  await new Promise((r) => setTimeout(r, 200))
  t.is(await t.evaluate(`return ${menuCount};`), 1, 'and leaves the menu open')
  await pressRow('Done')
  await t.eventually(`document.querySelector('#chose').textContent`, 'done', 'a row can still be chosen')
  await t.eventually(menuCount, 0, 'and its own keepOpen={false} closes a menu that stays open')

  await openMenu('dd-row')
  await pressRow('Tick')
  await t.eventually(`document.querySelector('#chose').textContent`, 'tick', 'a keep-open row runs')
  await new Promise((r) => setTimeout(r, 200))
  t.is(await t.evaluate(`return ${menuCount};`), 1, 'and leaves a menu that closes by default open')
  await pressRow('Close')
  await t.eventually(menuCount, 0, 'while its sibling still closes the menu')

  /* ── a menu that holds a choice ───────────────────────────────────────── */

  // A view toggle or a sort order was a plain `menuitem` drawing its own tick:
  // a screen reader heard an action where the state was. The roles are
  // menuitemcheckbox and menuitemradio, and the arrow walk has to take all three.
  const row  = (text) => `byText('[role=menu] [role^=menuitem]', '${text}')`
  const attr = (text, a) => t.evaluate(`return ${row(text)}.getAttribute('${a}');`)
  await t.mount('dropdown')
  await openMenu('dd-choice')

  t.is(await attr('Plain', 'role'), 'menuitem', 'a row with no checked is still an action')
  t.is(await attr('Plain', 'aria-checked'), null, 'and states no checked')
  t.is(await attr('Grid view', 'role'), 'menuitemcheckbox', 'a row with checked is a checkbox row')
  t.is(await attr('Grid view', 'aria-checked'), 'false', 'and announces it unchecked')
  t.is(await attr('By name', 'role'), 'menuitemradio', 'a radio row is a menuitemradio')
  t.is(await attr('By name', 'aria-checked'), 'true', 'checked when its value is the group\'s')
  t.is(await attr('By date', 'aria-checked'), 'false', 'and its sibling is not')

  await t.evaluate(`${row('Grid view')}.click(); return true;`)
  await t.eventually(`${row('Grid view')}.getAttribute('aria-checked')`, 'true', 'choosing a checkbox row checks it')
  t.is(await attr('Grid view', 'data-checked'), 'true', 'and sets the data-checked hook')
  t.is(await t.evaluate(`return ${menuCount};`), 1, 'and the menu stays open')
  await t.evaluate(`${row('By date')}.click(); return true;`)
  await t.eventually(`${row('By date')}.getAttribute('aria-checked')`, 'true', 'choosing a radio row checks it')
  await t.eventually(`${row('By name')}.getAttribute('aria-checked')`, 'false', 'and unchecks the one it replaced')

  // The walk: panel focused, so the first ArrowDown is the first item, and the
  // checkbox and radio rows are stops like any other.
  await t.evaluate(`document.querySelector('[role=menu]').focus(); return true;`)
  // The tick is aria-hidden text in the row, so a checked row reads with it.
  for (const stop of ['Plain', '✓ Grid view', 'By name', '• By date', 'Plain']) {
    await t.press('ArrowDown')
    await t.eventually(focused, stop, `ArrowDown reaches ${stop}`)
  }
  await t.press('Escape')

  /* ── a row with an end text and a trailing icon ───────────────────────── */

  await t.mount('dropdown')
  await openMenu('dd-rich')
  const part = (text, sel) => t.evaluate(`
    const r = ${row(text)}; const el = r && r.querySelector('${sel}');
    return el ? { text: el.textContent.trim(), after: el.getBoundingClientRect().left >= r.querySelector('[data-part=label]').getBoundingClientRect().right - 1 } : null;
  `)
  const alpha = await part('Alpha', '[data-part=suffix]')
  t.is(alpha?.text, '12', 'suffix draws end text on the row')
  t.ok(alpha?.after, 'after the label')
  t.ok(await t.evaluate(`return !!${row('Beta')}.querySelector('#dd-trail');`), 'a trailing snippet draws on the row')
  t.ok((await part('Beta', '#dd-trail'))?.after, 'after the label')
  t.is(await t.evaluate(`return ${row('Bravo')}.querySelector('[data-part=suffix]').textContent.trim() + ${row('Bravo')}.querySelector('kbd').textContent.trim();`),
    '3⌘B', 'and suffix and kbd sit together')

  /* ── Home, End, and type-to-jump ──────────────────────────────────────── */

  await t.evaluate(`document.querySelector('[role=menu]').focus(); return true;`)
  await t.press('End')
  await t.eventually(focused, 'Bravo 3 ⌘B', 'End lands on the last item')
  await t.press('Home')
  await t.eventually(focused, 'Alpha 12', 'Home lands on the first item')
  await t.press('b')
  await t.eventually(focused, 'Beta', 'a letter jumps to the next row that starts with it, skipping a disabled one')
  await new Promise((r) => setTimeout(r, 700))
  await t.press('b')
  await t.eventually(focused, 'Bravo 3 ⌘B', 'the same letter again walks on to the next match')
  await new Promise((r) => setTimeout(r, 700))
  await t.press('a')
  await t.eventually(focused, 'Alpha 12', 'and wraps')
  await new Promise((r) => setTimeout(r, 700))
  await t.press('b')
  await t.press('r')
  await t.eventually(focused, 'Bravo 3 ⌘B', 'letters typed together narrow the match')
  await t.press('Escape')

  /* ── a menu taller than either side of its trigger ────────────────────── */

  // FJS-4063: it kept the preferred side and opened past the window's edge.
  await t.mount('dropdown', { tallRows: 60 })
  await t.evaluate(`document.querySelector('#dd-side').scrollIntoView({ block: 'center' }); return true;`)
  await t.clickAt('#dd-side')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.evaluate(`return await waitSettled('body');`)
  const tallAt = await t.evaluate(`
    const p = document.querySelector('.popover').getBoundingClientRect();
    return { top: Math.round(p.top), bottom: Math.round(p.bottom), winH: innerHeight, scrolls: document.querySelector('.popover').scrollHeight > document.querySelector('.popover').clientHeight };
  `)
  t.ok(tallAt.top >= 0 && tallAt.bottom <= tallAt.winH,
    `a menu taller than the window stays inside it (${tallAt.top}..${tallAt.bottom} of ${tallAt.winH}px)`)
  t.ok(tallAt.scrolls, 'and scrolls its rows inside the capped panel')
  await t.press('Escape')

  /* ── a side and an alignment ──────────────────────────────────────────── */

  const placed = async (placement) => {
    await t.mount('dropdown', { side: placement })
    await t.evaluate(`document.querySelector('#dd-side').scrollIntoView({ block: 'center' }); return true;`)
    await t.clickAt('#dd-side')
    await t.evaluate(`return await waitVisible('[role=menu]');`)
    await t.evaluate(`return await waitSettled('body');`)
    const at = await t.evaluate(`
      const tr = document.querySelector('#dd-side').getBoundingClientRect();
      const p  = document.querySelector('.popover').getBoundingClientRect();
      const n = (v) => Math.round(v);
      return { cx: n(p.left + p.width / 2 - (tr.left + tr.width / 2)), gapX: n(p.left - tr.right), gapLeft: n(tr.left - p.right),
               dy: n(p.top - tr.top), below: n(p.top - tr.bottom), cy: n(p.top + p.height / 2 - (tr.top + tr.height / 2)),
               dyEnd: n(p.bottom - tr.bottom) };
    `)
    await t.press('Escape')
    return at
  }

  const centered = await placed('bottom-center')
  t.ok(Math.abs(centered.cx) <= 1 && centered.below > 0, `bottom-center lines the panel's middle up with the trigger's (${centered.cx}px off)`)
  const right = await placed('right-start')
  t.ok(right.gapX > 0 && right.gapX < 24 && right.dy === 0, `right-start opens beside the trigger, top edges level (${right.gapX}px, dy ${right.dy})`)
  const rightEnd = await placed('right-end')
  t.ok(rightEnd.gapX > 0 && rightEnd.dyEnd === 0, `right-end lines the bottom edges up (${rightEnd.dyEnd})`)
  const left = await placed('left-center')
  t.ok(left.gapLeft > 0 && left.gapLeft < 24 && Math.abs(left.cy) <= 1, `left-center opens on the left, centered on the trigger (${left.gapLeft}px, cy ${left.cy})`)

  /* ── a submenu (FJS-1690) ─────────────────────────────────────────────── */

  await t.mount('dropdown')
  const menus = `document.querySelectorAll('[role=menu]').length`
  const focusId = `document.activeElement?.id`
  await t.clickAt('#dd-sub')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.evaluate(`return await waitSettled('body');`)
  t.is(await t.evaluate(`return ${menus};`), 1, 'a submenu is closed until asked')
  t.is(await t.evaluate(`const r = document.querySelector('#sub-export'); return r.getAttribute('aria-haspopup') + r.getAttribute('aria-expanded');`),
    'menufalse', 'its row announces a menu it controls, closed')

  await t.press('ArrowDown')
  await t.press('ArrowDown')
  await t.eventually(focusId, 'sub-export', 'the arrow walk lands on the submenu row')
  await t.press('ArrowRight')
  await t.eventually(focusId, 'sub-pdf', 'ArrowRight opens it and focuses its first row')
  t.is(await t.evaluate(`return ${menus};`), 2, 'a second panel is open')
  await t.evaluate(`return await waitSettled('body');`)
  const beside = await t.evaluate(`
    const r = document.querySelector('#sub-export').getBoundingClientRect();
    const p = document.querySelectorAll('.popover')[1].getBoundingClientRect();
    return { gap: Math.round(p.left - r.right), dy: Math.abs(Math.round(p.top - r.top)),
             held: Math.round(innerHeight - p.bottom) === 8 };
  `)
  // The row can sit too low for the panel, which is then held 8px off the window's foot.
  t.ok(beside.gap >= 0 && beside.gap < 24 && (beside.dy <= 8 || beside.held), `the panel is placed against the ROW, on its right (${beside.gap}px, dy ${beside.dy})`)
  t.is(await t.evaluate(`return document.querySelector('#sub-export').getAttribute('aria-expanded');`), 'true', 'and the row says it is open')

  await t.press('ArrowDown')
  await t.eventually(focusId, 'sub-csv', 'arrows walk the submenu, not the menu')
  await t.press('ArrowDown')
  await t.eventually(focusId, 'sub-more', 'including a nested submenu row')
  await t.press('ArrowDown')
  await t.eventually(focusId, 'sub-pdf', 'and wrap inside the level')
  await t.press('ArrowDown')
  await t.press('ArrowDown')
  await t.press('ArrowRight')
  await t.eventually(focusId, 'sub-zip', 'ArrowRight opens a third level')
  t.is(await t.evaluate(`return ${menus};`), 3, 'three panels are open')
  await t.press('ArrowLeft')
  await t.eventually(focusId, 'sub-more', 'ArrowLeft closes one level and gives the row its focus back')
  t.is(await t.evaluate(`return ${menus};`), 2, 'the level above stays')
  await t.press('Escape')
  await t.eventually(focusId, 'sub-export', 'Escape closes the submenu only')
  t.is(await t.evaluate(`return ${menus};`), 1, 'the menu stays open')

  await t.press('ArrowRight')
  await t.eventually(focusId, 'sub-pdf', 'it reopens')
  await t.press('ArrowDown')
  await t.press('ArrowDown')
  await t.press('ArrowRight')
  await t.eventually(focusId, 'sub-zip', 'to the deepest row')
  // A press inside the deepest panel is outside both panels above it.
  await t.clickAt('#sub-zip')
  await t.eventually(`document.querySelector('#chose').textContent`, 'zip', 'a press in a nested panel runs its row')
  await t.eventually(menus, 0, 'and closes the whole menu')

  // Pressing another row of the menu ends the submenu without closing the menu.
  await t.clickAt('#dd-sub')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.clickAt('#sub-export')
  await t.eventually(menus, 2, 'a press on the row opens the submenu')
  await t.clickAt('#sub-last')
  await t.eventually(`document.querySelector('#chose').textContent`, 'last', 'a press on a sibling row runs it')
  await t.eventually(menus, 0, 'and closes everything')

  await t.clickAt('#dd-sub')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.clickAt('#sub-export')
  await t.eventually(menus, 2, 'opened again')
  await t.press('Escape')
  await t.eventually(menus, 1, 'Escape closes the submenu even before the panel has taken focus')
  await t.press('ArrowUp')
  await t.eventually(focusId, 'sub-new', 'with the submenu shut, the menu walk answers again')
  await t.press('Escape')

  // Hover opens it, and moving to a sibling row of the level above shuts it
  // (FJS-3809): focusin does not fire on hover, so the close is its own listener.
  await t.eventually(menus, 0, 'Escape closed the menu')
  await t.clickAt('#dd-sub')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.hoverAt('#sub-export')
  await t.eventually(menus, 2, 'hovering the row opens the submenu')
  await t.evaluate(`return await waitSettled('body');`)
  await t.hoverAt('#sub-more')
  await t.eventually(menus, 3, 'hovering a nested submenu row opens a third level')
  await t.evaluate(`return await waitSettled('body');`)
  await t.hoverAt('#sub-zip')
  await t.eventually(menus, 3, 'moving into the third level keeps every panel above it')
  await t.hoverAt('#sub-csv')
  await t.eventually(menus, 2, 'hovering a sibling of a nested row shuts that submenu only')
  await t.hoverAt('#sub-new')
  await t.eventually(menus, 1, 'hovering a sibling of the row shuts the submenu')
  await t.press('Escape')

  /* ── taller than the viewport ─────────────────────────────────────────── */

  await t.eventually(menus, 0, 'every menu closed')
  await t.clickAt('#dd-long')
  await t.evaluate(`return await waitVisible('[role=menu]');`)
  await t.clickAt('#long-sub')
  await t.eventually(menus, 2, 'a submenu of 60 rows opens')
  await t.evaluate(`return await waitSettled('body');`)
  t.ok(await t.evaluate(`
    const p = document.querySelectorAll('[role=menu]')[1].closest('.popover'), r = p.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight && p.scrollHeight > p.clientHeight;
  `), 'a submenu taller than the viewport stays inside it and scrolls')
  await t.press('Escape')
  await t.press('Escape')
}
