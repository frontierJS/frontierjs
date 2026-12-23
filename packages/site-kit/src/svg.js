// src/svg.js — whether an owner's SVG may be committed as it came (FJS-D2595).
//
// An SVG is a document, not pixels: opened at its own address it runs any
// script it carries in the site's origin, which on a preview is the origin the
// owner's editor is signed in on. Nothing is rewritten here. A file is taken
// byte for byte or refused with the reason, so what reaches git is exactly what
// the owner sent, and every element, namespace and link it holds was one this
// list names. The `_headers` rule site-kit writes for /media/images/ is the
// second wall, for a host that reads it. Pure strings: basecamp reads it
// through `@frontierjs/site-kit/editable`.

/** The largest SVG an owner may upload: a logo is a few KB, and a traced photo is not a logo. */
export const SVG_MAX_BYTES = 1024 * 1024

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'
const XML_NS = 'http://www.w3.org/XML/1998/namespace'
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/'

// What drawing tools write beside the drawing. A browser gives an element in
// one of these no behavior, so it may hold anything but its children are
// graded like every other element.
const INERT_NS = new Set([
  'http://www.inkscape.org/namespaces/inkscape',
  'http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd',
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  'http://creativecommons.org/ns#',
  'http://web.resource.org/cc/',
  'http://purl.org/dc/elements/1.1/',
  'http://www.bohemiancoding.com/sketch/ns',
  'http://ns.adobe.com/AdobeIllustrator/10.0/',
  'http://ns.adobe.com/AdobeSVGViewerExtensions/3.0/',
  'http://ns.adobe.com/Extensibility/1.0/',
  'http://ns.adobe.com/Graphs/1.0/',
  'http://ns.adobe.com/Variables/1.0/',
  'http://ns.adobe.com/SaveForWeb/1.0/',
  'http://ns.adobe.com/xap/1.0/',
])

// The static drawing vocabulary. Left out on purpose: script and
// foreignObject (HTML inside the drawing), a (navigation), the animation
// elements (`<set attributeName="href">` writes a link after this check has
// read it), and cursor, font and view, which fetch or link by address.
const ELEMENTS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'title', 'desc', 'metadata', 'style',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath',
  'linearGradient', 'radialGradient', 'stop', 'pattern', 'clipPath', 'mask', 'marker', 'image',
  'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
  'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow', 'feFlood',
  'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur', 'feImage', 'feMerge', 'feMergeNode',
  'feMorphology', 'feOffset', 'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
])

// A link may name a part of this same drawing, or carry a raster picture inside it.
const LINK = /^(#[^\s]*|data:image\/(png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]*)$/i
const URL_CALL = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

const NAME = /^[A-Za-z_][\w.-]*(:[A-Za-z_][\w.-]*)?$/

/**
 * Null when `text` is an SVG the owner may commit, otherwise why not, worded
 * to follow "that SVG ".
 * @param {string} text — the upload decoded as UTF-8
 */
export function svgRefusal(text) {
  if (typeof text !== 'string') return 'is not text'
  if (new TextEncoder().encode(text).length > SVG_MAX_BYTES) return `is larger than ${SVG_MAX_BYTES / 1024 / 1024} MB`
  let s = text.replace(/^\uFEFF/, '')
  const decl = /^\s*<\?xml\s[^?]*\?>/.exec(s)
  if (decl) s = s.slice(decl[0].length)

  /** @type {{ name: string, scope: Map<string, string>, style: boolean }[]} */
  const open = []
  let scope = new Map([['xml', XML_NS], ['xmlns', XMLNS_NS]])
  let root = false
  let style = ''
  let at = 0
  while (at < s.length) {
    const lt = s.indexOf('<', at)
    const text = s.slice(at, lt === -1 ? s.length : lt)
    if (text.trim()) {
      if (!open.length) return 'has text outside the drawing'
      const bad = entityRefusal(text)
      if (bad) return bad
      if (open[open.length - 1].style) style += text
    }
    if (lt === -1) break

    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4)
      if (end === -1) return 'has a comment that never closes'
      at = end + 3
      continue
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9)
      if (end === -1) return 'has a CDATA section that never closes'
      if (!open.length) return 'has text outside the drawing'
      if (open[open.length - 1].style) style += s.slice(lt + 9, end)
      at = end + 3
      continue
    }
    if (s.startsWith('<!', lt)) return 'declares a DOCTYPE or entities, which an export for the web leaves out'
    if (s.startsWith('<?', lt)) return 'holds a processing instruction, which can attach a stylesheet that runs'

    if (s[lt + 1] === '/') {
      const end = s.indexOf('>', lt)
      if (end === -1) return 'is cut off'
      const name = s.slice(lt + 2, end).trim()
      const top = open.pop()
      if (!top || top.name !== name) return `closes <${name}> where it is not open`
      if (top.style) {
        const bad = cssRefusal(style)
        if (bad) return bad
        style = ''
      }
      scope = open.length ? open[open.length - 1].scope : new Map([['xml', XML_NS], ['xmlns', XMLNS_NS]])
      at = end + 1
      continue
    }

    const tag = readTag(s, lt)
    if (typeof tag === 'string') return tag
    if (root && !open.length) return 'has a second element after the drawing'

    const mine = new Map(scope)
    for (const [name, value] of tag.attrs) {
      if (name === 'xmlns') mine.set('', value)
      else if (name.startsWith('xmlns:')) mine.set(name.slice(6), value)
    }
    const [prefix, local] = split(tag.name)
    const ns = mine.get(prefix)
    if (ns === undefined) {
      return prefix ? `uses the prefix ${prefix}: without declaring it` : 'is not an SVG drawing: its outer element must be <svg> with xmlns="http://www.w3.org/2000/svg"'
    }
    if (ns === SVG_NS) {
      if (!ELEMENTS.has(local)) return `holds <${tag.name}>, which can run or load something when the file is opened`
    } else if (!INERT_NS.has(ns) || !open.length) {
      return open.length ? `holds <${tag.name}> from ${ns || 'no namespace'}, which is not drawing` : 'is not an SVG drawing: its outer element must be <svg> with xmlns="http://www.w3.org/2000/svg"'
    }
    if (!open.length && local !== 'svg') return 'is not an SVG drawing: its outer element must be <svg>'

    for (const [name, raw] of tag.attrs) {
      const bad = attributeRefusal(tag.name, name, raw, mine)
      if (bad) return bad
    }

    root = true
    at = tag.end
    if (tag.closed) continue
    open.push({ name: tag.name, scope: mine, style: ns === SVG_NS && local === 'style' })
    scope = mine
  }
  if (open.length) return `is cut off: <${open[open.length - 1].name}> never closes`
  if (!root) return 'holds no drawing'
  return null

  function attributeRefusal(element, name, raw, mine) {
    const bad = entityRefusal(raw)
    if (bad) return bad
    const value = decode(raw)
    if (name === 'xmlns' || name.startsWith('xmlns:')) {
      return value === SVG_NS || value === XLINK_NS || INERT_NS.has(value) || (name !== 'xmlns' && value === XML_NS)
        ? null : `declares the namespace ${value || '(empty)'}, which is not drawing`
    }
    const [prefix, local] = split(name)
    const ns = prefix ? mine.get(prefix) : ''
    if (ns === undefined) return `uses the prefix ${prefix}: without declaring it`
    if (ns !== '' && ns !== XLINK_NS && ns !== XML_NS && !INERT_NS.has(ns)) return `has the attribute ${name} from ${ns}, which is not drawing`
    if (ns === '' && /^on/i.test(local)) return `has ${name} on <${element}>, which runs script`
    if (ns === XML_NS && local === 'base') return 'sets xml:base, which points its links at another address'
    if (value.includes('\\')) return `has a backslash in ${name}, which can hide an address from this check`
    if ((ns === '' || ns === XLINK_NS) && local === 'href' && !LINK.test(value.trim())) {
      return `links <${element}> to ${value.trim().slice(0, 60) || 'nothing'}, and a link may only name a part of the same drawing or carry a picture inside it`
    }
    return cssRefusal(value)
  }
}

