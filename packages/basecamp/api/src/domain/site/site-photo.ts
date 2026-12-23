// src/domain/site/site-photo.ts — an owner's uploaded photo, as the bytes a draft
// commits (`FJS-D1408`).
//
// Whatever the page sent is decoded and encoded again here: a file that is not
// an image is refused rather than served from the site's own origin under a
// photo's name, and a phone photo's EXIF, which often holds where it was taken,
// does not survive into a public site. An SVG is markup, not pixels, so it is
// graded by site-kit's `svgRefusal` and committed byte for byte (FJS-D2595).

import { svgRefusal } from '@frontierjs/site-kit/editable'

/** The longest side a committed photo has — the editor's `LONGEST` too. */
export const LONGEST = 2560

const QUALITY = 85

/** The formats kept as they came; anything else Bun.Image reads (HEIC, GIF, TIFF…) becomes a JPEG. */
const KEPT: Record<string, 'jpg' | 'png' | 'webp'> = { jpeg: 'jpg', png: 'png', webp: 'webp' }

export class PhotoRefused extends Error {}

/** Whether an upload is a drawing, by the name or type the browser gave it. */
export const isSvg = (file: { name?: string, type?: string }) =>
  file.type === 'image/svg+xml' || /\.svg$/i.test(file.name ?? '')

/** `bytes` as they came, when they are an SVG with nothing in it a browser could run. */
export function checkedSvg(bytes: Uint8Array): { bytes: Uint8Array, ext: 'svg' } {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new PhotoRefused('that SVG is not UTF-8 text')
  }
  const refused = svgRefusal(text)
  if (refused) throw new PhotoRefused(`that SVG ${refused}`)
  return { bytes, ext: 'svg' }
}

/** `bytes` decoded, held to `LONGEST`, and encoded again with no metadata: the bytes and their extension. */
export async function reencodePhoto(bytes: Uint8Array): Promise<{ bytes: Uint8Array, ext: 'jpg' | 'png' | 'webp', width: number, height: number }> {
  const Image = (globalThis as { Bun?: { Image?: any } }).Bun?.Image
  if (!Image) throw new PhotoRefused('this server has no image decoder, so it cannot take a photo')
  let meta: { width: number, height: number, format: string }
  try {
    meta = await new Image(bytes).metadata()
  } catch {
    throw new PhotoRefused('that file is not a photo this site can show — send a JPEG, PNG or WebP')
  }
  const scale = Math.min(1, LONGEST / Math.max(meta.width, meta.height))
  const width = Math.max(1, Math.round(meta.width * scale))
  const height = Math.max(1, Math.round(meta.height * scale))
  const ext = KEPT[meta.format] ?? 'jpg'
  let image = new Image(bytes)
  if (scale < 1) image = image.resize(width, height)
  const out = ext === 'png' ? image.png() : ext === 'webp' ? image.webp({ quality: QUALITY }) : image.jpeg({ quality: QUALITY })
  return { bytes: await out.bytes(), ext, width, height }
}
