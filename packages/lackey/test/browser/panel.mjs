/**
 * panel.mjs — the Lackey panel in a real browser, at phone width, over a real
 * app and socket.
 *
 * `bun run test` proves the fold (`resource/thread.js`) and the service, each
 * from its own side. What it cannot reach: the compiled `.mesa` files drawing
 * that fold inside ui's `Window`, `Transcript`, `ToolCalls` and `Composer`;
 * frames arriving on the socket a browser opens through sierra's client; a
 * click on Approve, Decline and Stop; the page's own context reaching the
 * model's request; and a reconnect, which the panel hears through the service
 * proxy's `onReconnected` and answers with a re-read up to 2 s later.
 *
 * `fixture-server.ts` is the app (the same stack as `test/service.test.ts`
 * and `test/approvals.test.ts`) and bundles `page.js`, which mounts the panel
 * as `README.md` says an app does. This script makes the work directory,
 * spawns the server, drives Chrome, and removes both on every exit.
 *
 * Usage, from the lackey package root: `bun run test:browser`.
 * Needs Chrome: `/usr/bin/google-chrome` or `$FRONTIER_CHROME`.
 *
 * Traps:
 * - The sink answers one armed `toolUse` per request and otherwise echoes; once
 *   a thread holds any `tool_result`, every plain answer is "The weather is …".
 *   The Markdown-link row therefore runs on a fresh thread.
 * - `{ lost: true }` holds the sink's next response forever. Stop must abort it;
 *   the fixture's conduit timeout is 30 s so a broken stop shows as a still-busy
 *   composer here, not as a timeout error.
 * - While the socket is up, `get` rides it, so no HTTP log counts the re-read.
 *   Row 8 writes a row with no event while the page is connected, checks it is
 *   NOT drawn, then cuts the socket: only a re-read after the reconnect draws it.
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openChrome } from '../../../mesa/src/drive.js'

const PKG  = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const WORK = mkdtempSync(join(tmpdir(), 'fjs-lackey-panel-'))

// ─── the server ──────────────────────────────────────────────────────────────

const server = spawn('bun', ['test/browser/fixture-server.ts', WORK], { cwd: PKG, stdio: ['ignore', 'pipe', 'pipe'] })
let serverErr = ''
server.stderr.on('data', (d) => { serverErr += d })

let stopped = false
const stop = () => {
  if (stopped) return
  stopped = true
  try { server.kill('SIGTERM') } catch {}
  rmSync(WORK, { recursive: true, force: true })
}
process.on('exit', stop)
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stop(); process.exit(130) })

const ready = await new Promise((ok) => {
  let out = ''
  const timer = setTimeout(() => ok(null), 30000)
  server.stdout.on('data', (d) => {
    out += d
    const line = out.split('\n').find(l => l.startsWith('READY '))
    if (line) { clearTimeout(timer); ok(JSON.parse(line.slice(6))) }
  })
  server.on('exit', () => { clearTimeout(timer); ok(null) })
})
if (!ready) { console.error(`the fixture server did not start\n${serverErr}`); process.exit(1) }

const ORIGIN = ready.url
const sink = {
  reset: () => fetch(`${ready.sink}/_sink/reset`, { method: 'POST' }),
  arm:   (what) => fetch(`${ready.sink}/_sink/arm`, { method: 'POST', body: JSON.stringify(what) }),
  sent:  async () => (await (await fetch(`${ready.sink}/_sink/seen`)).json()).requests
    .filter(r => r.path === '/v1/messages').map(r => JSON.parse(r.body)),
}
const notes = () => fetch(`${ORIGIN}/__notes`).then(r => r.json())

// ─── drive ───────────────────────────────────────────────────────────────────

const browser = await openChrome({ windowSize: '390,844' }).catch((e) => { console.error(e.message); stop(); process.exit(1) })
const broken = []
browser.on('Network.loadingFailed', (p) => { if (!p.canceled) broken.push(`${p.errorText} ${p.type ?? ''}`) })

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `\n         ${detail}`}`)
}

const q = (s) => JSON.stringify(s)
const ev = (body) => browser.evaluate(body)
const wait = (expr, label, ms = 10000) => browser.waitFor(expr, { label, ms })
const texts = (sel) => ev(`return [...document.querySelectorAll(${q(sel)})].map(e => e.textContent.trim())`)
const busy = () => ev(`return [...document.querySelectorAll('.fjs-composer button')].some(b => b.textContent.trim() === 'Stop')`)
const transcript = () => ev(`return document.querySelector('.lackey-log')?.textContent ?? ''`)

/** Click the first button under `scope` whose text is `label`. */
async function press(label, scope = 'body') {
  const found = await ev(`
    const b = [...document.querySelectorAll(${q(scope + ' button')})].find(b => b.textContent.trim() === ${q(label)})
    if (!b) return false
    document.querySelectorAll('[data-drive]').forEach(e => e.removeAttribute('data-drive'))
    b.setAttribute('data-drive', 'target')
    return true`)
  if (!found) throw new Error(`no button "${label}" under ${scope}`)
  await browser.clickAt('[data-drive=target]')
}

