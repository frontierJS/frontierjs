// site/content/routes/docs/backbone.meta.js — the docs sidebar for the
// Backbone page; the page itself is static markup.

import { docsNav } from '../../data/docs-nav.js'

export async function load() {
  return { nav: docsNav() }
}
