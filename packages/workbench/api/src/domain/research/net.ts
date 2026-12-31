// api/src/domain/research/net.ts
// The one way Research goes out. A watch is the owner's URL but a search result
// is a stranger's, so every hop of every fetch is refused when it names this
// machine or its network. Page reading itself is Clerk's (`fetchPage`).

import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { checkUrl, fetchPage, type Fetcher, type Refused } from '../clerk/fetch.ts'

export type Resolver = (host: string) => Promise<string[]>
export type Net = { fetcher?: Fetcher, resolve?: Resolver }

const PRIVATE = new BlockList()
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as const)
  PRIVATE.addSubnet(ip, bits, 'ipv4')

// Global unicast is 2000::/3; everything outside it (loopback, ULA, link-local, mapped v4) is refused.
const PUBLIC6 = new BlockList()
PUBLIC6.addSubnet('2000::', 3, 'ipv6')

export function privateAddress (ip: string): boolean {
  if (isIP(ip) === 4) return PRIVATE.check(ip, 'ipv4')
  return !PUBLIC6.check(ip, 'ipv6')
}

const systemResolve: Resolver = async host => (await lookup(host, { all: true })).map(a => a.address)

async function refuseHost (url: URL, resolve: Resolver): Promise<string> {
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  const no = `${host} is on this machine or its network, so it is not fetched`
  if (host === 'localhost' || /\.(localhost|local|internal|home\.arpa)$/.test(host)) return no
  if (isIP(host)) return privateAddress(host) ? no : ''
  let found: string[]
  try { found = await resolve(host) } catch { return `${host} could not be found` }
  return !found.length || found.some(privateAddress) ? no : ''
}

/** `fetch` that follows redirects itself, so a public URL cannot bounce to a private one. */
export const guarded = ({ fetcher = fetch as Fetcher, resolve = systemResolve }: Net = {}): Fetcher => async (start, init) => {
  let href = start
  for (let hop = 0; hop < 6; hop++) {
    const url = checkUrl(href)
    if ('refused' in url) throw new Error(url.refused)
    const no = await refuseHost(url, resolve)
    if (no) throw new Error(no)
    const headers = { ...init.headers, accept: 'text/html,application/xhtml+xml,application/rss+xml,application/atom+xml,application/xml,text/xml', 'user-agent': 'Workbench-Research/1' }
    const res = await fetcher(url.href, { ...init, headers, redirect: 'manual' as 'follow' })
    const next = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null
    if (!next) {
      Object.defineProperty(res, 'url', { value: url.href, configurable: true })
      return res
    }
    href = new URL(next, url).href
  }
  throw new Error('It redirected too many times')
}

export async function read (input: unknown, net: Net): Promise<{ html: string, url: string } | Refused> {
  const url = checkUrl(input)
  if ('refused' in url) return url
  return fetchPage(url, guarded(net))
}

/** Whether a search result's link leads anywhere. A site refusing a robot (401, 403, 429) is still there. */
export async function alive (url: string, net: Net): Promise<boolean> {
  try {
    const res = await guarded(net)(url, { signal: AbortSignal.timeout(10_000), redirect: 'follow', headers: {} })
    await res.body?.cancel().catch(() => {})
    return res.status < 400 || [401, 403, 429].includes(res.status)
  } catch { return false }
}