async function ask(text) {
  await browser.fill('.fjs-composer textarea', text)
  await press('Send', '.fjs-composer')
}

const info = (line) => console.log(`  info ${line}`)
const settled = (label) => wait(`![...document.querySelectorAll('.fjs-composer button')].some(b => b.textContent.trim() === 'Stop')`, label)

try {
  await browser.cmd('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
  await browser.navigate(`${ORIGIN}${ready.page}`, `globalThis.__page`)
  await wait(`__page.socketOpen()`, 'the socket open')

  // 1. phone width
  check('the launcher shows while shut', (await texts('.fjs-window-launcher')).join() === 'Scout', JSON.stringify(await texts('.fjs-window-launcher')))
  await browser.clickAt('.fjs-window-launcher')
  await wait(`!!document.querySelector('.fjs-composer textarea')`, 'the panel open')
  const width = await ev(`return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }`)
  check('the panel opens and the page does not scroll sideways at 390px', width.scroll <= width.client, JSON.stringify(width))
  await browser.shot(join(WORK, 'open.png')).catch(() => {})

  // 2. a question, a read-class tool step, the answer
  await sink.reset()
  await sink.arm({ toolUse: { name: 'notes_find', input: {} } })
  await ask('What notes do I have?')
  await wait(`document.querySelector('.lackey-log').textContent.includes('What notes do I have?')`, 'the person\'s message drawn')
  check('the person\'s message shows at once', (await transcript()).includes('What notes do I have?'))
  await wait(`!!document.querySelector('[data-steps]')`, 'the count of steps drawn')
  await wait(`document.querySelector('.lackey-log').textContent.includes('The weather is')`, 'the answer drawn')
  await settled('the composer out of busy')
  const line = await ev(`const b = document.querySelectorAll('[data-steps]'); return { n: b.length, text: b[0]?.textContent.trim(), said: b[0]?.getAttribute('aria-label'), open: b[0]?.getAttribute('aria-expanded'), rows: document.querySelectorAll('.fjs-toolcall').length, who: b[0]?.closest('.lackey-who')?.textContent.replace(/\\s+/g, ' ').trim() }`)
  check('the steps are a number beside the name, folded', line.n === 1 && line.text === '1' && line.said === '1 step' && line.open === 'false' && line.rows === 0 && /^\S+ 1$/.test(line.who), JSON.stringify(line))
  await browser.clickAt('[data-steps]')
  await wait(`document.querySelector('.lackey-steps .fjs-toolcall')?.getBoundingClientRect().height > 0`, 'the steps opened')
  const steps = await ev(`return [...document.querySelectorAll('.fjs-toolcall')].map(e => ({ status: e.dataset.status, text: e.textContent.trim() }))`)
  check('a tool step shows, done', steps.length === 1 && steps[0].status === 'done', JSON.stringify(steps))
  const plain = await ev(`const s = getComputedStyle(document.querySelector('.lackey-steps .fjs-toolcall')); return [s.borderTopWidth, s.boxShadow]`)
  check('and shows no raw data', (await texts('.lackey-steps .fjs-toolcall')).every(t => !/[{}\[\]]/.test(t)) && (await texts('.lackey-steps .fjs-toolcall details')).length === 0, JSON.stringify(await texts('.lackey-steps')))
  check('opened, a step has no box of its own', plain[0] === '0px' && plain[1] === 'none', JSON.stringify(plain))
  await browser.shot(join(WORK, 'steps.png')).catch(() => {})
  check('the answer shows and the composer leaves busy', !(await busy()) && (await transcript()).includes('The weather is'))

  // 2b. the three dots: hidden until hovered or reached, and Copy takes the answer without its steps
  await ev(`globalThis.__copied = null; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { globalThis.__copied = t } } }); return true`)
  const dots = await ev(`return [...document.querySelectorAll('.lackey-more')].map(e => { const b = e.querySelector('button').getBoundingClientRect(), m = e.closest('.fjs-message').getBoundingClientRect(); return { side: e.dataset.side, clear: b.left >= m.right - 1 || b.right <= m.left + 1, inView: b.left >= 0 && b.right <= innerWidth } })`)
  check('each message has its dots, beside the bubble and on the screen', dots.map(d => d.side).join() === 'mine,theirs' && dots.every(d => d.clear && d.inView), JSON.stringify(dots))
  for (const [side, want] of [['theirs', /^The weather is/], ['mine', /^What notes do I have\?$/]]) {
    await browser.clickAt(`.lackey-more[data-side=${side}] button`)
    await wait(`!!document.querySelector('[data-message-copy]')`, 'the menu open')
    await browser.shot(process.env.LACKEY_MENU_SHOT || join(WORK, 'menu.png')).catch(() => {})
    await browser.clickAt('[data-message-copy]')
    await wait(`!!document.querySelector('.lackey-more[data-side=${side}][data-copied]')`, 'the check mark')
    const got = await ev(`return __copied`)
    check(`Copy on a message of side ${side} takes its words alone`, want.test(got) && !got.includes('notes_find'), JSON.stringify(got))
    check('the menu closes after it', !(await ev(`return !!document.querySelector('[data-message-copy]')`)))
  }
  await ev(`delete navigator.clipboard; return true`)
  // A headless Chrome has no mouse, so it answers `(hover: none)`: that is the phone, dots always drawn. Then a mouse.
  const shown = () => ev(`return getComputedStyle(document.querySelector('.lackey-more[data-side=theirs]')).opacity`)
  await wait(`!document.querySelector('.lackey-more[data-copied]')`, 'the check mark gone')
  const noMouse = await ev(`document.activeElement?.blur(); return matchMedia('(hover: none)').matches`)
  check('where nothing can hover the dots are always drawn', noMouse && await shown() === '1', JSON.stringify({ noMouse, opacity: await shown() }))
  const sheets = await ev(`
    let n = 0
    for (const s of [...document.styleSheets, ...document.adoptedStyleSheets]) for (const r of s.cssRules)
      if (r.media?.mediaText === '(hover: none)' && r.cssText.includes('lackey-more')) { r.media.mediaText = 'not all'; n++ }
    return n`)
  const bubble = await ev(`const r = document.querySelector('.fjs-message[data-side=theirs]').getBoundingClientRect(); return { x: r.x + 20, y: r.y + 10 }`)
  await browser.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 })
  const away = await shown()
  await browser.cmd('Input.dispatchMouseEvent', { type: 'mouseMoved', ...bubble })
  const over = await shown()
  check('with a mouse they are drawn only over the message', sheets > 0 && away === '0' && over === '1', JSON.stringify({ sheets, away, over }))

  const frames = await ev(`return __page.frames`)
  check('the answer arrived as socket events', frames['text.delta'] + frames['message.added'] > 0, JSON.stringify(frames))

  // 3. the page context
  const first = (await sink.sent())[0]
  const notesText = JSON.stringify(first?.messages?.filter(m => m.role === 'system') ?? [])
  check('the request carries the page\'s path in the system note', notesText.includes(ready.page), notesText.slice(0, 300))

  // 4. an approve-class call, approved
  await sink.reset()
  await sink.arm({ toolUse: { name: 'notes_create', input: { ownerId: 'alice', body: 'Buy eggs' } } })
  await ask('Add a note to buy eggs')
  await wait(`!!document.querySelector('.lackey-approval[data-status=pending]')`, 'an approval card')
  await settled('the turn parked')
  const summary = (await texts('.lackey-approval[data-status=pending] strong'))[0] ?? ''
  check('the card shows its summary line', summary.length > 0, JSON.stringify(summary))
  const signed = await ev(`const d = document.querySelector('.lackey-approval[data-status=pending] .lackey-args'); return d ? { text: [...d.children].map(e => e.textContent.trim()).join('|'), seen: [...d.querySelectorAll('dd')].every(e => e.getBoundingClientRect().height > 0 && e.scrollWidth <= e.clientWidth) } : null`)
  check('the card shows what would be written, in words, above Approve', signed?.text === 'Owner|alice|Body|Buy eggs' && signed.seen, JSON.stringify(signed))
  await browser.shot(process.env.LACKEY_CARD_SHOT || join(WORK, 'card.png')).catch(() => {})
  const parked = await ev(`const now = [...document.querySelectorAll('.lackey-now')].at(-1); return { line: now?.textContent.trim() ?? '', badge: now?.closest('.fjs-message')?.querySelector('[data-steps]')?.textContent.trim() ?? '' }`)
  check('the turn says it is waiting for the person, beside its count', /waiting for you$/.test(parked.line) && parked.badge === '1', JSON.stringify(parked))
  check('no row written before the decision', !(await notes()).some(n => n.body === 'Buy eggs'))
  await press('Approve', '.lackey-approval[data-status=pending]')
  await wait(`!!document.querySelector('.lackey-approval[data-status=approved]')`, 'the card approved')
  const outcome = (await texts('.lackey-approval[data-status=approved]'))[0] ?? ''
  check('the card shows the outcome', outcome.length > summary.length, JSON.stringify(outcome))
  await wait(`(document.querySelector('.lackey-log').textContent.match(/The weather is/g) ?? []).length >= 2`, 'the follow-up answer')
  await settled('the resumed turn finished')
  check('the row exists after Approve', (await notes()).some(n => n.body === 'Buy eggs'), JSON.stringify(await notes()))
  check('the model\'s follow-up answer shows', ((await transcript()).match(/The weather is/g) ?? []).length >= 2)

  // 5. declined
  await sink.reset()
  await sink.arm({ toolUse: { name: 'notes_create', input: { ownerId: 'alice', body: 'Never write me' } } })
  await ask('Add a note I will refuse')
  await wait(`!!document.querySelector('.lackey-approval[data-status=pending]')`, 'a second approval card')
  await settled('the second turn parked')
  await press('Decline', '.lackey-approval[data-status=pending]')
  await wait(`!!document.querySelector('.lackey-approval[data-status=declined]')`, 'the card declined')
  check('the card reads declined', (await texts('.lackey-approval[data-status=declined]'))[0]?.includes('Declined'), JSON.stringify(await texts('.lackey-approval')))
  await settled('the declined turn finished')
  check('no row written after Decline', !(await notes()).some(n => n.body === 'Never write me'))

  // 6. stop
  await sink.reset()
  await sink.arm({ lost: true })
  await ask('Take your time')
  await wait(`[...document.querySelectorAll('.fjs-composer button')].some(b => b.textContent.trim() === 'Stop')`, 'the composer busy')
  await wait(`document.querySelector('.lackey-thinking')?.textContent.includes('Thinking')`, 'the thinking line')
  check('a turn with nothing to show yet says it is thinking', true)
  await press('Stop', '.fjs-composer')
  await settled('the composer out of busy after Stop')
  check('Stop ends a turn in flight and the thread leaves busy', !(await busy()))
  check('… and the thinking line goes with it', !(await ev(`return !!document.querySelector('.lackey-thinking')`)))

  // 7 + 9. the thread list, a new thread, a link, back to the old one
  await press('Conversations')
  await wait(`document.querySelectorAll('.lackey-threads li').length >= 1`, 'the thread list')
  const listed = await texts('.lackey-threads li')
  check('the thread list shows the conversation', listed.length === 1, JSON.stringify(listed))
  await press('New conversation', '.lackey-threads')
  await wait(`!!document.querySelector('.lackey-log')`, 'the transcript back')
  check('"New conversation" clears the transcript', !(await transcript()).includes('What notes do I have?'), (await transcript()).slice(0, 200))
  await sink.reset()
  await ask('Open [the first note](/notes/1)')
  await wait(`!!document.querySelector('.lackey-log a[href="/notes/1"]')`, 'the link in the answer')
  await settled('the link turn finished')
  const fresh = (await ev(`return __page.finishedWith`)).at(-1)
  info(`a new thread's answer drawn from events before the re-read: ${fresh?.drawn.includes('You said') ? 'yes' : 'no'} (${JSON.stringify(fresh?.drawn.replace(/\s+/g, " ").trim().slice(-80))})`)
  await browser.clickAt('.lackey-log a[href="/notes/1"]')
  await wait(`__page.navigated.length > 0`, 'onnavigate called')
  const nav = await ev(`return { navigated: __page.navigated, path: location.pathname }`)
  check('a Markdown link in an answer calls onnavigate with the href', nav.navigated.join() === '/notes/1' && nav.path === ready.page, JSON.stringify(nav))
  await press('Conversations')
  await wait(`document.querySelectorAll('.lackey-threads li').length >= 2`, 'two threads listed')
  const oldThread = await ev(`
    const li = [...document.querySelectorAll('.lackey-threads li')].find(li => li.dataset.thread === '1')
    li?.querySelector('button')?.setAttribute('data-drive', 'old')
    return !!li`)
  if (!oldThread) throw new Error(`thread 1 is not in the list: ${JSON.stringify(await texts('.lackey-threads li'))}`)
  await browser.clickAt('[data-drive=old]')
  await wait(`document.querySelector('.lackey-log')?.textContent.includes('What notes do I have?')`, 'the old thread re-read')
  check('opening the old thread re-reads its rows', (await transcript()).includes('Add a note to buy eggs'))

  // 12. two bots answer, each tagged; one refuses the call the other runs
  await press('Conversations')
  await wait(`!!document.querySelector('.lackey-threads')`, 'the list, for a bot\'s thread')
  await press('New conversation', '.lackey-threads')
  await wait(`document.querySelectorAll('.lackey-bots [data-bot]').length === 2`, 'the bots offered')
  check('a new conversation offers the assistant and both bots, each tagged', (await texts('.lackey-bots button')).map(t => t.replace(/\s+/g, ' ')).join('|') === 'Scout|Penny bot|Rook bot', JSON.stringify(await texts('.lackey-bots button')))
  await browser.shot(join(WORK, 'bots.png')).catch(() => {})
  await browser.clickAt('[data-bot=bot-penny]')
  await wait(`document.querySelector('[data-bot=bot-penny]').getAttribute('aria-pressed') === 'true'`, 'Penny picked')
  await sink.reset()
  await sink.arm({ toolUse: { name: 'notes_find', input: {} } })
  await ask('Penny, what notes are there?')
  await wait(`document.querySelector('.lackey-log').textContent.includes('The weather is')`, 'Penny\'s answer')
  await settled('Penny finished')
  const pennyWho = await texts('.lackey-who')
  check('Penny runs the read and her answer carries her name and a bot tag', pennyWho.length > 0 && pennyWho.every(t => /^Penny\s+bot\s+1$/.test(t)) && (await transcript()).includes('Alice buys milk'), JSON.stringify({ pennyWho, t: (await transcript()).slice(0, 400) }))
  const pennyAsk = (await sink.sent())[0]
  check('the request names Penny and carries no page title', pennyAsk.system[0].text.includes('You are Penny') && !JSON.stringify(pennyAsk.messages).includes('Notes desk'), JSON.stringify(pennyAsk.messages).slice(0, 400))
  const pressed = () => texts('.lackey-bots [aria-pressed=true]').then(t => t.map(s => s.replace(/\s+/g, ' ')).join('|'))
  check('the bots stay offered in an open conversation, with its own marked', (await texts('.lackey-bots button')).length === 3 && await pressed() === 'Penny bot', await pressed())
  await browser.clickAt('[data-bot=bot-penny]')
  check('picking the bot already asked keeps the conversation', (await transcript()).includes('Penny, what notes'))
  await press('Scout', '.lackey-bots')
  await wait(`!document.querySelector('.lackey-log').textContent.includes('Penny, what notes')`, 'a new conversation')
  check('picking another starts a new conversation with it', await pressed() === 'Scout', await pressed())
  await sink.reset()
  await sink.arm({ toolUse: { name: 'notes_find', input: {} } })
  await ask('@rook what notes are there?')
  await wait(`document.querySelector('.lackey-log').textContent.includes('This bot may not use notes_find')`, 'Rook\'s refusal')
  await settled('Rook finished')
  const rookWho = await texts('.lackey-who')
  check('@rook starts a conversation with Rook, who refuses the call Penny ran', rookWho.length > 0 && rookWho.every(t => /^Rook\s+bot\s+1$/.test(t))
    && !(await transcript()).includes('Alice buys milk') && !(await transcript()).includes('Penny, what notes'), JSON.stringify({ rookWho, t: (await transcript()).slice(0, 400) }))
  await browser.shot(join(WORK, 'rook.png')).catch(() => {})
  const wide = await ev(`return { scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }`)
  check('nothing scrolls sideways with a bot\'s tags at 390px', wide.scroll <= wide.client, JSON.stringify(wide))
  await press('Conversations')
  await wait(`document.querySelectorAll('.lackey-threads li').length >= 4`, 'four threads listed')
  const tagged = (await texts('.lackey-threads li')).filter(t => /bot$/.test(t))
  check('the list tags both bots\' conversations and no other', tagged.length === 2, JSON.stringify(await texts('.lackey-threads li')))
  await ev(`document.querySelector('.lackey-threads li[data-thread="1"] button').setAttribute('data-drive', 'old2'); return true`)
  await browser.clickAt('[data-drive=old2]')
  await wait(`document.querySelector('.lackey-log')?.textContent.includes('What notes do I have?')`, 'the old thread open again')
  check('the assistant\'s own answers carry no bot tag', (await texts('.lackey-who')).every(t => !/bot/.test(t)))

  // 8. reconnect
  const poked = await fetch(`${ORIGIN}/__poke?thread=1`).then(r => r.json())
  await new Promise(r => setTimeout(r, 300))
  const before = (await transcript()).includes('Written while the socket was down.')
  const reconnects = (await ev(`return __page.connects.reconnected`))
  await ev(`__page.drop(); return true`)
  await wait(`__page.connects.reconnected > ${reconnects}`, 'the client reconnected', 15000)
  await wait(`document.querySelector('.lackey-log').textContent.includes('Written while the socket was down.')`, 'the poked row drawn', 5000).catch(() => {})
  check('a reconnect re-reads get (a row written with no event is drawn only after it)',
    !before && (await transcript()).includes('Written while the socket was down.'), JSON.stringify({ poked: poked?.id, before }))

  await browser.shot(join(WORK, 'end.png')).catch(() => {})

  // 11. launcher={false}: no corner button, and the page's own button opens it through `open`
  await browser.navigate(`${ORIGIN}${ready.page}?launcher=0`, `globalThis.__page`)
  await wait(`!!document.getElementById('app-launcher')`, 'the page\'s own launcher')
  check('launcher={false} draws no corner button', (await ev(`return document.querySelectorAll('.fjs-window-launcher').length`)) === 0)
  await browser.clickAt('#app-launcher')
  await wait(`!!document.querySelector('.fjs-composer textarea')`, 'the panel opened through open')
  check('binding open opens the panel with no launcher of its own', (await ev(`return document.querySelectorAll('.fjs-window-launcher').length`)) === 0)

  // 10. nothing wrong underneath
  check('no console error or exception', browser.errors.length === 0, browser.errors.join('\n         '))
  check('no failed request', browser.failed.length === 0 && broken.length === 0, [...browser.failed, ...broken].join('\n         '))
} catch (e) {
  failed++
  console.log(`  FAIL ${e.message}`)
  console.log(`         transcript: ${JSON.stringify((await transcript().catch(() => '')).slice(0, 600))}`)
  console.log(`         errors: ${JSON.stringify(browser.errors)} failed: ${JSON.stringify([...browser.failed, ...broken])}`)
  if (serverErr) console.log(`         server: ${serverErr.slice(-1200)}`)
} finally {
  await browser.close()
  stop()
}

console.log(failed ? `\n${failed} failed` : '\nlackey panel: all passed')
process.exit(failed ? 1 : 0)
