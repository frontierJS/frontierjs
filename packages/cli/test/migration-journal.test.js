// The deploy preflight's journal guard (core/migration-journal.js), over real
// migration files, litestone's real checksum, and a fake box that answers the
// probe the way the running container would.

import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import { resolve, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, writeFileSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { checksum } from '@frontierjs/litestone/migrate'
import { create } from '@frontierjs/litestone/migrations'
import { parse } from '@frontierjs/litestone/parser'
import {
  journalDisagreements, journalRefusal, journalProbeScript, parseProbe, checkJournal, journalFindings,
} from '../core/migration-journal.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const INITIAL = 'CREATE TABLE "lead" (id INTEGER PRIMARY KEY);\n'
const EVOLVE  = 'ALTER TABLE "lead" ADD COLUMN name TEXT;\n'
const FILES   = { '20260801000000_initial_schema.sql': INITIAL, '20260802000000_evolve.sql': EVOLVE }

let TMP, DIR

beforeEach(() => {
  TMP = resolve(ROOT, `.tmp-journal-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  DIR = join(TMP, 'db/migrations')
  mkdirSync(join(DIR, 'main'), { recursive: true })
  mkdirSync(join(DIR, 'audit'), { recursive: true })
  for (const [f, sql] of Object.entries(FILES)) writeFileSync(join(DIR, 'main', f), sql)
  writeFileSync(join(DIR, 'audit/20260801000000_audit_trail.sql'), 'CREATE TABLE "t" (id INTEGER);\n')
})
afterEach(() => rmSync(TMP, { recursive: true, force: true }))

const journalOf = (files) => Object.entries(files).map(([name, sql]) => ({ name, checksum: checksum(sql) }))
const auditJournal = [{ name: '20260801000000_audit_trail.sql', checksum: checksum('CREATE TABLE "t" (id INTEGER);\n') }]

// A box whose container is `running` and prints `probe` for the journal probe.
// `commands` is every script it was handed, in order.
const fakeBox = ({ running = true, probe = null, throws = false } = {}) => {
  const commands = []
  return {
    commands,
    run: (script) => {
      commands.push(script)
      if (!running) throw new Error('No such object')
    },
    capture: (script) => {
      commands.push(script)
      if (throws) throw new Error('bun: command not found')
      return probe === null ? '' : `noise before\n${JSON.stringify(probe)}\n`
    },
  }
}

const probeOf = (main, audit = auditJournal) => ({ multi: true, journals: { main, audit } })
const check = (box, extra = {}) =>
  checkJournal({ machine: box, container: 'app_api', migrationsRoot: DIR, ...extra })

describe('journalDisagreements', () => {
  test('a journal the files agree with answers nothing, pending files included', () => {
    expect(journalDisagreements(journalOf({ '20260801000000_initial_schema.sql': INITIAL }), join(DIR, 'main'))).toEqual([])
    expect(journalDisagreements(journalOf(FILES), join(DIR, 'main'))).toEqual([])
  })

  test('an applied file edited since names the file and both checksums', () => {
    writeFileSync(join(DIR, 'main/20260801000000_initial_schema.sql'), INITIAL + '-- reformatted\n')
    const [d, ...rest] = journalDisagreements(journalOf(FILES), join(DIR, 'main'))
    expect(rest).toEqual([])
    expect(d).toEqual({
      file:    '20260801000000_initial_schema.sql',
      applied: checksum(INITIAL),
      local:   checksum(INITIAL + '-- reformatted\n'),
    })
  })

  test('an applied row with no file is reported with no local checksum', () => {
    rmSync(join(DIR, 'main/20260802000000_evolve.sql'))
    expect(journalDisagreements(journalOf(FILES), join(DIR, 'main')))
      .toEqual([{ file: '20260802000000_evolve.sql', applied: checksum(EVOLVE), local: null }])
  })

  // The box ran a later-stamped file first, so only its journal shows that the
  // pending rebuild would delete what that file added (FJS-4951).
  test('a pending rebuild planned before what the box has run is refused by name', () => {
    const dir   = join(TMP, 'db/merged')
    const model = (body) => parse(`model Lead {\n  id Int @id\n${body}\n}`)
    create(null, model('  name String?'), 'init', dir)
    const base = readdirSync(dir)
    create(null, model('  name String'), 'required', dir)
    const rebuild = readdirSync(dir).find(f => !base.includes(f))
    const add = '29990101000000_note.sql'
    writeFileSync(join(dir, add), 'ALTER TABLE "lead" ADD COLUMN "note" TEXT;\n')

    const ran = (...files) => files.map(name => ({ name, checksum: checksum(readFileSync(join(dir, name), 'utf8')) }))
    expect(journalDisagreements(ran(...base), dir)).toEqual([])
    const bad = journalDisagreements(ran(...base, add), dir)
    expect(bad.map(d => d.file)).toEqual([rebuild])
    expect(bad[0].stale).toContain('note')
    expect(journalRefusal({ main: bad })).toContain('Create each named migration again')
  })
})

describe('journalRefusal', () => {
  test('names each file with both checksums and says what to do', () => {
    const text = journalRefusal({
      main:  [{ file: 'a.sql', applied: 'aaaa', local: 'bbbb' }],
      audit: [{ file: 'b.sql', applied: 'cccc', local: null }],
    })
    expect(text).toContain('main/a.sql -- edited after it was applied (box aaaa, release bbbb)')
    expect(text).toContain('audit/b.sql -- applied on the box (checksum cccc), but this release has no such file')
    expect(text).toContain('Restore the applied text')
    expect(text).toContain('new migration')
    expect(text).toContain('reinstall')
  })
})

describe('parseProbe', () => {
  test('reads the last JSON line and answers null for anything else', () => {
    expect(parseProbe('warn\n{"multi":true,"journals":{}}\n')).toEqual({ multi: true, journals: {} })
    expect(parseProbe('')).toBeNull()
    expect(parseProbe('{not json')).toBeNull()
    expect(parseProbe('{"x":1}')).toBeNull()
  })
})

describe('checkJournal', () => {
  test('a matching journal passes', () => {
    expect(check(fakeBox({ probe: probeOf(journalOf(FILES)) }))).toEqual({ ok: true })
  })

  test('an edited file refuses, naming it and both checksums', () => {
    writeFileSync(join(DIR, 'main/20260801000000_initial_schema.sql'), INITIAL.replace('lead', 'prospect'))
    const v = check(fakeBox({ probe: probeOf(journalOf(FILES)) }))
    expect(v.ok).toBe(false)
    expect(v.message).toContain('main/20260801000000_initial_schema.sql')
    expect(v.message).toContain(checksum(INITIAL))
    expect(v.message).toContain(checksum(INITIAL.replace('lead', 'prospect')))
  })

  test('the second database is read against its own directory', () => {
    writeFileSync(join(DIR, 'audit/20260801000000_audit_trail.sql'), 'CREATE TABLE "other" (id INTEGER);\n')
    const v = check(fakeBox({ probe: probeOf(journalOf(FILES)) }))
    expect(v.ok).toBe(false)
    expect(v.message).toContain('audit/20260801000000_audit_trail.sql')
    expect(v.message).not.toContain('main/')
  })

  test('an applied row with no file refuses', () => {
    rmSync(join(DIR, 'main/20260802000000_evolve.sql'))
    const v = check(fakeBox({ probe: probeOf(journalOf(FILES)) }))
    expect(v.ok).toBe(false)
    expect(v.message).toContain('main/20260802000000_evolve.sql')
    expect(v.message).toContain('no such file')
  })

  test('a flat migrations directory is read as one database', () => {
    for (const [f, sql] of Object.entries(FILES)) writeFileSync(join(DIR, f), sql)
    writeFileSync(join(DIR, '20260801000000_initial_schema.sql'), INITIAL + '--edit\n')
    const v = check(fakeBox({ probe: { multi: false, journals: { main: journalOf(FILES) } } }))
    expect(v.ok).toBe(false)
    expect(v.message).toContain('main/20260801000000_initial_schema.sql')
  })

  test('no journal table (null) or an empty one passes', () => {
    writeFileSync(join(DIR, 'main/20260801000000_initial_schema.sql'), 'edited\n')
    expect(check(fakeBox({ probe: probeOf(null, []) }))).toEqual({ ok: true })
  })

  test('no container passes, and asks nothing of it', () => {
    const box = fakeBox({ running: false, probe: probeOf(journalOf(FILES)) })
    expect(check(box)).toEqual({ ok: true })
    expect(box.commands.some(c => c.includes('bun -e'))).toBe(false)
  })

  test('a probe that fails or prints nothing passes', () => {
    expect(check(fakeBox({ throws: true }))).toEqual({ ok: true })
    expect(check(fakeBox({ probe: null }))).toEqual({ ok: true })
  })

  test('both reads ask the box under --dry, so a dry run is refused on a mismatch', () => {
    writeFileSync(join(DIR, 'main/20260801000000_initial_schema.sql'), 'edited\n')
    const opts = []
    const box = fakeBox({ probe: probeOf(journalOf(FILES)) })
    const seen = { run: box.run, capture: box.capture }
    box.run = (script, o) => { opts.push(o); return seen.run(script) }
    box.capture = (script, o) => { opts.push(o); return seen.capture(script) }
    expect(check(box).ok).toBe(false)
    expect(opts).toEqual([{ dry: false }, { dry: false }])
  })

  test('the probe goes to the named container, read-only', () => {
    const script = journalProbeScript('app_api')
    expect(script).toStartWith('docker exec app_api sh -c ')
    expect(script).toContain('readonly: true')
  })
})

// FJS-4562: basecamp:deploy printed 0 errors for a release whose initial
// migration had been edited since the volume applied it; the container then
// refused to boot. Its preflight asks each placed machine's container now.
describe('journalFindings: the Basecamp door', () => {
  const find = (boxes) => journalFindings({
    destinations:   boxes.map((machine, i) => ({ name: `box${i}`, machine })),
    slugs:          { appId: 'abcd1234ffff', project: 'acme', environment: 'prod', appSlug: 'api' },
    migrationsRoot: DIR,
  })

  test('the probe goes to the container Outpost runs the App as', () => {
    const box = fakeBox({ probe: probeOf(journalOf(FILES)) })
    find([box])
    expect(box.commands.at(-1)).toStartWith('docker exec fjs--acme-prod-api-abcd1234 ')
  })

  test('an edited applied file is an error naming the machine and the file', () => {
    writeFileSync(join(DIR, 'main/20260801000000_initial_schema.sql'), 'edited\n')
    const found = find([fakeBox({ probe: probeOf(journalOf(FILES)) })])
    expect(found).toHaveLength(1)
    expect(found[0].level).toBe('error')
    expect(found[0].title).toContain('box0')
    expect(found[0].detail).toContain('main/20260801000000_initial_schema.sql')
    expect(found[0].hint).toContain('migrate create')
  })

  test('agreeing journals and a first release find nothing', () => {
    expect(find([fakeBox({ probe: probeOf(journalOf(FILES)) }), fakeBox({ running: false })])).toEqual([])
  })

  test('the command asks it before it builds', () => {
    const cmd = readFileSync(new URL('../commands/basecamp/deploy.md', import.meta.url), 'utf8')
    const call = cmd.indexOf('await journalOnMachines(')
    expect(cmd).toContain('journalFindings(')
    expect(call).toBeGreaterThan(-1)
    expect(call).toBeLessThan(cmd.indexOf('| docker build'))
    expect(call).toBeLessThan(cmd.indexOf('await preflight('))
  })
})
