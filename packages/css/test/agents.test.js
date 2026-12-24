// test/agents.test.js — AGENTS.md names every class an app may write, and none it may not (FJS-4941).
//
// An agent writes markup from that file alone, so a class it leaves out is
// guessed at: `text-right` for `align-end`, `btn sm` for `btn dense`. A guess
// draws nothing and reports nothing.

import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'

const read  = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const vocab = JSON.parse(read('vocabulary.json'))

// Every class in a code span, bare or behind the dot of a selector.
const named = new Set()
for (const [, span] of read('AGENTS.md').replace(/^```[\s\S]*?^```/gm, '').matchAll(/`([^`\n]+)`/g))
  for (const [word] of span.matchAll(/(?<![\w-])[a-z][\w-]*/g)) named.add(word)

const termClasses = vocab.terms.map(t => t.class).filter(Boolean)
const parts       = Object.values(vocab.anatomy).flatMap(a => a.parts.map(([p]) => p.replace(/^\./, '')))
const shipped     = new Set([...termClasses, ...parts, ...Object.keys(vocab.notAnatomy), ...Object.values(vocab.notATerm).flat()])

test('every class the vocabulary ships is named', () => {
  // A theme is picked from themes.js, which the file points at instead.
  expect([...shipped].filter(c => !c.startsWith('theme-') && !named.has(c))).toEqual([])
})

test('every class in the utilities and modifiers tables is one the package ships', () => {
  const tables = read('AGENTS.md').match(/^## (?:Utilities|Modifiers) [\s\S]*?(?=^---$)/gm)
  expect(tables).toHaveLength(2)
  const listed = tables.flatMap(t => [...t.matchAll(/^\| (.*) \|$/gm)].slice(1))
    .flatMap(([, row]) => [...row.matchAll(/`\.?([a-z][\w-]*)`/g)].map(m => m[1]))
  expect(listed.filter(c => !shipped.has(c))).toEqual([])
})
