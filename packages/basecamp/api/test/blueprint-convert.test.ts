// api/test/blueprint-convert.test.ts
// The three converters over golden inputs copied from the public catalogs
// (`fixtures/blueprint-convert/SOURCES.md`) and a few hand-written edges
// (`IDEAS/blueprint-catalog.md` 3.1–3.4). Every converted file is read back
// through `readBlueprint`, which `finish` already requires.

import { test, expect, describe } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readBlueprint } from '../src/domain/blueprint/blueprint-reader.ts'
import { convertEntry } from '../src/domain/blueprint/convert/index.ts'
import { convertDokploy } from '../src/domain/blueprint/convert/dokploy.ts'
import { convertCaprover } from '../src/domain/blueprint/convert/caprover.ts'

const FIX = join(import.meta.dir, 'fixtures', 'blueprint-convert')
const read = (from: 'caprover' | 'coolify' | 'dokploy', ...p: string[]) => convertEntry(from, join(FIX, from, ...p))

describe('CapRover', () => {
  test('plausible converts as three services: the web app main, its siblings named <slug>-<x>', () => {
    const o = read('caprover', 'plausible.yml')
    expect(o.refusal).toBeUndefined()
    const bp = readBlueprint(o.converted!.text)
    const webPort = Number(/containerHttpPort: '(\d+)'/.exec(readFileSync(join(FIX, 'caprover', 'plausible.yml'), 'utf8'))![1])
    expect([bp.composeService, bp.port, bp.dependsOn]).toEqual(['plausible', webPort, ['plausible-postgres', 'plausible-clickhouse']])
    expect(bp.siblings.map(s => s.composeService)).toEqual(['plausible-postgres', 'plausible-clickhouse'])
    expect(bp.environment.DATABASE_URL).toContain('@plausible-postgres:5432')
    expect(bp.environment.CLICKHOUSE_DATABASE_URL).toBe('http://plausible-clickhouse:8123/plausible')
  })
  test('a validRegex loses its slashes and a variable becomes a param', () => {
    const o = read('caprover', 'databasus.yml')
    expect(o.refusal).toBeUndefined()
    const bp = readBlueprint(o.converted!.text)
    expect(bp.params.some(p => p.validRegex != null && !p.validRegex.startsWith('/'))).toBe(true)
  })
  test('a FROM and CMD in the legacy startup is dropped, the service carries image and command', () => {
    const o = read('caprover', 'gotenberg.yml')
    expect(o.refusal).toBeUndefined()
    expect(o.converted!.dropped.join('\n')).toContain('caproverLegacyStartup')
    expect(readBlueprint(o.converted!.text).image).not.toBe('')
  })
  test('docker.sock is refused as host access', () => {
    expect(read('caprover', 'chadburn.yml').refusal?.reason).toBe('host access')
  })
  test('a v4 dockerfileLines FROM + CMD becomes image + command, a RUN is refused', () => {
    const app = (lines: string[]) => ({
      captainVersion: 4,
      services: { '$$cap_appname': { caproverExtra: { containerHttpPort: '3000', dockerfileLines: lines } } },
      caproverOneClickApp: { displayName: 'T', description: 'd', variables: [] },
    })
    const ok = convertCaprover(app(['FROM nginx:1.27', 'CMD ["nginx", "-g", "daemon off;"]', 'ENV A=b']), 't')
    const bp = readBlueprint(ok.text)
    expect([bp.image, bp.command, bp.port, bp.environment]).toEqual(['nginx:1.27', ['nginx', '-g', 'daemon off;'], 3000, { A: 'b' }])
    expect(() => convertCaprover(app(['FROM nginx', 'RUN apk add curl']), 't')).toThrow(/dockerfileLines/)
  })
  test('random hex counts characters and the app address is the host built-in', () => {
    const doc = {
      captainVersion: 5,
      services: { '$$cap_appname': { image: 'x:$$cap_V', environment: { SECRET: '$$cap_gen_random_hex(24)', BASE: 'http://$$cap_appname.$$cap_root_domain', P: 'a$b' } } },
      caproverOneClickApp: { displayName: 'T', description: 'd', variables: [{ id: '$$cap_V', label: 'V', defaultValue: '1.2' }] },
    }
    const bp = readBlueprint(convertCaprover(doc, 't').text)
    expect(bp.params.find(p => p.key === 'SECRET')).toMatchObject({ generate: 'randomHex', generateLength: 24, isSecret: true })
    expect(bp.environment).toMatchObject({ BASE: 'http://${BLUEPRINT_HOST}', P: 'a$$b' })
    expect(bp.version).toBe('1.2')
  })
  test('a root domain alone is refused, since it is not the app\'s host', () => {
    const doc = {
      captainVersion: 5,
      services: { '$$cap_appname': { image: 'x:1', environment: { COOKIE_DOMAIN: '.$$cap_root_domain' } } },
      caproverOneClickApp: { displayName: 'T', description: 'd', variables: [] },
    }
    expect(() => convertCaprover(doc, 't')).toThrow(/root domain that is not the app's host/)
  })
  const withVars = (variables: any[], env: Record<string, string>) => ({
    captainVersion: 5,
    services: { '$$cap_appname': { image: 'x:1', environment: env } },
    caproverOneClickApp: { displayName: 'T', description: 'd', variables },
  })
  test('a hyphenated variable id becomes an environment-name key, in every reference', () => {
    const doc = withVars(
      [{ id: '$$cap_gitlab-runner_version', label: 'V', defaultValue: '1.2' }, { id: '$$cap_gitlab', label: 'G', defaultValue: 'g' }],
      { A: '$$cap_gitlab-runner_version', B: '$$cap_gitlab-runner_version/x', C: '$$cap_gitlab-suffix', D: '$$cap_appname-data' })
    const bp = readBlueprint(convertCaprover(doc, 't').text)
    expect(bp.params.map(p => p.key).sort()).toEqual(['gitlab', 'gitlab_runner_version'])
    expect(bp.environment).toMatchObject({ A: '${gitlab_runner_version}', B: '${gitlab_runner_version}/x', C: '${gitlab}-suffix', D: '${BLUEPRINT_SLUG}-data' })
  })
  test('two variable ids that collapse to one param key are refused by name', () => {
    const doc = withVars(
      [{ id: '$$cap_a-b', label: 'X', defaultValue: '1' }, { id: '$$cap_a_b', label: 'Y', defaultValue: '2' }],
      { A: '$$cap_a-b', B: '$$cap_a_b' })
    expect(() => convertCaprover(doc, 't')).toThrow(/two variable ids that make one param key: a-b and a_b/)
  })
  test('an i flag on a validRegex is written out as case classes that accept exactly what the flag did', () => {
    for (const re of ['^(true|false)$', '^[a-z0-9._\\\\/\\\\-]+$', '^[^a-f]{2,3}\\d\\w$', '^[A-Z_-]+x?$', '[\\-a-c]']) {
      const bp = readBlueprint(convertCaprover(withVars([{ id: '$$cap_V', label: 'V', validRegex: `/${re}/i` }], { V: '$$cap_V' }), 't').text)
      const written = new RegExp(bp.params[0].validRegex!)
      const flagged = new RegExp(re, 'i')
      expect(written.flags).toBe('')
      const alphabet = 'aAbBcCeEfFgGtTrRuUsSlLxXzZ09_-.\\/ Kſ'
      for (let n = 0; n < 4000; n++) {
        const len = Math.floor(Math.random() * 6)
        let str = ''
        for (let k = 0; k < len; k++) str += alphabet[Math.floor(Math.random() * alphabet.length)]
        expect([re, str, written.test(str)]).toEqual([re, str, flagged.test(str)])
      }
      for (const str of ['true', 'TRUE', 'tRuE', 'False', 'x', 'A_']) expect(written.test(str)).toBe(flagged.test(str))
    }
  })
  test('a validRegex flag that cannot be written out exactly stays refused', () => {
    for (const re of ['/(a)\\1/i', '/(?<n>a)/i', '/é/i', '/a/m', '/a/gi'])
      expect(() => convertCaprover(withVars([{ id: '$$cap_V', label: 'V', validRegex: re }], { V: '$$cap_V' }), 't')).toThrow(/a validRegex with flags/)
  })
})

describe('Coolify', () => {
  test('header comments become x-blueprint and SERVICE_URL becomes the URL built-in', () => {
    const o = read('coolify', 'uptime-kuma.yaml')
    const bp = readBlueprint(o.converted!.text)
    expect([bp.port, bp.category, bp.environment.SERVICE_URL_UPTIMEKUMA]).toEqual([3001, 'Monitoring', '${BLUEPRINT_URL}'])
  })
  test('generated names carry their catalog\'s unit', () => {
    const o = read('coolify', '9router.yaml')
    const bp = readBlueprint(o.converted!.text)
    for (const p of bp.params.filter(p => p.generate)) expect(p.generateLength).toBeGreaterThan(0)
    expect(bp.params.some(p => p.generate === 'randomHex')).toBe(true)
  })
  test('SERVICE_REALBASE64_n counts bytes, so its length is the characters of those bytes', () => {
    const text = `# port: 80\nservices:\n  a:\n    image: x:1\n    environment:\n      - K=\${SERVICE_REALBASE64_32_A}\n      - H=\${SERVICE_HEX_32_A}\n`
    const bp = readBlueprint(convertEntryText(text).text)
    expect(bp.params.find(p => p.key === 'SERVICE_REALBASE64_32_A')).toMatchObject({ generate: 'randomBase64', generateLength: 44 })
    expect(bp.params.find(p => p.key === 'SERVICE_HEX_32_A')).toMatchObject({ generate: 'randomHex', generateLength: 32 })
  })
  test('two services with no web service between them are refused for it', () => {
    expect(convertEntryText2('services:\n  a:\n    image: x\n  b:\n    image: y\n')).toBe('no one web service')
  })
})

describe('depends_on conditions and long notes', () => {
  const two = (cond: string) => `# port: 80\nservices:\n  web:\n    image: x:1\n    environment:\n      - U=\${SERVICE_URL_WEB_80}\n    depends_on:\n      db:\n        condition: ${cond}\n  db:\n    image: y:1\n`
  test('a converted service_healthy becomes service_started and the drop names the service and condition', () => {
    const o = convertCoolify(two('service_healthy'), 'a')
    expect(readBlueprint(o.text).dependsOn).toEqual(['db'])
    expect(o.text).not.toContain('service_healthy')
    expect(o.dropped.join('\n')).toMatch(/depends_on\.db: condition: service_healthy/)
  })
  test('service_completed_successfully is still refused, by its condition', () => {
    expect(() => convertCoolify(two('service_completed_successfully'), 'a')).toThrow(/service_completed_successfully/)
  })
  test('the reader still refuses a hand-written service_healthy', () => {
    const text = convertCoolify(two('service_started'), 'a').text
    expect(text).toContain('depends_on:\n      - db')
    const hand = text.replace('depends_on:\n      - db', 'depends_on:\n      db:\n        condition: service_healthy')
    expect(() => readBlueprint(hand)).toThrow(/service_healthy/)
  })
  test('a note over 1,000 characters is cut at the last sentence end and the cut is printed', () => {
    const doc = {
      captainVersion: 5,
      services: { '$$cap_appname': { image: 'x:1' } },
      caproverOneClickApp: { displayName: 'T', description: 'd', variables: [], instructions: { start: 'Word. '.repeat(300), end: 'Done' } },
    }
    const o = convertCaprover(doc, 't')
    const notes = readBlueprint(o.text).notes!
    expect(notes.length).toBeLessThanOrEqual(1000)
    expect(notes.endsWith('Word.')).toBe(true)
    expect(o.dropped.join('\n')).toMatch(/notes: \d+ characters cut/)
  })
  test('a long note with no sentence end is cut at 1,000', () => {
    const doc = {
      captainVersion: 5,
      services: { '$$cap_appname': { image: 'x:1' } },
      caproverOneClickApp: { displayName: 'T', description: 'd', variables: [], instructions: { start: 'a'.repeat(1500) } },
    }
    expect(readBlueprint(convertCaprover(doc, 't').text).notes).toHaveLength(1000)
  })
})

describe('Dokploy', () => {
  test('${password:n}, ${base64:n} and ${domain} become params and the host built-in, in characters', () => {
    const o = read('dokploy', 'barrage')
    expect(o.refusal).toBeUndefined()
    const bp = readBlueprint(o.converted!.text)
    const b64 = bp.params.filter(p => p.generate === 'randomBase64')
    expect(b64.length).toBeGreaterThan(0)
    for (const p of b64) expect(p.generateLength! % 4).toBe(0)
  })
  test('a template naming the host puts the built-in in the env value', () => {
    const o = read('dokploy', '2fauth')
    expect(o.converted!.text).toContain('${BLUEPRINT_HOST}')
  })
  test('a mounted file is refused by reason, and a second volume converts beside data', () => {
    const compose = (vols: string) => `services:\n  a:\n    image: x:1\n    volumes:\n${vols}`
    const run = (toml: string, vols: string) => { try { convertDokploy({ toml, compose: compose(vols) }, 'a'); return 'converted' } catch (e: any) { return e.reason } }
    expect(run('[config]\n[[config.mounts]]\nfilePath = "/x"\ncontent = "y"\n', '      - d:/data\n')).toBe('mounted file')
    expect(run('[config]\n', '      - d:/data\n      - e:/more\n')).toBe('converted')
    expect(run('[config]\n', '      - d:/data\n      - d:/more\n')).toBe('one volume mounted twice')
    expect(run('[config]\n', '      - /var/run/docker.sock:/var/run/docker.sock\n')).toBe('host access')
  })
})

import { convertCoolify } from '../src/domain/blueprint/convert/coolify.ts'
function convertEntryText(text: string) { return convertCoolify(text, 'a') }
function convertEntryText2(text: string) {
  try { convertCoolify(text, 'a'); return 'converted' } catch (e: any) { return e.reason }
}
