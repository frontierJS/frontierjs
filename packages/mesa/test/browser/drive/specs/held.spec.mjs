/*
 * held — a held page's time stays held, and never goes back on a reload.
 */
export const name = 'held — hold waits out the advance under way; a reload mid-verb keeps the time'

export async function run(t) {
  const b = await t.openChrome({ clock: { at: 1000 } })
  try {
    await b.navigate(t.origin)
    await b.evaluate(`window.n = 0; setInterval(() => { window.n++ }, 1); return true`)
    await b.clock('real')
    await new Promise((r) => setTimeout(r, 45))
    const held = await b.clock('hold')
    const n = await b.evaluate(`return window.n`)
    await new Promise((r) => setTimeout(r, 300))
    t.is(await b.clock(), held, 'time stands where hold answered')
    t.is(await b.evaluate(`return window.n`), n, 'and no timer fired after it')

    await b.navigate(`${t.origin}again`)
    await b.evaluate(`setTimeout(() => location.reload(), 1000); return true`)
    const end = await b.clock(5000)
    await new Promise((r) => setTimeout(r, 300))
    t.is(await b.clock(), end, 'the reloaded document opens on the time the verb reached')
  } finally { await b.close() }
}
