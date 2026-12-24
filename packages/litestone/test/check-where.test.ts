// A field `@check` whose predicate reads this row's own columns crosses as an
// AST, so a client can say *only when* as it already says *needed when*
// (`FJS-D1046`).
//
// The CHECK stays the rule. Two readings of one expression are held together
// below by asking both the same rows: SQLite by inserting, the AST by the
// toolbelt's evaluator.

import { describe, test, expect } from 'bun:test'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { createClient, parse, generateTypeScript } from '../src/index.js'
import { generateJsonSchema } from '../src/jsonschema.js'
import { evaluate, truth, onlyWhen } from '@frontierjs/toolbelt/predicate'

const BLOCK = `
enum BlockType { paragraph quote heading todo }
model Block {
  id      Int       @id
  type    BlockType @default(paragraph)
  text    String?   @required(where: type == 'paragraph' || type == 'quote')
                    @check("type IN ('paragraph', 'quote') OR text IS NULL", "This kind of block has no text")
  size    Int?      @required(where: type == 'heading')
                    @check("type = 'heading' OR size IS NULL", "Only a heading has a size")
  checked Boolean?  @required(where: type == 'todo')
                    @check("type = 'todo' OR checked IS NULL", "Only a to-do is checked")
  note    String?
}`

const props = (src: string, model: string, opts: any = {}) =>
  (generateJsonSchema(parse(src).schema, { audience: 'client', ...opts }) as any).$defs[model].properties
const KEY = 'x-litestone-check-where'

/** The predicate one field carries, beside sibling columns of each kind. */
const where = (check: string, decl = 'v Int?') => props(`
enum K { a b }
model M {
  id    Int      @id
  kind  K
  n     Int?
  s     String?
  s2    String?
  flag  Boolean?
  doc   Json?
  big   Int?     @big
  hush  String?  @guarded
  ci    String?  @collate(nocase)
  mine  String?  @allow(read, auth().isAdmin)
  twice Int?     @generated("n * 2")
  ${decl} @check("${check}")
}`, 'M')[decl.split(' ')[0]][KEY]

describe('the predicate crosses', () => {
  test('as an AST, and onlyWhen reads the condition off it', () => {
    const node = props(BLOCK, 'Block').checked[KEY]
    expect(onlyWhen(node, 'checked')).toEqual({
      type: 'compare', op: '==',
      left: { type: 'field', name: 'type' }, right: { type: 'literal', value: 'todo' },
    })
    expect(props(BLOCK, 'Block').note[KEY]).toBeUndefined()
  })

  test('in every write mode, and to the client audience only', () => {
    for (const mode of ['create', 'update'])
      expect(props(BLOCK, 'Block', { mode }).size[KEY]).toBeDefined()
    expect(props(BLOCK, 'Block', { audience: 'system' }).size[KEY]).toBeUndefined()
  })

  test.each([
    ["kind = 'a' OR v IS NULL"], ["kind <> 'a'"], ['n + 1 > 2 * v'], ['v IN (1, -2)'],
    ['NOT (v = 3)'], ['flag = TRUE OR v IS NULL'], ['doc IS NOT NULL OR v IS NULL'],
  ])('carried: %s', (check) => { expect(where(check)).toBeDefined() })

  // Each would be answered differently here than by SQLite, or cannot be
  // answered here at all. The CHECK still holds; the client is not told.
  test.each([
    ['a function',                       'abs(v) > 1'],
    ['a clock',                          's < CURRENT_TIMESTAMP'],
    ['division, which truncates in SQL', 'v / 2 = 1'],
    ['= NULL, never true in SQL',        'v = NULL'],
    ['a column that is not one',         'nope = 1'],
    ['a column this caller is not sent', "hush = 'x' OR v IS NULL"],
    ['one a read policy may strip',      'mine IS NOT NULL OR v IS NULL'],
    ['a text literal over a number',     "n = '1' OR v IS NULL"],
    ['a number over text',               's = 1 OR v IS NULL'],
    ['a collated column',                "ci = 'x' OR v IS NULL"],
    ['a @big, read back as digits',      'big = 1 OR v IS NULL'],
    ['a document compared',              "doc = '{}' OR v IS NULL"],
    ['a @generated, stale in a draft',   'twice = 2 OR v IS NULL'],
  ])('left to the server: %s', (_why, check) => { expect(where(check)).toBeUndefined() })
})

