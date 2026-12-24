// test/server/await-address.test.ts — "ready" waits until the address serves the
// commit. No network and no real time: the fetch, the clock and the sleep are
// handed in.

import { describe, expect, test } from 'bun:test'
import { markerUrl, waitForAddress, type AddressWaitOptions } from '../../server/await-address.ts'

const COMMIT = 'a'.repeat(40)
const ADDRESS = 'https://spring-sale-acme.sub.workers.dev'

/** A clock that only `sleep` moves, and a fetch that answers from a script, one answer per ask. */
function world(answers: (number | 'throw' | string)[]) {
  let t = 1_000
  const urls: string[] = []
  const init: unknown[] = []
  const slept: number[] = []
  const options: AddressWaitOptions = {
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms)
      t += ms
    },
    fetch: async (url, i) => {
      urls.push(url)
      init.push(i)
      const answer = answers[Math.min(urls.length - 1, answers.length - 1)]
      if (answer === 'throw') throw new Error('connect ECONNREFUSED')
      if (typeof answer === 'number') return { status: answer, text: async () => '<html>not found</html>' }
      return { status: 200, text: async () => answer }
    },
  }
  return { options, urls, init, slept, elapsed: () => t - 1_000 }
}

describe('markerUrl', () => {
  test('is the root file of the address, with a query string of its own each time and no fragment', () => {
    expect(markerUrl(ADDRESS, 'x1')).toBe(`${ADDRESS}/site-build.txt?at=x1`)
    expect(markerUrl(`${ADDRESS}/`, 'x2')).toBe(`${ADDRESS}/site-build.txt?at=x2`)
    expect(markerUrl('https://stub.test/spring-sale/', 'n')).toBe('https://stub.test/spring-sale/site-build.txt?at=n')
  })
})

describe('waitForAddress', () => {
  test('returns at the first ask when the marker already matches (trimmed), without sleeping', async () => {
    const w = world([`${COMMIT}\n`])
    expect(await waitForAddress(ADDRESS, COMMIT, w.options)).toMatchObject({ served: true, asks: 1 })
    expect(w.slept).toEqual([])
    // Never cached: no-store on the fetch, and a different query string for each ask.
    expect(w.init[0]).toMatchObject({ cache: 'no-store' })
  })

  test('keeps waiting through a 404, an older commit and a thrown fetch, and returns the ask that matches', async () => {
    const w = world([404, 'b'.repeat(40), 'throw', 500, `${COMMIT}`])
    const out = await waitForAddress(ADDRESS, COMMIT, w.options)
    expect(out).toMatchObject({ served: true, asks: 5 })
    expect(w.slept).toEqual([2000, 2000, 2000, 2000])
    expect(out.waitedMs).toBe(8000)
    expect(new Set(w.urls).size).toBe(5)
  })

  test('a 200 whose body is not the commit is not a match, whatever else it says', async () => {
    const w = world([`${COMMIT} and more`])
    expect((await waitForAddress(ADDRESS, COMMIT, { ...w.options, timeoutMs: 6000 })).served).toBe(false)
  })

  test('gives up at the ceiling, having asked every two seconds, and never rejects', async () => {
    const w = world(['throw'])
    const out = await waitForAddress(ADDRESS, COMMIT, w.options)
    expect(out).toMatchObject({ served: false, asks: 46 })
    expect(w.elapsed()).toBe(90_000)
    expect(w.slept.every((ms) => ms === 2000)).toBe(true)
  })

  test('the ceiling and the pause are the caller\'s to set', async () => {
    const w = world([404])
    expect(await waitForAddress(ADDRESS, COMMIT, { ...w.options, timeoutMs: 10_000, intervalMs: 5_000 })).toMatchObject({ served: false, asks: 3 })
    expect(w.elapsed()).toBe(10_000)
  })
})
