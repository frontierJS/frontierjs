// components/clerk/paths.js -- a link inside a file of the Clerk repo, as a path from its root.

// `../wiki/x.md` read from `journal/2026-12-18.md` is `wiki/x.md`; one that
// climbs past the repo root is no path.
export function resolve(from, href) {
  const bare = decodeURIComponent(href.split('#')[0].split('?')[0])
  if (!bare) return null
  const parts = bare.startsWith('/') ? [] : from.split('/').slice(0, -1)
  for (const seg of bare.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') { if (!parts.length) return null; parts.pop() } else parts.push(seg)
  }
  return parts.join('/')
}
