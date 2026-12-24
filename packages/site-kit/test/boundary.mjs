/*
 * boundary.mjs — a site's build never loads the server half of the editor.
 *
 * A client site installs all of site-kit, `server/` and `screens/` included, so
 * nothing on its disk says which half a build may read. Here a site installs a
 * copy without those two folders, and without the optional peers only they use:
 * whatever reached for one, in Vite, the prerender or the config, cannot
 * resolve it and the build fails naming it. A release is built first with no
 * optional peer at all, then a preview, which carries the editor, with Junction.
 *
 * The site is under the temp folder, not test/, because from there an import
 * would climb to this package's own node_modules and find the peer.
 *
 * Run: node test/boundary.mjs   (spawns bun, which the command needs)
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT     = fileURLToPath(new URL('..', import.meta.url))
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const SERVES   = ['server', 'screens']
const SITE     = realpathSync(mkdtempSync(join(tmpdir(), 'site-kit-boundary-')))
const KIT      = join(SITE, 'node_modules/@frontierjs/site-kit')

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

const write = (path, text) => {
  mkdirSync(dirname(join(SITE, path)), { recursive: true })
  writeFileSync(join(SITE, path), text)
}
const install = (name) => {
  const at = join(SITE, 'node_modules', name)
  mkdirSync(dirname(at), { recursive: true })
  symlinkSync(realpathSync(join(ROOT, 'node_modules', name)), at)
}
const build = (...flags) => {
  const run = spawnSync('bun', [join(KIT, 'bin/site-kit.js'), 'build', SITE, ...flags],
    { encoding: 'utf8', env: { ...process.env, SITE_EDITOR: 'https://app.test/sites/a/?draft=spring' } })
  return { ok: run.status === 0, said: `${run.stdout}\n${run.stderr}`.slice(-1500) }
}

try {
  for (const entry of [...manifest.files, 'package.json']) {
    if (!SERVES.includes(entry)) cpSync(join(ROOT, entry), join(KIT, entry), { recursive: true })
  }
  const optional = Object.keys(manifest.peerDependenciesMeta)
  for (const name of [...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)]) {
    if (!optional.includes(name)) install(name)
  }
  write('content/settings/site.md', '---\ncompany_name: Acme\n---\n')
  write('content/routes/index.md', '---\nrender: static\n---\n\n# Welcome to {company_name}\n\n<Search client:idle />\n')
  write('content/settings/site.js', `export default { autoImport: { components: [${JSON.stringify(join(KIT, 'src/site'))}] } }\n`)
  check('the package holds the folders this site goes without', SERVES.every((d) => manifest.files.includes(d) && !existsSync(join(KIT, d))))

  const release = build()
  check('a release builds without server/, screens/ or any optional peer', release.ok, release.said)

  install('@frontierjs/junction')
  const preview = build('--preview')
  check('a preview builds with Junction alone, and carries the editor', preview.ok && existsSync(join(SITE, 'dist/assets/fjs-editor.js')), preview.said)
} finally {
  rmSync(SITE, { recursive: true, force: true })
}

if (failed.length) {
  console.log(`\n${failed.length} failed`)
  process.exit(1)
}
