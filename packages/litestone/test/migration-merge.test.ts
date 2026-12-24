// Two branches, each holding a migration over one table, merged (FJS-4951). The
// rebuild copies the columns its own branch knew, so run after the other it would
// delete that branch's column. Every case merges real files from `create()`.
import { describe, it, expect } from 'bun:test'
import { Database } from 'bun:sqlite'
import { copyFileSync, cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tempDir } from '../src/tmp-dirs.js'
import { parse } from '../src/core/parser.js'
import { create, apply, accept, historyGap, listMigrationFiles, verify } from '../src/core/migrations.js'

const post = (lines: string, rest = '') => {
  const r = parse(`model Post {\n  id Int @id\n  title String\n${lines}\n}\n${rest}`)
  expect(r.errors).toEqual([])
  return r
}
const BASE   = post('  body String?')
const NOTE   = post('  body String?\n  note String?')
const BODY   = post('  body String')
const MERGED = post('  body String\n  note String?')

// `first` and `second` are planned from the same base and merged in that stamp order.
function merge(first: any, second: any, base: any = BASE) {
  const root = tempDir('litestone-merge-')
  const dir  = join(root, 'migrations')
  create(null, base, 'init', dir)
  const init = listMigrationFiles(dir)[0]
  const branch = (schema: any, stamp: string, label: string) => {
    const other = join(root, label)
    create(null, base, 'init', other)
    copyFileSync(join(dir, init), join(other, listMigrationFiles(other)[0]))
    const made = create(null, schema, label, other)
    expect(made.created).toBe(true)
    return { from: made.filePath, name: `${stamp}_${label}.sql` }
  }
  const files = [branch(first, '29990101000000', 'first'), branch(second, '29990102000000', 'second')]
  for (const f of files) copyFileSync(f.from, join(dir, f.name))
  return { root, dir, init, first: files[0].name, second: files[1].name, db: new Database(join(root, 'live.db')) }
}

// A database that ran only `files`, as the one a branch deployed to did.
async function deployed(lab: any, files: string[]) {
  const only = join(lab.root, 'deployed')
  cpSync(lab.dir, only, { recursive: true })
  for (const f of readdirSync(only)) if (!files.includes(f)) rmSync(join(only, f))
  expect((await apply(lab.db, only)).failed).toBeUndefined()
}

const NOTED = `INSERT INTO post (id, title, body, note) VALUES (1, 'a', 'b', 'kept')`
const noteOf = (db: any) => db.query('SELECT note FROM post').get()?.note

describe('a rebuild merged beside a branch that added a column', () => {
  it('is refused by check, create and apply when it is stamped second, and keeps the values', async () => {
    const lab = merge(NOTE, BODY)
    await deployed(lab, [lab.init, lab.first])
    lab.db.run(NOTED)

    const gap = historyGap(MERGED, lab.dir)
    expect(gap.unknown).toBe(true)
    expect(gap.message).toContain(lab.second)
    expect(gap.message).toContain('added note')

    const made = create(null, MERGED, 'more', lab.dir)
    expect(made).toMatchObject({ created: false, blocked: true })

    const ran = await apply(lab.db, lab.dir)
    expect(ran).toMatchObject({ refused: true, failed: lab.second, applied: [] })
    expect(noteOf(lab.db)).toBe('kept')
  })

  it('is refused by apply when it is stamped first and the database ran the other already', async () => {
    const lab = merge(BODY, NOTE)
    await deployed(lab, [lab.init, lab.second])
    lab.db.run(NOTED)

    // In name order the files do build the schema, which is all the repo can say.
    expect(historyGap(MERGED, lab.dir).ok).toBe(true)
    expect(await apply(lab.db, lab.dir)).toMatchObject({ refused: true, failed: lab.first, applied: [] })
    expect(noteOf(lab.db)).toBe('kept')

    const fresh = new Database(':memory:')
    expect((await apply(fresh, lab.dir)).applied).toHaveLength(3)
    expect(verify(fresh, MERGED, lab.dir).state).toBe('in-sync')
  })

  it('applies once created again over the merged history, as the refusal says', async () => {
    const lab = merge(NOTE, BODY)
    await deployed(lab, [lab.init, lab.first])
    lab.db.run(NOTED)
    rmSync(join(lab.dir, lab.second))
    expect(create(null, MERGED, 'again', lab.dir).created).toBe(true)

    expect((await apply(lab.db, lab.dir)).applied).toHaveLength(1)
    expect(noteOf(lab.db)).toBe('kept')
    expect(verify(lab.db, MERGED, lab.dir).state).toBe('in-sync')
  })

  it('leaves a database that already ran the rebuild a way forward', async () => {
    const lab = merge(NOTE, BODY)
    await deployed(lab, [lab.init, lab.second])
    rmSync(join(lab.dir, lab.second))
    create(null, MERGED, 'again', lab.dir)
    accept(lab.db, lab.second, lab.dir)
    expect((await apply(lab.db, lab.dir)).applied).toHaveLength(2)
    expect(verify(lab.db, MERGED, lab.dir).state).toBe('in-sync')
  })

  it('takes the corrected header line the refusal prints', async () => {
    const lab  = merge(NOTE, BODY)
    const line = /header line becomes: (.*)$/.exec(historyGap(MERGED, lab.dir).message)![1]
    const path = join(lab.dir, lab.second)
    writeFileSync(path, readFileSync(path, 'utf8')
      .replace(/^--   "post" .*$/m, line)
      .replace('"body" TEXT NOT NULL', '"body" TEXT NOT NULL,\n  "note" TEXT')
      .replaceAll('"title", "body"', '"title", "body", "note"'))
    expect(historyGap(MERGED, lab.dir).ok).toBe(true)
  })
})

