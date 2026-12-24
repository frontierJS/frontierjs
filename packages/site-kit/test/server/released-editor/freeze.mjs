/*
 * freeze.mjs — keep the editor of a released site-kit, as a site carries it.
 *
 *   bun test/server/released-editor/freeze.mjs [version]   (default: package.json's)
 *
 * It is built from that version's git tag, with that commit's Mesa, UI and
 * Junction client bundled in: a site's editor is older than its server in all
 * of them, and `FJS-4960` was the client's reading of an error, not a call.
 * `drive.ts` drives what this writes against today's server. The kit's
 * stylesheet is left out; it is most of the bytes and calls nothing.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

const HERE = import.meta.dirname
export const KIT    = join(HERE, '../../..')
export const BUNDLE = join(HERE, 'editor.js.gz')
export const RECORD = join(HERE, 'editor.json')

// The parts of the bundle that speak to a server. Mesa, UI and the rest draw.
const SPEAKS = ['src/editor', '../junction/src/client']

/** One hash over what decides which calls an editor makes and how it reads an answer. */
export function editorSource(kit) {
  const hash = createHash('sha256')
  for (const dir of SPEAKS) {
    for (const name of readdirSync(join(kit, dir), { recursive: true }).sort()) {
      const path = join(kit, dir, name)
      if (statSync(path).isFile()) hash.update(`${name}\n`).update(readFileSync(path))
    }
  }
  return hash.digest('hex').slice(0, 16)
}

const BUILD = `
import { readFileSync } from 'node:fs'
import { build } from 'vite'
import mesa from '@frontierjs/mesa/vite'
const noKit = {
  name: 'no-kit-css', enforce: 'pre',
  resolveId: (id) => id === '@frontierjs/css?inline' ? '\\0kit' : undefined,
  load: (id) => id === '\\0kit' ? 'export default ""' : undefined,
}
await build({
  configFile: false, logLevel: 'error', plugins: [noKit, mesa()],
  build: { outDir: 'frozen', minify: true, rollupOptions: { input: 'src/editor/main.js', output: { entryFileNames: 'editor.js', codeSplitting: false } } },
})
`

function freeze(version) {
  const run  = (cwd, bin, ...argv) => execFileSync(bin, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  const tree = mkdtempSync(join(tmpdir(), 'released-editor-'))
  try {
    run(KIT, 'git', 'worktree', 'add', '--quiet', '--detach', tree, `@frontierjs/site-kit@${version}`)
    run(tree, 'bun', 'install', '--frozen-lockfile', '--ignore-scripts')
    const kit = join(tree, 'packages/site-kit')
    writeFileSync(join(kit, 'freeze-build.mjs'), BUILD)
    run(kit, 'bun', 'freeze-build.mjs')
    const bundle = gzipSync(readFileSync(join(kit, 'frozen/editor.js')), { level: 9 })
    writeFileSync(BUNDLE, bundle)
    writeFileSync(RECORD, JSON.stringify({ version, source: editorSource(kit) }, null, 2) + '\n')
    console.log(`froze the editor of ${version}, ${Math.round(bundle.length / 1024)} KB`)
  } finally {
    execFileSync('git', ['worktree', 'remove', '--force', tree], { cwd: KIT })
    rmSync(tree, { recursive: true, force: true })
  }
}

if (import.meta.main) freeze(process.argv[2] ?? JSON.parse(readFileSync(join(KIT, 'package.json'), 'utf8')).version)
