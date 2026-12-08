// web/src/lib/audit.js
// The Disk audit's reclaimable list: every group's answers (`computer` service
// reads, keyed by scan name) as one list of rows, largest first, each naming
// the verb and body its own Clear sends. A row that cannot be cleared right now
// stays in the list, disabled, with the reason in its sub line. A row with no
// byte figure has `bytes: null` and a `sizeLabel`; it counts toward no total.
//
// The page sends a verb and an id the API handed out; it never builds a path.

import { ago } from './datetime.js'

const touched = (iso) => iso ? `last touched ${ago(iso)}` : 'last touched unknown'

export const laneState = (l) => l.held ? `held by pid ${l.held}, a loop is running`
  : l.dirty ? 'holds work since its last sync, so Remove would refuse'
  : 'idle and clean'

/** @param {{ fli?: any, builds?: any, docker?: any, modules?: any, scratch?: any, caches?: any }} r */
export function reclaimItems(r) {
  const out = []

  for (const c of r.fli?.classes ?? []) {
    for (const e of c.entries) {
      if (e.reclaim !== 'clear' || !e.present || !e.bytes) continue
      out.push({ key: `e:${e.root}:${e.name}`, group: 'fli cache', scan: 'fli', name: e.name, sub: e.what || 'a cache fli fetches again',
        bytes: e.bytes, verb: 'clear', body: { root: e.root, name: e.name }, done: `Cleared ${e.name}` })
    }
  }
  for (const l of r.fli?.lanes ?? []) {
    if (!l.bytes) continue
    out.push({ key: `l:${l.n}`, group: 'fli lane', scan: 'fli', name: `lane ${l.n}`, sub: laneState(l), bytes: l.bytes,
      disabled: !!(l.held || l.dirty), verb: 'removeLane', body: { lane: l.n }, done: `Removed lane ${l.n}` })
  }

  for (const b of r.builds?.builds ?? []) {
    out.push({ key: `b:${b.id}`, group: 'Build output', scan: 'builds', name: b.project,
      sub: b.held ? `cargo is running (pid ${b.held})` : `Rust target folder · ${b.mtime ? `last built ${ago(b.mtime)}` : 'last built unknown'}`,
      bytes: b.bytes, disabled: !!b.held, verb: 'clearBuild', body: { id: b.id }, done: `Cleared ${b.project}` })
  }

  const d = r.docker
  if (d?.available) {
    if (d.cache.reclaimable) {
      out.push({ key: 'd:cache', group: 'Docker', scan: 'docker', name: 'Build cache', sub: `${d.cache.records} records · the next build of each image starts cold`,
        bytes: d.cache.reclaimable, verb: 'clearDockerCache', body: {}, done: 'Cleared the Docker build cache' })
    }
    for (const g of d.images.groups) {
      const unused = g.images - g.inUse
      if (!unused || !g.bytes) continue
      out.push({ key: `d:${g.repo}`, group: 'Docker', scan: 'docker', name: `Images · ${g.repo}`,
        sub: `${unused} unused ${unused === 1 ? 'image' : 'images'}${g.inUse ? `, ${g.inUse} in use by a container` : ''}`,
        bytes: g.bytes, verb: 'clearDockerImages', body: { repo: g.repo }, done: `Cleared ${g.repo}` })
    }
    // A volume has no size here (`FJS-D2489`), so this row carries a count; ranked by bytes it would sink below every sized row.
    if (d.volumes.unnamed.count) {
      const n = d.volumes.unnamed.count
      out.push({ key: 'd:volumes', group: 'Docker', scan: 'docker', name: 'Unused unnamed volumes',
        sub: 'no container uses them · a named volume is never removed', bytes: null, sizeLabel: `${n} ${n === 1 ? 'volume' : 'volumes'}`,
        verb: 'clearDockerVolumes', body: {}, done: 'Cleared unnamed Docker volumes' })
    }
  }

  for (const m of r.modules?.modules ?? []) {
    out.push({ key: `m:${m.id}`, group: 'node_modules', scan: 'modules', name: m.project,
      sub: m.held ? `a JavaScript process is running here (pid ${m.held})` : `${touched(m.mtime)} · bun install puts it back`,
      bytes: m.bytes, disabled: !!m.held, verb: 'clearNodeModules', body: { id: m.id }, done: `Cleared node_modules in ${m.project}` })
  }

  const sc = r.scratch
  for (const s of sc?.sessions ?? []) {
    const [, session = s.id] = s.id.split('/')
    out.push({ key: `s:${s.id}`, group: 'Claude scratch', scan: 'scratch', name: s.project,
      sub: s.held ? `a running process holds it (pid ${s.held})` : !sc.canTell ? 'cannot tell which sessions are running' : `session ${session.slice(0, 8)} · ${touched(s.mtime)}`,
      bytes: s.bytes, disabled: !!s.held || !sc.canTell, verb: 'clearScratch', body: { id: s.id }, done: `Cleared a ${s.project} session folder` })
  }

  for (const c of r.caches?.caches ?? []) {
    out.push({ key: `c:${c.id}`, group: 'Tool cache', scan: 'caches', name: c.path,
      sub: c.held ? `${c.what} · in use (pid ${c.held})` : c.what,
      bytes: c.bytes, disabled: !!c.held, verb: 'clearToolCache', body: { id: c.id }, done: `Cleared ${c.path}` })
  }

  const rank = (i) => i.bytes === null ? Infinity : i.bytes
  return out.filter(i => i.bytes === null || i.bytes > 0).sort((a, b) => rank(b) - rank(a))
}
