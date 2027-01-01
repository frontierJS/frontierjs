/*
 * lite-video.mjs — a video on a built page: its poster is in the HTML the build
 * wrote, and a click makes it the player.
 *
 * test/blocks.mjs reads the block's markup; whether the island's chunk ships,
 * mounts and answers a click is only visible in a browser over a real build.
 * Every request that leaves the page is answered here, so YouTube is never
 * reached. Needs Chrome; without it the test says so and passes.
 *
 * Run: node test/lite-video.mjs   (spawns bun, which the command needs)
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { serveSite } from '@frontierjs/sierra/site/serve'
import { findChrome, openChrome } from '../../mesa/src/drive.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SITE = join(ROOT, 'test', `.lite-video-site-${process.pid}`)

if (!findChrome()) {
  console.log('· no Chrome on this machine — LiteVideo not driven')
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
  write(join(SITE, 'content/routes/index.md'), [
    '---', 'render: static', 'title: Videos', '---', '',
    "<script>import LiteVideo from '@frontierjs/site-kit/blocks/LiteVideo.mesa'</script>", '',
    '# Videos', '',
    '<LiteVideo id="wide" url="https://youtu.be/wideVideo01" title="Meet the owner" />', '',
    '<LiteVideo id="tall" url="https://www.youtube.com/shorts/tallVideo01" title="A quick tip" />', '',
  ].join('\n'))
  const built = spawnSync('bun', [join(ROOT, 'bin/site-kit.js'), 'build', SITE], { encoding: 'utf8' })
  check('the site builds', built.status === 0, `${built.stdout}\n${built.stderr}`.slice(-1200))

  const html = readFileSync(join(SITE, 'dist/index.html'), 'utf8')
  check('the poster and the play button are in the built HTML',
    html.includes('https://i.ytimg.com/vi/wideVideo01/hqdefault.jpg') && html.includes('aria-label="Play: Meet the owner"'), html.slice(-1500))
  check('no player is', !/<iframe|youtube\.com\/embed/.test(html))

  server = await serveSite({ dir: join(SITE, 'dist'), port: 0, host: '127.0.0.1' })
  chrome = await openChrome()

  const asked = []
  let scripts = false
  let release
  const marked = new Promise((resolve) => { release = resolve })
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360"/>'
  // A navigation drops a request still paused, and Chrome then refuses the answer to it.
  const answer = (method, params) => chrome.cmd(method, params).catch((err) => {
    if (!err.message.includes('Invalid InterceptionId')) throw err
  })
  chrome.on('Fetch.requestPaused', async ({ requestId, request }) => {
    if (!scripts && /\.js(\?|$)/.test(request.url)) return answer('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
    if (request.url.includes('island-LiteVideo')) await marked
    if (request.url.startsWith(server.url)) return answer('Fetch.continueRequest', { requestId })
    asked.push(request.url)
    const image = request.url.includes('ytimg.com')
    return answer('Fetch.fulfillRequest', {
      requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: image ? 'image/svg+xml' : 'text/html' }],
      body: Buffer.from(image ? svg : '<p>player</p>').toString('base64'),
    })
  })
  await chrome.cmd('Fetch.enable', { patterns: [{ urlPattern: '*' }] })

  const box = (sel) => chrome.evaluate(`
    const r = document.querySelector('${sel}').getBoundingClientRect();
    return [r.x, r.y, r.width, r.height].map(Math.round).join()
  `)
  // With every script refused, the page is what the build wrote and nothing more.
  await chrome.navigate(server.url)
  const still = await box('#wide button')
  scripts = true
  await chrome.navigate(server.url)
  chrome.errors.length = 0
  const poster = await box('#wide button')
  check('the poster has its 16:9 box before any script', still === poster && Number(still.split(',')[2]) > 300, `${still} | ${poster}`)
  check('nothing was asked of youtube.com', !asked.some((u) => u.includes('youtube.com')), asked.join('\n    '))

  // The island replaces its markup, and a press that spans the replacement is no
  // click on either copy. So the chunk waits until the prerendered buttons are
  // marked, and each click until its own is gone.
  await chrome.evaluate(`window.prerendered = [...document.querySelectorAll('.fjs-lite-video > button')]`)
  release()
  const live = (n) => chrome.waitFor(`!prerendered[${n}].isConnected`, { label: `island ${n} to mount` })
  await live(0)
  await chrome.clickAt('#wide button')
  await chrome.waitFor(`!!document.querySelector('#wide iframe')`, { label: 'the player' })
  const src = await chrome.evaluate(`return document.querySelector('#wide iframe').src`)
  check('a click puts the playing embed there',
    src.startsWith('https://www.youtube.com/embed/wideVideo01?') && src.includes('autoplay=1'), src)
  const player = await box('#wide iframe')
  check("the player takes the poster's box", player === poster, `${poster} | ${player}`)
  check('the poster is gone', await chrome.evaluate(`return !document.querySelector('#wide img')`))

  await chrome.evaluate(`document.querySelector('#tall').scrollIntoView({ block: 'center' })`)
  await live(1)
  await chrome.clickAt('#tall > button')
  await chrome.waitFor(`!!document.querySelector('#tall dialog:modal iframe')`, { label: 'the dialog' })
  check('a /shorts/ link plays in a dialog',
    (await chrome.evaluate(`return document.querySelector('#tall dialog iframe').src`)).includes('/embed/tallVideo01?autoplay=1'))
  if (process.env.SHOT) await chrome.shot(process.env.SHOT)
  await chrome.press('Escape')
  await chrome.waitFor(`!document.querySelector('#tall iframe')`, { label: 'the player to stop' })
  if (process.env.SHOT) await chrome.evaluate(`document.activeElement.blur(); scrollTo(0, 0)`)
  if (process.env.SHOT) await chrome.shot(process.env.SHOT.replace('.png', '-page.png'))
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