test('the AST and the CHECK answer one row alike', async () => {
  const cases = [
    "kind = 'a' OR v IS NULL", "kind NOT IN ('a') OR v IS NULL", 'v > 1 AND n IS NOT NULL',
    'flag OR v IS NULL', 'NOT flag', 'n = v', 'v - n < 1', 'v IN (1, 2)', "s >= 'b' OR n <> 2",
  ]
  const rows: any[] = []
  for (const kind of ['a', 'b']) for (const v of [null, 1, 2]) for (const n of [null, 2])
    for (const flag of [null, true, false]) for (const s of [null, 'a', 'b']) rows.push({ kind, v, n, flag, s })

  for (const check of cases) {
    const src = `
enum K { a b }
model M { id Int @id
  kind K
  n Int?
  s String?
  flag Boolean?
  v Int? @check("${check}") }`
    const ast = props(src, 'M').v[KEY]
    expect(ast).toBeDefined()
    const db: any = await createClient({ schema: src, db: ':memory:' })
    for (const row of rows) {
      const stored = await db.asSystem().m.create({ data: row }).then(() => true, () => false)
      // A CHECK refuses on FALSE alone; UNKNOWN passes.
      expect([check, row, truth(evaluate(ast, { record: row })) !== false]).toEqual([check, row, stored])
    }
    db.$close?.()
  }
})

describe('litestone types', () => {
  const types = (src: string) => generateTypeScript(parse(src).schema, { audience: 'client' })

  test('narrowing on the type column narrows the columns it owns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'litestone-check-where-'))
    try {
      writeFileSync(join(dir, 'db.d.ts'), generateTypeScript(parse(BLOCK).schema, { audience: 'client' }))
      writeFileSync(join(dir, 'use.ts'), `
        import type { Block, BlockOrderBy, LitestoneClient } from './db'
        export function read(b: Block) {
          const flat: string | null | undefined = b.text
          if (b.type === 'todo') {
            const c: boolean = b.checked
            const t: null | undefined = b.text
            // @ts-expect-error -- a to-do has no size
            const s: number = b.size
            return [c, t, s]
          }
          if (b.type === 'paragraph' || b.type === 'quote') { const t: string = b.text; return [t] }
          // @ts-expect-error -- before the type is known, checked may be absent
          const c: boolean = b.checked
          return [flat, c]
        }
        export const order: BlockOrderBy = { size: 'asc', note: 'desc' }
        export async function find(db: LitestoneClient) {
          const row = await db.block.findFirst({ where: { type: 'heading' } })
          if (row?.type === 'heading') { const n: number = row.size; return n }
          return null
        }
      `)
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          strict: true, target: 'ESNext', module: 'Preserve', moduleResolution: 'bundler',
          lib: ['ESNext', 'DOM'], types: [], skipLibCheck: false, noEmit: true,
        },
        files: ['db.d.ts', 'use.ts'],
      }))
      const proc = Bun.spawnSync([resolve(import.meta.dir, '../../../node_modules/.bin/tsc'), '-p', dir], { cwd: dir })
      expect(new TextDecoder().decode(proc.stdout)).toBe('')
      expect(proc.exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60_000)

  test('two types owning the same columns share an arm', () => {
    expect(types(BLOCK)).toContain("| { type: 'paragraph' | 'quote'; text: string; size?: null; checked?: null }")
  })

  // The two halves name different types, so no arm could be right about both.
  test('a pair that disagrees, or half a pair, stays flat', () => {
    const off = `
enum K { a b }
model M { id Int @id
  kind K
  v Int? @required(where: kind == 'a') @check("kind = 'b' OR v IS NULL") }`
    expect(types(off)).toContain('export interface M {')
    expect(types(off.replace("@required(where: kind == 'a')", ''))).toContain('export interface M {')
    expect(types(off.replace("kind = 'b'", "kind = 'a'"))).toContain('export type M = {')
  })
})
