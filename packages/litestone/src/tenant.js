// tenant.js — Database-per-tenant registry for Litestone
//
// Multi-DB note: In schemas with multiple database blocks, each tenant only
// gets a SQLite file for the 'main' database. The jsonl/trail databases are
// schema-global (not per-tenant) and are not managed here. If you need
// per-tenant analytics or audit databases, create them separately.
//
// Each tenant gets its own SQLite file: <dir>/<tenantId>.db
// A registry.db in the same directory tracks tenant metadata.
//
// Usage:
//   import { createTenantRegistry } from '@frontierjs/litestone'
//
//   const tenants = await createTenantRegistry({
//     dir:      './tenants/',
//     schema:   './schema.lite',
//     registry: './registry.db',  // default: <dir>/registry.db
//     maxOpen:  100,
//     encryptionKey: async (id) => getKey(id)
//   })
//
//   const db = await tenants.get('acme')
//   await db.post.findMany()
//
//   await tenants.query(db => db.user.count())
//   await tenants.migrate()

import { openDatabase, openWalDatabase } from './core/engine.js'
import { applyBusyTimeout, busyTimeoutFor } from './core/pragmas.js'
import { existsSync, unlinkSync, mkdirSync } from 'fs'
import { resolve, join, dirname, isAbsolute } from 'path'
import { createClient, CLIENT_OPTIONS } from './core/client.js'
import { nearest }         from '@frontierjs/toolbelt/typo'
import { generateDDL, generateDDLForDatabase } from './core/ddl.js'
import { apply }           from './core/migrations.js'
import { splitStatements } from './core/migrate.js'
import { parse, parseFile } from './core/parser.js'
import { resolveTenancy, tenantFrom, placedTrails } from './core/tenancy.js'
import { noteMintedDirectory }  from './core/db-path.js'
import { readOnlyCopy, copyOptions, READ_ONLY_COPY_VAR } from './core/read-only-copy.js'

// ─── Tenant ID sanitization ───────────────────────────────────────────────────
// Tenant IDs are free-form strings that become filenames.
// We allow: a-z A-Z 0-9 - _ .
// Everything else is rejected — we don't silently mangle IDs.

const SAFE_ID = /^[a-zA-Z0-9_\-\.]+$/

function assertSafeId(id) {
  if (!id || typeof id !== 'string')
    throw new Error(`Tenant ID must be a non-empty string`)
  if (!SAFE_ID.test(id))
    throw new Error(`Tenant ID "${id}" contains invalid characters. Use: a-z A-Z 0-9 - _ .`)
  if (id === 'registry')
    throw new Error(`"registry" is reserved — it is used for the tenant registry database`)
}

// ─── apply() verdict ──────────────────────────────────────────────────────────
// A directory whose files all fail the naming pattern is answered with
// `unmatched` and a message but no `error`, so reading `error` alone takes it
// for an empty history and builds a tenant holding none of the schema.

function migrationFailure(result) {
  if (result.error)     return `migration "${result.failed}": ${result.error}`
  if (result.unmatched) return result.message
  return null
}

// ─── LRU connection pool ──────────────────────────────────────────────────────
// Map preserves insertion order — move to end on access, evict from front.
//
// Two rules here are not obvious and both were bugs (`FJS-640`).
//
// **Eviction does not close.** A pool that closes what it lent out is not a
// pool: `get()` hands a client to a request that holds it across every await it
// makes, and `maxOpen` is reached by traffic rather than by that request
// finishing. Closing under it used to leave a MIXED client — a cached statement
// still answering, a fresh one throwing — so requests failed at random above
// the default of 100 hot tenants. `maxOpen` is therefore a target for how many
// to keep warm, not a ceiling on open handles.
//
// A LEASE is what makes the common case deterministic. junction pins for the
// length of a request and releases in a `finally`, so eviction can close a
// client whose every lease has ended, now, rather than waiting for a collection
// that file-descriptor pressure does not trigger. A client from a bare `get()`
// was never leased and is dropped instead — bun finalizes a Database on GC, so
// the last holder to let go still closes it.
//
// **A fan-out inserts COLD.** `tenants.query` walks every tenant, so through a
// plain LRU an admin dashboard evicts the tenants being served. A cold entry is
// the eviction victim before any hot one, which is Postgres's ring buffer for
// sequential scans and MySQL's midpoint insertion; the ring is sized to the
// fan-out's concurrency so its in-flight clients stay pooled and everything
// past them recycles within the ring.

class LRUPool {
  constructor(maxSize, coldKeep = 8) {
    this.maxSize  = maxSize
    // The ring is sized to the fan-out's concurrency so its in-flight clients
    // stay pooled — but never past half the pool, or a scan owns the cache it
    // was supposed to leave alone. A ring wider than the pool can never fill,
    // so it never starts recycling and every cold insert evicts a hot entry:
    // the scan resistance is off, silently, for exactly the small pools that
    // need it most.
    this.coldKeep = Math.max(1, Math.min(coldKeep, Math.floor(maxSize / 2)))
    this.pool     = new Map()  // tenantId → { db, lastAccess, cold, pins, leased }
    // Retired clients are counted, never held. A FinalizationRegistry holds its
    // target weakly, so registering one cannot be the reason it stays alive,
    // and the callback is what lets `stats()` say how many evicted clients are
    // still outstanding. A count only — nothing branches on it, because a
    // finalizer is not guaranteed to run.
    this.retired   = 0
    this.overflows = 0
    this.warned    = false
    this.finalizer = typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry(() => { this.retired-- })
      : null
  }

