// api/src/domain/local/local-page.ts
// Which web pages may reach what hands out this machine: the door's login and
// the terminal socket. Loopback alone keeps no page out, because the browser
// asking runs here too.

import { isIP } from 'node:net'

const PAGE_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', 'tauri.localhost'])

/** Why a page on this Origin may not `act`, or null when it may. */
export function originRefusal (origin: string | undefined, act: string): string | null {
  if (!origin) return null   // not a browser: the credential is the whole check
  if (origin === 'tauri://localhost') return null
  try {
    if (PAGE_HOSTS.has(new URL(origin).hostname)) return null
  } catch {}
  return `a page on ${origin} may not ${act}`
}

/**
 * Why a request addressed to this Host is refused, or null when it is not. A
 * page can point its own domain name at 127.0.0.1 (DNS rebinding) and the
 * browser then calls it same-origin, but the Host still carries that name. An
 * IP address has no name to repoint, so any passes; `bound` is `HOST`.
 */
export function hostRefusal (host: string | undefined, bound: string): string | null {
  try {
    const name = new URL(`http://${host}`).hostname
    if (name === 'localhost' || name === bound.toLowerCase() || isIP(name.replace(/^\[|\]$/g, ''))) return null
  } catch {}
  return `this machine does not answer to the name ${host || '(none)'}`
}
