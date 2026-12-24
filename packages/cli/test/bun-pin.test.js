import { test, expect, describe } from 'bun:test'
import { copiesIn, digestTags, writeCopies, isExact } from '../core/bun-pin.js'

// Spelled through a variable: a literal here would be a copy the scan finds.
const OLD = '1.0.1'
const NEW = '1.0.2'
const sha = c => `sha256:${c.repeat(64)}`

describe('the copies of the Bun version', () => {
  const text = [
    `FROM oven/bun:${OLD} AS build`,
    `FROM oven/bun:${OLD}-slim@${sha('a')}`,
    `          bun-version: ${OLD}`,
    `export const BUN_VERSION     = '${OLD}'`,
    `bash -s bun-v${OLD}`,
  ].join('\n')

  test('every spelling is found and moved', () => {
    expect(copiesIn(text)).toEqual([1, 2, 3, 4, 5].map(line => ({ line, version: OLD })))
    const moved = writeCopies(text, NEW, { [`${NEW}-slim`]: sha('b') })
    expect(moved).toBe(text.replaceAll(OLD, NEW).replace(sha('a'), sha('b')))
  })

  // Docker reads the digest and ignores the tag, so the old Bun would still build.
  test('a tag never moves under its old digest', () => {
    expect(digestTags(text, NEW)).toEqual([`${NEW}-slim`])
    expect(() => writeCopies(text, NEW)).toThrow(`no digest for oven/bun:${NEW}-slim`)
  })

  test('a moving tag, an interpolated one and the oldest-supported floor are not copies', () => {
    expect(copiesIn('FROM oven/bun:1-slim\nFROM oven/bun:${Bun.version}\nbun-version: latest\n"bun": ">=1.4.0"')).toEqual([])
    expect(['1.5', 'latest', '^1.5.0', '1.5.0'].map(isExact)).toEqual([false, false, false, true])
  })
})
