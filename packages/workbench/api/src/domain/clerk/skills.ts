// api/src/domain/clerk/skills.ts
// The Claude Code skills on this machine and what the owner lets Clerk do with
// each (`FJS-D2652`). The list is read from the skills folder on every call, so
// a skill removed from disk is out of the next run and a new one starts off.
// The choice binds Clerk's chat only.

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir }                                                                                    from 'node:os'
import { dirname, join }                                                                              from 'node:path'
import { workbenchDir }                                                                               from '../../core/env.ts'
import type { Refused }                                                                               from './ingest.ts'
import { PROGRAMS, type Mode }                                                                        from './verdict.ts'

export type Skill = { name: string, description: string, mode: Mode, program: boolean, modes: Mode[] }
/** A skill a run is given: where its files really are, and the one that says how to use it. */
export type Given = { name: string, description: string, mode: Mode, dir: string, file: string }

export type Options = {
  /** Where the choice is kept; Workbench's `clerk-skills.json` unless a test says. */
  file?: () => string
  home?: () => string
}

const hasProgram = (name: string) => (PROGRAMS as readonly string[]).includes(name)
const modesOf = (name: string): Mode[] => hasProgram(name) ? ['off', 'read', 'ask', 'free'] : ['off', 'ask']

/** `description:` from a SKILL.md's frontmatter, a folded block joined to one line. */
export function descriptionOf (text: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? ''
  const lines = front.split(/\r?\n/)
  const at = lines.findIndex(l => l.startsWith('description:'))
  if (at < 0) return ''
  const rest: string[] = []
  for (const l of lines.slice(at + 1)) {
    if (!/^\s/.test(l)) break
    rest.push(l.trim())
  }
  const first = lines[at].slice('description:'.length).trim()
  return [/^[>|][+-]?$/.test(first) ? '' : first, ...rest].filter(Boolean).join(' ').replace(/^(["'])(.*)\1$/, '$2')
}

export function createSkills (options: Options = {}) {
  const fileOf = options.file ?? (() => join(workbenchDir(), 'clerk-skills.json'))
  const rootOf = () => join((options.home ?? homedir)(), '.claude', 'skills')

  function saved (): Record<string, unknown> {
    const file = fileOf()
    // With no choice made, the four programs ask and every other skill is off.
    if (!existsSync(file)) return Object.fromEntries(PROGRAMS.map(name => [name, 'ask']))
    try {
      const all = JSON.parse(readFileSync(file, 'utf8'))
      return all && typeof all === 'object' && !Array.isArray(all) ? all : {}
    } catch { return {} }
  }

  function found (): Given[] {
    const root = rootOf()
    let names: string[]
    try { names = readdirSync(root) } catch { return [] }
    const chosen = saved()
    return names.filter(name => !name.startsWith('.')).sort((a, b) => a.localeCompare(b)).flatMap(name => {
      try {
        const dir = realpathSync(join(root, name))
        const file = join(dir, 'SKILL.md')
        const mode = modesOf(name).find(m => m === chosen[name]) ?? 'off'
        return [{ name, description: descriptionOf(readFileSync(file, 'utf8')), mode, dir, file }]
      } catch { return [] }
    })
  }

  const list = (): { skills: Skill[] } => ({
    skills: found()
      .map(({ name, description, mode }) => ({ name, description, mode, program: hasProgram(name), modes: modesOf(name) }))
      .sort((a, b) => Number(b.program) - Number(a.program)),
  })

  /** What a run is given: every skill that is not off. */
  const enabled = () => found().filter(s => s.mode !== 'off')

  function set (name: unknown, mode: unknown): { skills: Skill[] } | Refused {
    const skill = found().find(s => s.name === name)
    if (!skill) return { refused: 'There is no skill by that name here' }
    if (!modesOf(skill.name).includes(mode as Mode)) return { refused: `${skill.name} can be ${modesOf(skill.name).join(', ')}` }
    const file = fileOf()
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...saved(), [skill.name]: mode }, null, 2), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    return list()
  }

  return { list, enabled, set }
}
