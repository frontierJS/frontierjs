// test/guarded-write.test.js — core/guarded-write.js
//
// Both directions are pinned, because each one fails silently: a read that
// fires teaches the reader to skip the hint, and a write that does not fire is
// the edit decision-rules exists to catch.

import { test, expect, describe, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { guardedWrite, realmWrite } from '../core/guarded-write.js'

const bash = command => guardedWrite({ tool_name: 'Bash', tool_input: { command } })
const REGISTER = /^Register write/
const LANGUAGE = /^Language surface/

describe('guardedWrite', () => {
  test('Write and Edit are graded by path', () => {
    expect(guardedWrite({ tool_name: 'Write', tool_input: { file_path: '/r/IDEAS/geo.md' } })).toMatch(REGISTER)
    expect(guardedWrite({ tool_name: 'Edit', tool_input: { file_path: '/r/DECISIONS.md' } })).toMatch(REGISTER)
    expect(guardedWrite({ tool_name: 'Edit', tool_input: { file_path: '/r/packages/litestone/src/core/parser.js' } })).toMatch(LANGUAGE)
    expect(guardedWrite({ tool_name: 'Edit', tool_input: { file_path: '/r/ISSUES.md' } })).toBeNull()
    expect(guardedWrite({ tool_name: 'Edit', tool_input: { file_path: '/r/NOT_DECISIONS.md.bak' } })).toBeNull()
  })

  test('a Bash command that only reads a guarded file is silent', () => {
    for (const command of [
      'rg -n "FJS-D4" DECISIONS.md',
      "sed -n '10,20p' IDEAS/geo.md | head",
      'cat DECISIONS.md DRIVES.md | wc -l',
      'rg -n status: IDEAS/ > /tmp/scratch/status.txt',
      'git diff DECISIONS.md 2>&1',
      'git log --oneline -- IDEAS/overview.md',
      'cp DECISIONS.md /tmp/scratch/d.md',
      'wc -l packages/litestone/src/core/parser.js',
      'awk \'/^## /\' IDEAS/overview.md',
      "python3 - <<'X'\nopen(p, 'w').write('see `DECISIONS.md` and IDEAS/geo.md for the ruling')\nX",
    ]) expect([command, bash(command)]).toEqual([command, null])
  })

  test('a Bash command that writes a guarded file fires', () => {
    for (const command of [
      "cat > IDEAS/new.md <<'EOF'\n---\nstatus: proposed\n---\nEOF",
      'echo row >> DECISIONS.md',
      'printf x | tee -a DECISIONS.md',
      "sed -i 's/partial/shipped/' IDEAS/geo.md",
      "perl -pi -e 's/a/b/' DECISIONS.md",
      'mv IDEAS/old.md IDEAS/archive/old.md',
      'rm IDEAS/withdrawn.md',
      'cp /tmp/scratch/d.md DECISIONS.md',
      'git checkout -- DECISIONS.md',
      "node -e \"require('fs').writeFileSync('IDEAS/x.md', s)\"",
    ]) expect([command, bash(command)]).toEqual([command, expect.stringMatching(REGISTER)])
    expect(bash("sed -i 's/@x/@y/' packages/litestone/src/core/catalog.js")).toMatch(LANGUAGE)
  })

  test('one write to both kinds names both', () => {
    const context = bash('touch DECISIONS.md packages/litestone/src/core/parser.js')
    expect(context).toMatch(REGISTER)
    expect(context).toMatch(/Language surface/)
  })

  test('another tool is silent', () => {
    expect(guardedWrite({ tool_name: 'Read', tool_input: { file_path: 'DECISIONS.md' } })).toBeNull()
    expect(guardedWrite()).toBeNull()
  })
})

// The rule files in .claude/rules/ are read as they stand, so a glob that stops
// parsing turns this red rather than turning the hint off.
describe('realmWrite', () => {
  const rulesDir = join(import.meta.dir, '../../../.claude/rules')
  const stateDir = mkdtempSync(join(tmpdir(), 'fjs-realm-'))
  afterAll(() => rmSync(stateDir, { recursive: true, force: true }))
  let n = 0
  const session = () => `s${++n}`
  const call = (session_id, tool_name, tool_input, more = {}) =>
    realmWrite({ session_id, tool_name, tool_input, cwd: '/r', ...more }, { rulesDir, stateDir })

  test('a write names its realm, through a tool or through Bash', () => {
    for (const [tool, input, skill] of [
      ['Edit',  { file_path: '/r/packages/basecamp/web/src/components/A.mesa' }, 'ui-hazards'],
      ['Write', { file_path: '/r/db/schema.lite' }, 'data-hazards'],
      ['Edit',  { file_path: '/r/example/api/src/services/a.service.ts' }, 'api-hazards'],
      ['Bash',  { command: "sed -i 's/a/b/' packages/junction/src/core/app.ts" }, 'api-hazards'],
      ['Bash',  { command: "cd packages/litestone && sed -i 's/a/b/' src/core/client.js" }, 'data-hazards'],
      ['Bash',  { command: "python3 - <<'E'\np='web/src/A.mesa'\nopen(p,'w').write(s)\nE" }, 'ui-hazards'],
    ]) expect([input, call(session(), tool, input)]).toEqual([input, expect.stringContaining(skill)])
  })

  test('a read, and a write outside every realm, are silent', () => {
    expect(call(session(), 'Bash', { command: 'cat db/schema.lite' })).toBeNull()
    expect(call(session(), 'Bash', { command: 'cp web/src/A.mesa /tmp/a' })).toBeNull()
    expect(call(session(), 'Edit', { file_path: '/r/README.md' })).toBeNull()
  })

  test('it speaks once per agent and realm, and never after the skill is loaded', () => {
    const s = session()
    const edit = { file_path: '/r/web/src/A.mesa' }
    expect(call(s, 'Edit', edit)).toContain('ui-hazards')
    expect(call(s, 'Edit', edit)).toBeNull()
    expect(call(s, 'Edit', edit, { agent_id: 'a1' })).toContain('ui-hazards')
    expect(call(s, 'Edit', { file_path: '/r/db/schema.lite' })).toContain('data-hazards')
    const loaded = session()
    expect(call(loaded, 'Skill', { skill: 'ui-hazards' })).toBeNull()
    expect(call(loaded, 'Edit', edit)).toBeNull()
  })
})
