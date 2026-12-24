// @ts-check
// transaction.js — `$transaction`: one open transaction per connection,
// nesting by SAVEPOINT, and which connection a read goes to while one is open.

import { AsyncLocalStorage } from '#host'

// ─── Transaction manager ──────────────────────────────────────────────────────
// Uses SAVEPOINTs for nesting so $transaction + createMany compose safely.
//
// The depth counter is per CLIENT, and one connection can hold one transaction.
// So "am I nested?" cannot be answered by the counter alone: a second REQUEST
// arriving while the first is awaiting sees depth > 0 and looks identical to a
// genuinely nested call. It used to be treated as one, and that was `FJS-237`:
//
//   A: begin()  → depth 0→1, BEGIN IMMEDIATE, awaits
//   B: begin()  → sees depth 1 → SAVEPOINT sp_1 INSIDE A's transaction
//   B: commit() → RELEASE sp_1        ← B's caller is told it succeeded
//   A: rollback → ROLLBACK            ← B's rows are gone
//
// B also read A's uncommitted rows, because makeReadRouter sends every read to
// the write connection while depth > 0.
//
// The two cases need opposite treatment and only the async context can tell
// them apart: a nested call runs INSIDE the outer callback and inherits its
// store, a concurrent request does not. So re-entrancy is asked of
// AsyncLocalStorage, and anything else waits for the lock.
//
// This serializes what SQLite already serializes — two BEGIN IMMEDIATEs cannot
// overlap on one connection, and the old code avoided the error only by nesting
// into someone else's transaction. What changes is that the second caller waits
// instead of being silently enrolled in a transaction it cannot see.

/** @import { DbHandle } from './databases.js' */

/** @typedef {{ depth: number }} TxState  one per client; `depth` counts everybody's nesting, not the caller's */

/**
 * What `begin` hands back and `commit`/`rollback` take: the savepoint, and the
 * high-water marks of every per-transaction ledger at that moment.
 * @typedef {object} Frame
 * @property {number | null} sp
 * @property {number}        mark
 * @property {number}        cmark
 * @property {number}        xmark
 * @property {number}        wmark
 * @property {number}        lmark
 * @property {number}        hmark
 * @property {number}        kmark
 * @property {boolean}       [settled]
 */

/** @typedef {{ grade: (db: DbHandle) => void, truncate: (n: number) => void, length: number }} Ledger */
/** @typedef {{ grade: () => void, truncate: (n: number) => void, length: number }} Exclusions */

/** @typedef {{ state: TxState, open: boolean }} Holding */

// The transactions the CURRENT async context was started inside, one per client
// at most. A context outlives its transaction: a timer or an unawaited write
// begun in the callback still carries this list afterwards, and reading it as
// ownership put that write inside whichever transaction was open by then, to be
// lost on a stranger's rollback (`FJS-4995`). So a holding is closed when its
// transaction ends.
/** @type {AsyncLocalStorage<Holding[]>} */
const _txOwned = new AsyncLocalStorage()

// Does the calling context own this client's open transaction? The only honest
// reading of "am I inside it" — `state.depth` answers whether ANYBODY is, which
// is a different question and the wrong one for every caller that is not the
// holder. Every transaction here is opened through `exclusive`/`wrapExclusive`,
// which establish ownership before `begin`, so an open transaction always has an
// owning context and this can be asked instead of the counter.
const ownsTx = (/** @type {TxState} */ state) => _txOwned.getStore()?.some(h => h.open && h.state === state) ?? false

// ── Every file a write can reach, not main's alone ───────────────────────────
//
// `conns` is `[{ name, db }]`, main first, one entry per write CONNECTION — two
// declarations on one file are one entry (`FJS-D232`). Holding main's alone left
// a second file's statements outside every transaction: a refused createMany
// there kept the rows before the bad one, and a throwing `$transaction` rolled
// back main and left the other file's writes standing (`FJS-1459`).
//
// A rollback reaches every file. The COMMIT cannot be one act across two
// connections, so it runs file by file with main last — main holds the outbox
// (`FJS-D35`), so a refusal anywhere before it leaves the durable effects
// unwritten — and a refusal part way is thrown naming what committed and what
// rolled back, the one thing a caller cannot find out afterwards.
/**
 * @param {{ name: string, db: DbHandle, raw?: unknown }[]} conns  main first
 * @param {TxState} [state]
 * @param {Ledger | null} [ledger]
 * @param {Exclusions | null} [exclusions]
 */
