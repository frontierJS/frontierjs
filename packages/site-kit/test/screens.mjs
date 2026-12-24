/*
 * screens.mjs — the two screens an app mounts (`./screens/*.mesa`) without a
 * browser: they compile and ship, name no app, and what they say to a client
 * holds no builder's word. Drawing them over a real server is the app's drive:
 * Mojo's `verify:website`.
 *
 * Run: node test/screens.mjs
 */

import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseJs } from 'acorn'
// The workspace's compiler, not node_modules' snapshot (see blocks.mjs).
import { compileSource } from '../../mesa/src/compiler.js'
import { assertTeam, handoffRefusal, isLiveUnchanged, isOnItsWay, plain, previewPill, publisher, stoppedWords } from '../screens/words.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (path) => readFileSync(join(ROOT, path), 'utf8')

const failed = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✓' : '✗'} ${label}${ok || !detail ? '' : `\n    ${detail}`}`)
  if (!ok) failed.push(label)
}

// ─── the files ───────────────────────────────────────────────────────────────
const pkg = JSON.parse(read('package.json'))
check('the package ships screens/ and exports each .mesa in it', pkg.files.includes('screens') && pkg.exports['./screens/*.mesa'] === './screens/*.mesa')

for (const file of readdirSync(join(ROOT, 'screens'))) {
  const text = read(`screens/${file}`)
  const app = /mojo|kobami|basecamp|\bELA\b/i.exec(text)
  check(`${file} names no app`, !app, app?.[0])
  if (!file.endsWith('.mesa')) continue
  try {
    const warned = []
    const ctx = await compileSource(text, { filename: file, warning: (w) => warned.push(w.message ?? String(w)) })
    parseJs(ctx.result, { ecmaVersion: 'latest', sourceType: 'module' })
    const said = [...(ctx.analysis?.errors ?? []), ...warned]
    check(`${file} compiles clean to parseable JS`, !said.length, said.join('; '))
  } catch (err) {
    check(`${file} compiles clean to parseable JS`, false, err.message)
  }
}

// ─── the words ───────────────────────────────────────────────────────────────
const refused = (() => { try { assertTeam('SiteScreen', ''); return '' } catch (err) { return err.message } })()
check('a screen with no team is refused by name', refused.includes('SiteScreen needs `team`'), refused)

const BUILDERS = 'spa.example has no Cloudflare account connected'
check("a builder's words reach only a technical person", plain(BUILDERS, 'Sorry', false) === 'Sorry' && plain(BUILDERS, 'Sorry', true) === BUILDERS)
check('any other refusal is said as it is', plain('That draft was published', 'Sorry', false) === 'That draft was published' && plain(undefined, 'Sorry', true) === 'Sorry')

check('a preview or a release that has not ended is on its way',
  [{ state: 'queued' }, { state: 'building' }, { outcome: 'queued' }, { outcome: 'running' }].every(isOnItsWay)
  && ![null, { state: 'ready' }, { state: 'failed' }, { outcome: 'succeeded' }, { outcome: 'failed' }].some(isOnItsWay))
check('a preview has a pill in every state, and before its first', previewPill(null)[1] === 'Not built yet' && previewPill({ state: 'failed' })[0] === 'danger')

// A step renamed there would fall to the generic sentence here, and a release
// that went live would be reported as leaving the site unchanged.
const steps = [...new Set([...read('server/publish.ts').matchAll(/step\('([^']+)'/g)].map((m) => m[1]))]
const generic = stoppedWords(null, 'Acme')
check('every step a release can stop at has its own words', steps.length > 3 && steps.every((step) => stoppedWords({ step }, 'Acme') !== generic), steps.join(', '))
check('only the step after the deploy says the site changed', steps.filter((step) => !isLiveUnchanged({ step })).join() === 'Advance branch', steps.join(', '))

check('a publisher is you, a name, or nobody', publisher({ by: 'a' }, { id: 'a' }) === 'you' && publisher({ by: 'b', byName: 'Kim' }, { id: 'a' }) === 'Kim' && publisher({ by: null }, null) === '')
check('a sign-in refused says why', handoffRefusal({ status: 404, message: 'x' }, 'Acme').includes('Ask Acme')
  && handoffRefusal({ status: 400, message: 'https://x is not a preview of this site' }, 'Acme').includes('does not belong')
  && handoffRefusal(new Error('offline'), 'Acme').includes('Close this window'))

if (failed.length) {
  console.error(`\n${failed.length} failed`)
  process.exit(1)
}