function readTag(s, lt) {
  let i = lt + 1
  const name = /^[^\s/>]+/.exec(s.slice(i))?.[0]
  if (!name || !NAME.test(name)) return `has a tag this check cannot read near "${s.slice(lt, lt + 30)}"`
  i += name.length
  const attrs = []
  const seen = new Set()
  for (;;) {
    const ws = /^\s*/.exec(s.slice(i))[0]
    i += ws.length
    if (s.startsWith('/>', i)) return { name, attrs, closed: true, end: i + 2 }
    if (s[i] === '>') return { name, attrs, closed: false, end: i + 1 }
    if (i >= s.length) return 'is cut off'
    if (!ws) return `has a tag this check cannot read in <${name}>`
    const m = /^([^\s=/>]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/.exec(s.slice(i))
    if (!m || !NAME.test(m[1])) return `has an attribute this check cannot read in <${name}>`
    if (seen.has(m[1])) return `repeats ${m[1]} in <${name}>`
    seen.add(m[1])
    attrs.push([m[1], m[2] ?? m[3]])
    i += m[0].length
  }
}

function split(name) {
  const c = name.indexOf(':')
  return c === -1 ? ['', name] : [name.slice(0, c), name.slice(c + 1)]
}

function entityRefusal(text) {
  for (const m of text.matchAll(/&([^;\s&]*);?/g)) {
    if (!m[0].endsWith(';')) return 'has a bare & that a browser refuses to read'
    if (!(m[1] in ENTITIES) && !/^#(\d+|x[0-9a-f]+)$/i.test(m[1])) return `uses the entity &${m[1]}; which nothing defines`
  }
  return null
}

function decode(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (_, e) =>
    e[0] !== '#' ? ENTITIES[e] : String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))))
}

// Inside a drawing a stylesheet can still fetch by address; a drawing's own
// gradients, clips and embedded pictures are all it needs.
function cssRefusal(css) {
  if (css.includes('\\')) return 'has a backslash in its styles, which can hide an address from this check'
  if (/@import/i.test(css)) return 'imports a stylesheet from another address'
  if (/image-set\s*\(|(^|[^-\w])image\s*\(|cross-fade\s*\(|element\s*\(/i.test(css)) return 'loads a picture by address in its styles'
  for (const m of css.matchAll(URL_CALL)) {
    if (!LINK.test(m[2].trim())) return `points url(${m[2].trim().slice(0, 60)}) at another address`
  }
  if (/url\(/i.test(css.replace(URL_CALL, ''))) return 'has a url( this check cannot read'
  return null
}
