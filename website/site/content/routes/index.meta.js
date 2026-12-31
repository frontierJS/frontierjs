// The home page's word cloud is the landscape's, built from the same register —
// one loader, so the two pages cannot read projects.json two ways. The package
// grid reads packages.js, the list every package page is built from.
//
// public/icons is a symlink to brand/assets/icons: a static page is prerendered
// outside Vite, so an image import never resolves to a URL, and a copy would
// drift from the brand folder the first time an icon is redrawn.

import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load as landscape } from './why/landscape.meta.js'
import { loadFJS, hrefFor, folderByName } from '../data/packages.js'
import { block } from '../data/code.js'
import { EXTEND } from '../data/extend.js'

// The short form of /start/, which carries each command's output and what it
// needs first. A command that changes there changes here.
const START = {
  NEW: `# needs Bun 1.5 or newer: https://bun.sh
curl -fsSL https://frontierjs.com/install.sh | sh

# create an app and run it: web on :8000, API on :8100
fli new my-app
cd my-app
fli dev

# in a second terminal: add a model, update the database
cd my-app
fli scaffold Book --fields "title:string author:string isRead:boolean"
fli db:migrate`,

  PIECES: `# or add one piece to a project you have
bun add @frontierjs/litestone   # Data
bun add @frontierjs/junction    # API
bun add @frontierjs/sierra      # UI

# batteries, when you want them
bun add @frontierjs/auth @frontierjs/caravan`,
}

// Three tile sizes, by slug and in this order. A package named in none of
// them lands at the end of the third, so a new one is never hidden.
const TIERS = [
  ['litestone', 'junction', 'sierra', 'fli', 'basecamp', 'conduit', 'css', 'workbench'],
  ['mesa', 'auth', 'caravan', 'ui'],
  ['testing', 'notifications', 'mcp', 'orion', 'outpost', 'create-frontier',
   'toolbelt', 'config', 'email-kit', 'print-kit', 'jetty', 'vscode'],
]
const NAMED = TIERS.flat()

const ICONS = resolve(dirname(fileURLToPath(import.meta.url)), '../public/icons')

export async function load(ctx) {
  const { PKGS } = await loadFJS()
  const folders = await folderByName()
  const tile = (p) => {
    const folder = folders.get(p.who) ?? p.id
    // A traced SVG wins over the PNG; a package with neither shows its initial.
    const file = [`${folder}.svg`, `${folder}.png`].find((f) => existsSync(`${ICONS}/${f}`))
    return {
      name: p.slug,
      href: hrefFor(p),
      icon: file ? `/icons/${file}` : null,
    }
  }
  return {
    ...(await landscape(ctx)),
    extend: Object.fromEntries(Object.entries(EXTEND).map(([n, [lang, src]]) => [n, block(src, lang)])),
    start: Object.fromEntries(Object.entries(START).map(([n, src]) => [n, block(src, 'sh')])),
    packages: TIERS.map((slugs, i) => ({
      key:   `tier${i + 1}`,
      items: [
        ...slugs.map((slug) => PKGS.find((p) => p.slug === slug)).filter(Boolean),
        ...(i === TIERS.length - 1 ? PKGS.filter((p) => !NAMED.includes(p.slug)) : []),
      ].map(tile),
    })),
  }
}
