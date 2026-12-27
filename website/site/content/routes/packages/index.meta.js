// site/content/routes/packages/index.meta.js — the package index, from packages.js.
//
// The list is read from the same data the package pages are, so a package
// added there appears here without an edit.

import { loadFJS, hrefFor, realmStyleFor, featureId } from '../../data/packages.js'

export async function load() {
  const { PKGS } = await loadFJS()
  return {
    pkgs: PKGS.map((p) => ({
      href:  hrefFor(p),
      name:  p.name,
      realm: p.realm,
      accent: realmStyleFor(p.realm),
      pitch: p.pitch,
      features: [...p.rows, ...(p.extra?.rows ?? [])]
        .map((r) => ({ label: r.k, href: `${hrefFor(p)}#${featureId(r.k)}` })),
    })),
  }
}
