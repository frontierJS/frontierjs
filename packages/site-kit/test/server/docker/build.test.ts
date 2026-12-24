// test/server/docker/build.test.ts — a small site built in the real build box,
// with the upload replaced by a stand-in wrangler. Nothing uploads.
//
// What it grades: what each container can see, that a command the site wrote
// never reaches the step with the token, the marker, the warm cache, and that a
// build leaves no volume but its cache.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { cpSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { dockerBox } from '../../../server/docker/index.ts'
import { builder, refuseBuild, uploadConfig } from '../../../server/docker/build.ts'
import { boxImage, givenImage } from '../../../server/docker/image.ts'
import { filesUploadedOf, previewUrlOf } from '../../../server/docker/wrangler-output.ts'
import type { Builder, BuildRequest } from '../../../server/index.ts'
import { cleanUp, FIXTURES, standIn, unavailable } from './image.ts'

const TOKEN   = 'cf-token-for-this-one-site-0000000000'
const SECRET  = 'app-secret-the-box-must-never-see'
const ACCOUNT = '0123456789abcdef0123456789abcdef'
const COMMIT  = '0123456789abcdef0123456789abcdef01234567'
const PREVIEW = { alias: 'spring-sale', editor: 'https://app.example/sites/s/?draft=spring-sale' }

const run  = randomBytes(3).toString('hex')
const NAME = `test-${run}`
const SITE = `acct-${run}.site`

type Change = { path?: string, workerName?: string, files?: (dir: string) => void } & Partial<Pick<BuildRequest, 'commit' | 'preview'>> & { id?: string, isDomainAttached?: boolean }
const request = ({ path, workerName = 'fixture-example', files, id = SITE, isDomainAttached = false, ...rest }: Change = {}): BuildRequest => ({
  site: { id, name: 'fixture', domain: null, source: { repo: 'x', branch: 'main', ...(path ? { path } : {}) }, credential: null, cloudflare: { accountId: ACCOUNT, workerName, token: TOKEN }, isDomainAttached },
  commit: COMMIT, branch: 'main', preview: PREVIEW, ...rest,
  exportTree: async (into) => {
    const site = join(into, path ?? '')
    cpSync(join(FIXTURES, 'build-site'), site, { recursive: true })
    files?.(site)
  },
})
const said = (log: string, tag: string) => JSON.parse(log.split('\n').find((l) => l.startsWith(`${tag} `))?.slice(tag.length + 1) ?? 'null')

const why = unavailable()
if (why) console.warn(`docker/build.test.ts: the builds are skipped: ${why}`)

