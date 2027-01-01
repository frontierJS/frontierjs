/*
 * image-compare.mjs — a before/after pair on a built page: both pictures and the
 * starting split are in the HTML the build wrote, and a drag or a key moves it.
 *
 * test/blocks.mjs reads the block's markup; whether the island's chunk ships,
 * mounts and answers a pointer is only visible in a browser over a real build.
 * Needs Chrome; without it the test says so and passes.
 *
 * Run: node test/image-compare.mjs   (spawns bun, which the command needs)
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveSite } from '@frontierjs/sierra/site/serve'
import { findChrome, openChrome } from '../../mesa/src/drive.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SITE = join(ROOT, 'test', `.image-compare-site-${process.pid}`)

if (!findChrome()) {
  console.log('· no Chrome on this machine — ImageCompare not driven')
  process.exit(0)
}

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

const write = (path, text) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
}

let server
let chrome
try {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"/>'
  write(join(SITE, 'content/routes/index.md'), [
    '---', 'render: static', 'title: Compare', '---', '',
    "<script>import ImageCompare from '@frontierjs/site-kit/blocks/ImageCompare.mesa'</script>", '',
    '# Compare', '',
    '<ImageCompare id="pair" before="https://img.example/before.svg" after="https://img.example/after.svg" beforeAlt="Before" afterAlt="After" width="640" height="360" />', '',
  ].join('\n'))
  const built = spawnSync('bun', [join(ROOT, 'bin/site-kit.js'), 'build', SITE], { encoding: 'utf8' })
  check('the site builds', built.status === 0, `${built.stdout}\n${built.stderr}`.slice(-1200))

  const html = readFileSync(join(SITE, 'dist/index.html'), 'utf8')
  check('both pictures are in the built HTML',
    html.includes('src="https://img.example/before.svg"') && html.includes('src="https://img.example/after.svg"'), html.slice(-1500))

  server = await serveSite({ dir: join(SITE, 'dist'), port: 0, host: '127.0.0.1' })
  chrome = await openChrome()

  let scripts = false
  let release
  const marked = new Promise((resolve) => { release = resolve })
  // A navigation drops a request still paused, and Chrome then refuses the answer to it.
  const answer = (method, params) => chrome.cmd(method, params).catch((err) => {
    if (!err.message.includes('Invalid InterceptionId')) throw err
  })
  chrome.on('Fetch.requestPaused', async ({ requestId, request }) => {
    if (!scripts && /\.js(\?|$)/.test(request.url)) return answer('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
    if (request.url.includes('island-ImageCompare')) await marked
    if (request.url.startsWith(server.url)) return answer('Fetch.continueRequest', { requestId })
    return answer('Fetch.fulfillRequest', {
      requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }],
      body: Buffer.from(svg).toString('base64'),
    })
  })
  await chrome.cmd('Fetch.enable', { patterns: [{ urlPattern: '*' }] })

  const state = () => chrome.evaluate(`
    const root = document.querySelector('#pair')
    const r = root.getBoundingClientRect()
    return {
      x: r.x, y: r.y, width: r.width, height: r.height,
      now: root.querySelector('[role=slider]').getAttribute('aria-valuenow'),
      clip: getComputedStyle(root.querySelector('.fjs-image-compare-after')).clipPath,
    }
  `)

  // With every script refused, the page is what the build wrote and nothing more.
  await chrome.navigate(server.url)
  const still = await state()
  check('before any script the split is drawn at 50%',
    still.now === '50' && still.clip === 'inset(0px 0px 0px 50%)', JSON.stringify(still))
  check('and the box has the pictures\' shape',
    still.width > 300 && Math.abs(still.width / still.height - 16 / 9) < 0.02, JSON.stringify(still))

  scripts = true
  await chrome.navigate(server.url)
  chrome.errors.length = 0
  // The island replaces its markup, and a press that spans the replacement is
  // lost. So the chunk waits until the prerendered control is marked.
  await chrome.evaluate(`window.prerendered = document.querySelector('#pair [role=slider]')`)
  release()
  await chrome.waitFor(`!prerendered.isConnected`, { label: 'the island to mount' })
  const box = await state()
  check('the mount keeps the box and the split',
    box.width === still.width && box.height === still.height && box.now === '50', JSON.stringify(box))

  const mouse = (type, p) => chrome.cmd('Input.dispatchMouseEvent', {
    type, x: box.x + box.width * p, y: box.y + box.height / 4, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1,
  })
  const at = (want) => chrome.waitFor(
    `document.querySelector('#pair [role=slider]').getAttribute('aria-valuenow') === '${want}'`, { label: `aria-valuenow ${want}` })
  await mouse('mousePressed', 0.5)
  await at(50)
  await mouse('mouseMoved', 0.2)
  await at(20)
  await mouse('mouseReleased', 0.2)
  await chrome.waitFor(`!document.querySelector('#pair').classList.contains('dragging')`, { label: 'the drag to end' })
  await chrome.waitFor(
    `getComputedStyle(document.querySelector('#pair .fjs-image-compare-after')).clipPath === 'inset(0px 0px 0px 20%)'`,
    { label: 'the split to follow' })
  check('a drag moves the split and aria-valuenow follows', true)

  for (const [key, want] of [['ArrowLeft', 15], ['ArrowRight', 20], ['Home', 0], ['End', 100]]) {
    await chrome.press(key)
    await at(want)
    check(`${key} moves it to ${want}`, true)
  }
  if (process.env.SHOT) await chrome.clickAt('#pair .fjs-image-compare-caption')
  if (process.env.SHOT) await chrome.shot(process.env.SHOT)
  check('no console errors', chrome.errors.length === 0 && chrome.failed.length === 0, [...chrome.errors, ...chrome.failed].join('\n    '))
} finally {
  await chrome?.close()
  await server?.close()
  rmSync(SITE, { recursive: true, force: true })
}

if (failed.length) {
  console.log(`\n${failed.length} failed`)
  process.exit(1)
}

