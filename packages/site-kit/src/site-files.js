// src/site-files.js — where a URL on a site is a file in content/ (FJS-D2466).
//
// A site's address `/media/x` is `content/media/x` and any other `/x` is
// `content/public/x`. The editor's photo form, the check and fetch each had
// their own copy of the second half, so a photo moved to content/media/ would
// have been found by one and missed by the others. Pure strings, no node
// imports: basecamp reads it through `@frontierjs/site-kit/editable`.

export const PUBLIC = 'content/public'
export const MEDIA = 'content/media'

/** The files content/settings/ sends to the root of dist/, each at its own name. */
export const ROOT_FILES = Object.freeze(['robots.txt', 'llms.txt', '_redirects', '_headers'])

/**
 * The file under the site root that an address names, whether or not it exists.
 * @param {string} address — begins with `/`, without a query
 */
export function sourceOf(address) {
  return address === '/media' || address.startsWith('/media/')
    ? MEDIA + address.slice('/media'.length)
    : PUBLIC + address
}

const IMAGE = /^(jpe?g|png|webp|gif|avif|svg)$/i
const FONT  = /^(woff2?|ttf|otf|eot)$/i

/**
 * The folder a new upload lands in: an image in `content/media/images/`, a
 * font in `content/media/fonts/`, anything else in `content/media/files/`.
 * @param {string} ext — without the dot
 */
export const mediaFolder = (ext) =>
  `${MEDIA}/${IMAGE.test(ext) ? 'images' : FONT.test(ext) ? 'fonts' : 'files'}`