export function makeTxManager(conns, state = { depth: 0 }, ledger = null, exclusions = null) {
  const db = conns[0].db
  const each = (/** @type {string} */ sql) => { for (const c of conns) c.db.run(sql) }
  let spCount = 0

  // Lock as a promise chain. `tail` always resolves when the current holder
  // releases, so awaiting it is FIFO and starvation-free.
  /** @type {Promise<void>} */
  let tail = Promise.resolve()

  function acquire() {
    /** @type {() => void} */
    let release
    const prev = tail
    tail = new Promise(r => { release = r })
    return prev.then(() => release)
  }

  const isReentrant = () => ownsTx(state)

  const withOwnership = (/** @type {(done: () => void) => any} */ fn) => {
    const holding = { state, open: true }
    const outer = (_txOwned.getStore() ?? []).filter(h => h.open)
    return _txOwned.run([...outer, holding], () => fn(() => { holding.open = false }))
  }

  // ── Announcements held until the write is real ────────────────────────────
  //
  // An event announced at statement time is a claim about a row that may not
  // exist a moment later: a create inside a transaction that rolls back still
  // reached `$tapEvents` → junction's `announceDataWrites` → every open tab,
  // and nothing ever retracted it. Held here instead, and the mark makes a
  // SAVEPOINT rollback exact — the events queued since that savepoint go with
  // the rows they describe, and the ones from before it survive (`FJS-D170`).
  //
  // Flushed only when the OUTERMOST transaction commits, because until then
  // the rows are still provisional. The cross-process `record` is a row in the
  // same files, written just before COMMIT so it lands or rolls back with them.
  //
  // A transaction that wrote an @@anonymous row keeps only that model's
  // events: any other write announced at the instant the anonymous table grows
  // (a roster flip) names who answered, which is the join `noteWrite` refuses
  // for a logged write (`FJS-3711`, `FJS-D1704`).
  /** @typedef {{ model: string, record: () => void, dispatch: (() => void) | null }} Pending */
  /** @type {Pending[]} */
  const pending = []
  /** @param {Pending} p */
  function queueEvent(p) { pending.push(p) }
  function heldEvents() {
    const anonymous = new Set(wrote.filter(w => w.anonymous).map(w => w.model))
    const held = pending.splice(0, pending.length)
    return anonymous.size ? held.filter(p => anonymous.has(p.model)) : held
  }

  // ── Trail lines held until the write is real ──────────────────────────────
  //
  // A trail line is the record of a write that happened. Fired at statement
  // time it outlived a rollback: the row was gone from main and the trail, a
  // separate file, still said the act took place (`FJS-3712`). Held here and
  // fired when the outermost transaction commits; the mark makes a SAVEPOINT
  // rollback drop exactly its own lines.
  /** @type {(() => void)[]} */
  const logs = []
  /** @param {() => void} fire */
  function queueLog(fire) { logs.push(fire) }

  // ── Trail entries a rollback must not take ────────────────────────────────
  //
  // A refusal, a read and a `$audit()` event happened whether or not the
  // transaction around them survives. On a SQLite trail the entry is a row on a
  // connection this transaction holds, so the rollback took it (`FJS-4992`).
  // `fire` runs once the outermost transaction has ended and let go of the lock.
  // `within` is the raw connection an entry was already inserted on: that one is
  // fired only if its row was rolled back, and otherwise it stands.
  /** @typedef {{ fire: () => any, within?: unknown }} Kept */
  /** @type {Kept[]} */
  const kept = []
  /** @param {Kept} k */
  function keepLog(k) { kept.push(k) }
  const owedLogs = () => kept.splice(0, kept.length).filter(k => !k.within)

  // ── Which side of an @@anonymous pairing this transaction has written ──────
  //
  // An anonymous row and a logged row written together are re-attributable:
  // the trail's clock, in order, lines up with the anonymous table's rowid
  // order, and the logged row usually names the person (`FJS-D349`). Returns
  // the model on the OTHER side already written, which the caller refuses.
  // Marked per frame like `pending`, so a savepoint rolled back takes its
  // writes out of the pairing. A `$audit` stays in it, because its entry does.
  /** @type {{ model: string, anonymous: boolean }[]} */
  const wrote = []
  /** @param {string} model @param {boolean} anonymous */
  function noteWrite(model, anonymous) {
    const other = wrote.find(w => w.anonymous !== anonymous)
    wrote.push({ model, anonymous })
    return other?.model ?? null
  }

  // ── Effects outside the files, held until the write is real ───────────────
  //
  // A plugin's object store is not rolled back with the rows. Deleting the old
  // object when an update lands left a rolled-back row naming a deleted file,
  // and the new object outlived the row that named it (FJS-3991). `commit` runs
  // when the outermost transaction commits and `rollback` when the frame it was
  // held in rolls back; outside a transaction this context owns, the write is
  // already real and `commit` runs now. `exclusive` awaits what either started.
  //
  // A side that throws or rejects is logged by name and never thrown: after
  // COMMIT the rows are durable and a throw would report a landed write as
  // failed, and on rollback the body's own error is the one the caller is owed.
  // Swallowing it left the outside record and the rows disagreeing with no
  // trace (FJS-4364); the reconcile that closes the gap is the app's.
  /** @typedef {{ name?: string, commit?: () => any, rollback?: () => any }} Hold */
  /** @type {Hold[]} */
  const holds = []
  /** @type {any[]} */
  const settling = []
  /** @param {Hold} h */
  function hold(h) {
    if (!ownsTx(state)) return h.commit?.()
    holds.push(h)
  }
  /** @param {Hold} h @param {'commit' | 'rollback'} side @param {any} e */
  function heldFailed(h, side, e) {
    const landed = side === 'commit' ? 'the transaction committed' : 'the transaction rolled back'
    console.error(
      `[litestone] held effect '${h.name ?? 'unnamed'}' failed on ${side}: ${e?.message ?? e}. ` +
      `${landed}, so the database and the effect outside it disagree until the app reconciles them`, e)
  }
  /** @param {Hold[]} hs @param {'commit' | 'rollback'} side */
  function fire(hs, side) {
    for (const h of hs) {
      try {
        const r = h[side]?.()
        if (r && typeof r.then === 'function') settling.push(Promise.resolve(r).catch(e => heldFailed(h, side, e)))
      } catch (e) { heldFailed(h, side, e) }
    }
  }
  const drain = () => Promise.allSettled(settling.splice(0, settling.length))

  /** @returns {Frame} */
  function begin() {
    // BEGIN IMMEDIATE (matching the $transaction doc comment): take the write
    // lock up front. A deferred BEGIN upgrades to a write lock mid-transaction,
    // which under concurrency surfaces as avoidable SQLITE_BUSY retries.
    if (state.depth === 0) {
      // A file that refuses its BEGIN (another process holds it past the busy
      // timeout) must not leave the ones before it holding a write lock.
      conns.forEach((c, i) => {
        try { c.db.run('BEGIN IMMEDIATE') }
        catch (e) { for (const o of conns.slice(0, i)) o.db.run('ROLLBACK'); throw e }
      })
    }
    else { spCount++; each(`SAVEPOINT sp_${spCount}`) }
    state.depth++
    return { sp: state.depth === 1 ? null : spCount, mark: pending.length, cmark: ledger?.length ?? 0, xmark: exclusions?.length ?? 0, wmark: wrote.length, lmark: logs.length, hmark: holds.length, kmark: kept.length }
  }

  /** @param {Frame} frame */
  function commit(frame) {
    const { sp } = frame
    // Graded BEFORE the depth moves. A refusal here is thrown to the caller's
    // own catch, which calls rollback() — and rollback decrements too, so a
    // grade after the decrement would take the counter negative on every
    // refusal.
    if (sp == null && ledger) { ledger.grade(db); ledger.truncate(0) }
    if (sp == null && exclusions) { exclusions.grade(); exclusions.truncate(0) }
    state.depth--
    if (sp != null) { each(`RELEASE sp_${sp}`); return }
    const held = heldEvents()
    const filed = logs.splice(0, logs.length)
    const effects = holds.splice(0, holds.length)
    for (const p of held) p.record()
    const order = [...conns.slice(1), conns[0]]
    for (let i = 0; i < order.length; i++) {
      try { order[i].db.run('COMMIT') }
      catch (/** @type {any} */ e) {
        // Settled here, not by the caller's rollback(): the depth has already
        // moved, and the files committed before this one cannot be rolled back.
        frame.settled = true
        wrote.length = 0
        const undone = order.slice(i)
        for (const c of undone) { try { c.db.run('ROLLBACK') } catch {} }
        for (const k of kept) if (undone.some(c => c.raw === k.within)) k.within = undefined
        fire(effects, 'rollback')
        if (conns.length === 1) throw e
        const names = (/** @type {{ name: string }[]} */ cs) => cs.map(c => c.name).join(', ') || 'none'
        throw Object.assign(new Error(
          `Transaction could not commit in database '${order[i].name}': ${e.message}. ` +
          `Each database file commits on its own, so a transaction spanning files is not atomic at its commit — ` +
          `committed: ${names(order.slice(0, i))} · rolled back: ${names(order.slice(i))}`,
          { cause: e }), { committed: order.slice(0, i).map(c => c.name), rolledBack: order.slice(i).map(c => c.name) })
      }
    }
    wrote.length = 0
    for (const p of held) p.dispatch?.()
    for (const log of filed) log()
    fire(effects, 'commit')
  }

  /** @param {Frame} frame */
  function rollback(frame) {
    if (frame.settled) return
    const { sp, mark, cmark, xmark, wmark, lmark, hmark, kmark } = frame
    state.depth--
    pending.length = mark
    const audited = sp == null ? [] : wrote.slice(wmark).filter(w => w.model === '$audit')
    wrote.length = wmark
    wrote.push(...audited)
    for (const k of kept.slice(kmark)) k.within = undefined
    logs.length = lmark
    fire(holds.splice(hmark, holds.length), 'rollback')
    if (ledger) ledger.truncate(cmark)
    if (exclusions) exclusions.truncate(xmark)
    // Every file is rolled back even when one refuses, then the first refusal
    // is thrown — stopping at it would leave the rest holding their writes.
    let failed = null
    for (const c of conns) {
      try {
        if (sp == null) c.db.run('ROLLBACK')
        else { c.db.run(`ROLLBACK TO sp_${sp}`); c.db.run(`RELEASE sp_${sp}`) }
      } catch (e) { failed ??= e }
    }
    if (failed) throw failed
  }

  /** @param {() => any} fn */
  function wrap(fn) {
    const frame = begin()
    try { const r = fn(); commit(frame); return r }
    catch (e) { rollback(frame); throw e }
  }

  // The async entry point. `fn` may await; a nested call inherits the store and
  // takes a SAVEPOINT without touching the lock, which is what stops a genuine
  // nesting (basecamp's /setup) from waiting on a lock its own caller holds.
  /** @param {() => any} fn */
  async function exclusive(fn) {
    if (isReentrant()) {
      const frame = begin()
      try { const r = await fn(); commit(frame); return r }
      catch (e) { rollback(frame); throw e }
      finally { await drain() }
    }
    const release = await acquire()
    /** @type {Kept[]} */
    let owed = []
    try {
      return await withOwnership(async (done) => {
        try {
          const frame = begin()
          try { const r = await fn(); commit(frame); return r }
          catch (e) { rollback(frame); throw e }
        } finally { owed = owedLogs(); done() }
      })
    } finally {
      release()
      await drain()
      for (const k of owed) await k.fire()
    }
  }

  // The sync-body entry point, for bulk writes. The BODY stays synchronous —
  // only the acquire is awaited, which the callers can do because every table
  // method is already async. Without this a createMany arriving during another
  // request's transaction joined it and was lost on that request's rollback.
  /** @param {() => any} fn */
  async function wrapExclusive(fn) {
    if (isReentrant()) return wrap(fn)
    const release = await acquire()
    try { return withOwnership((done) => { try { return wrap(fn) } finally { done() } }) }
    finally { release() }
  }

  return { begin, commit, rollback, wrap, exclusive, wrapExclusive, queueEvent, queueLog, keepLog, noteWrite, hold, ledger, exclusions, owns: () => ownsTx(state), state }
}