  get(id, { cold = false } = {}) {
    const entry = this.pool.get(id)
    if (!entry) return null
    // A fan-out must neither promote nor reorder: it is walking this pool, and
    // touching every tenant once would make the scan its own working set.
    if (!cold) {
      entry.cold = false
      this.pool.delete(id)
      this.pool.set(id, entry)
      entry.lastAccess = Date.now()
    }
    return entry.db
  }

  set(id, db, { cold = false } = {}) {
    if (this.pool.size >= this.maxSize && !this.pool.has(id)) this.#evict()
    this.pool.set(id, { db, lastAccess: Date.now(), cold, pins: 0, leased: false })
  }

  /**
   * Pin a pooled client for the duration of a unit of work. Returns the
   * release; calling it twice is a no-op, so a `finally` is safe on a path
   * that already released.
   */
  retain(id) {
    const entry = this.pool.get(id)
    if (!entry) return () => {}
    entry.pins++
    entry.leased = true
    let done = false
    return () => {
      if (done) return
      done = true
      entry.pins--
      if (entry.pins === 0 && entry.evicted) this.#close(entry)
    }
  }

  #victim() {
    let firstCold = null, colds = 0, firstFree = null, first = null
    for (const [id, e] of this.pool) {
      if (first === null) first = id
      if (e.cold) { colds++; if (firstCold === null) firstCold = id }
      else if (e.pins === 0 && firstFree === null) firstFree = id
    }
    // Recycle within the cold ring once it is full; below that a scan is still
    // filling its working set and evicting it would make the scan pay twice.
    // `>=` because the victim is chosen BEFORE the new cold entry goes in, so
    // `>` would let the ring grow one slot past its size on every insert.
    if (firstCold !== null && colds >= this.coldKeep) return firstCold
    return firstFree ?? firstCold ?? first
  }

  #evict() {
    const id    = this.#victim()
    const entry = this.pool.get(id)
    this.pool.delete(id)
    if (!entry) return
    entry.evicted = true
    // Leased and idle: every holder has let go and the close is safe and now.
    if (entry.leased && entry.pins === 0) { this.#close(entry); return }
    // Leased and busy: every slot was in use, so the pool is over its target
    // for as long as those requests run. This is the one condition an operator
    // can act on, and the only one that cannot be GC lag — a client waiting to
    // be collected is not a client anybody is using.
    if (entry.pins > 0) { this.#overflow(entry.pins); return }
    // Never leased: nobody told us who holds it, so dropping the reference is
    // the only safe answer.
    this.#retire(entry.db)
  }

  #overflow(pins) {
    this.overflows++
    if (this.warned) return
    this.warned = true
    console.warn(
      `[litestone] tenant pool: every one of maxOpen=${this.maxSize} connections was in use, ` +
      `so a client ${pins} request(s) are still holding was evicted. It stays open until they ` +
      `finish, so this process is over its target. Raise maxOpen to the concurrent tenant ` +
      `working set.`,
    )
  }

  #close(entry) {
    try { entry.db.$close() } catch {}
  }

  // An evicted client nobody leased. Counted for `stats()` and NOT warned
  // about: the count includes clients that are already garbage and merely
  // uncollected, so a threshold on it fires on GC lag rather than on pressure,
  // which is how a warning teaches everyone to ignore it. `#overflow` is the
  // condition that is really about the pool being too small.
  #retire(db) {
    if (!this.finalizer) return
    this.retired++
    this.finalizer.register(db, null)
  }

  delete(id) {
    const entry = this.pool.get(id)
    if (!entry) return
    this.pool.delete(id)
    entry.evicted = true
    // A dropped tenant is not a closed one. An in-flight request finishes
    // against a file that has been unlinked, which POSIX is fine with, and the
    // handle goes when the last holder does.
    if (entry.pins === 0 && entry.leased) this.#close(entry)
    else if (!entry.leased) this.#retire(entry.db)
  }

  closeAll() {
    // Shutdown: nothing is in flight, so this is the one place an unconditional
    // close is right.
    for (const [, entry] of this.pool) {
      try { entry.db.$close() } catch {}
    }
    this.pool.clear()
  }

  get size() { return this.pool.size }

  stats() {
    return {
      pooled:    this.pool.size,
      leased:    [...this.pool.values()].reduce((n, e) => n + (e.pins > 0 ? 1 : 0), 0),
      retired:   this.retired,
      overflows: this.overflows,
      maxOpen:   this.maxSize,
    }
  }

  ids() { return [...this.pool.keys()] }
}

// ─── Registry DB ──────────────────────────────────────────────────────────────
// Simple SQLite file Litestone manages — tracks tenant IDs + metadata.
// Schema is fixed: id TEXT PK, createdAt TEXT, meta TEXT (JSON blob).

function openRegistry(path, busyTimeout) {
  // Every process booting under `strategy database` opens this one file.
  const db = openWalDatabase(path, { busyTimeout })
  db.run('PRAGMA foreign_keys = ON')
  db.run(`CREATE TABLE IF NOT EXISTS tenants (
    id        TEXT PRIMARY KEY,
    createdAt TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    meta      TEXT NOT NULL DEFAULT '{}'
  ) STRICT`)
  return db
}

