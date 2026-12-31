#!/usr/bin/env bun
// The differential run: random schemas, principals and operation lists run against
// litestone and against the reference model, every answer compared.
//
//   bun differential/run.mjs                      40 seconds from a fresh seed
//   bun differential/run.mjs --seed 7 --cases 1   replay one case exactly
//   bun differential/run.mjs --seed 7 --seconds 20 --shards 4
//   bun differential/run.mjs --seed 1 --cases 250 --shards 4 --cells 307   the fixed run `test` ends with
//   bun differential/run.mjs --src /path/to/a/litestone/package   grade another copy
//
// It reaches litestone through its public API alone: createClient, $setAuth,
// asSystem, $transaction, $tapEvents, the table verbs, and raw SQL to read the
// tables back. The loop, the comparisons and the report are `harness.mjs`; this
// file is litestone's door into it.

import path from 'node:path'
import { BASE } from './model.mjs'
import { schemaText } from './gen.mjs'
import { main, flag, direct, tablesOf, compareOutcome, compareEvents } from './harness.mjs'

const pkg = path.resolve(flag('src', path.join(import.meta.dir, '..')))
let createClient

const settle = () => new Promise(r => setImmediate(() => setImmediate(r)))

async function open(spec, clock) {
  const db = await createClient({ db: ':memory:', schema: schemaText(spec), now: () => new Date(BASE + clock.t * 1000) })
  const seen = []
  db.$tapEvents(e => { seen.push(e) })
  return {
    async exec(op, i) {
      await settle()
      seen.length = 0
      const act = await direct(db, op, clock, i)
      await settle()
      return act
    },
    grade: (op, exp, act) => compareOutcome(op, exp.out, act) ?? compareEvents(op, exp, seen),
    tables: () => tablesOf(db),
    close() { for (const k of ['$close', 'close']) { try { db[k](); break } catch {} } },
  }
}

await main({
  src: pkg,
  replay: 'bun differential/run.mjs',
  told: 'lite',
  opens: 'createClient',
  async load() { ({ createClient } = await import(path.join(pkg, 'src/index.js'))) },
  open,
})
