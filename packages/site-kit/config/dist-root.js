// config/dist-root.js — everything a site sends to the root of dist/ besides
// its pages (FJS-D2466). The one writer, so the one clash check.
//
//   content/public/    → /          Vite's publicDir: Vite serves and copies it
//   content/media/     → /media/    served in dev, emitted in the build
//   content/settings/  → /          robots.txt, llms.txt, _redirects, _headers
//   preset's public/   → /          beneath all three: a site's file wins a path
//
// Two sources writing one path stop the build naming both files, because
// whichever copy ran last would ship. A preset's file is the one exception:
// the site's replacing it is what the preset's folder is for, the way a client
// replaces a theme image without copying the rest. _redirects and _headers are
// still merged by Sierra's post-build with the routes' rules (FJS-D920), so
// this only puts the site's own file where Sierra reads it.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import { ROOT_FILES } from '../src/site-files.js'

const TYPES = {
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon',
  '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json',
  '.txt': 'text/plain', '.xml': 'application/xml', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
}

// Where an owner's upload is served. A drawing opened at its own address is a
// document, and this keeps a script `svgRefusal` missed from running in the
// site's origin (FJS-D2595). /media/files/ is left out: sandbox stops Chrome
// showing a PDF there. A picture shown in a page never reads the header.
export const MEDIA_IMAGES = '/media/images/*'
export const MEDIA_IMAGE_POLICY = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox"

// The two a crawler fetches. A host file (_redirects, _headers) is configuration
// and no visitor is served it.
const SERVED = ROOT_FILES.filter((n) => !n.startsWith('_'))

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* files(path)
    else yield path
  }
}

const isFile = (path) => {
  try { return statSync(path).isFile() } catch { return false }
}

const urlOf = (dir, file) => relative(dir, file).split(sep).join('/')

/**
 * @param {object} opts
 * @param {string} opts.content — the site's content/ directory
 * @param {string} [opts.preset] — the preset's public/ directory, when it has one
 * @returns {import('vite').Plugin}
 */
export function distRoot({ content, preset }) {
  content = resolve(content)
  const publicDir = join(content, 'public')
  const mediaDir = join(content, 'media')
  const settings = join(content, 'settings')
  const presetDir = preset && existsSync(preset) ? resolve(preset) : null
  const where = (file) => relative(resolve(content, '..'), file).split(sep).join('/')

  if (existsSync(join(publicDir, 'media'))) {
    throw new Error(
      "site-kit: content/public/media — a site's media is content/media/, served at /media/. " +
      'Move the folder there.'
    )
  }
  if (presetDir) {
    // Sierra writes both after this emits, so a preset's copy would ship or
    // vanish depending on what the site's routes declare.
    for (const name of ['_redirects', '_headers']) {
      if (existsSync(join(presetDir, name))) {
        throw new Error(
          `site-kit: the preset's public/${name} — Sierra writes ${name}, so a preset cannot ship one. ` +
          "A redirect is a route's `redirect:` or the site's content/settings/_redirects."
        )
      }
    }
  }

  // dist path → the site file writing it. The site's three sources claim here;
  // a second claim is the clash.
  const claims = new Map()
  const claim = (url, file) => {
    const other = claims.get(url)
    if (other) throw new Error(`site-kit: /${url} is written by both ${where(other)} and ${where(file)}. Keep one.`)
    claims.set(url, file)
  }
  for (const name of ROOT_FILES) {
    const file = join(publicDir, name)
    if (!existsSync(file)) continue
    // Refused when it is alone as well: Vite would copy it to the path settings
    // writes, and a file in public/ is the one a client sees and does not own.
    if (!existsSync(join(settings, name))) {
      throw new Error(
        `site-kit: content/public/${name} — a site's ${name === '_redirects' ? 'redirects are' : `${name} is`} content/settings/${name}, ` +
        (name === '_redirects' ? "which the build merges with every route's `redirect:`. " : 'which the build copies to the root of dist/. ') +
        'Move the file there.'
      )
    }
    claim(name, file)
  }
  const mediaFiles = existsSync(mediaDir) ? [...files(mediaDir)] : []
  for (const file of mediaFiles) claim(`media/${urlOf(mediaDir, file)}`, file)
  for (const name of ROOT_FILES) if (isFile(join(settings, name))) claim(name, join(settings, name))

  // Whether the site has a file at `path`, so the preset's yields to it.
  const siteHas = (path) => claims.has(path.replace(/^\//, '')) || isFile(join(publicDir, path))

  const inside = (dir, path) => {
    const file = join(dir, path)
    return file.startsWith(dir + sep) ? file : null
  }

  // The file a dev request names, when this plugin serves it. Resolved on every
  // request: a file added while the server runs answers without a restart.
  const devFile = (path) => {
    if (path.startsWith('/media/')) {
      const file = inside(mediaDir, path.slice('/media/'.length))
      if (file && isFile(file)) return file
    }
    if (SERVED.includes(path.slice(1)) && isFile(join(settings, path.slice(1)))) return join(settings, path.slice(1))
    if (!presetDir) return null
    const file = inside(presetDir, path)
    return file && isFile(file) && !siteHas(path) ? file : null
  }

  return {
    name: 'site-kit:dist-root',

    // Ahead of Vite's own public middleware, so the site's own file is checked here.
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next()
        let path
        try { path = decodeURIComponent((req.url ?? '').split('?')[0]) } catch { return next() }
        const file = devFile(path)
        if (!file) return next()
        res.setHeader('Content-Type', TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream')
        if (path.startsWith(MEDIA_IMAGES.slice(0, -1))) res.setHeader('Content-Security-Policy', MEDIA_IMAGE_POLICY)
        res.end(readFileSync(file))
      })
    },

    // Vite copies content/public/ into the output itself; emitting a path it
    // also copies would replace one with the other in whichever order runs last.
    generateBundle() {
      const emit = (fileName, file) => this.emitFile({ type: 'asset', fileName, source: readFileSync(file) })
      for (const [url, file] of claims) if (url !== '_headers' && !file.startsWith(publicDir + sep)) emit(url, file)
      // Ahead of the site's own rules, which Sierra then puts after its cache rule.
      const own = claims.has('_headers') ? readFileSync(claims.get('_headers'), 'utf8') : ''
      this.emitFile({
        type: 'asset', fileName: '_headers',
        source: `${MEDIA_IMAGES}\n  Content-Security-Policy: ${MEDIA_IMAGE_POLICY}\n\n${own}`,
      })
      if (!presetDir) return
      for (const file of files(presetDir)) {
        const url = urlOf(presetDir, file)
        if (!siteHas(`/${url}`)) emit(url, file)
      }
    },
  }
}
