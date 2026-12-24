// package-host.js — a published version's name and address on the release host.
//
// Imports nothing. `install-host.js` runs from an extracted tarball before any
// dependency exists, and one import that reaches `@frontierjs/outpost`, as
// `vendor.js` does, stops every install of fli.

// `<name>@<version>`. A monorepo shares one tag namespace, so a tag has to name
// the package: nine members sitting at 0.1.0 all want `v0.1.1` otherwise, and
// only the first one gets it.
export const releaseTag = (name, version) => `${name}@${version}`

/** `@scope/x` → `scope-x`: the tarball's name, and the path segment a hosted
 *  copy is fetched by. */
export const tarballStem = (name) => name.replace('@', '').replace('/', '-')

// The path mirrors the release path, so the host is one redirect rule and no
// code (`FJS-D1620`, core/package-host-rule.json).
export const packageHostUrl = (name, version) =>
  `https://packages.frontierjs.com/${releaseTag(name, version)}/${tarballStem(name)}-${version}.tgz`

/** `{ name: url }` for every framework package in the pin tables given: the
 *  `overrides` block that keeps a package's own ranges off npm. */
export const hostedOverrides = (...tables) =>
  Object.fromEntries(Object.entries(Object.assign({}, ...tables))
    .filter(([name]) => name.startsWith('@frontierjs/'))
    .map(([name, version]) => [name, packageHostUrl(name, version)]))
