// file-ref-shape.test.ts — a stored File reference is the parsed ref on every
// path that does not resolve it (FJS-2422).
//
// A File[] column is JSON-parsed with the other array columns, while a single
// File was stored as JSON text and handed back as that text by create, update
// and `select: { f: { resolve: false } }`, so `.type` on it was undefined.

import { describe, test, expect } from 'bun:test'
import { createHash } from 'crypto'
import { writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { createClient, autoMigrate } from '../src/index.js'
import { FileStorage, fromPath, fromStream } from '../src/storage/file-storage.js'
import { tempDir } from '../src/tmp-dirs.js'

async function client() {
  const files = FileStorage({ provider: 'local', bucket: 'test', publicBase: 'https://cdn.test' }) as any
  const db: any = await createClient({
    schema: `
      model P {
        id     Int    @id
        avatar File?
        docs   File[]
        @@allow(all, true)
      }
    `,
    db: ':memory:', plugins: [files],
  })
  await autoMigrate(db)
  files._provider = { async put(_key: string, body: any) { await new Response(body).arrayBuffer() }, async get() { return null }, async delete() {} }
  return db
}

const png = () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

describe('a File reference is an object wherever it is not resolved (FJS-2422)', () => {

  test('create and update answer the parsed ref on resolve: false, as a File[] item does', async () => {
    const db = await client()
    const select = { avatar: { resolve: false }, docs: { resolve: false } }
    const made = await db.p.create({ data: { id: 1, avatar: png(), docs: [png()] }, select, system: ['id'] })
    expect(made.avatar.type).toBe('image/png')
    expect(typeof made.avatar.key).toBe('string')
    expect(made.docs[0].type).toBe('image/png')

    const changed = await db.p.update({ where: { id: 1 }, data: { avatar: png() }, select })
    expect(changed.avatar.type).toBe('image/png')
    expect(changed.avatar.key).not.toBe(made.avatar.key)
    db.$close()
  })

  test('resolve: false answers the parsed ref on every read verb', async () => {
    const db = await client()
    await db.p.create({ data: { id: 1, avatar: png() }, system: ['id'] })
    const select = { avatar: { resolve: false } }
    expect((await db.p.findUnique({ where: { id: 1 }, select })).avatar.type).toBe('image/png')
    expect((await db.p.findFirst({ select })).avatar.type).toBe('image/png')
    expect((await db.p.findMany({ select }))[0].avatar.type).toBe('image/png')
    db.$close()
  })

  test('a resolving read still answers the URL, and a null column stays null', async () => {
    const db = await client()
    const made = await db.p.create({ data: { id: 1, avatar: png() }, select: { avatar: { resolve: false } }, system: ['id'] })
    await db.p.create({ data: { id: 2 }, system: ['id'] })
    expect((await db.p.findUnique({ where: { id: 1 } })).avatar).toBe(`https://cdn.test/${made.avatar.key}`)
    expect((await db.p.findUnique({ where: { id: 2 } })).avatar).toBeNull()
    db.$close()
  })

  test('replacing the file deletes the old object', async () => {
    const files = FileStorage({ provider: 'local', bucket: 'test', publicBase: 'https://cdn.test' }) as any
    const db: any = await createClient({ schema: `model P { id Int @id\n avatar File?\n @@allow(all, true) }`, db: ':memory:', plugins: [files] })
    await autoMigrate(db)
    const deletes: string[] = []
    files._provider = { async put() {}, async get() { return null }, async delete(k: string) { deletes.push(k) } }
    const first = await db.p.create({ data: { id: 1, avatar: png() }, select: { avatar: { resolve: false } }, system: ['id'] })
    await db.p.update({ where: { id: 1 }, data: { avatar: png() } })
    expect(deletes).toEqual([first.avatar.key])
    await db.p.delete({ where: { id: 1 } })
    expect(deletes.length).toBe(2)
    db.$close()
  })
})

describe('every stored ref records the SHA-256 of its bytes, whichever way they arrived (FJS-D1292)', () => {
  const bytes  = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(9000).fill(3)])
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const dir    = tempDir('file-ref-sha256')
  const path   = join(dir, 'p.png')
  writeFileSync(path, bytes)

  test('bytes, a Blob, a File, inline base64, a data URL, fromPath and fromStream agree', async () => {
    const db = await client()
    const b64 = Buffer.from(bytes).toString('base64')
    const values: Record<string, unknown> = {
      buffer: Buffer.from(bytes),
      uint8:  bytes,
      blob:   new Blob([bytes], { type: 'image/png' }),
      file:   new File([bytes], 'p.png', { type: 'image/png' }),
      inline: { name: 'p.png', type: 'image/png', data: b64 },
      url:    `data:image/png;base64,${b64}`,
      path:   fromPath(path),
      stream: fromStream(new Blob([bytes]).stream(), { size: bytes.length }),
    }
    let id = 0
    for (const [how, value] of Object.entries(values)) {
      const made = await db.asSystem().p.create({ data: { id: ++id, avatar: value }, select: { avatar: { resolve: false } } })
      expect([how, made.avatar.sha256]).toEqual([how, sha256])
      expect(made.avatar.size).toBe(bytes.length)
    }
    const listed = await db.asSystem().p.create({ data: { id: 99, docs: [bytes, new Blob([bytes])] }, select: { docs: { resolve: false } } })
    expect(listed.docs.map((d: any) => d.sha256)).toEqual([sha256, sha256])
    db.$close()
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('a stored ref names its content type as its input does (FJS-4409)', () => {
  test('ref.type is the File type, and the ref carries no second name for it', async () => {
    const db = await client()
    const file = new File([png()], 'p.png', { type: 'image/png' })
    const made = await db.p.create({ data: { id: 1, avatar: file }, select: { avatar: { resolve: false } }, system: ['id'] })
    expect(made.avatar.type).toBe(file.type)
    expect(Object.keys(made.avatar).sort()).toEqual(['bucket', 'endpoint', 'key', 'name', 'provider', 'sha256', 'size', 'type', 'uploadedAt'])
    db.$close()
  })
})