describe.skipIf(why !== null)('a build in the box', () => {
  let build: Builder
  let image: string
  beforeAll(async () => {
    process.env.SITE_KIT_TEST_SECRET = SECRET
    image = await standIn('fake-wrangler', 'build-box', 'wrangler')
    build = dockerBox({ name: NAME, buildImage: image, memory: '1500m' }).builder
  }, 600_000)
  afterAll(() => {
    delete process.env.SITE_KIT_TEST_SECRET
    expect(cleanUp(NAME)).toEqual([])
  }, 60_000)

  test('a preview uploads a version under its alias, and each step sees only what it needs', async () => {
    const result = await build(request())
    expect(result, result.log).toMatchObject({ outcome: 'succeeded', url: 'https://spring-sale-fixture-example.fixture.localhost', marker: COMMIT, filesUploaded: 4 })
    expect(result.log).not.toContain(TOKEN)

    const wrangler = said(result.log, 'FAKE_WRANGLER')
    expect(wrangler.args).toEqual(['versions', 'upload', '--preview-alias', 'spring-sale', '--tag', 'preview', '--message', 'preview: spring-sale',
      '--name', 'fixture-example', '-c', '.sierra/wrangler.box.json'])
    expect(wrangler).toMatchObject({ tokenSet: true, account: ACCOUNT, nodeModules: false, dockerSocket: false })
    expect(wrangler.config.build).toBeUndefined()
    expect(wrangler.config.name).toBe('fixture-example')
    expect(wrangler.files['site-build.txt']).toBe(COMMIT)
    expect(JSON.stringify(wrangler.env)).not.toContain(SECRET)

    const site = said(result.log, 'BUILD_SEEN')
    expect(site).toMatchObject({ preview: true, network: 'none', dockerSocket: false })
    expect(site.env.SITE_EDITOR).toBe(PREVIEW.editor)
    for (const k of ['CLOUDFLARE_API_TOKEN', 'SITE_BUILD_COMMIT', 'SITE_KIT_TEST_SECRET']) expect(Object.keys(site.env)).not.toContain(k)
    expect(JSON.stringify(site.env)).not.toContain(TOKEN)
  }, 300_000)

  test('a production deploy starts from the last output, carries no editor, and its marker never enters the cache', async () => {
    const result = await build(request({ preview: undefined }))
    expect(result, result.log).toMatchObject({ outcome: 'succeeded', url: 'https://fixture-example.fixture.workers.dev', marker: COMMIT })
    expect(said(result.log, 'FAKE_WRANGLER').args).toEqual(['deploy', '--name', 'fixture-example', '-c', '.sierra/wrangler.box.json'])
    const site = said(result.log, 'BUILD_SEEN')
    expect(site).toMatchObject({ preview: false, warm: 1 })
    expect(site.env.SITE_EDITOR).toBeUndefined()
  }, 300_000)

  test.concurrent.each(['stale', 'hostile'])('a marker the site made (%s) is replaced, and a link at the config is not followed', async (planted) => {
    const result = await build(request({ id: `${SITE}-${planted}`, files: (dir) => writeFileSync(join(dir, 'content', planted), '') }))
    expect(result.outcome, result.log).toBe('succeeded')
    const wrangler = said(result.log, 'FAKE_WRANGLER')
    expect(wrangler.files['site-build.txt']).toBe(COMMIT)
    expect(wrangler.config.name).toBe('fixture-example')
  }, 300_000)

  test.concurrent('a site in a folder of its repository builds there', async () => {
    const result = await build(request({ id: `${SITE}-sub`, path: 'web/site' }))
    expect(result.outcome, result.log).toBe('succeeded')
    expect(said(result.log, 'FAKE_WRANGLER').files['index.html']).toContain('<h1>Home</h1>')
  }, 300_000)

  test.concurrent('a failed build stops before the upload', async () => {
    const broken = await build(request({ id: `${SITE}-broken`, files: (dir) => rmSync(join(dir, 'content'), { recursive: true }) }))
    expect(broken.outcome).toBe('failed')
    expect(broken.log).toContain('content/index.md')
    expect(broken.log).not.toContain('── upload')
  }, 300_000)

  test.concurrent('a failed upload says why', async () => {
    const refused = await build(request({ id: `${SITE}-refused`, workerName: 'told-to-fail' }))
    expect(refused.outcome).toBe('failed')
    expect(refused.log).toContain('the upload failed: A request to the Cloudflare API failed. Authentication error [code: 10000]')
  }, 300_000)

  test.concurrent('a step past its time is stopped, and says so', async () => {
    const slow = builder({ name: NAME, network: `${NAME}-build`, image: givenImage(image), memory: '1g', timeoutMs: 15_000 })
    const result = await slow(request({ id: `${SITE}-slow`, files: (dir) => writeFileSync(join(dir, 'content', 'slow'), '') }))
    expect(result.outcome).toBe('failed')
    expect(result.log).toContain('stopped after 15s')
  }, 300_000)

  test.concurrent('an image that is not on the daemon is a failed build, and is never fetched', async () => {
    const result = await dockerBox({ name: NAME, buildImage: 'site-kit-no-such-image' }).builder(request({ id: `${SITE}-none` }))
    expect(result.outcome).toBe('failed')
    expect(result.log).toContain('the build box site-kit-no-such-image did not start')
  }, 60_000)
})

