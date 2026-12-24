// config/page-head.js — a page's own search title and description, as the
// function Sierra's `document.page` takes (FJS-D2605).
//
// `title:` is the page's heading as well, so a site that wants search results
// to say something else had nowhere to put it: every page went out under its
// H1 and the site-wide description.
//
//   seo_title         the <title>, in place of `title`
//   seo_description   the meta description, in place of `description`
//   seo_titleAll      this page's suffix, in place of the site's; '' is none
//
// An empty title or description is a key nobody filled in, so it falls through.

import { fill } from '@frontierjs/toolbelt/fill'

/** @param {Record<string, any>} settings — content/settings/site.md's front-matter */
export function pageHead(settings) {
  const words = (value) => (value ? fill(String(value), settings, { mode: 'text' }).trim() : '') || undefined
  return ({ meta }) => ({
    title: words(meta.seo_title) ?? words(meta.title) ?? words(settings.seo_title),
    description: words(meta.seo_description) ?? words(meta.description),
    titleTemplate: meta.seo_titleAll === undefined ? undefined : `%s${fill(String(meta.seo_titleAll ?? ''), settings, { mode: 'text' })}`,
  })
}
