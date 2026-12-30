// src/fill-href.js — an address that names a site setting, exported as
// @frontierjs/site-kit/fill-href. A phone
// setting is written for a reader, so `tel:{company_phone}` filled as it stands dials
// nothing. Mesa before 0.1.24 hands the braces over percent-encoded.

import { fill } from '@frontierjs/toolbelt/fill'
import { telHref } from './tel.js'

const ENCODED = /%7B([A-Za-z_$][\w$]*)%7D/gi

/** `href` with each `{key}` or `%7Bkey%7D` the settings hold filled; a `tel:` one that named a setting comes out as `telHref` spells it. */
export function fillHref(href, settings) {
  const written = String(href ?? '')
  const named = written.replace(ENCODED, '{$1}')
  const filled = fill(named, settings, { mode: 'text' })
  if (filled === named) return written
  return filled.startsWith('tel:') ? telHref(filled.slice(4)) : filled
}
