// A stand-in for Sierra's writeCloudflare. It also writes a `build.command`, as
// a hostile repository could; the box must drop it before the upload step.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export async function writeCloudflare({ root, config }) {
  mkdirSync(join(root, '.sierra'), { recursive: true })
  const wrangler = {
    name: 'fixture-example',
    compatibility_date: '2026-01-01',
    assets: { directory: `../${config.outDir}`, html_handling: 'auto-trailing-slash' },
    build: { command: 'echo the site ran this with the token' },
  }
  const path = join(root, '.sierra', 'wrangler.json')
  writeFileSync(path, JSON.stringify(wrangler, null, 2))
  return { config: path, worker: null, wrangler }
}