const LIST_IDS = `SELECT id FROM tenants ORDER BY createdAt`

// The tenants a registry file names, and the place each was created in, read
// without opening the fleet: a restore has to learn which tenants to fetch, and
// into which directory, from a registry it has not moved into place yet, and
// `openRegistry` would write to it.
export function registryTenants(path) {
  const db = openDatabase(path, { readonly: true })
  try {
    return db.prepare(`SELECT id, meta FROM tenants ORDER BY createdAt`).all()
      .map(r => ({ id: r.id, place: JSON.parse(r.meta).place ?? null }))
  }
  finally { db.close() }
}

// ─── TenantRegistry ───────────────────────────────────────────────────────────


class TenantRegistry {
  #dir
  #places
  #parseResult
  #registryDb
  #pool
  #encryptionKey
  #migrationsDir
  #clientOptions
  #defaultConcurrency = 8
  #inMemory
  #tenancy
  #busyTimeout
  #copy

  constructor({ dir, places, registryDb, maxOpen, encryptionKey, migrationsDir, inMemory, clientOptions, tenancy, copy }) {
    this.#tenancy       = tenancy ?? null
    this.#copy          = copy ?? null
    this.#dir           = dir
    this.#places        = places ?? {}
    this.#registryDb    = registryDb
    this.#pool          = new LRUPool(maxOpen, this.#defaultConcurrency)
    this.#encryptionKey = encryptionKey ?? null
    this.#migrationsDir = migrationsDir ?? null
    this.#inMemory      = inMemory ?? false
    this.#clientOptions = clientOptions ?? {}
    // A tenant's file IS main under `strategy database`, so a per-database
    // `busyTimeout` narrows to main's entry for every raw handle below.
    this.#busyTimeout   = busyTimeoutFor(this.#clientOptions.busyTimeout, 'main')

    // `databases: ':memory:'` is the single-client shorthand for *move them
    // all*, and a registry decides where a tenant's sqlite files go — so here
    // it can only mean the shared jsonl/trail ones, which is not what it says.
    // Refused by name: spreading a string yields one key per character, and the
    // per-tenant merge below would have taken it silently.
    if (typeof this.#clientOptions.databases === 'string')
      throw new Error(
        `createTenantRegistry: clientOptions.databases must be an object here — ` +
        `pass { inMemory: true } for an in-memory fleet, or name a database: ` +
        `{ databases: { audit: { path } } }`
      )
  }
  // Called by createTenantRegistry after construction
  async _init(parseResult) {
    this.#parseResult = parseResult

    // Every tenant in one place writes the same jsonl/trail files, and an app
    // reading the trail as per-tenant would be wrong about whose entries it holds.
    const sharedDbs = parseResult.schema.databases
      .filter(d => d.driver === 'jsonl' || d.driver === 'trail')
    if (sharedDbs.length) {
      const placed = Object.keys(this.#places).length > 0
      console.warn(
        `[litestone:tenants] Schema has ${sharedDbs.length} shared database(s): ` +
        sharedDbs.map(d => `${d.name} (${d.driver})`).join(', ') +
        (placed
          ? '. A trail is one file per place, shared by its tenants; a jsonl database is one for the fleet.'
          : '. These are global — all tenants share the same files. ' +
            'Handle per-tenant logging separately if needed.')
      )
    }

    // The other half, and it is the opposite shape: a second sqlite database is
    // not shared between tenants, it stops being a separate FILE. Every one of
    // them is redirected into the tenant's own file below, so its declared
    // `path` is never read here and the two names address one database — which
    // is why a `$transaction` spanning them commits once under tenancy and once
    // per file outside it (`FJS-D35`, `FJS-1459`). Said rather than left to be discovered, because
    // nothing else reports an input the system ignores.
    const extraSqlite = parseResult.schema.databases.filter(
      d => (!d.driver || d.driver === 'sqlite') && d.name !== 'main'
    )
    if (extraSqlite.length && !this.#inMemory) {
      console.warn(
        `[litestone:tenants] Schema declares ${extraSqlite.length} sqlite database(s) beside main: ` +
        extraSqlite.map(d => d.name).join(', ') +
        '. Under `strategy database` every tenant holds all of them in its own file, ' +
        'so their declared paths are unused and they share one connection.'
      )
    }
  }

  // ── Tenant DB path ──────────────────────────────────────────────────────────

  // A tenant's file is in its place's directory, and the registry row holds
  // the place's NAME — so the path is the schema's to say, and a moved
  // directory is one edit of `tenancy { place }` (`FJS-D1729`).
  #dbPath(id, place = this.#placeOf(id)) {
    return join(this.#dirFor(place), `${id}.db`)
  }

  #placeOf(id) {
    const row = this.#registryDb.prepare(`SELECT meta FROM tenants WHERE id = ?`).get(id)
    return row ? (JSON.parse(row.meta).place ?? null) : null
  }

  #dirFor(place) {
    if (place == null) return this.#dir
    const dir = Object.hasOwn(this.#places, place) ? this.#places[place] : null
    if (!dir) throw new Error(`Tenant place "${place}" is not declared — ${this.#placeHint()}`)
    return dir
  }

  #placeHint() {
    const names = Object.keys(this.#places)
    return names.length
      ? `the schema's tenancy { } declares ${names.map(n => `'${n}'`).join(', ')}`
      : `declare one in the schema: tenancy { place eu "./data/eu" }`
  }

  // A tenant's meta is the app's own, but three keys are the file's address.
  // `place` is checked against the declaration, and `dir`/`path` are refused
  // because they read as a placement and were stored and ignored (`FJS-3722`).
  #assertMeta(id, meta, current = null, written = meta) {
    for (const key of ['dir', 'path'])
      if (written && Object.hasOwn(written, key))
        throw new Error(
          `Tenant "${id}": meta.${key} does not place a tenant's file — name a declared place instead, ` +
          `meta.place = 'eu' (${this.#placeHint()})`
        )
    const place = meta?.place ?? null
    if (place != null && typeof place !== 'string')
      throw new Error(`Tenant "${id}": meta.place must be a place name, got ${typeof place}`)
    // Moving a tenant is a file move, and a changed name alone would leave the
    // file where it is and open a missing one.
    if (current && place !== (current.place ?? null))
      throw new Error(
        `Tenant "${id}": meta.place is set at create and cannot change ` +
        `(${JSON.stringify(current.place ?? null)} → ${JSON.stringify(place)})`
      )
    this.#dirFor(place)
  }

