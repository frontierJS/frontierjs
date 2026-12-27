/*
 * lite-video.spec.mjs — LiteVideo, a poster that becomes the player.
 *
 * What only a browser can say: no player is asked for before the click, the
 * player takes the poster's own box, and the vertical one is in the top layer
 * and stops when it closes. YouTube is answered here, never reached.
 */
export const name = 'LiteVideo'
export const covers = ['display/LiteVideo']

const svg = (w, h) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"/>`

const box = (sel) => `
  const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
  return [r.x, r.y, r.width, r.height].map(Math.round).join()
`

export async function run(t) {
  const asked = await t.answer('*', (url) => {
    // YouTube's answer to a poster it does not have: a 120px picture.
    if (url.includes('oardefault')) return { type: 'image/svg+xml', body: svg(120, 90) }
    if (url.includes('ytimg.com')) return { type: 'image/svg+xml', body: svg(480, 360) }
    if (url.includes('iframe_api')) return {
      type: 'text/javascript',
      body: `window.YT = { Player: function (el, o) { window.__attached = el; o.events.onReady({ target: { playVideo() { window.__played = true } } }) } }; onYouTubeIframeAPIReady()`,
    }
    if (url.includes('youtube.com')) return { type: 'text/html', body: '<p>player</p>' }
  })
  await t.mount('lite-video')

  /* ── the poster, and nothing of the player ────────────────────────────── */

  t.is(await t.evaluate(`return document.querySelectorAll('iframe').length`), 0, 'no player before a click')
  t.ok(!asked.some((u) => u.includes('youtube.com')), 'nothing was asked of youtube.com')
  t.is(await t.evaluate(box('#wide')), await t.evaluate(box('#wide button')), 'the whole box is the button')
  t.is(await t.evaluate(`const r = document.querySelector('#wide').getBoundingClientRect(); return r.width + 'x' + r.height`),
    '640x360', 'the box is 16:9 of its container')
  await t.eventually(`document.querySelector('#tall img').src.split('/').pop()`, 'hqdefault.jpg',
    'a vertical poster YouTube does not have falls back')

  /* ── a click is the player, in the poster's place ─────────────────────── */

  const before = await t.evaluate(box('#wide'))
  await t.clickAt('#wide button')
  await t.eventually(`document.querySelectorAll('#wide iframe').length`, 1, 'the click mounts the player')
  t.is(await t.evaluate(`return document.querySelector('#wide iframe').src`),
    'https://www.youtube.com/embed/wideVideo01?autoplay=1&playsinline=1&enablejsapi=1', 'it is the embed, playing')
  t.is(await t.evaluate(box('#wide iframe')), before, 'the player takes the poster\'s box')
  t.is(await t.evaluate(`return document.activeElement.title`), 'Meet the owner', 'focus follows into the player')
  t.ok(!asked.some((u) => u.includes('iframe_api')), 'a desktop browser autoplays with no player API')

  /* ── a vertical video opens in the top layer, and closing stops it ────── */

  await t.evaluate(`document.querySelector('#tall').scrollIntoView({ block: 'center' })`)
  await t.clickAt('#tall > button')
  await t.eventually(`document.querySelectorAll('#tall dialog:modal iframe').length`, 1, 'a /shorts/ link plays in a modal dialog')
  const fits = await t.evaluate(`
    const d = document.querySelector('#tall dialog').getBoundingClientRect();
    const f = document.querySelector('#tall dialog iframe').getBoundingClientRect();
    return { inside: d.top >= 0 && d.bottom <= innerHeight, ratio: f.width / f.height };
  `)
  t.ok(fits.inside, 'the dialog fits the window')
  t.ok(Math.abs(fits.ratio - 9 / 16) < 0.01, `the player is 9:16 (${fits.ratio})`)
  await t.press('Escape')
  await t.eventually(`document.querySelectorAll('#tall iframe').length`, 0, 'Escape closes it and the player is gone')
  await t.clickAt('#tall > button')
  await t.eventually(`document.querySelectorAll('#tall iframe').length`, 1, 'it opens again')
  await t.evaluate(`document.querySelector('#tall .dialog-close').click()`)
  await t.eventually(`document.querySelectorAll('#tall iframe').length + ' ' + document.querySelector('#tall dialog').open`, '0 false',
    'the close button closes it')

  /* ── a phone needs the player API to start on one tap ─────────────────── */

  await t.evaluate(`Object.defineProperty(navigator, 'userAgent', { value: 'Mobi', configurable: true })`)
  await t.evaluate(`document.querySelector('#phone').scrollIntoView({ block: 'center' })`)
  await t.clickAt('#phone button')
  await t.eventually(`window.__played === true && window.__attached === document.querySelector('#phone iframe')`, true,
    'on a phone the API is attached to the player and told to play')
  await t.evaluate(`delete navigator.userAgent; delete window.YT; delete window.onYouTubeIframeAPIReady`)
}
