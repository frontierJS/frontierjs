// server/await-address.ts — "ready" means "this address serves this commit".
//
// Cloudflare accepts an upload before the address it printed serves it: a
// preview alias lags by around twenty seconds, and a person who reloads at
// "ready" sees the old page. A builder that can puts one extra file in the
// upload, `site-build.txt`, holding only the commit, and names that commit in
// its answer (`BuildResult.marker`); the build is not called ready until the
// address serves it.
//
// Waiting is never a failure. A throw, a 404 and an older commit all mean "not
// yet", and a wait that runs out is a warning and then ready anyway: a preview
// that never says ready is worse than one that is a little early.

export const MARKER_FILE = 'site-build.txt'

/** The ceiling an app gets when it states none. */
export const ADDRESS_WAIT_SECONDS = 90

export interface AddressWaitOptions {
  timeoutMs?: number
  /** The pause between asks. */
  intervalMs?: number
  fetch?: (url: string, init: { cache: 'no-store', signal?: AbortSignal }) => Promise<{ status: number, text: () => Promise<string> }>
  /** The clock in milliseconds. Passed with `sleep`, a test needs no real time. */
  now?: () => number
  sleep?: (ms: number) => Promise<unknown>
}

export interface AddressWait {
  /** Whether the address answered with the commit before the ceiling. */
  served: boolean
  asks: number
  waitedMs: number
}

/** The marker's address under a build's, beside whatever page the link names. */
export function markerUrl(address: string, nonce: string): string {
  const url = new URL(address)
  url.pathname = url.pathname.replace(/[^/]*$/, '') + MARKER_FILE
  url.search = `?at=${encodeURIComponent(nonce)}`
  url.hash = ''
  return url.toString()
}

/** Ask the address for its marker until it is `commit`, for at most `timeoutMs`. Never rejects. */
export async function waitForAddress(address: string, commit: string, options: AddressWaitOptions = {}): Promise<AddressWait> {
  const timeoutMs  = options.timeoutMs ?? ADDRESS_WAIT_SECONDS * 1000
  const intervalMs = options.intervalMs ?? 2_000
  const ask   = options.fetch ?? ((url, init) => fetch(url, init))
  const now   = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)))
  const started = now()
  let asks = 0
  for (;;) {
    asks++
    try {
      // The throwaway query and no-store keep a cache on the way from answering for the old build.
      const res = await ask(markerUrl(address, `${now()}-${asks}`), { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
      if (res.status === 200 && (await res.text()).trim() === commit) return { served: true, asks, waitedMs: now() - started }
    } catch {
      // Not yet: a refused connection, a name that has not propagated, a timeout.
    }
    if (now() - started + intervalMs > timeoutMs) return { served: false, asks, waitedMs: now() - started }
    await sleep(intervalMs)
  }
}
