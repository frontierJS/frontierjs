import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'bun:test'

import { membersTouched, parseShard, shardOf } from '../core/ci-plan.js'
import { workspaceMembers } from '../core/workspace-members.js'

const ROOT = join(import.meta.dir, '../../..')
const DIRS = workspaceMembers(ROOT).map(m => m.path)

describe('the suites a change takes', () => {
  const members = ['example', 'packages/cli', 'packages/conduits/conduit-oidc', 'packages/ui']

  test('are those of the packages it touched, and what no package holds is named', () => {
    expect(membersTouched(['packages/ui/src/a.js', 'packages/conduits/conduit-oidc/x.ts', 'bun.lock', 'packages/ui-old/a.js'], members))
      .toEqual({ dirs: ['packages/conduits/conduit-oidc', 'packages/ui'], outside: ['bun.lock', 'packages/ui-old/a.js'] })
  })

  test('are the inner package\'s where one sits below another', () => {
    expect(membersTouched(['a/b/x.js'], ['a', 'a/b']).dirs).toEqual(['a/b'])
  })
})

describe('the shares of a full run', () => {
  test('add up to every suite, each in one share', () => {
    for (const count of [1, 3, 4, 7]) {
      const shares = Array.from({ length: count }, (_, i) => shardOf(DIRS, { index: i + 1, count }))
      expect(shares.flat().sort()).toEqual([...DIRS].sort())
    }
  })

  test('are all asked for by the workflow, on both buns', () => {
    const full = JSON.parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8').match(/FULL: >-\n([\s\S]*?\}\])/)[1])
    for (const bun of [undefined, 'latest']) {
      const shards = full.filter(j => j.bun === bun && j.args.startsWith('--phase tests')).map(j => parseShard(j.args.split('--shard ')[1]))
      expect(shards.map(s => s.index)).toEqual(Array.from({ length: shards[0].count }, (_, i) => i + 1))
    }
    expect(full[0].args).toBe('--skip tests')
  })

  test('are refused when they are none', () => {
    for (const text of ['0/4', '5/4', '2', 'a/b', undefined]) expect(parseShard(text)).toBeNull()
  })
})