test('an image is named for what it is built from, so a changed box is one the daemon does not have', () => {
  const { tag } = boxImage('spa', 'build-box')
  expect(tag).toMatch(/^spa-build-box:[0-9a-f]{12}$/)
  expect(boxImage('spa', 'build-box').tag).toBe(tag)
  expect(boxImage('spa', 'ask-box').tag.split(':')[1]).not.toBe(tag.split(':')[1])
})

describe('what is refused before docker runs', () => {
  test('a value that would reach an argv or a path as something else', () => {
    expect(refuseBuild(request())).toBeNull()
    expect(refuseBuild(request({ workerName: '--config=/etc' }))).toContain('is not a Worker name')
    expect(refuseBuild(request({ commit: '$(touch /pwned)' }))).toContain('is not a commit id')
    expect(refuseBuild(request({ id: '../other' }))).toContain('cannot name a volume')
    expect(refuseBuild(request({ path: '../other' }))).toContain('is not a path inside its repository')
    expect(refuseBuild(request({ path: 'a/../../b' }))).toContain('is not a path inside its repository')
    expect(refuseBuild(request({ preview: { alias: '-x', editor: PREVIEW.editor } }))).toContain('is not a lowercase label')
    expect(refuseBuild(request({ preview: { alias: 'x', editor: 'javascript:alert(1)' } }))).toContain('is not an http(s) address')
  })
  test('a box whose name docker would not take', () => {
    expect(() => dockerBox({ name: 'A b' })).toThrow(/is named in lowercase/)
  })
})

describe("the wrangler config, and the site's own domain", () => {
  const ROUTES = [{ pattern: 'spa.example', custom_domain: true }]
  const made = (options: Partial<Parameters<typeof uploadConfig>[1]> = {}, raw: Record<string, unknown> = {}) => {
    const out = uploadConfig(JSON.stringify({ name: 'x', assets: { directory: '../dist' }, routes: ROUTES, build: { command: 'env' }, workers_dev: false, ...raw }), { workerName: 'spa', folder: 'site', ...options })
    return { ...out, config: JSON.parse(out.config) }
  }

  test('no route is written and the deploy is on workers.dev, unless the app said the domain is attached', () => {
    expect(made().config).toEqual({ name: 'spa', assets: { directory: '../dist' }, workers_dev: true, preview_urls: true })
    expect(made({ isDomainAttached: 'yes' as never }).config.routes).toBeUndefined()
    expect(made({ isDomainAttached: true }).config).toMatchObject({ routes: ROUTES, workers_dev: false, name: 'spa' })
  })
  test('a preview never carries a route, attached or not', () => {
    expect(made({ preview: true, isDomainAttached: true }).config.routes).toBeUndefined()
  })
  test('the assets are named inside the box, and a path that leaves the repository is refused', () => {
    expect(made().assets).toBe('/src/site/dist')
    expect(made({ folder: '' }).assets).toBe('/src/dist')
    expect(() => made({}, { assets: { directory: '../../../cache/bun' } })).toThrow(/outside the site's repository/)
    expect(() => made({}, { main: '/etc/passwd' })).toThrow(/outside the site's repository/)
    expect(() => uploadConfig('{', { workerName: 'spa' })).toThrow(/is not JSON/)
  })
})

test('nothing changed is zero files, and an unrecognised answer is unknown', () => {
  expect(filesUploadedOf('No updated asset files to upload. Proceeding with deployment...')).toBe(0)
  expect(filesUploadedOf('✨ Success! Uploaded 1 file (107 already uploaded) (0.9 sec)')).toBe(1)
  expect(filesUploadedOf('Uploaded fixture (1.2 sec)')).toBeNull()
  expect(previewUrlOf('Version Preview URL: https://abc-site.acct.workers.dev')).toBe('https://abc-site.acct.workers.dev')
})