describe('what else a stale rebuild would undo, and what it leaves alone', () => {
  it('refuses over a changed constraint, with no column at stake', () => {
    const lab = merge(post('  body String?\n  @@index([title])'), BODY)
    expect(historyGap(MERGED, lab.dir).message).toContain('since changed that table')
  })

  it('refuses a dropped table the other branch added a column to', () => {
    const tag  = (more = '') => `model Tag {\n  id Int @id\n  name String\n${more}}`
    const lab  = merge(post('  body String?', tag('  hue String?\n')), BASE, post('  body String?', tag()))
    expect(historyGap(BASE, lab.dir).message).toContain('added hue')
  })

  it('passes a rebuild beside a change to another table', async () => {
    const TAG = `model Tag {\n  id Int @id\n}`
    const lab = merge(post('  body String?', TAG), BODY)
    expect(historyGap(post('  body String', TAG), lab.dir).ok).toBe(true)
    expect((await apply(lab.db, lab.dir)).applied).toHaveLength(3)
  })

  // The columns land in either order, and a later rebuild is planned from one.
  it('passes a rebuild over two adds the database ran in the other order', async () => {
    const lab = merge(NOTE, post('  body String?\n  hue String?'))
    await deployed(lab, [lab.init, lab.second])
    const both = post('  body String\n  note String?\n  hue String?')
    expect(create(null, both, 'required', lab.dir).created).toBe(true)
    expect((await apply(lab.db, lab.dir)).applied).toHaveLength(2)
    expect(verify(lab.db, both, lab.dir).state).toBe('in-sync')
  })

  it('refuses over a column the database holds and no migration added', async () => {
    const lab = merge(BODY, NOTE)
    rmSync(join(lab.dir, lab.second))
    await deployed(lab, [lab.init])
    lab.db.run('ALTER TABLE post ADD COLUMN note TEXT')
    lab.db.run(NOTED)
    const ran = await apply(lab.db, lab.dir)
    expect(ran).toMatchObject({ refused: true, failed: lab.first })
    expect(ran.error).toContain('post.note')
    expect(noteOf(lab.db)).toBe('kept')
  })

  it('plans from the table as it was before a rename in the same file', async () => {
    const lab = merge(BODY, NOTE)
    rmSync(join(lab.dir, lab.first)); rmSync(join(lab.dir, lab.second))
    const renamed = parse('model Post {\n  id Int @id\n  heading String\n  body String\n}')
    const made = create(null, renamed, 'rename', lab.dir, { operations: [{ op: 'rename', model: 'Post', from: 'title', to: 'heading' }] })
    expect(readFileSync(made.filePath, 'utf8')).toContain('(id, title, body)')
    expect((await apply(lab.db, lab.dir)).applied).toHaveLength(2)
  })

  it('does not check a file carrying no stamp', async () => {
    const lab  = merge(NOTE, BODY)
    const path = join(lab.dir, lab.second)
    writeFileSync(path, readFileSync(path, 'utf8').replace(/^--   "post" .*\n/m, ''))
    expect(historyGap(MERGED, lab.dir).unknown).toBeUndefined()
  })
})