// ─── Read routing ─────────────────────────────────────────────────────────────
//
// Reads normally go to the readonly WAL connection, which is what lets them run
// concurrently with writes. Inside a transaction that is wrong: the writes are
// uncommitted on the write connection, and WAL isolation means the read
// connection cannot see them. A create() followed by a findMany() in the same
// $transaction returned [] — the row existed, the reader was looking at a
// snapshot taken before it.
//
// While THIS CONTEXT holds a transaction, its reads route to the write
// connection instead, which observes its own uncommitted work. Outside one,
// nothing changes.
//
// Routing on `txState.depth` instead sent every read in the process to the write
// connection while any transaction was open anywhere, so a concurrent request's
// ordinary findMany read another request's uncommitted rows — measured, and it
// is a dirty read across callers rather than a visibility fix for the holder
// (`FJS-638`). The holder is identified the same way `wrapExclusive` identifies
// a genuine nesting, so the two cannot disagree about who is inside.

/**
 * @param {DbHandle} readDb
 * @param {DbHandle} writeDb
 * @param {TxState} txState
 */
export function makeReadRouter(readDb, writeDb, txState) {
  return {
    query:  (/** @type {string} */ sql) => (ownsTx(txState) ? writeDb : readDb).query(sql),
    inTx:   () => ownsTx(txState),
    // The router REPLACES conn.readDb, so the wrapper it closes over is
    // reachable from nowhere else — without this, _closeAll's readDb.close()
    // is a silent no-op and the read side keeps answering off a closed handle.
    close:  () => readDb.close?.(),
    // Routed the same way `query` is, and for the same reason: inside a
    // transaction the read runs on the write handle, and an extension loaded
    // into the other one is not loaded into the one the statement compiles on.
    get $plain()     { return (ownsTx(txState) ? writeDb : readDb).$plain },
    get $raw()       { return (ownsTx(txState) ? writeDb : readDb).$raw },
    get cacheSize()  { return readDb.cacheSize },
    set cacheSize(v) { readDb.cacheSize = v },
  }
}
