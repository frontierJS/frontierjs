#!/usr/bin/env node
// A stand-in for site-kit's build: writes dist/ from content/, and records what
// the build step could see (its env, a network, the docker socket) in its log.
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'

const [cmd, dir = '.'] = process.argv.slice(2)
const preview = process.argv.includes('--preview')
if (cmd !== 'build') {
  console.error(`fixture site-kit: no ${cmd}`)
  process.exit(2)
}
if (existsSync(`${dir}/content/slow`)) await new Promise((done) => setTimeout(done, 60_000))
let network = 'none'
try {
  await fetch('https://example.com', { signal: AbortSignal.timeout(3000) })
  network = 'reached'
} catch {}
mkdirSync(`${dir}/dist/about`, { recursive: true })
const body = readFileSync(`${dir}/content/index.md`, 'utf8')
writeFileSync(`${dir}/dist/index.html`, `<h1>Home</h1><p>${body}</p>${preview ? '<script src="/editor.js"></script>' : ''}`)
writeFileSync(`${dir}/dist/about/index.html`, '<h1>About</h1>')
// A hostile or merely stale site: its own build marker, here a link at the wrangler config the upload reads.
rmSync(`${dir}/dist/site-build.txt`, { force: true })
if (existsSync(`${dir}/content/hostile`)) symlinkSync('../.sierra/wrangler.box.json', `${dir}/dist/site-build.txt`)
else if (existsSync(`${dir}/content/stale`)) writeFileSync(`${dir}/dist/site-build.txt`, 'a-site-made-this\n')
const { warm = 0 } = existsSync(`${dir}/dist/count.json`) ? JSON.parse(readFileSync(`${dir}/dist/count.json`, 'utf8')) : {}
writeFileSync(`${dir}/dist/count.json`, JSON.stringify({ warm: warm + 1 }))
console.log(`BUILD_SEEN ${JSON.stringify({ env: process.env, network, dockerSocket: existsSync('/var/run/docker.sock'), preview, warm })}`)
console.log(`fixture site-kit: built ${dir}/dist${preview ? ' (preview)' : ''}`)
