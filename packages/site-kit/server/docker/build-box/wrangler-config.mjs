// The wrangler config for a built site, written by the site's own Sierra
// (`writeCloudflare`, the half of `site-kit deploy` that needs no token) into
// `<site>/.sierra/wrangler.json`. Runs in the build step, so whatever the
// site's packages do here runs with no network and no token; ../build.ts
// reads the file back and keeps only the keys it knows before the upload sees it.
//   bun wrangler-config.mjs <siteDir> [--preview]   (Bun, as the build: Node refuses a package's .ts config)
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = resolve(process.argv[2] ?? '.')
const preview = process.argv.includes('--preview')
const require = createRequire(join(root, 'package.json'))
const load = (spec) => import(pathToFileURL(require.resolve(spec)).href)

const { resolveSite } = await load('@frontierjs/site-kit/vite')
const { writeCloudflare } = await load('@frontierjs/sierra/site/cloudflare')
const made = await writeCloudflare({ root, config: (await resolveSite({ root })).sierra, preview })
console.log(`wrangler config: ${made.config}`)