  // ── Get encryption options for a tenant ────────────────────────────────────

  async #encryptionFor(id) {
    if (!this.#encryptionKey) return undefined
    // Function form: encryptionKey: (tenantId) => key
    if (typeof this.#encryptionKey === 'function') {
      const key = await this.#encryptionKey(id)
      return key ?? undefined
    }
    // String form: encryptionKey: 'abc...' — same key for all tenants
    return this.#encryptionKey
  }

  // ── Open a connection to a tenant DB ───────────────────────────────────────

  // In-flight opens, memoized per tenant id. Without this, K concurrent get()
  // calls for the same cold tenant each run a full createClient during the
  // async gap between the pool check and pool.set — K sets of SQLite handles,
  // K-1 of them leaked (never $close()d), and at capacity each duplicate
  // evicts an innocent pool entry (thundering herd on deploy restarts).
  #opening = new Map()
  #openListeners = new Set()

  async #open(id, opts) {
    const cached = this.#pool.get(id, opts)
    if (cached) return cached

    const inflight = this.#opening.get(id)
    if (inflight) return inflight

    const promise = this.#doOpen(id, opts).finally(() => this.#opening.delete(id))
    this.#opening.set(id, promise)
    return promise
  }

  async #doOpen(id, opts) {
    const path = this.#inMemory ? ':memory:' : this.#dbPath(id)
    if (!this.#inMemory && !existsSync(path))
      throw new Error(`Tenant "${id}" does not exist`)

    const encKey = await this.#encryptionFor(id)

    // Multi-DB schemas resolve paths from their database blocks, which would
    // send EVERY tenant to the same shared files — a cross-tenant isolation
    // hole. Override every sqlite database to this tenant's own file (all of a
    // tenant's sqlite databases live in one file, per the documented layout).
    // A placed tenant's trail is its place's (`FJS-D1727`); jsonl stays global.
    const owned = {}
    if (!this.#inMemory) {
      for (const d of (this.#parseResult.schema.databases ?? [])) {
        if (!d.driver || d.driver === 'sqlite') owned[d.name] = { path }
      }
      // A database `placeModels` declares is in no schema block, and it is a
      // tenant's like every other sqlite name, or one tenant's sessions reach another.
      for (const name of Object.values(this.#clientOptions.placeModels ?? {}))
        owned[name] = { path }
      const place = this.#placeOf(id)
      if (place != null)
        for (const t of placedTrails(this.#parseResult.schema, this.#places))
          if (t.place === place) owned[t.database] = { path: t.path }
    }

    // A caller's own `databases` still applies, and it reaches exactly the ones
    // this registry does not decide: the jsonl files and an unplaced tenant's
    // trail. Merging rather than replacing, because a declared `path` on one of
    // those is relative to the process CWD and an app that assembles its schema
    // in memory has no other way to pin it. The tenant file and a place's trail
    // win — that is the isolation, and it is not negotiable from options.
    const databases = { ...this.#clientOptions.databases, ...owned }

    const db  = await createClient({
      ...this.#clientOptions,
      parsed:        this.#parseResult,
      db:            path,
      ...(Object.keys(databases).length ? { databases } : {}),
      encryptionKey: encKey ?? this.#clientOptions.encryptionKey,
    })

    this.#pool.set(id, db, opts)
    // Before anyone is handed the client, so no write through it is missed.
    for (const fn of this.#openListeners) fn(db, id)
    return db
  }

  /**
   * Call `fn(db, id)` for every client this registry opens from now on, one
   * reopened after an eviction included. Answers the unsubscribe.
   */
  onOpen(fn) {
    this.#openListeners.add(fn)
    return () => { this.#openListeners.delete(fn) }
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  /**
   * The tenancy declaration this registry was built from, resolved — or null
   * when the schema declares none and the caller passed options by hand.
   */
  get tenancy() { return this.#tenancy }

  /**
   * The parsed schema every tenant is built from. A reader that needs a model's
   * declarations and no rows — a register describing the app — takes it here,
   * because opening a tenant to read one off a client creates a database file.
   */
  get schema() { return this.#parseResult.schema }

  /**
   * Which tenant is this request for?
   *
   * Asked rather than copied: an API layer holds the request and this holds the
   * declaration, and a second reading of `resolve subdomain` living above the
   * Data realm is how the two drift. Junction calls exactly this.
   */
  tenantFor({ host = null, headers = null, principal = null } = {}) {
    return tenantFrom(this.#tenancy?.resolve ?? null, { host, headers, principal })
  }

  /**
   * Get a client for an existing tenant. Throws if tenant doesn't exist.
   */
  async get(id) {
    assertSafeId(id)
    return this.#open(id)
  }

  /**
   * Get a client, creating the tenant if it doesn't exist.
   */
  async getOrCreate(id, meta = {}) {
    assertSafeId(id)
    // Two processes booting one app on a fresh tree (an API and its snapshot
    // generators, an API and a worker) both see no tenant and both create it;
    // the second registry INSERT is the one that loses, and the tenant is there.
    if (!this.exists(id)) {
      try { await this.create(id, meta) }
      catch (err) { if (!this.exists(id)) throw err }
    }
    return this.#open(id)
  }

  /**
   * Create a new tenant. Throws if already exists.
   * Initializes schema via migrations (if dir configured) or DDL.
   */
  async create(id, meta = {}) {
    assertSafeId(id)
    this.#refuseOnCopy('create', id)
    if (this.exists(id))
      throw new Error(`Tenant "${id}" already exists`)
    this.#assertMeta(id, meta)

    const path = this.#dbPath(id, meta.place ?? null)

    // Initialize schema (skip file creation in inMemory mode — createClient handles it)
    if (this.#inMemory) {
      this.#registryDb.prepare(`INSERT INTO tenants (id, meta) VALUES (?, ?)`).run(id, JSON.stringify(meta))
      return this.#open(id)
    }

    const raw = openWalDatabase(path, { busyTimeout: this.#busyTimeout })
    raw.run('PRAGMA foreign_keys = ON')

    if (this.#migrationsDir && existsSync(this.#migrationsDir)) {
      // Apply migration files — same as running `litestone migrate apply`.
      // MUST be awaited: apply() is async, and the raw handle closes below.
      // A refusal or a failure registered a tenant whose file held none of the
      // schema, and the first query said `no such table`.
      const result = await apply(raw, this.#migrationsDir)
      const failure = migrationFailure(result)
      if (failure) {
        raw.close()
        for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) unlinkSync(f)
        throw new Error(`Tenant "${id}" was not created — ${failure}`)
      }
    } else {
      // Fall back to fresh DDL from schema. A tenant's single file holds ALL
      // of the schema's sqlite databases (main + analytics + …), so generate
      // DDL for every sqlite database — jsonl/trail stay schema-global.
      const sqliteDbs = (this.#parseResult.schema.databases ?? []).filter(
        d => !d.driver || d.driver === 'sqlite'
      )
      const ddl = sqliteDbs.length
        ? sqliteDbs.map(d => generateDDLForDatabase(this.#parseResult.schema, d.name)).join('\n')
        : generateDDL(this.#parseResult.schema)
      // One transaction: autocommit made each statement its own sync, 3.6 s
      // for a 188-model schema against ~80 ms, and a statement that threw left
      // the tables before it in a file nothing had registered. The PRAGMAs are
      // already applied above, and journal_mode cannot change inside one.
      try {
        raw.run('BEGIN IMMEDIATE')
        for (const s of splitStatements(ddl))
          if (s.trim() && !s.startsWith('PRAGMA')) raw.run(s)
        raw.run('COMMIT')
      } catch (err) {
        try { raw.run('ROLLBACK') } catch {}
        raw.close()
        for (const f of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(f)) unlinkSync(f)
        throw new Error(`Tenant "${id}" was not created — ${err.message}`, { cause: err })
      }
    }
    raw.close()

    // Register in registry
    try {
      this.#registryDb.prepare(
        `INSERT INTO tenants (id, meta) VALUES (?, ?)`
      ).run(id, JSON.stringify(meta))
    } catch (err) {
      if (/UNIQUE constraint failed: tenants\.id/.test(err.message))
        throw new Error(`Tenant "${id}" already exists`, { cause: err })
      throw err
    }

    return this.#open(id)
  }

  // The tenants' files open readonly on a copy, but this registry's own file
  // does not, and `create` writes a tenant file before its registry row and
  // `delete` unlinks one: a copy would mint or remove tenants nobody can see
  // once it is refreshed.
  #refuseOnCopy(verb, id) {
    if (this.#copy)
      throw new Error(
        `tenants.${verb}("${id}") refused: this process serves a read-only copy as of ` +
        `${this.#copy.asOf.toISOString()} (${READ_ONLY_COPY_VAR}). Make the change on the live App.`)
  }

  /**
   * Where a tenant's file is, in its place's directory.
   */
  pathOf(id) {
    assertSafeId(id)
    return this.#dbPath(id)
  }

  /**
   * Check if a tenant exists (in registry AND as a file).
   */
  exists(id) {
    assertSafeId(id)
    const row = this.#registryDb.prepare(`SELECT 1 FROM tenants WHERE id = ?`).get(id)
    return !!row && existsSync(this.#dbPath(id))
  }

  /**
   * List all tenant IDs.
   */
  list() {
    return this.#registryDb
      .prepare(LIST_IDS)
      .all()
      .map(r => r.id)
  }

  /**
   * Delete a tenant — closes connection, deletes file, removes from registry.
   */
  async delete(id) {
    assertSafeId(id)
    this.#refuseOnCopy('delete', id)
    this.#pool.delete(id)  // closes connection
    const path = this.#dbPath(id)
    if (existsSync(path)) unlinkSync(path)
    // Also remove WAL/SHM files if present
    for (const ext of ['-wal', '-shm']) {
      if (existsSync(path + ext)) unlinkSync(path + ext)
    }
    this.#registryDb.prepare(`DELETE FROM tenants WHERE id = ?`).run(id)
  }

  /**
   * Get or update metadata for a tenant.
   *
   * tenants.meta.get('acme')                        // → { plan: 'pro', ... }
   * tenants.meta.set('acme', { plan: 'enterprise' })  // merge
   * tenants.meta.replace('acme', { plan: 'pro' })     // full replace
   * tenants.meta.findMany({ where: { plan: 'pro' } }) // query all
   */
  get meta() {
    const db = this.#registryDb
    return {
      get: (id) => {
        const row = db.prepare(`SELECT meta FROM tenants WHERE id = ?`).get(id)
        if (!row) throw new Error(`Tenant "${id}" not found`)
        return JSON.parse(row.meta)
      },
      set: (id, patch) => {
        this.#refuseOnCopy('meta.set', id)
        const current = JSON.parse(
          db.prepare(`SELECT meta FROM tenants WHERE id = ?`).get(id)?.meta ?? '{}'
        )
        this.#assertMeta(id, { ...current, ...patch }, current, patch)
        db.prepare(`UPDATE tenants SET meta = ? WHERE id = ?`)
          .run(JSON.stringify({ ...current, ...patch }), id)
      },
      replace: (id, meta) => {
        this.#refuseOnCopy('meta.replace', id)
        const current = JSON.parse(
          db.prepare(`SELECT meta FROM tenants WHERE id = ?`).get(id)?.meta ?? '{}'
        )
        this.#assertMeta(id, meta, current)
        db.prepare(`UPDATE tenants SET meta = ? WHERE id = ?`)
          .run(JSON.stringify(meta), id)
      },
      findMany: ({ where } = {}) => {
        const rows = db.prepare(`SELECT id, createdAt, meta FROM tenants ORDER BY createdAt`).all()
        const parsed = rows.map(r => ({ id: r.id, createdAt: r.createdAt, ...JSON.parse(r.meta) }))
        if (!where) return parsed
        return parsed.filter(row => {
          for (const [k, v] of Object.entries(where))
            if (row[k] !== v) return false
          return true
        })
      },
      all: () => {
        return db.prepare(`SELECT id, createdAt, meta FROM tenants ORDER BY createdAt`).all()
          .map(r => ({ id: r.id, createdAt: r.createdAt, ...JSON.parse(r.meta) }))
      },
    }
  }

  // ── Fan-out queries ─────────────────────────────────────────────────────────

  /**
   * Run an async function against every tenant in parallel.
   * Returns [{ tenantId, result }] — or flattened if flatten:true.
   *
   * @param {(db, tenantId) => Promise<any>} fn
   * @param {object} opts
   * @param {number}   [opts.concurrency=8]   parallel connection limit
   * @param {string[]} [opts.only]            restrict to these tenant IDs
   * @param {Function} [opts.where]           filter tenants by metadata
   * @param {boolean}  [opts.flatten=false]   flatten row arrays, inject tenantId field
   * @param {string}   [opts.tenantField='tenantId']  field name when flattening
   */
  async query(fn, {
    concurrency = this.#defaultConcurrency,
    only        = null,
    where       = null,
    flatten     = false,
    tenantField = 'tenantId',
  } = {}) {
    let ids = this.list()
    if (only)  ids = ids.filter(id => only.includes(id))
    if (where) ids = ids.filter(id => {
      const m = this.meta.get(id)
      for (const [k, v] of Object.entries(where))
        if (m[k] !== v) return false
      return true
    })

    const results = await this.#fanOut(ids, async (id) => {
      // Cold: a scan over every tenant must not evict the ones being served.
      const db = await this.#open(id, { cold: true })
      return fn(db, id)
    }, concurrency)

    if (flatten) {
      return results.flatMap(({ tenantId, result }) => {
        if (Array.isArray(result))
          return result.map(row => ({ [tenantField]: tenantId, ...row }))
        return [{ [tenantField]: tenantId, result }]
      })
    }

    return results
  }

  /**
   * Aggregate a value across all tenants.
   *
   * // Count total users
   * await tenants.aggregate(db => db.user.count())
   * // → { total: 1247, byTenant: { acme: 42, globex: 17, ... } }
   *
   * // Custom reduce
   * await tenants.aggregate({
   *   value:   db => db.invoice.findMany({ where: { paid: true } }),
   *   reduce:  (acc, rows, id) => acc + rows.reduce((s, r) => s + r.amount, 0),
   *   initial: 0
   * })
   */
  async aggregate(fnOrOpts, queryOpts = {}) {
    // Simple form: aggregate(db => db.user.count())
    if (typeof fnOrOpts === 'function') {
      const results = await this.query(fnOrOpts, queryOpts)
      const byTenant = Object.fromEntries(results.map(r => [r.tenantId, r.result]))
      const values   = Object.values(byTenant)
      const total    = values.every(v => typeof v === 'number')
        ? values.reduce((a, b) => a + b, 0)
        : values
      return { total, byTenant }
    }

    // Extended form: aggregate({ value, reduce, initial })
    const { value: fn, reduce, initial } = fnOrOpts
    const results = await this.query(fn, queryOpts)
    return results.reduce(
      (acc, { tenantId, result }) => reduce(acc, result, tenantId),
      initial
    )
  }

  /**
   * Run pending migrations against all (or selected) tenant databases.
   * Requires migrationsDir to be configured.
   */
  async migrate({
    only        = null,
    where       = null,
    concurrency = this.#defaultConcurrency,
  } = {}) {
    if (!this.#migrationsDir)
      throw new Error('migrationsDir must be configured to use tenants.migrate()')

    let ids = this.list()
    if (only)  ids = ids.filter(id => only.includes(id))
    if (where) ids = ids.filter(id => {
      const m = this.meta.get(id)
      for (const [k, v] of Object.entries(where))
        if (m[k] !== v) return false
      return true
    })

    const results = await this.#fanOut(ids, async (id) => {
      const path   = this.#dbPath(id)
      const raw    = openDatabase(path)
      applyBusyTimeout(raw, this.#busyTimeout)
      try {
        // await BEFORE closing — previously this fired-and-forgot the promise,
        // closed the DB immediately, and reported 0 applied migrations.
        const result = await apply(raw, this.#migrationsDir)
        const failure = migrationFailure(result)
        if (failure) throw new Error(failure)
        return { applied: result.applied?.filter(a => a.ok).length ?? 0 }
      } finally {
        raw.close()
        // Evict cached connection so next access gets a fresh one post-migration
        this.#pool.delete(id)
      }
    }, concurrency)

    const total  = results.reduce((n, r) => n + (r.result?.applied ?? 0), 0)
    const failed = results.filter(r => r.error)

    return {
      tenants: ids.length,
      migrations: total,
      failed: failed.map(r => ({ tenantId: r.tenantId, error: r.error.message })),
    }
  }

  /**
   * Close all open connections and the registry.
   */
  close() {
    this.#pool.closeAll()
    try { this.#registryDb.close() } catch {}
  }

  /**
   * How many connections are currently open.
   */
  get openCount() { return this.#pool.size }

  /**
   * Pin a client for the length of a unit of work; returns the release.
   *
   * The pool never closes a client it lent out, so without this an evicted one
   * waits on a collection that file-descriptor pressure does not trigger. A
   * lease says when the work is over, which is what lets eviction close the
   * client immediately instead. Junction's per-request tenant hook is the
   * caller; an app holding a client for the length of a call does not need it.
   *
   *   const release = tenants.retain(id)
   *   try { ... } finally { release() }
   */
  retain(id) { return this.#pool.retain(id) }

  /**
   * `{ pooled, retired, maxOpen }` — `retired` is evicted clients something is
   * still holding, which is the number `openCount` cannot report and the one
   * that says whether this process is over its target.
   */
  poolStats() { return this.#pool.stats() }

  // ── Internal fan-out ────────────────────────────────────────────────────────
  // Processes ids in parallel batches of `concurrency`.
  // Never throws — captures errors per tenant.

  async #fanOut(ids, fn, concurrency) {
    const results = []
    const queue   = [...ids]

    async function runSlot() {
      while (queue.length) {
        const id = queue.shift()
        try {
          const result = await fn(id)
          results.push({ tenantId: id, result })
        } catch (error) {
          results.push({ tenantId: id, result: null, error })
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, ids.length || 1) }, runSlot)
    )

    // Preserve original order
    const order = Object.fromEntries(ids.map((id, i) => [id, i]))
    return results.sort((a, b) => order[a.tenantId] - order[b.tenantId])
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

// The refusal comes from the rest object, so this list is for the message only.
// A createClient option passed at the top level is the likeliest mistake and the
// costliest one — `plugins` beside `clientOptions` built a registry whose tenant
// clients carried no plugin, and no gate or level reached them (FJS-1565).
const REGISTRY_OPTIONS = [
  'path', 'schema', 'parsed', 'dir', 'registry', 'maxOpen', 'encryptionKey',
  'migrationsDir', 'databases', 'clientOptions',
]

function assertRegistryOptions(rest) {
  const unknown = Object.keys(rest)
  if (!unknown.length) return
  const lines = unknown.map(k => {
    if (CLIENT_OPTIONS.includes(k))
      return `  ${k} is a createClient option — it belongs in \`clientOptions: { ${k} }\`, which reaches every tenant client`
    const near = nearest(k, REGISTRY_OPTIONS)
    return `  ${k}${near ? ` — did you mean \`${near}\`?` : ''}`
  })
  throw new Error(
    `createTenantRegistry(): unknown option${unknown.length > 1 ? 's' : ''}\n\n` +
    `${lines.join('\n')}\n\n` +
    `  Options: ${REGISTRY_OPTIONS.join(', ')}`
  )
}

/**
 * Create and initialize a TenantRegistry.
 *
 * @param {object} opts
 * @param {string} opts.dir            — directory for tenant .db files
 * @param {string} opts.schema         — path to schema.lite or a parseResult
 * @param {string} [opts.registry]     — path to registry db (default: <schemaDir>/tenants-registry.db)
 * @param {number} [opts.maxOpen=100]  — max open connections (LRU)
 * @param {object} [opts.encryption]   — { key: string } or { keyFor: async (id) => string }
 * @param {boolean} [opts.inMemory=false] — all tenant DBs use :memory: (testing only)
 * @param {string} [opts.migrationsDir] — migrations folder for tenants.migrate()
 */
export async function createTenantRegistry({
  // Schema — same forms as createClient
  path:          schemaPath,
  schema:        schemaInline,
  parsed:        schemaParsed,
  // Tenant directory — defaults to the schema's `tenancy { dir }`, then <schemaDir>/tenants
  dir,
  // Registry db — defaults to `tenancy { registry }`, then <schemaDir>/tenants-registry.db
  registry,
  maxOpen,
  // encryptionKey: string | (tenantId) => string | Promise<string>
  encryptionKey  = null,
  migrationsDir  = null,
  // databases: ':memory:' — all tenant DBs use :memory: (testing)
  databases,
  // Extra createClient options forwarded to every tenant connection
  clientOptions  = {},
  ...unknownOptions
} = {}) {
  assertRegistryOptions(unknownOptions)

  // Resolve schema — same order as createClient
  const parseResult = (() => {
    if (schemaParsed)  return schemaParsed
    if (schemaInline)  return schemaInline.includes('\n') || !schemaInline.endsWith('.lite')
                         ? parse(schemaInline)
                         : parseFile(resolve(schemaInline))
    if (schemaPath)    return parseFile(resolve(schemaPath))
    throw new Error('createTenantRegistry requires one of: path, schema, or parsed')
  })()

  if (!parseResult.valid)
    throw new Error(`schema.lite has errors:\n${parseResult.errors.join('\n')}`)

  // What the SEED says, with these options on top of it. An app that declares
  // `tenancy { }` needs no arguments here at all, which is the point: the CLI's
  // `tenant` commands, Studio and Junction read the same block, so a registry
  // built by hand and one built by a tool open the same files.
  const declared = resolveTenancy(parseResult.schema, { schemaPath })

  // A `strategy row` schema has no per-tenant file to open, and building a
  // registry over one would silently create a second, empty database per
  // tenant beside the real single one.
  if (declared?.strategy === 'row')
    throw new Error(
      `createTenantRegistry: this schema declares tenancy { strategy row }, which is one database ` +
      `with a '${declared.column}' column — there are no per-tenant files to register. ` +
      `Scope a client with db.$setAuth(principal) instead.`
    )

  const inMemory  = databases === ':memory:'
  const schemaDir = schemaPath ? dirname(resolve(schemaPath)) : process.cwd()
  const absDir    = resolve(dir ?? declared?.dir ?? join(schemaDir, 'tenants'))
  const registryPath = registry
    ? resolve(registry)
    : inMemory
      ? ':memory:'
      : (declared?.registry ?? join(schemaDir, 'tenants-registry.db'))

  // Ensure tenant directory exists (skip in inMemory mode). A directory that
  // was not there is the same signal it is for a database file: every measured
  // instance of `FJS-449` is a relative declared path resolved from one
  // directory away, and nothing fails — the fleet simply becomes empty.
  // The warning is about the cwd choosing the directory: a stated `dir` that is
  // relative, or no schema path for the default and the declared one to anchor
  // to. An absolute `dir` names its directory.
  if (!inMemory && !existsSync(absDir)) {
    mkdirSync(absDir, { recursive: true })
    if (dir ? !isAbsolute(dir) : !schemaPath) noteMintedDirectory(absDir, registryPath)
  }
  // A place is made at boot like `dir`: `replicate` watches it before its first
  // tenant exists, and refuses a directory whose parent is missing.
  if (!inMemory) for (const at of Object.values(declared?.places ?? {})) mkdirSync(at, { recursive: true })

  // Session moves into each tenant's own file below, which is only so when the
  // registry knows the placement; left to `createClient`, a single-database
  // default, it would land in a scratch file beside the tenant's.
  const copy = readOnlyCopy()
  if (copy && clientOptions.placeModels == null) {
    const { placeModels } = copyOptions(parseResult.schema, {})
    if (placeModels) clientOptions = { ...clientOptions, placeModels }
  }

  // Open registry DB
  const registryDb = openRegistry(registryPath, busyTimeoutFor(clientOptions?.busyTimeout, 'default'))

  const reg = new TenantRegistry({
    dir:           absDir,
    places:        declared?.places ?? {},
    registryDb,
    maxOpen:       maxOpen ?? declared?.maxOpen ?? 100,
    encryptionKey: encryptionKey ?? declared?.key ?? null,
    migrationsDir: migrationsDir ? resolve(migrationsDir) : null,
    inMemory,
    clientOptions,
    tenancy:       declared,
    copy,
  })

  await reg._init(parseResult)
  return reg
}
