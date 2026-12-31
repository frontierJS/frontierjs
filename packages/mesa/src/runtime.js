/**
 * @frontierjs/mesa-runtime  v0.1.0
 */
import { parseMarker, HEAD_OPEN, HEAD_CLOSE } from './hydration-protocol.js'
import * as HYD from './hydration-protocol.js'
import { WINDOW_BINDS } from './window-binds.js'
import { clock } from './clock.js'
import { ISLAND_OPEN, ISLAND_CLOSE, islandPayload, dynamicTag, stampAt, warnRefusedName,
  SPREAD_REFUSED, styleParts, joinStyle, warnRefusedMarkup, isHandlerName, warnRefusedHandler, settle,
  refusedURL, BOOL, PROP_ATTR, styleOff,
} from './runtime-server.js'

export { clock, virtualClock } from './clock.js'

const _resolved = Promise.resolve()
/** True in any browser environment. False in Node/Deno/workers without DOM.
 *  Can be set to true by renderToHTML when a virtual DOM (happy-dom) is active. */
let _isBrowser = typeof document !== 'undefined'

/** True only in a real client runtime.
 *
 *  Distinct from _isBrowser, which means no more than "a DOM is reachable".
 *  renderToHTML installs happy-dom and must set _isBrowser so compiled
 *  components can call htmlToFragment() and document.createElement() — but a
 *  server render is emphatically not a client, and RULE 19 says so: no reactive
 *  graph, onMount a no-op, path watches inert.
 *
 *  One flag could not express both, so turning the DOM on turned client
 *  behavior on with it and every RULE 19 guard became dead code. onMount then
 *  ran once per render on the server — with a happy-dom `window` available, so
 *  addEventListener and friends silently succeeded against a global that
 *  outlived the request — and watchProxy built real proxies and signals that
 *  nothing ever disposed. */
let _isClient = typeof document !== 'undefined'

/**
 * Override the browser environment flag.
 * Called by @frontierjs/mesa-render before mounting components in a happy-dom Window.
 * This unlocks htmlToFragment and other DOM-dependent functions in Node.js.
 */
export function setRenderEnvironment(isBrowser, isClient = isBrowser) {
  _isBrowser = isBrowser
  _isClient = isClient
}

/** A DOM is reachable AND a reactive graph is running — a browser tab. False
 *  under renderToHTML (DOM, no graph) and on a terminal or a phone (graph, no
 *  DOM). The one spelling of that pair, so nothing outside this file reads a
 *  flag; `src/browser/` answers every wrapper by it. */
export function isBrowserClient() {
  return _isBrowser && _isClient
}

/** A desktop shell declared `globalThis.__frontierShell = { browserChords: true }`:
 *  its webview delivers the browser's own chords (`<Mod-w>`, `<C-Tab>`, with no
 *  tabs to close) and only the OS's are taken first. The one place the fact is
 *  read, so `keys()` and `hotkey()` cannot disagree about what to refuse. */
export function shellDeliversBrowserChords() {
  return globalThis.__frontierShell?.browserChords === true
}

/** A reactive graph is running, whatever the host. With `isBrowserClient()`
 *  false it is a terminal or a phone, where a browser wrapper refuses by name
 *  rather than answering a default that looks like a value. */
export function isClient() {
  return _isClient
}
// Children are disposed before the owner's cleanups run, so a cleanup that
// reads a memo its own component derived reads a disposed one by design.
let _tearing = 0
function _runCleanups(list) {
  _tearing++
  for (let i = list.length - 1; i >= 0; i--) _safeCall(list[i])
  _tearing--
}
function _safeCall(fn) {
  try {
    return fn?.()
  } catch (e) {
    console.error(e)
  }
}
function _safeGroup(list) {
  if (!list) return
  for (const fn of list) _safeCall(fn)
}
// From the end: a list cleared last-built-first finds each item at the tail, where
// `indexOf` scanned the whole list. A miss is -1, which `>>> 0` turns into an
// index past the end, so `splice` removes nothing.
function _remove(arr, item) {
  arr.splice(arr.lastIndexOf(item) >>> 0, 1)
}

let _listener = null
// Counts forced writes (`x = x`), so a reader can ask whether one of its
// sources took one since it last ran. See `forcedSince`.
let _forceClock = 0
// Set while a child's forced write is handed to its parent's setter (bindProp).
let _forcing = false
let _owner = null
let _roots = null   // set by trackOwners(); the ownerless roots still alive
let _batching = false
const _queue = new Set()
let _microtaskPending = false

// What is causing the notifications happening right now — a write entry from
// `set()`, or the node `_runNode` is running. Stamped onto a node as `_cause`
// when it is queued, which is the one fact `_deps`/`_subs` cannot answer: an
// edge says what COULD wake a node, not what did. Read by `__dev` only, and
// both stay inert until a dev build registers something.
let _devOn = false
let _devCause = null

// Schedule a microtask flush if one isn't already queued and we're not inside
// a synchronous batch(). This is the heart of automatic coalescing: multiple
// signal writes anywhere (async fns, timers, Promise callbacks) in the same
// tick accumulate into one flush rather than each triggering an immediate run.
function _scheduleFlush() {
  if (_microtaskPending || _batching) return
  _microtaskPending = true
  queueMicrotask(_flush)
}

// Drain all pending nodes. Run in a loop so that effects triggered by other
// effects in this batch are also flushed before control returns.
//
// Within each pass, everything that builds the DOM runs BEFORE user effects.
// Renders, control flow and user effects are all the same kind of node, so
// without this split the order fell out of creation order — and because the
// compiler emits the <script> before the template, a `$:` effect ran before the
// DOM it was reacting to had been updated:
//
//   $: items, () => { count = el.childNodes.length }   // always one update stale
//
// Both Solid and Svelte run user effects after the DOM updates (Solid's
// createEffect explicitly, with createRenderEffect as the during-render tier;
// Svelte's $effect, with $effect.pre as the opt-out). This makes Mesa agree with
// them, so an effect observes the DOM as it is after the change it is reacting
// to, not before.
//
// Effects that queue further work are picked up by the next pass, which applies
// the same ordering — so a render triggered by an effect still lands before any
// effects it in turn triggers.
//
// Ahead of both tiers, the derived layer is settled. Memos propagate from
// their recompute rather than from their invalidation (see createMemo), so a
// memo whose value actually moved can dirty another memo, and running that
// layer first means renders and user effects in this generation read
// derivations that have stopped moving. It settles one DOM-depth at a time
// rather than to quiescence — see the note inside the loop.
//
// A flush asked for while one is running joins it: the writes are already in
// `_queue`, and the running loop drains it. A second drain underneath would
// start a new generation, zeroing every node's run count, so a cycle through it
// never tripped the guard and recursed until the stack gave out. `batch()` asks
// for one on every event and every prop push, and a parent pushes its child's
// props from inside its own render (`FJS-1329`).
let _flushing = false
let _derivedWoken = false
function _flush() {
  if (_flushing) return
  _flushing = true
  try { _drain() } finally { _flushing = false }
}

function _drain() {
  _microtaskPending = false
  _flushGen++
  _flushWork = 0
  _halted = false
  while (_queue.size > 0) {
    if (_halted) break

    // Mark everything pending in this generation, so a node can ask whether an
    // ANCESTOR of its own is waiting to run. A counter and a field rather than
    // a Set: this runs on every flush, including the 10k-row ones, and a Set of
    // the snapshot would be an allocation the size of the queue. Re-marked
    // inside the derived loop as well, since running one level queues the next
    // thing up.
    let gen = ++_pendGen
    for (const node of _queue) node._pendGen = gen

    // The derivation layer settles OUTSIDE-IN, not to quiescence.
    //
    // `{#if a[i]}` guarding `{@const d = a[i][j]}` is the ordinary shape — a
    // jagged array behind a length check — and running the whole derived layer
    // first recomputes `d` while the guarded block is still standing, so it
    // reads `undefined[j]` and throws from inside a handler. That surfaces as a
    // component which quietly stops responding, and nothing points at the guard
    // (`FJS-303`).
    //
    // Deferring the inner memo is not enough on its own, because at the moment
    // the flush begins the guard is not pending either: both it and `d` are
    // waiting on the same upstream derivation, and the guard only learns
    // anything once that upstream has recomputed and propagated. So the layer
    // runs one DOM-depth at a time, shallowest first, and hands control back to
    // the DOM tier the moment a block is queued — the block then disposes what
    // it is removing, and a disposed memo's `_run` is a no-op.
    //
    // Propagation is unaffected: a memo that survives is still recomputed and
    // still notifies its consumers, one pass later.
    let yielded = false
    let waiting = Infinity   // depth of the derivations a yield left queued
    for (;;) {
      gen = ++_pendGen
      for (const node of _queue) node._pendGen = gen

      // Shallowest level only. Taking the whole layer at once is what let a
      // memo three blocks deep recompute in the same breath as the top-level
      // derivation the guard above it was still waiting on.
      let derived = null
      let minDepth = Infinity
      for (const node of _queue) {
        if (!node._isDerived) continue
        const depth = _domDepth(node)
        if (depth < minDepth) { minDepth = depth; derived = [node] }
        else if (depth === minDepth) derived.push(node)
      }
      if (!derived) break

      // A derivation inside a block waits for any DOM-building node SHALLOWER
      // than it. A child's props arrive through a parent effect that only
      // queues once the parent's own derivations have settled, so a cell memo
      // woken directly by a parent value runs ahead of the `{#each}` that the
      // same flush is about to tell its list changed, against the new function
      // prop and the old key (`FJS-3766`). The derived nodes stay queued.
      if (minDepth > 0) {
        for (const node of _queue) {
          if (!node._isDerived && !node._isUserEffect && _domDepth(node) < minDepth) { yielded = true; break }
        }
        if (yielded) { waiting = minDepth; break }
      }

      // …and within that level, nothing whose owning block is itself waiting.
      // By now the block HAS been queued — it was woken by the shallower
      // derivation that ran in the previous turn — so this is decidable, where
      // one turn earlier it was not.
      let ready = null
      for (const node of derived) if (!_ownerPending(node, gen)) (ready ??= []).push(node)
      if (!ready) break

      for (const node of ready) _queue.delete(node)
      for (const node of ready) _runNode(node)
      if (_halted) break
    }
    if (_halted) break

    const pending = []
    for (const node of _queue) if (!(yielded && node._isDerived)) pending.push(node)
    for (const node of pending) _queue.delete(node)
    // Shallowest first, so a prop push that queues a block runs before the
    // block's own cells, which `_ownerPending` below then holds back.
    // Most passes already are, so the sort is only paid when one is not.
    let depths = null
    if (pending.length > 1) {
      depths = pending.map(_domDepth)
      let i = 1
      while (i < depths.length && depths[i] >= depths[i - 1]) i++
      if (i < depths.length) {
        const order = depths.map((_, k) => k).sort((a, b) => depths[a] - depths[b])
        const nodes = order.map(k => pending[k])
        depths = order.map(k => depths[k])
        for (let k = 0; k < nodes.length; k++) pending[k] = nodes[k]
      }
    }

    // The same rule for the DOM-building tier, and it is needed here for a
    // second reason: a node re-subscribes on every run, which moves it to the
    // end of each signal's subscriber set — so the creation order this pass
    // relies on inverts as soon as an outer block has re-run once, and the
    // queue then holds a branch's own nodes ahead of the block that owns them.
    //
    // A run that wakes a derivation holds back everything deeper than itself:
    // the guard that derivation feeds is not queued until the derived layer
    // settles it, so `_ownerPending` cannot see it yet. A child's {#if framed}
    // over a pushed `user` let a snippet inside it read `user.name` after
    // sign-out (`FJS-4090`).
    //
    // A derivation left queued by a yield holds from the start, for the same
    // reason. It is already dirty, so waking it again says nothing: an
    // {#if page.params.id} ran ahead of the {#key} around it, and a navigation
    // mounted its page, tore it down and mounted it again.
    let deferred = null
    let holdBelow = waiting
    for (let k = 0; k < pending.length; k++) {
      const node = pending[k]
      if (node._isUserEffect) continue
      if (_ownerPending(node, gen) || (depths && depths[k] > holdBelow)) { (deferred ??= []).push(node); continue }
      _derivedWoken = false
      _runNode(node)
      if (_derivedWoken) holdBelow = Math.min(holdBelow, depths ? depths[k] : 0)
    }
    if (_halted) break

    // Whatever was held back goes round again — its owner has now run, so it
    // is either disposed (and `_run` is a no-op) or free to proceed. Each pass
    // runs at least the outermost pending node, so this terminates in tree
    // depth rather than node count.
    if (deferred) for (const node of deferred) if (!node._disposed) _queue.add(node)

    // User effects need no such guard: they run after everything that builds
    // the DOM, so an owner that was going to dispose them already has. Which
    // means after the DOM work this tier QUEUED as well — a parent's render
    // pushes its child's props, and the child re-renders in the next pass, so a
    // `$:` in the parent that ran now would read the child as it was.
    let building = false
    for (const node of _queue) if (!node._isUserEffect) { building = true; break }
    if (building) {
      for (const node of pending) if (node._isUserEffect && !node._disposed) _queue.add(node)
      continue
    }
    for (const node of pending) if (node._isUserEffect) _runNode(node)
  }
  if (_halted) _queue.clear()
}

let _pendGen = 0

/** Is a node that BUILDS DOM waiting to run somewhere above this one?
 *
 *  Only a DOM-building ancestor can dispose you. A pending derivation above a
 *  derivation is an ordinary chain and settles in the fixpoint; blocking on it
 *  would defeat the fixpoint for no gain. */
function _ownerPending(node, gen) {
  for (let o = node._owner; o; o = o._owner) {
    if (o._pendGen === gen && !o._isDerived && !o._isUserEffect) return true
  }
  return false
}

/** How many DOM-building blocks this node lives inside.
 *
 *  The ordering key for the derived layer: a derivation at depth 0 belongs to
 *  the component itself and cannot be disposed by anything in this flush, while
 *  one at depth 3 is inside three blocks any of which may be about to remove
 *  it. Derivations and user effects are not counted — neither disposes
 *  anything. */
function _domDepth(node) {
  let depth = 0
  for (let o = node._owner; o; o = o._owner) {
    if (!o._isDerived && !o._isUserEffect) depth++
  }
  return depth
}

// Run one node, containing any error it throws.
//
// _flush drains _queue into a snapshot before running anything, so an exception
// that escapes here does not merely skip the effect that threw — every node
// after it in the snapshot is dropped, and because those nodes were already
// removed from _queue they are never re-notified for this write. They stay
// stale until some unrelated later change happens to wake them. Containing the
// error per node keeps one broken effect from silently desynchronizing the rest
// of the page, which is the same choice Solid, Svelte and Vue make.
function _runNode(node) {
  if (_halted) return
  // Budget per NODE, not per pass. A chain of derivations settles one link per
  // pass, so a pass budget declares a deep graph cyclic and tells its author to
  // hunt a cycle that is not there (`FJS-851`); the same node running over and
  // over inside one flush is what a cycle actually looks like.
  if (node._runGen !== _flushGen) { node._runGen = _flushGen; node._runCount = 0 }
  if (++node._runCount > _MAX_NODE_RUNS) return _halt(node, 'cycle')
  // Backstop for the shape the per-node budget cannot see: work that keeps
  // creating FRESH nodes, where nothing repeats and nothing terminates either.
  if (++_flushWork > _MAX_FLUSH_WORK) return _halt(node, 'runaway')

  const comps = _compStack.length
  const ctxs = _contextStack.length
  const prevCause = _devCause
  if (_devOn) {
    __dev._onRun(node)
    _devCause = node
  }
  try {
    node._run()
  } catch (e) {
    // Component setup runs inside effects — a child render, an {#if} branch, an
    // {#each} row. The compiler emits push_component()/…/pop_component() as
    // straight-line code, so a throw in between skips the pop and strands the
    // component's frame and context map forever: every component mounted
    // afterwards then inherits the dead one's context provides. Unwind to the
    // depth we entered at. (_owner and _listener need no repair — _run restores
    // those in its own finally.)
    _unwindComponents(comps, ctxs)
    _raise(node, e)
  } finally {
    _devCause = prevCause
  }
}

// A throw during a flush goes to the nearest `<mesa:boundary>` above the node
// that threw (`FJS-D372`). The owner tree is the render tree and is still
// standing here, where the context stack was popped when setup returned
// (`FJS-D374`). A boundary claims a throw by setting `_catch` on the owner of
// its content; with none above, the console is all there is.
function _raise(node, e) {
  _catcherOf(node)?.(e)
  console.error(e)
}

// Awaited consts still waiting on their first answer, each with the owner it was
// declared under. One holds `undefined` until then, and a read of it the
// compiler cannot see (a derived `const label = user.name`, a child's prop)
// threw a bare "reading 'name' of undefined" out of mount that named neither
// the const nor the fix (`FJS-4292`). Printed in production too (`FJS-D2136`).
// `asyncDerived` installs the reporter, so an app with no awaited const ships
// none of it (the `bench/run.mjs --gate` floor).
//
// A delegated event handler runs under no owner, so it passes no node and every
// const still waiting is named (`FJS-4327`).
const _unanswered = new Set()
const _namedThrows = new WeakSet()
let _onReadThrow = null

function _reportUnanswered(node, e, loader = null) {
  if (!_unanswered.size || !(e instanceof TypeError) || _namedThrows.has(e)) return
  const under = (owner) => {
    if (!owner || !node) return true
    for (let o = node; o; o = o._owner) if (o === owner) return true
    return false
  }
  const names = [..._unanswered].filter((u) => under(u.owner)).map((u) => u.name)
  if (!names.length) return
  _namedThrows.add(e)
  const list = names.map((n) => `'${n}'`).join(', ')
  // A load is held only for what the compiler sees it read, so a boundary
  // around it does not help; an argument does.
  const fix = loader
    ? `Pass the value to the load as an argument, so the load waits for it.`
    : `Read it inside a <mesa:boundary>, or branch on $async.${names[0]}.loading.`
  console.error(
    `[Mesa] ASYNC_OUTSIDE_LOADING_BOUNDARY: ${loader ? `the load of '${loader}'` : 'a read'} threw ` +
    `while ${list} had not answered its first load, and an awaited const is undefined until then. ${fix}`, e)
}

function _catcherOf(node) {
  for (let o = node; o; o = o._owner) if (o._catch && !o._disposed) return o._catch
  return null
}

// A derivation's throw lands on the boundaries around the nodes that READ it.
// The memo is owned where it was declared, usually the component's script,
// outside any boundary in that component's template — and the region a throw
// leaves half-built is the reader's. Memos in between are followed to their
// own readers. Routed rather than re-pulled: a reader that re-runs without
// reading the memo again would drop the throw with nothing said.
function _raiseToReaders(subs, e) {
  const catchers = new Set()
  const seen = new Set()
  const walk = (subs) => {
    for (const sub of subs) {
      if (seen.has(sub)) continue
      seen.add(sub)
      // A writable derived answers its readers its last value, so it is the end.
      if (sub._out && !sub._writable) walk(sub._out._subs)
      else { const c = _catcherOf(sub); if (c) catchers.add(c) }
    }
  }
  walk(subs)
  for (const c of catchers) c(e)
  console.error(e)
}

// A boundary's `_catch` during a server render. The throw leaves the flush and
// reaches `renderToHTML`, which fails the page (`FJS-D377`).
function _rethrow(e) { throw e }

// Truncate the component and context stacks back to a known-good depth after a
// throw, restoring the module-globals that pop_component would have restored.
function _unwindComponents(compDepth, ctxDepth) {
  if (_compStack.length > compDepth) {
    // The outermost frame being discarded holds the values that were live
    // before any of the abandoned components pushed.
    const frame = _compStack[compDepth]
    _compStack.length = compDepth
    _mountList      = frame.mounts
    _propRegistry   = frame.props
    _exportRegistry = frame.exports
    _devCompId      = frame.devCompId
  }
  if (_contextStack.length > ctxDepth) _contextStack.length = ctxDepth
}

// A reactive graph that never settles would otherwise spin inside _flush
// forever, freezing the tab with no output at all — the worst possible failure
// mode, since there is nothing to search for. Bail out loudly instead.
//
// Measured against a node rather than against the flush. Depth and cyclicity
// are different facts and a pass counter cannot tell them apart: the derived
// layer runs one DOM-depth per pass on purpose, so a chain of a thousand memos
// costs a thousand passes while never running a node twice.
const _MAX_NODE_RUNS = 100
const _MAX_FLUSH_WORK = 1_000_000

let _flushGen = 0
let _flushWork = 0
let _halted = false

function _nodeName(n) {
  return n?._fn?.name || (n?._isDerived ? '<derivation>' : '<anonymous effect>')
}

function _halt(node, kind) {
  _halted = true
  const pending = [..._queue]
  _queue.clear()
  const sample = pending.slice(0, 3).map(_nodeName).join(', ')
  const dropped = pending.length
    ? `The update was abandoned to keep the page responsive and ${pending.length} pending ` +
      `node(s) were dropped. Still pending: ${sample}`
    : 'The update was abandoned to keep the page responsive.'
  if (kind === 'cycle') {
    // A dev build knows the line (`createEffect`'s `loc`) and the write that
    // woke the node last (`_cause`); without them the reader hunts every `$:`.
    let write = node._cause
    // Raw signal writes log no entry, so the chain can lead back to itself
    for (let i = 0; write && !write._isWrite && i < _MAX_NODE_RUNS; i++) write = write._cause
    const at = node._loc ? ` at ${node._loc}` : ''
    const by = write?._isWrite && write.name ? `, last woken by a write to \`${write.name}\`` : ''
    console.error(
      `[Mesa] Update cycle detected — \`${_nodeName(node)}\`${at} ran ${_MAX_NODE_RUNS} times in a ` +
      `single flush${by}, so it is being re-triggered by its own effects. This almost always means ` +
      `two reactive statements write each other's signals, e.g. \`$: a = b + 1\` alongside ` +
      `\`$: b = a + 1\`. ${dropped}`
    )
  } else {
    console.error(
      `[Mesa] Runaway update — one flush ran ${_MAX_FLUSH_WORK} nodes without settling, and no ` +
      `single node repeated, so the graph is growing rather than looping: something reached in ` +
      `this update is creating new effects or memos on every pass. ${dropped}`
    )
  }
}

/**
 * Flush all pending effects synchronously right now.
 * Use in tests or anywhere you need to read reactive state immediately after
 * writing signals outside of a batch() or event handler.
 *
 *   setCount(1)
 *   flushSync()
 *   expect(el.textContent).toBe('1')  // works
 */
export function flushSync() {
  _microtaskPending = false
  _flush()
}

export function createSignal(value, opts) {
  const eq = opts?.equals ?? Object.is
  const self = { _subs: new Set() }
  const read = () => {
    if (_listener) {
      self._subs.add(_listener)
      _listener._deps.add(self)
    }
    return value
  }
  const write = (next, force) => {
    // Direct write — no updater-function pattern. The compiler emits final values
    // directly (count++ → set(sig, get(sig)+1)). Calling function values here would
    // accidentally invoke snippets/callbacks stored in signals.
    //
    // `force` skips the equality guard for ONE write. It exists for the
    // self-assignment idiom `x = x` — "I mutated this in place, notify anyway" —
    // which is otherwise a no-op precisely because the reference is unchanged.
    // Per-write, never per-signal: making a signal always-notify would discard
    // the equality optimization for every ordinary write to it.
    if (!force && eq(value, next)) return false
    if (force) _stampForced(self)
    value = next
    for (const sub of [...self._subs]) sub._notify()
    return true
  }
  // The signal's own node, for `__dev` to read its edges from. Devtools that
  // kept a log of edges beside `_subs` would be a second graph that can drift
  // from the one that actually runs.
  read._src = self
  return [read, write]
}

// `_forcedBy` is the node whose body made the write: a memo passes the write on
// to its readers, and a `$:` is not woken by its own (`FJS-2652`).
function _stampForced(src) {
  src._forcedAt = ++_forceClock
  src._forcedBy = _owner
}

/**
 * Whether a signal `node` has read so far in this run took a forced write
 * (`x = x`) after `clock`, itself or through a memo. An {#each} asks it: `list = [...list]; list = list`
 * in one tick reaches the effect as a new array, and the forced write that
 * followed says its rows were mutated in place all the same (RULE 43).
 */
function forcedSince(node, clock) {
  if (!node || clock === _forceClock) return false
  for (const dep of node._deps) if (dep._forcedAt > clock) return true
  return false
}

/**
 * For an `{#each}` outside this file: called in its effect once the list is
 * read, answers whether a forced write reached it since the last call.
 */
export function forcedWrites() {
  let seen = _forceClock
  return () => {
    const forced = forcedSince(_listener, seen)
    seen = _forceClock
    return forced
  }
}

export function createEffect(fn, opts) {
  const node = _makeNode(fn)
  // User effects — the bodies of `$:` forms — are tagged so the flush can drain
  // them AFTER everything that builds the DOM. Untagged is the default because
  // control flow (ifBlock, keyBlock, awaitBlock…) and render blocks are all
  // DOM-building work and must keep their existing relative order: an ifBlock's
  // condition has to run before the renders inside its branch, or those renders
  // fire against a branch that is about to be disposed. See _flush.
  if (opts && opts.user) node._isUserEffect = true
  // Effects that exist only to move a value through the derivation layer opt
  // into the derived tier, so they settle in the same fixpoint as memos rather
  // than racing the renders and user effects that read what they write.
  if (opts && opts.derived) node._isDerived = true
  // A dev build passes the `$:` line, which the cycle cap names.
  if (opts && opts.loc) node._loc = opts.loc
  // The first run happens here rather than through the flush, and it is where
  // component setup usually lands — a child render, an {#if} branch factory. The
  // error still propagates (a failure during setup is the caller's to see), but
  // the component stacks must not be left stranded on the way out.
  const comps = _compStack.length
  const ctxs = _contextStack.length
  try {
    node._run()
  } catch (e) {
    // The node subscribed to everything it read before the throw and is already
    // on the owner's children, and the throw escapes before the return — so the
    // caller has no disposer for it. Left alone it re-runs a body that has
    // already failed on the next write, and inside a root component nothing
    // ever collects it (`FJS-879`).
    _onReadThrow?.(node, e)
    _disposeNode(node)
    _unwindComponents(comps, ctxs)
    throw e
  }
  return () => _disposeNode(node)
}

/*
 * What Mesa writes into a comment node it owns. The static renderer strips the
 * anchors it finds and cannot otherwise tell one from a comment an author put
 * through `{@html}` — both are Comment nodes and an empty one is what a caller
 * gets from rendering a component to a string and splicing it in (`FJS-906`).
 * Read by `runtime-server.js`'s `isAnchorComment` and by nothing else.
 */
export const ANCHOR_DATA = '$'

/**
 * createRoot(fn) — run `fn` inside an owner scope that ends when you say so.
 *
 * `fn` receives a `dispose` function; whatever it returns is returned. Every
 * effect, memo and block created inside becomes a child of the root, so one
 * `dispose()` tears the whole tree down.
 *
 *   const html = createRoot((dispose) => { … ; dispose(); return out })
 *
 * This is what the top of a lifetime looks like when there is no enclosing
 * effect to own it. Without it a component rendered at the top level parents
 * its effects to nothing: they subscribe to whatever they read and no disposal
 * path can ever reach them. That is unnoticeable in a browser that mounts one
 * app and keeps it, and unbounded in a build tool that renders a thousand pages
 * against the same imported store modules — each page leaves its render effects
 * subscribed, and every later write re-runs all of them against detached DOM.
 *
 * Reads inside the root do NOT subscribe the caller's effect: `_listener` is
 * cleared for the duration. A root is ownership, not tracking.
 */
export function createRoot(fn) {
  const node = {
    _fn: null,
    _deps: new Set(),
    _cleanups: [],
    _children: [],
    _owner: _owner,
    _disposed: false,
    _notify() {},
    _run() {}
  }
  if (_owner) _owner._children.push(node)
  else _roots?.add(node)
  const prevOwner = _owner,
    prevListener = _listener
  const comps = _compStack.length
  const ctxs = _contextStack.length
  _owner = node
  _listener = null
  try {
    return fn(() => _disposeNode(node))
  } catch (e) {
    // A component that threw never reached its pop. A server render runs under
    // no effect and no mount(), so nothing further out unwinds its frames, and
    // every later page read this one's `$context`.
    _unwindComponents(comps, ctxs)
    throw e
  } finally {
    _owner = prevOwner
    _listener = prevListener
  }
}

function _makeNode(fn) {
  const node = {
    _fn: fn,
    _deps: new Set(),
    _cleanups: [],
    _children: [],
    _owner: _owner,
    _disposed: false,
    // An effect node has a body, so its owner's body is what built it and its
    // owner's next run is what replaces it. The inert owner nodes a block
    // creates carry no `_fn` and are managed by that block instead.
    _selfOwned: true,
    _notify() {
      // A `$:` body is woken by what it reads from OUTSIDE itself. A call it
      // makes (`const mine = ++seq`) reads the counter it then writes, which
      // subscribes the body to its own bookkeeping and re-runs it until the
      // cycle guard abandons the update (`FJS-2652`).
      if (this._running && this._isUserEffect) return
      if (_devOn) this._cause = _devCause
      // Woken mid-pass, it is pending for the rest of this pass too. A parent's
      // prop push queues the child's {#if} after the pass was marked, and a
      // snippet inside that branch reading the source directly ran first and
      // read through the value the guard was about to remove (`FJS-4090`).
      if (_flushing) this._pendGen = _pendGen
      _queue.add(this)
      _scheduleFlush()
    },
    _run() {
      // Guard: if this node was disposed while sitting in the flush queue
      // (e.g. an ifBlock branch was torn down between queue snapshot and _run),
      // skip execution entirely. Without this, effects inside a disposed branch
      // can still fire and access null/undefined reactive state → TypeError.
      if (this._disposed) return
      // On re-run: clear reactive subscriptions and previous cleanups so we
      // re-subscribe to the correct signals on this run.
      //
      // Effects this body created ITSELF go with them. The body re-creates
      // them, so keeping the previous run's meant one live child per re-run,
      // all of them subscribed and all of them running — fifty re-runs, fifty
      // stale effects, nothing warning (`FJS-852`).
      //
      // IMPORTANT: do NOT dispose the other _children here.
      //
      // Children (branchNode in ifBlock, blockNode in keyBlock, nested components)
      // are inert owner nodes — no `_fn`, so `_selfOwned` is false — and have
      // their own lifecycle managed by the block that created them:
      //   - ifBlock disposes branchNode when branch changes
      //   - keyBlock calls _remove() → _disposeNode(blockNode) when key changes
      //   - pop_component() disposes the component rootNode on unmount
      //
      // Disposing children in _run() was the bug: when ifBlock's condition effect
      // re-ran (params changed, same branch), it disposed branchNode — which
      // contained ChainRendererInner's keyBlock effect — before the early-return
      // `if (next === current) return` check. The DOM stayed but all effects
      // tracking params inside that branch were permanently gone.
      _pruneOwned(this._children)
      const cleanups = this._cleanups
      this._cleanups = []
      _runCleanups(cleanups)
      // One of them disposed this node; running on would subscribe it again
      if (this._disposed) return
      for (const sig of this._deps) sig._subs.delete(this)
      this._deps.clear()

      const prevL = _listener,
        prevO = _owner,
        prevB = _boundaryMemo
      _listener = this
      _owner = this
      // An effect opened while a derived value computes writes by design
      _boundaryMemo = null
      const run = (this._runs = (this._runs ?? 0) + 1)
      this._running = true
      try {
        const result = this._fn()
        // Return-based cleanup: if the effect fn returns a function, register it
        // as a cleanup that runs before the next execution or on destroy.
        // If it returns a Promise (async handler), wait for resolution — if the
        // resolved value is a function, register it then.
        // Note: for async handlers, cancel-in-flight still requires onCleanup
        // before the first await, since that cleanup must register synchronously.
        if (typeof result === 'function') {
          this._cleanups.push(result)
        } else if (result && typeof result.then === 'function') {
          _lateTeardown(this, result, run)
        }
      } finally {
        this._running = false
        _listener = prevL
        _owner = prevO
        _boundaryMemo = prevB
      }
    }
  }
  if (_owner) _owner._children.push(node)
  return node
}

// A teardown arriving after its run is over — the node disposed, or run again —
// is called now. Stored, it never ran after a dispose, and after a re-run it ran
// beside a later run's (`FJS-1328`).
function _lateTeardown(node, promise, run) {
  promise.then((ret) => {
    if (typeof ret !== 'function') return
    if (node._disposed || node._runs !== run) _safeCall(ret)
    else node._cleanups.push(ret)
  })
}

// The effects a body built itself, before it builds them again. A child's
// cleanup may dispose its siblings, so the list can shrink under the walk.
function _pruneOwned(children) {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]
    if (!child?._selfOwned) continue
    children.splice(i, 1)
    _disposeNode(child, true)
  }
}

// `parentGone`: the caller already emptied or is emptying the owner's `_children`,
// so there is nothing to detach from.
function _disposeNode(node, parentGone) {
  // Children first (inner-to-outer), and the last-built child first: parent
  // cleanups may reference DOM or subscriptions owned by children, and a
  // sibling built later may hold objects on one built earlier — an
  // {@attach} that owns a renderer and the components after it that put
  // geometry on it (`FJS-4176`).
  for (const child of node._children.splice(0).reverse()) _disposeNode(child, true)
  // This node's cleanups run after all children are disposed, LIFO.
  // Taken off the node first: a cleanup may dispose its own node, and would
  // run the same list for ever.
  const cleanups = node._cleanups
  node._cleanups = []
  _runCleanups(cleanups)
  for (const sig of node._deps) sig._subs.delete(node)
  node._deps.clear()
  // Mark as disposed so _run() can skip it if already in the pending snapshot.
  // _queue.delete() alone is insufficient because _flush() snapshots the queue
  // with [..._queue] then clears it before running nodes — by the time
  // _disposeNode is called from inside a running effect, the node is in the
  // snapshot array, not in _queue, so _queue.delete() is a no-op.
  node._disposed = true
  _queue.delete(node)
  _roots?.delete(node)
  if (node._owner && !parentGone) _remove(node._owner._children, node)
}

/**
 * trackOwners() — start counting live owner nodes; returns the counter.
 *
 * A leak gate that reads heap bytes fails open: Chrome frees ~3.5 MB of its own
 * at a moment no collection controls, and a small leak hides behind it
 * (`FJS-3550`). Owner nodes are a count: after a mount is destroyed or a list
 * cleared, the nodes reachable from a live root are the ones nothing disposed.
 * Call it before the first `createRoot` — it tracks the roots made after it —
 * and read the counter whenever. Costs one null check per root until called.
 */
export function trackOwners() {
  const roots = (_roots = new Set())
  return () => {
    let n = 0
    const todo = [...roots]
    while (todo.length) {
      const node = todo.pop()
      n++
      todo.push(...node._children)
    }
    return n
  }
}

/**
 * A memo whose value can also be written: `$: name = expr`. The last write in
 * program order wins, and a dependency moving is a write (RULE 14a) — so a
 * manual value holds until a dependency moves after it.
 *
 * One node rather than a signal fed by a memo: with two, a read or a write
 * between a dependency moving and the flush saw the half the flush had not
 * reached.
 *
 *   $: selected = items[0]   →  createWritableSignal(() => items()[0])
 *
 * @param {Function} fn  Derivation function (same as createMemo)
 * @param {object}  [opts]  { equals? }
 * @returns {[readFn, writeFn]}
 */
export function createWritableSignal(fn, opts) {
  const read = createMemo(fn, { ...opts, writable: true, late: true })
  // Computed where it is declared, and an effect declared around it must not
  // subscribe.
  untrack(read)
  return [read, read._write]
}

export function createMemo(fn, opts) {
  const eq = opts?.equals ?? Object.is
  let value
  const writable = !!opts?.writable
  let dirty = true
  // Something upstream of a dependency moved, and whether our dependency did is
  // not known until it recomputes. Set by the write, so a read before the flush
  // asks rather than serving a value older than its own source.
  let check = false
  let computed = false // has fn() ever run?
  let seenForce = 0    // `_forceClock` as of the last computation
  // What the last recompute threw, held until a dependency moves. `dirty` stays
  // set after a throw, and `_notify` reads a set `dirty` as "already queued" —
  // without this the memo was never queued again and every consumer kept the
  // last good value (`FJS-1325`). A read while it is held throws it again
  // rather than running `fn` once per reader.
  const NONE = {}
  let error = NONE
  // A reader pulled a throw and holds no value, so the next success is owed
  // to them even where `eq` calls it unchanged.
  let owed = false
  const ownSubs = new Set()

  const _tell = (except) => {
    for (const sub of [...ownSubs]) if (sub !== except) sub._notify()
  }

  // Recompute now, and tell the readers if the value moved. Told here rather
  // than from _run: a reader that pulls its own fresh value before the flush
  // must not be marked dirty again by it, or a `const` builds its object twice.
  //
  // `dirty` is cleared BEFORE fn() runs, not after. A write to one of our own
  // dependencies from inside fn() has to be able to mark us dirty again —
  // clearing afterwards erased that invalidation, and since _notify early-returns
  // while dirty is set, nothing had been propagated either. The memo then served
  // a value computed from pre-write state forever, while direct subscribers of
  // the same signal saw the new one.
  //
  // The memo is also the OWNER while fn() runs. A handle built in the body —
  // `const list = blocks.tethered({ where: { pageId } })` over a prop — opens an
  // effect or registers a teardown, and left on the ambient owner those went to
  // whichever effect happened to read first, usually a render, whose next run
  // pruned them as its own: the list heard one announcement and presence left
  // its room in the tick it joined (`FJS-1747`). So what the previous
  // computation built is torn down here, as an effect's re-run does.
  const _recompute = () => {
    _pruneOwned(memoNode._children)
    for (let i = memoNode._cleanups.length - 1; i >= 0; i--) _safeCall(memoNode._cleanups[i])
    memoNode._cleanups = []
    for (const sig of memoNode._deps) sig._subs.delete(memoNode)
    memoNode._deps.clear()
    const prevL = _listener,
      prevO = _owner
    _listener = memoNode
    _owner = memoNode
    dirty = false
    let next
    try {
      next = fn()
    } catch (e) {
      dirty = true
      error = e
      owed = !writable
      return
    } finally {
      _listener = prevL
      _owner = prevO
    }
    // A forced write (`x = x`) behind this value is one behind the memo too: an
    // {#each} over `const open = rows.filter(…)` asks for it, and a reader of
    // `const first = rows[0]` holds the object that was mutated.
    for (const dep of memoNode._deps) if (dep._forcedAt > memoSignal._forcedAt) {
      memoSignal._forcedAt = dep._forcedAt
      memoSignal._forcedBy = dep._forcedBy
    }
    const forced = memoSignal._forcedAt > seenForce
    seenForce = _forceClock
    const first = !computed
    computed = true
    // On a FIRST computation there is nothing to have moved away from, unless a
    // throw is owed an answer. On later runs a truthy `eq` keeps the existing
    // value rather than the new one — for a custom comparator that is the
    // point, the old identity is the stable one.
    if (owed || (!first && !eq(value, next))) {
      owed = false
      value = next
      return _tell()
    }
    if (first) {
      value = next
      return
    }
    if (!forced || value !== next || next === null || typeof next !== 'object') return
    const by = memoSignal._forcedBy
    _tell(by?._isUserEffect ? by : null)
  }

  // Bring the value up to date, leaving a throw in `error`.
  const _refresh = () => {
    if (check) {
      check = false
      if (!dirty || error !== NONE) for (const dep of memoNode._deps) {
        // A dependency that moved has marked us dirty. In read order, stopping
        // at the first: `ok ? v : 0` must not compute a `v` that `ok` guards.
        if (dep._node?._refresh()) {
          dirty = true
          error = NONE
        }
        if (dirty && error === NONE) break
      }
    }
    if (dirty && error === NONE) _recompute()
    return error !== NONE
  }

  const memoNode = {
    _deps: new Set(),
    _cleanups: [],
    _children: [],
    _owner: _owner,
    _isDerived: true,
    _writable: writable,
    _disposed: false,
    _refresh,
    // Every derivation downstream of a marked one is marked, since clearing the
    // mark clears it upstream first, so the walk stops at the first.
    _mark() {
      if (check) return
      check = true
      for (const sub of ownSubs) sub._mark?.()
    },
    // Created by the body of whatever owns it, so that owner's re-run replaces
    // it. Unset, each re-run of an effect that built a memo left one more
    // subscribed to its sources (`FJS-1327`).
    _selfOwned: true,
    // A dependency moved. Queue ourselves, but do NOT touch ownSubs yet.
    // Whether consumers need to re-run is not knowable until fn() has run and
    // the result has been compared — and suppressing that re-run when the
    // derivation lands on the same value is the entire purpose of a memo.
    // Notifying from here instead made every `const` derivation a pass-through:
    // it cached the value but could never cut off propagation, so a memo like
    // `count > 0` re-rendered every consumer on each increment.
    _notify() {
      if ((dirty && error === NONE) || this._disposed) return
      if (_devOn) this._cause = _devCause
      if (_flushing) _derivedWoken = true
      error = NONE
      dirty = true
      for (const sub of ownSubs) sub._mark?.()
      _queue.add(this)
      _scheduleFlush()
    },
    _run() {
      if (this._disposed) return
      // Nobody is listening. Stay lazy: leave `dirty` set so the next read
      // recomputes on demand. Without this, a memo whose only consumer was
      // torn down — or one only ever read outside a reactive scope — would
      // recompute on every dependency change for the life of the page. A
      // `$: name = expr` is a statement, and runs whether or not it is read.
      if (ownSubs.size === 0 && !writable) return
      // Readers are not woken by a throw: they keep the last good value, and
      // the ones inside a boundary are replaced by its `failed`.
      if (!dirty || !_refresh()) return
      if (writable) _raise(this, error)
      else _raiseToReaders(ownSubs, error)
    }
  }
  if (_owner) _owner._children.push(memoNode)
  const memoSignal = { _subs: ownSubs, _node: memoNode, _forcedAt: 0, _forcedBy: null }
  memoNode._out = memoSignal
  let warnedDisposed = false
  const read = () => {
    // A clean memo past its owner's teardown serves its last value, looking live.
    // `late` is a value something may rightly read then: a `$: name = expr`, as a
    // `let` is, and the handler of the `change` a focused control sends as it goes.
    if (memoNode._disposed && !opts?.late && !warnedDisposed && !_tearing) {
      warnedDisposed = true
      console.warn('[Mesa] memo read after its owner was disposed; it serves a stale value')
    }
    // Still a pull: a read that arrives before the flush reaches us recomputes
    // on demand. Before subscribing, so the reader is not told of the move it
    // is reading.
    if (dirty || check) _refresh()
    if (_listener) {
      ownSubs.add(_listener)
      _listener._deps.add(memoSignal)
    }
    if (error !== NONE && !(writable && computed)) throw error
    return value
  }
  if (writable) read._write = (next, force) => {
    // Settle what moved before this write first: it subscribes to what the
    // derivation reads now, and the flush then has nothing to put over `next`.
    // A throw there computed a value nobody will see.
    if (dirty || check) _refresh()
    dirty = false
    error = NONE
    if (!force && eq(value, next)) return false
    if (force) _stampForced(memoSignal)
    value = next
    _tell()
    return true
  }
  read._src = memoSignal
  return read
}

// ─── createKeyedEquals ──────────────────────────────────────────────────────
//
// `const isSelected = createKeyedEquals(() => selected)` answers
// `isSelected(key)` as `key === selected`, and subscribes the reader to that KEY
// rather than to `selected`. A write then wakes the readers of the old value and
// of the new one, where a plain comparison woke every reader: a thousand rows
// comparing `selected === row.id` re-ran a thousand effects to move one class
// (`FJS-1332`). The compiler emits one of these for that shape inside an
// `{#each}`, so an author who writes the comparison never meets the name.
//
// A reader subscribes to a bucket, a `{ _subs }` source like any other, so the
// ordinary unsubscribe paths — a re-run, a memo recompute, a dispose — reach it.
// The bucket leaves the map when its last reader goes; without that, a list
// replaced wholesale leaves one empty bucket per key it ever showed.
//
// Buckets are a Map, so keys are grouped by SameValueZero, which is looser than
// `===` only at NaN. Waking a NaN reader that did not need it is harmless: the
// answer is recomputed with `===`, and the map only decides who is asked.
class KeyedSubs extends Set {
  constructor(buckets, key) { super(); this._buckets = buckets; this._key = key }
  delete(node) {
    const had = super.delete(node)
    if (this.size === 0 && this._buckets.get(this._key)?._subs === this) this._buckets.delete(this._key)
    return had
  }
}

// A source that throws is an error only for a reader that asks. The compiler
// builds this beside the block, outside any `{#if sel}` around the comparison,
// so `sel.id` runs on a null `sel` that no row reads. The throw is held as a
// value and thrown again at the read.
export function createKeyedEquals(source) {
  const THREW = {}
  let error
  const current = createMemo(() => {
    try { return source() } catch (e) { error = e; return THREW }
  })
  const buckets = new Map()
  let prev
  let seen = false
  // Derived tier, so the readers it wakes are queued in the same flush as the
  // write and run with the renders.
  createEffect(() => {
    const next = current()
    if (!seen) { seen = true; prev = next; return }
    if (Object.is(next, prev)) return
    // Into a throw or out of one the answer changes for every reader.
    const woke = next === THREW || prev === THREW
      ? [...buckets.values()]
      : [buckets.get(prev), buckets.get(next)]
    prev = next
    for (const b of woke) if (b) for (const sub of [...b._subs]) sub._notify()
  }, { derived: true })
  return (key) => {
    if (_listener) {
      let b = buckets.get(key)
      if (!b) { b = { _subs: new KeyedSubs(buckets, key) }; buckets.set(key, b) }
      b._subs.add(_listener)
      _listener._deps.add(b)
    }
    // Read live rather than from `prev`: a handler that writes and then asks
    // before the flush must see its own write.
    const now = untrack(current)
    if (now === THREW) throw error
    return key === now
  }
}

export function batch(fn) {
  if (_batching) return fn()
  _batching = true
  try {
    fn()
  } finally {
    _batching = false
    // Synchronous flush — so callers can read updated DOM/state right away.
    // The microtask that may have been scheduled inside fn() is cancelled by
    // _flush() setting _microtaskPending = false before it fires.
    _flush()
  }
}

export function tick(fn) {
  fn && _resolved.then(fn)
  return _resolved
}

// A call a template binding writes is a boundary (`FJS-D2372`): its receiver
// and arguments were read where the binding stands, so a property read off
// its result still tracks, and only the callee's body must not subscribe.
//
// A watched object handed to the call is one of those reads: `{fmt(cart)}` and
// `{Object.keys(store).length}` name it and no property of it, so nothing else
// would subscribe the binding to its watch.
function _readWatched(v) {
  const entry = _listener && v !== null && typeof v === 'object' && _proxyTarget.get(v)
  if (entry) for (const n of entry.nodes) _watchSubscribe(n)
}

export function call(fn, ...args) {
  args.forEach(_readWatched)
  return _boundary(() => fn(...args))
}

export function callMethod(target, key, ...args) {
  _readWatched(target)
  args.forEach(_readWatched)
  return _boundary(() => target[key](...args))
}

export function construct(C, ...args) {
  args.forEach(_readWatched)
  return _boundary(() => new C(...args))
}

// An imported helper's body is opaque to the compiler, so a signal it reads
// that the binding does not name is a binding that never updates on it
// (`FJS-D2383`). Only a dev build emits these calls, so the check is not in a
// production bundle.
export function importCall(site, name, fn, ...args) {
  args.forEach(_readWatched)
  return _devOn ? _probed(site, name, () => fn(...args)) : _boundary(() => fn(...args))
}

export function importMethod(site, name, target, key, ...args) {
  _readWatched(target)
  args.forEach(_readWatched)
  return _devOn ? _probed(site, name, () => target[key](...args)) : _boundary(() => target[key](...args))
}

const _probeWarned = new Set()
const _droppedWarned = new Set()

/* An imported call's reads, gathered by standing in as the listener: the
 * binding's own reads are known only once it finishes, since `{fmt(x) + y}`
 * reads `y` after the call, so the check waits for that. A watched path the
 * helper reads subscribes through the proxy like any other read, and is
 * named by its path. The stand-in carries the memo the call runs inside, so
 * a write there is still refused under that memo's name (`FJS-D1367`).
 */
function _probed(site, name, fn) {
  const node = _listener
  const probe = { _deps: new Set(), _notify() {} }
  try {
    return _boundary(() => {
      probe._out = _boundaryMemo?._out
      const prev = _listener
      _listener = probe
      try { return fn() } finally { _listener = prev }
    })
  } finally {
    const reads = probe._deps
    for (const s of reads) s._subs.delete(probe)
    if (reads.size && !_probeWarned.has(site)) {
      if (node) queueMicrotask(() => { if (!node._disposed) _warnProbe(site, name, reads, node._deps) })
      else _warnProbe(site, name, reads, null)
    }
  }
}

// A write beneath a watched path fires every watch above it, so a binding
// that names `page.params` re-runs when `page.params.id` changes: warning that
// a helper's read of the child was missed sent people to fix a binding that
// worked. Only an ancestor on the same store counts; a sibling or a child of
// the read does not see every write the helper's read does.
function _namedAbove(s, named) {
  if (!named) return false
  for (let n = s._watchNode?.parent; n; n = n.parent) if (n.sig && named.has(n.sig.read._src)) return true
  return false
}

function _warnProbe(site, name, reads, named) {
  const missed = [...reads].filter((s) => !s._arm && !named?.has(s) && !_namedAbove(s, named))
  if (!missed.length || _probeWarned.has(site)) return
  _probeWarned.add(site)
  const names = [...new Set(missed.map((s) => __dev._bySrc.get(s)?.name ?? s._watchPath).filter(Boolean))].map((n) => `'${n}'`)
  const unnamed = missed.filter((s) => !__dev._bySrc.has(s) && !s._watchPath).length
  const what = [...names, ...(unnamed ? [`${unnamed === 1 ? 'a signal' : `${unnamed} signals`} with no name here`] : [])]
  const list = what.length < 2 ? what[0] : `${what.slice(0, -1).join(', ')} or ${what.at(-1)}`
  const one = missed.length === 1
  console.warn(
    `[Mesa] ${site} will not re-run when ${list} changes: the imported '${name}' read ${one ? 'it' : 'them'}, and a function's body is not tracked. ` +
    `Pass ${one ? 'it' : 'them'} to '${name}' as ${one ? 'an argument' : 'arguments'}, or name ${one ? 'it' : 'them'} in the expression.`
  )
}

/* A derived `const` holding a connection, a subscription or a controller
 * is created again on each change of what it names, and nothing closes the
 * one it replaced: a leak no test sees until the page has run for a while.
 */
function _watchDropped(memo, name) {
  let seen = false
  let last
  const read = () => {
    const value = memo()
    if (seen && value !== last && last != null && (typeof last === 'object' || typeof last === 'function') && !_droppedWarned.has(name)) {
      const closer = ['destroy', 'dispose', 'close', 'disconnect', 'unsubscribe', 'abort'].find((k) => typeof last[k] === 'function')
      if (closer) {
        _droppedWarned.add(name)
        const deps = [...new Set([...(memo._src?._node?._deps ?? [])].map((s) => __dev._bySrc.get(s)?.name).filter(Boolean))]
        const on = deps.length ? deps.map((d) => `'${d}'`).join(deps.length === 2 ? ' or ' : ', ') : 'what it names'
        const watch = deps.length ? deps.join(', ') : '…'
        console.warn(
          `[Mesa] 'const ${name}' was derived again when ${on} changed, and the value it replaced has '${closer}()', which nothing called: the old one leaked. ` +
          `Declare it with \`var\` to create it once, or create it in \`$: ${watch}, () => { … return () => ${name}.${closer}() }\`, which closes each one before the next.`
        )
      }
    }
    seen = true
    last = value
    return value
  }
  read._src = memo._src
  return read
}

// A dev build registers a derived `const` through here rather than `__dev.r`,
// so the check and its message are not in a production bundle.
export function __devDerived(sig, name) {
  __dev.r(sig, name, 'derived')
  if (sig?._isMemo) sig._memo = _watchDropped(sig._memo, name)
}

// The memo a boundary call runs inside, in a dev build: untracked is not
// outside it, and a write the callee makes there is still the bug
// `_refuseMemoWrite` names.
let _boundaryMemo = null
function _boundary(fn) {
  if (!_devOn || !_listener?._out) return untrack(fn)
  const prev = _boundaryMemo
  _boundaryMemo = _listener
  try {
    return untrack(fn)
  } finally {
    _boundaryMemo = prev
  }
}

export function untrack(fn) {
  const prev = _listener
  _listener = null
  try {
    return fn()
  } finally {
    _listener = prev
  }
}

export function onCleanup(fn) {
  if (_owner) { _owner._cleanups.push(fn); return }

  // No owner — the callback is dropped. This happens when onCleanup (or
  // onDestroy, which forwards here) is called outside component setup and
  // outside any effect: at module scope, after an `await`, or inside a
  // callback that ran later. Silently discarding teardown is how subscriptions
  // and timers leak for the lifetime of the page, so say so.
  //
  // Reactive code outside a component is supported but deliberately
  // unadvertised — createEffect works there and returns a disposer, and nested
  // effects are owned by it. If you need cleanup at module scope, that effect
  // is the owner you're missing.
  if (typeof console !== 'undefined' && console.warn) {
    console.warn(
      '[Mesa] onCleanup() called with no owning scope — the callback will never run. ' +
      'Call it during component setup, or inside a createEffect() whose disposer you keep.'
    )
  }
}
let _mountList = null // onMount callbacks collected during component init
let _propRegistry = null // prop signal map collected during component init
let _exportRegistry = null // `export function` methods collected during component init
export function onMount(fn) {
  if (!_isClient) return // Rule 19: onMount is a no-op on server
  if (_mountList) _mountList.push(fn)
  else _resolved.then(fn)
}
export function onDestroy(fn) {
  onCleanup(fn)
}

// `$.measure`, `$.viewport` and `$.focus`, the DOM's answer. A phone answers
// by callback (`runtime-native.js`), so the browser answers a Promise too: code
// that reads a rect synchronously would pass here and find nothing on a phone.
// Each target's runtime exports the same three, and the door takes the target's.

/** The box `el` occupies, as `{ left, top, right, bottom, width, height }`.
 *  No node answers `null`, as `el?.getBoundingClientRect()` would. */
export function measure(el) {
  if (!el) return Promise.resolve(null)
  const { left, top, right, bottom, width, height } = el.getBoundingClientRect()
  return Promise.resolve({ left, top, right, bottom, width, height })
}

/** The area a `position: fixed` box is placed against, as `{ width, height }`
 *  in the units `measure` answers. */
export function viewport() {
  return Promise.resolve({ width: window.innerWidth, height: window.innerHeight })
}

/** Move focus to `el`. No node does nothing, as `el?.focus()` would. */
export function focus(el) {
  el?.focus()
  return Promise.resolve()
}

// A component's mount callbacks run a microtask after it is built, and it can
// be destroyed in between — an `{#if}` opened and closed in one flush. Run
// anyway, a callback opens a socket or listener nothing will dispose
// (`FJS-1335`). Answers whether the component is still there.
//
// The component owns what a callback registers: with no owner here, an
// `$.onDestroy` or effect inside `$.onMount` outlives it (`FJS-4697`).
function _runMounts(rootNode, mountList) {
  for (const fn of mountList) {
    if (rootNode._disposed) return false
    const prevOwner = _owner
    _owner = rootNode
    const result = _safeCall(fn)
    _owner = prevOwner
    if (typeof result === 'function') rootNode._cleanups.push(result)
    else if (typeof result?.then === 'function') _lateTeardown(rootNode, result)
    // The callback destroyed its own component, so what it registered after
    // that is on a root nothing disposes again.
    if (rootNode._disposed) _disposeNode(rootNode, true)
  }
  return !rootNode._disposed
}

const _contextStack = []

/**
 * context.key = expr  — provide a reactive getter for `key` in this component's
 * context slot. Descendants can read it via contextRead('key').
 *
 * The getter is a function () => currentValue, typically a signal getter so that
 * consumers auto-subscribe when they call it inside a reactive scope.
 *
 * @param {string}   key     String key identifying this context value
 * @param {Function} getter  () => value  — reactive getter
 */
export function contextProvide(key, getter) {
  const map = _contextStack[_contextStack.length - 1]
  if (map) map.set('$$ctx$$' + key, getter)
}

/**
 * context.key read — walk the context stack (from nearest ancestor outward)
 * and return the getter registered for `key`, or null if none found.
 *
 * The returned getter is a reactive function — calling it inside an effect or
 * memo auto-subscribes to the provider's signal.
 *
 * @param {string} key
 * @returns {Function|null}
 */
export function contextRead(key) {
  const k = '$$ctx$$' + key
  // Walk from innermost (top-1, skip current component's own map) outward.
  // The current component's map is _contextStack[length-1]. Its ancestors
  // are below it. We skip index length-1 because a component shouldn't
  // consume its own provides.
  for (let i = _contextStack.length - 2; i >= 0; i--) {
    if (_contextStack[i].has(k)) return _contextStack[i].get(k)
  }
  _warnIslandContextMiss(key)
  return null
}

// An island is replaced, not hydrated (FJS-4313): a provider above it on the
// server page is not above it on the client, so its read is undefined here
// while the prerendered markup showed the value. A miss elsewhere can be an
// optional context and stays quiet. Once per island and key.
const ISLAND_ROOT = Symbol('mesa.islandRoot')
const _warnedIslandMiss = new Set()
function _warnIslandContextMiss(key) {
  if (typeof console === 'undefined' || !console.warn) return
  let island = null
  for (let i = _contextStack.length - 1; i >= 0 && island === null; i--) {
    if (_contextStack[i].has(ISLAND_ROOT)) island = _contextStack[i].get(ISLAND_ROOT)
  }
  if (island === null || _warnedIslandMiss.has(island + '\0' + key)) return
  _warnedIslandMiss.add(island + '\0' + key)
  console.warn(
    `[Mesa] island <${island}> read $context.${key}, which no client provider answers: ` +
    `an island mounts with its props alone. Pass it as a prop or provide it inside.`
  )
}

// The imperative `$context.use(key)` / `.provide(key, getter)` — the same
// string-keyed slots `$context.key` compiles to.
export const context = { use: contextRead, provide: contextProvide }

/**
 * Capture the context stack as it stands NOW, for reinstating later.
 *
 * `_contextStack` is synchronous setup-time state: a component pushes its map,
 * runs `init`, pops. That works while everything a component renders is built
 * inside `init` — and every block that can create content LATER breaks it. An
 * `{#if}` that flips, an `{#each}` row that arrives, an `{#await}` that
 * resolves, a portal: each instantiates its content from inside a reactive
 * effect, by which time the stack has unwound to the flush's depth, so a
 * `context` read in there walks a stack the provider is no longer on and
 * finds nothing.
 *
 * What that cost, measured: every compound component whose parts live behind a
 * conditional. `<DropdownMenu>` provides `close()` and renders its items inside
 * `{#if open}`, so `DropdownItem` read `undefined` and **choosing an item never
 * closed the menu** — the component's whole documented contract, silent because
 * the optional call simply did nothing.
 *
 * Capture where the block is DECLARED (component setup, stack correct) and
 * reinstate around every later instantiation. The array is mutated in place
 * rather than reassigned: it is a module-level `const` that other functions
 * close over.
 *
 * @returns {(fn: Function) => any} run `fn` with the captured stack installed
 */
export function captureContext() {
  const frames = _contextStack.slice()
  return (fn) => {
    const saved = _contextStack.splice(0, _contextStack.length, ...frames)
    try {
      return fn()
    } finally {
      _contextStack.splice(0, _contextStack.length, ...saved)
    }
  }
}

const _CACHE_MAX = 500
const _templateCache = new Map(),
  _templateCacheSvg = new Map()
function _cachePut(cache, key, value) {
  if (cache.size >= _CACHE_MAX) cache.delete(cache.keys().next().value)
  cache.set(key, value)
}

export function htmlToFragment(html, option, clean) {
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: htmlToFragment() called in a non-browser environment. ' +
        'Use the Mesa SSR compiler target which emits string concatenation instead of DOM calls.'
    )
  // `option & 2` and `clean` each change the parsed shape, so both are in the key:
  // a fragment handed an element's entry walks past its end and throws at mount.
  const key = ((option & 2) | !!clean) + html
  let result = _templateCache.get(key)
  if (!result) {
    const t = document.createElement('template')
    t.innerHTML = html.replace(/<>/g, `<!--${ANCHOR_DATA}-->`)
    result = t.content
    if (clean) {
      const it = document.createNodeIterator(result, NodeFilter.SHOW_COMMENT)
      let n
      while ((n = it.nextNode())) {
        if (!n.nodeValue) n.parentNode.replaceChild(document.createTextNode(''), n)
      }
    }
    if (!(option & 2) && result.firstChild === result.lastChild) result = result.firstChild
    _cachePut(_templateCache, key, result)
  }
  return option & 1 ? result.cloneNode(true) : result
}

export const htmlToFragmentClean = (html, option) => htmlToFragment(html, option, true)

// One element is handed back as itself, as `htmlToFragment` does: a component
// whose root is an <svg> child binds to it.
export function svgToFragment(content, option) {
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: svgToFragment() called in a non-browser environment. ' +
        'Use the Mesa SSR compiler target.'
    )
  const key = (option & 2) + content
  if (_templateCacheSvg.has(key)) return _templateCacheSvg.get(key).cloneNode(true)
  const t = document.createElement('template')
  t.innerHTML = `<svg>${content}</svg>`
  const all = document.createDocumentFragment()
  const svg = t.content.firstChild
  while (svg.firstChild) all.appendChild(svg.firstChild)
  const lone = !(option & 2) && all.firstChild && all.firstChild === all.lastChild
  const result = lone ? all.firstChild : all
  _cachePut(_templateCacheSvg, key, result)
  return result.cloneNode(true)
}

export const createTextNode = (text) => {
  if (!_isBrowser)
    throw new Error('@frontierjs/mesa-runtime: createTextNode() called in a non-browser environment.')
  return document.createTextNode(text)
}
export const insertAfter = (anchor, node) =>
  anchor.parentNode.insertBefore(node, anchor.nextSibling)
export const iterNodes = (first, last, fn) => {
  let next
  while (first) {
    next = first.nextSibling
    fn(first)
    if (first === last) break
    first = next
  }
}
export const removeElements = (first, last) => iterNodes(first, last, (n) => n.remove())

/**
 * Remove live siblings from `from` (inclusive) up to but not including `stop`
 * (null = to the end of the parent).
 *
 * This is how every block that owns a DOM *range* must remove it. Holding the
 * range's first and last nodes does not survive an inner block editing its own
 * content: inner blocks insert before their anchor, so when that anchor is the
 * outer range's first node, everything the inner block renders lands *outside*
 * the recorded range and is left on screen forever. Walking from a marker the
 * outer block owns to a stop node it also owns has no such hole.
 */
const _removeRange = (from, stop) => {
  for (const n of _range(from, stop)) n.remove()
}
const _range = (from, stop) => {
  const nodes = []
  for (let n = from; n && n !== stop; n = n.nextSibling) nodes.push(n)
  return nodes
}

// ── Exits ─────────────────────────────────────────────────────────────────────
// An {@attach} whose cleanup answers a promise keeps its element on screen until
// it settles. Every block takes its content out through `_leave`, so an exit
// plays wherever the element sits. The content's owner is disposed first and at
// once: what stays is drawn DOM with nothing subscribed.

let _exits = null   // [element, promise] of each exit begun by the dispose under way
let _leaving = 0    // nodes still on screen waiting on one

/** Run `dispose` and answer the exits it began. An outer block's list is shared,
 *  or a block inside it would take an exit the outer one must wait on too. */
const _exitsOf = (dispose) => {
  const outer = _exits
  const exits = _exits ??= []
  try { dispose() } finally { _exits = outer }
  return exits
}

/** Take `nodes` out, each held in place until the exits under it settle. In
 *  place, because a node taken out and put back starts no CSS transition. */
const _takeOut = (nodes, exits) => {
  const held = new Map()
  const own = exits.length && new Set(nodes)
  for (const [el, done] of exits) {
    let n = el
    while (n && !own.has(n)) n = n.parentNode
    if (n) held.set(n, [...(held.get(n) ?? []), done])
  }
  for (const n of nodes) {
    if (!held.has(n)) { n.remove(); continue }
    // Its handlers are gone, so it takes no press and no focus while it leaves
    n.inert = true
    _leaving++
    Promise.allSettled(held.get(n)).then(() => { _leaving--; n.remove() })
  }
}

/** Dispose `owner` and take the siblings from `from` up to `stop` out. Listed
 *  before the dispose: a cleanup that removes a node would end the walk early. */
const _leave = (owner, from, stop) => {
  const nodes = _range(from, stop)
  _takeOut(nodes, _exitsOf(() => { if (owner) _disposeNode(owner) }))
}

/**
 * Bound a block's DOM so its recorded [first, last] range cannot be escaped.
 * Returns [dom, first, last].
 *
 * {#each} rows and the {:else} block are removed by node range rather than by
 * the marker walk above, because rows interleave with one another and each one
 * needs its own bounds. The one way content escapes such a range is an inner
 * block whose anchor is the range's *first* node — inner blocks insert before
 * their anchor, so their content lands ahead of `first` and survives removal.
 * Anchors are always comments, so prepending a marker when the first node is a
 * comment closes that hole, and costs nothing for ordinary rows, whose first
 * node is an element or a text node.
 */
const _guardRange = (dom) => {
  if (!dom) return [dom, null, null]
  const isFrag = dom.nodeType === Node.DOCUMENT_FRAGMENT_NODE
  // Capture first/last BEFORE any insertion — fragments empty once inserted.
  let first  = isFrag ? dom.firstChild : dom
  const last = isFrag ? dom.lastChild  : dom
  if (first && first.nodeType === 8 /* COMMENT_NODE */) {
    const marker = document.createComment(ANCHOR_DATA)
    if (isFrag) {
      dom.insertBefore(marker, first)
    } else {
      const frag = document.createDocumentFragment()
      frag.appendChild(marker)
      frag.appendChild(dom)
      dom = frag
    }
    first = marker
  }
  return [dom, first, last]
}
// ── Style injection ───────────────────────────────────────────────────────────
// A component's styles go where the tree it renders into can see them: the
// shadow root a `mount({ root })` named, else document.head. The root rides on
// the context stack, which every later-instantiating block captures, so a
// component an `{#if}` creates long after mount still finds it. A registry
// every mount shared sent a page's components into the one shadow root on it,
// and left document.head without them (FJS-4269: an editor on a page, both on
// one runtime chunk).
// Uses adoptedStyleSheets when available, on the document and on a shadow root
// alike, with a <style> tag fallback for older environments.

const _styleRoots = new Map()    // styleRoot → Set<id> (already-injected style ids)
// WebKit collects a sheet's JS object while the document still applies the sheet, and
// `__mesaId` goes with it: the next instance adopts the CSS again, restyling the whole
// page, and the list grows for as long as the page is open. A reference here keeps it.
const _heldSheets = new Set()
const STYLE_ROOT  = Symbol('mesa.styleRoot')

function _styleRootHere() {
  for (let i = _contextStack.length - 1; i >= 0; i--) {
    if (_contextStack[i].has(STYLE_ROOT)) return _contextStack[i].get(STYLE_ROOT)
  }
  return null
}

export const addStyles = (id, css) => {
  if (!_isBrowser) return
  const root = _styleRootHere()
  const ids  = root && _styleRoots.get(root)
  if (ids) {
    if (ids.has(id)) return
    ids.add(id)
    _injectStyle(root, id, css)
    return
  }
  // A prerendered page links its components' CSS and names their ids on the
  // link (Sierra's `wrapDocument`); adopting a second copy would outrank every
  // stylesheet linked after it.
  if (document.head.querySelector(`style#${id}, link[data-mesa-styles~="${id}"]`)) return
  _injectStyle(document.head, id, css)
}

function _injectStyle(target, id, css) {
  // A constructed sheet is not gated by CSP `style-src`; an appended <style>
  // element is, so an app under `default-src 'self'` (FJS-D1192) renders
  // unstyled with only the page's securitypolicyviolation to say why. The
  // document adopts the sheet exactly as a shadow root does.
  const owner = target instanceof ShadowRoot ? target : (target === document.head ? document : null)
  if (owner && typeof CSSStyleSheet !== 'undefined' && owner.adoptedStyleSheets) {
    // Asked before a sheet is made: every INSTANCE comes through here, and parsing
    // the CSS again for each row of a list is most of what the row costs.
    if (owner.adoptedStyleSheets.some(s => s.__mesaId === id)) return
    try {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(css)
      sheet.__mesaId = id
      _heldSheets.add(sheet)
      owner.adoptedStyleSheets = [...owner.adoptedStyleSheets, sheet]
      return
    } catch { /* fall through to <style> tag */ }
  }
  // Fallback: <style> tag — an engine without constructable sheets
  if (target.querySelector?.(`style#${id}`)) return
  const el = document.createElement('style')
  el.id = id
  el.textContent = css
  target.appendChild(el)
}

const _hotStyles = new Map()   // dev module → the css id it places

/**
 * A dev module names the css it places, and an edit's new id takes the old
 * sheet off every root: with both on the page, what the edit removed would go
 * on applying. Two components with the same CSS share an id, so one another
 * module still places stays.
 */
export function hotStyles(module, id) {
  const old = _hotStyles.get(module)
  _hotStyles.set(module, id)
  if (!old || old === id || [..._hotStyles.values()].includes(old)) return
  for (const root of [document, ..._styleRoots.keys()]) {
    _styleRoots.get(root)?.delete(old)
    if (root.adoptedStyleSheets) root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s.__mesaId !== old)
    root.querySelector(`style#${old}`)?.remove()
  }
  for (const s of _heldSheets) if (s.__mesaId === old) _heldSheets.delete(s)
}

/**
 * Register a shadow root to receive component styles.
 * Called by mount() when a styleRoot option is provided.
 * Returns a cleanup fn that removes all injected styles on destroy.
 */
export function _registerStyleRoot(root) {
  if (!root) return () => {}
  let held = _styleRoots.get(root)
  if (!held) _styleRoots.set(root, (held = new Set()))
  held.uses = (held.uses ?? 0) + 1
  return () => {
    const ids = _styleRoots.get(root)
    // A second mount into the root still draws with these
    if (ids && --ids.uses > 0) return
    if (ids) {
      // Remove adoptedStyleSheets we added
      if (root instanceof ShadowRoot) {
        root.adoptedStyleSheets = root.adoptedStyleSheets.filter(s => {
          if (!ids.has(s.__mesaId)) return true
          _heldSheets.delete(s)
          return false
        })
      } else {
        for (const id of ids) root.querySelector(`style#${id}`)?.remove()
      }
    }
    _styleRoots.delete(root)
  }
}

export function refer(root, path) {
  const result = []
  let active = root
  const code = (c, d) => c.charCodeAt(0) - d
  for (let i = 0; i < path.length; i++) {
    const a = path[i]
    switch (a) {
      case '>':
        active = active.firstChild
        break
      case '.':
        result.push(active)
        break
      case '+':
        active = active.firstChild
        result.push(active)
        break
      case '~':
        result.push(
          active.nodeType === 3 || active.nodeType === 8 ? active : active.firstChild
        )
        break
      case '^':
        active = active.parentNode
        break
      case '!': {
        let v = code(path[++i], 48) * 42 + code(path[++i], 48)
        while (v--) active = active.nextSibling
        break
      }
      case '#': {
        active = result[code(path[++i], 48) * 26 + code(path[++i], 48)]
        break
      }
      default: {
        const v = code(a, 0)
        if (v >= 97) {
          active = result[v - 97]
        } else {
          let n = v - 48
          while (n--) active = active.nextSibling
        }
      }
    }
  }
  return result
}

export function bindText(el, fn) {
  createEffect(() => {
    // Memoize last written value — skip DOM write if value unchanged.
    const v = fn()
    const str = v == null ? '' : typeof v === 'object' ? '' + v : v
    if (str !== el.__t) {
      el.__t = str
      el.textContent = str
    }
  })
}

// ─── Provenance (FJS-D1231) ───────────────────────────────────────────────────

// A symbol property and not a WeakMap: a block that copies an entry to change
// one key (`{ ...item, link }`) keeps the rest of its lines, since spread copies
// an enumerable symbol, and two copies of this module agree on `Symbol.for`.
// JSON, `Object.keys` and `for…in` never see it.
const PROVENANCE = Symbol.for('mesa.provenance')

/**
 * `value` with each listed field marked with the file line that wrote it, for
 * the stamp below. `at` is `[path, loc]` pairs from the top of `value`. A `.md`
 * module's `frontmatter` is recorded this way when the build stamps.
 */
export function recorded(value, at) {
  for (const [path, loc] of at) {
    let box = value
    for (let k = 0; k < path.length - 1 && box && typeof box === 'object'; k++) box = box[path[k]]
    if (!box || typeof box !== 'object') continue
    const key = path[path.length - 1]
    if (!Object.hasOwn(box, PROVENANCE)) box[PROVENANCE] = {}
    box[PROVENANCE][key] = [loc, box[key]]
  }
  return value
}

/**
 * Stamp `el` with the line of the field it shows, when `read()` answers
 * `[object, key]` for a recorded field still holding the value that line
 * wrote. Anything else keeps the template's stamp: a copy that changed the key
 * is not that line's value any more.
 */
export function stampFrom(el, read) {
  createEffect(() => {
    const at = stampAt(read)
    if (at) el.setAttribute('data-fjs-loc', at)
  })
}

// DOM properties that should be set directly on the element rather than via
// setAttribute. Setting these as attributes either doesn't work or coerces
// the value to a string in ways that break boolean semantics.
// `innerHTML`, `textContent` and `innerText` are NOT here. As DOM properties
// they made `<div innerHTML={h}>` parse `h` as markup — a second spelling of
// {@html} that reads as an ordinary attribute, where {@html} is a construct a
// reader stops at (`FJS-D206`). They fall through to setAttribute, where an
// `innerHTML=` attribute is inert.
const _DOM_PROPS = new Set([
  'value', 'checked', 'selected', 'indeterminate',
  'scrollTop', 'scrollLeft', 'selectedIndex', 'defaultValue',
  'defaultChecked', 'volume', 'currentTime', 'playbackRate', 'muted',
  'loop', 'autoplay', 'controls', 'open',
])

// Named rather than dropped, for the reason a refused spread key is named: an
// attribute that quietly stops arriving is what FJS-612 cost.
const warnRefusedURL = (el, name, value, via = '') => {
  console.warn(
    `[Mesa] ${via}${name} refused on <${el.tagName?.toLowerCase() ?? '?'}> and the attribute was ` +
    `dropped: ${JSON.stringify(('' + value).slice(0, 80))} names a scheme that executes. ` +
    `A URL from data cannot be a script.`
  )
}

// The DOM props whose EMPTY state is a value rather than the absence of an
// attribute. `el.value` and `el.checked` stop tracking their attribute the
// moment a user edits the control, so removing the attribute leaves what was
// typed on screen — a component that legitimately re-renders with no value
// (a form reset, a cleared field) kept showing the old text while its state
// said otherwise, and nothing anywhere reported a disagreement.
const _TEXT_DOM_PROPS = new Set(['value', 'defaultValue'])
const _BOOL_DOM_PROPS = new Set([
  'checked', 'selected', 'indeterminate', 'defaultChecked', 'muted',
  'loop', 'autoplay', 'controls', 'open',
])

/* The reactive path. It is `set_attribute` in an effect and nothing else —
   the two used to be separate implementations that disagreed about what a
   falsy value means, and the compiler chooses between them per attribute, so
   the disagreement was invisible from any component. */
export function bindAttribute(el, name, fn) {
  createEffect(() => set_attribute(el, name, fn()))
}
/*
 * How many bindings on one element want a class, so a `{class}` that drops a
 * token leaves it when the element's own markup or another binding has it too.
 */
function holdClass(el, className, by) {
  const held = el.__held ??= new Map()
  const n = (held.get(className) ?? 0) + by
  held.set(className, n)
  return n
}
export function bindClass(el, fn, className) {
  let was = false
  createEffect(
    () => {
      // add/remove rewrite the class attribute even when the token set does
      // not change, which a MutationObserver on the list reports per row.
      const on = !!fn()
      if (on !== was) holdClass(el, className, (was = on) ? 1 : -1)
      if (on !== el.classList.contains(className)) on ? el.classList.add(className) : el.classList.remove(className)
    },
    { value: false }
  )
}
/** `class:` the rule writes once. */
export function set_class(el, className, on) {
  if (on) { holdClass(el, className, 1); el.classList.add(className) }
}
export function bindClassExp(el, fn) {
  createEffect(() => {
    const v = fn()
    if (v != null) el.setAttribute('class', v)
    else el.removeAttribute('class')
  })
}
export function bindStyle(el, name, fn) {
  createEffect(() => set_style(el, name, fn()))
}
/** `style:` the rule writes once. */
export function set_style(el, name, v) {
  // `null` means "do not set this property" — every conditional style in the
  // repo is written `style:position={float ? 'absolute' : null}`. Handing
  // that null to setProperty leaves the answer to the DOM implementation:
  // happy-dom wrote the literal string for some properties and dropped it
  // for others, so one element rendered `style="position: null; z-index:
  // null;"` on the server and nothing on the client — which is exactly what
  // hydration compares.
  // Kept so a later `style=` write, which replaces the whole text, can put it back.
  ;(el.__styles ??= {})[name] = v
  // A server render keeps the author's bytes: happy-dom re-serializes the whole
  // attribute, and splits a data: URL or a quoted `;` in the rest of it.
  if (!_isClient) {
    const rest = styleParts(el.getAttribute('style') ?? '')
    const at = rest.findIndex(([prop]) => prop === name)
    const off = styleOff(v)
    if (!off && styleParts(`p:${v}`).length > 1) return
    if (at >= 0) rest.splice(at, 1, ...(off ? [] : [[name, v]]))
    else if (!off) rest.push([name, v])
    const text = joinStyle(rest)
    if (text) el.setAttribute('style', text)
    else el.removeAttribute('style')
    return
  }
  if (styleOff(v)) el.style.removeProperty(name)
  else el.style.setProperty(name, v)
}
/**
 * The JS value an <option> stands for.
 *
 * `<option value={obj}>` stashes the real value on the element as `__value`,
 * because an attribute can only hold a string — writing an object there gives
 * you "[object Object]" and no way back. Falls back to the attribute for a
 * plain `<option value="a">`.
 */
const optionValue = (o) => ('__value' in o ? o.__value : o.value)

export function bindInput(el, name, get, set) {
  // ── <select> ───────────────────────────────────────────────────────────────
  // A select is not a property bind. `el.value` is a single string, so a
  // multi-select bound this way wrote `el.value = ['a','c']` — coerced to
  // "a,c", matching no option, clearing the selection — and read back a string
  // that replaced the caller's array, so the next render of it threw
  // `picked.join is not a function`. Both directions go through the options.
  if (name === 'value' && el.tagName === 'SELECT') {
    const handler = () => {
      const chosen = [...el.options].filter((o) => o.selected)
      set(el.multiple ? chosen.map(optionValue) : (chosen.length ? optionValue(chosen[0]) : null))
    }
    addEvent(el, 'input', handler)
    addEvent(el, 'change', handler)
    let v
    const apply = () => {
      // Snapshot: el.options is a LIVE collection and writing `selected`
      // re-derives it, so iterating it directly reads entries that have
      // already moved.
      const opts = [...el.options]
      if (el.multiple) {
        const wanted = Array.isArray(v) ? v : v == null ? [] : [v]
        for (const o of opts) o.selected = wanted.includes(optionValue(o))
      } else {
        // selectedIndex, not per-option flags: a single select must always
        // have exactly one selection, so clearing the old one and setting the
        // new one as two writes is a state the element quietly repairs.
        // -1 is the documented way to select nothing.
        let idx = opts.findIndex((o) => optionValue(o) === v)
        // No value yet shows the placeholder option, where there is one.
        if (idx === -1 && v == null) idx = opts.findIndex((o) => optionValue(o) === '')
        el.selectedIndex = idx
        // Nothing matched and the value is a plain string — let the DOM have
        // its own say, which also covers options added by other means.
        if (idx === -1 && typeof v === 'string') el.value = v
      }
    }
    createEffect(() => {
      v = get()
      // The options may not exist yet — an {#each} inside the select renders in
      // the same flush, and a select in a detached fragment reports none at all.
      // `_resolved.then` re-applies once they are there; with static options the
      // first pass already did the work and the second is a no-op.
      apply()
      _resolved.then(apply)
    })
    // Options that arrive in a LATER flush — every list fetched from a server —
    // change the select's children and not the value, so the effect above never
    // re-runs, and the browser selects the first option it is given. An edit
    // screen then shows every picker wrong, and a person correcting what they
    // see overwrites what is stored (`FJS-1320`). An unkeyed {#each} reorder adds
    // no option at all and only rewrites each one's value, so the attribute is
    // watched as well as the list. `apply` writes properties only, so it cannot
    // wake the observer that calls it.
    if (typeof MutationObserver === 'function') {
      const watch = new MutationObserver(apply)
      watch.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['value'] })
      onCleanup(() => watch.disconnect())
    }
    return
  }

  // ── bind:files ─────────────────────────────────────────────────────────────
  // `input.files` is settable — the IDL attribute is `FileList?`, not readonly —
  // but it accepts a FileList or null and NOTHING else. The generic path wrote
  // `el.files = get() ?? ''`, so an unset `let f` assigned the empty string and
  // Chrome threw on mount with "Failed to convert value to 'FileList'". It went
  // unseen because happy-dom's setter takes any value at all.
  if (name === 'files') {
    const handler = () => set(el.files)
    addEvent(el, 'input', handler)
    addEvent(el, 'change', handler)
    createEffect(() => {
      const v = get()
      // Undefined is "the variable has no value yet", not "clear the input" —
      // clearing here would wipe a selection the user just made.
      if (v === undefined) return

      const arrayLike = v !== null && typeof v === 'object' && typeof v.length === 'number'
      // Duck-typed, not `instanceof FileList`: a FileList from another realm
      // (an iframe) fails instanceof, and so does a shimmed DOM's.
      const isFileList = arrayLike && typeof v.item === 'function'

      // Clearing. `el.files = null` is accepted by Chrome and then ignored — a
      // two-file input still holds both. Emptying the value is what clears.
      if (v === null || (arrayLike && v.length === 0)) {
        if (el.files?.length) el.value = ''
        return
      }
      if (isFileList) { el.files = v; return }

      // An array of File objects is the natural thing to reach for and the DOM
      // will not take it — `el.files = [file]` throws "Failed to convert value
      // to 'FileList'". A DataTransfer is the only way to build one, so do it
      // here rather than making every caller learn that.
      if (arrayLike && typeof DataTransfer !== 'undefined') {
        try {
          const dt = new DataTransfer()
          for (const f of v) dt.items.add(f)
          el.files = dt.files
          return
        } catch { /* not Files — fall through to the warning */ }
      }

      console.warn(
        '[Mesa] bind:files takes a FileList, an array of File objects, or null ' +
        `to clear — got ${typeof v}. The input was left alone.`
      )
    })
    return
  }

  const readFn = name === 'checked' ? () => !!get() : get

  // `el.value` is a string whatever the control is, so a numeric input handed
  // the bound variable "12" on the first keystroke: `qty + 1` became "121",
  // `qty > 10` compared lexicographically, and the value posted to an API was
  // refused by a `type: integer` schema one realm away (`FJS-857`). By the
  // TYPE of the element and not an author opt-in — nobody writes
  // `<input type="number">` meaning a string.
  //
  // An empty or unparseable box yields `undefined` — "no value yet", which is
  // what an unassigned `let` already holds and what the write direction
  // renders back as an empty box. `null` would mean the author cleared it,
  // which is not what a half-typed `-` says.
  const readEl = () => {
    const v = el[name]
    if (name !== 'value') return v
    const t = el.type
    if (t !== 'number' && t !== 'range') return v
    if (typeof el.valueAsNumber !== 'number') return v
    return v === '' || Number.isNaN(el.valueAsNumber) ? undefined : el.valueAsNumber
  }
  const handler = () => set(readEl())
  addEvent(el, 'input', handler)
  // Also listen to 'change' — color/date/range inputs may only fire 'change',
  // not 'input', while the picker is open. Deduplication is handled by batching.
  addEvent(el, 'change', handler)
  let v
  // A box already reading the value is left alone: writing over a half-typed
  // `-` or `1.0` rewrites what the person is typing.
  const apply = () => { if (!Object.is(v, readEl())) el[name] = v ?? '' }
  createEffect(() => {
    v = readFn()
    apply()
  })
  // A range clamps to the bounds it has at the write, and `max={n}` may be
  // written after this or change later.
  if (name === 'value' && el.type === 'range' && typeof MutationObserver === 'function') {
    const watch = new MutationObserver(apply)
    watch.observe(el, { attributes: true, attributeFilter: ['min', 'max', 'step'] })
    onCleanup(() => watch.disconnect())
  }
}

/**
 * bindMask — input masking for bind:value|mask({"pattern"})={value}
 *
 * Pattern characters:
 *   9  — digit (0-9)
 *   a  — letter (a-zA-Z)
 *   *  — alphanumeric
 *   Everything else — literal, auto-inserted as you type
 *
 * Special patterns:
 *   '$money' — currency (stubbed — returns basic digit pattern)
 *
 * The signal always holds the formatted value.
 * Initial signal value is formatted on mount.
 */
export function bindMask(el, getter, setter, pattern) {
  const SLOTS = { '9': /[0-9]/, 'a': /[a-zA-Z]/, '*': /[a-zA-Z0-9]/ }

  function getPattern(input) {
    if (pattern === '$money') return _moneyStub(input)
    return typeof pattern === 'function' ? pattern(input) : pattern
  }

  // Strip literal characters from a value so we're left with only user-typed chars
  function stripLiterals(tmpl, val) {
    let out = '', vi = 0
    let after = false   // whether the literal just before this one was in val
    for (let ti = 0; ti < tmpl.length && vi < val.length; ti++) {
      if (tmpl[ti] in SLOTS) {
        out += val[vi++]
        after = false
        continue
      }
      const next = tmpl[ti + 1]
      // A digit or letter in the pattern (`+1 (999)`) is also something a person
      // types: it is the pattern's only beside another literal that is there.
      const sure = !SLOTS['*'].test(tmpl[ti]) || after || (next && !(next in SLOTS) && val[vi + 1] === next)
      after = val[vi] === tmpl[ti] && sure
      if (after) vi++
    }
    while (vi < val.length) out += val[vi++]
    return out
  }

  // Walk template and stripped input simultaneously to produce formatted output
  function format(tmpl, raw) {
    const stripped = stripLiterals(tmpl, raw)
    let t = 0, i = 0, out = ''
    while (t < tmpl.length && i < stripped.length) {
      const tc = tmpl[t], ic = stripped[i]
      if (tc in SLOTS) {
        if (SLOTS[tc].test(ic)) { out += ic; t++ }
        i++
      } else {
        out += tc; t++
      }
    }
    return out
  }

  // Restore cursor to its logical position after formatting
  function applyWithCursor(raw, tmpl) {
    const cursor   = el.selectionStart
    const before   = el.value.slice(0, cursor)
    const formatted = format(tmpl, raw)
    el.value = formatted
    // Re-derive cursor: format the portion before old cursor, use its length
    const newPos = format(tmpl, stripLiterals(tmpl, before) + '\x00').replace('\x00', '').length
    el.setSelectionRange(newPos, newPos)
    return formatted
  }

  let lastValue = ''
  let sent          // what this input last wrote, which is not news to it
  const send = (v) => { sent = v; setter(v) }

  function processInput(restoreCursor = true) {
    const raw  = el.value
    const tmpl = getPattern(raw)
    if (!tmpl) return

    // Backspace — let browser handle the deletion: reformatting the box here
    // would put back the literal just deleted. The signal still follows.
    if (lastValue.length > raw.length) { lastValue = raw; send(format(tmpl, raw)); return }

    const formatted = restoreCursor ? applyWithCursor(raw, tmpl) : format(tmpl, raw)
    if (!restoreCursor) el.value = formatted
    lastValue = el.value
    send(el.value)
  }

  // The value at mount and every later write from outside.
  createEffect(() => {
    const value = getter()
    if (value === sent) return
    sent = value
    const text = value == null ? '' : String(value)
    const tmpl = getPattern(text)
    if (!tmpl) return
    el.value = text && format(tmpl, text)
    lastValue = el.value
    if (text) send(el.value)
  })

  const onInput = () => processInput(true)
  const onBlur  = () => processInput(false)
  el.addEventListener('input', onInput)
  el.addEventListener('blur',  onBlur)
  const off = () => {
    el.removeEventListener('input', onInput)
    el.removeEventListener('blur',  onBlur)
  }
  // A reactive pattern is compiled as an effect around this call, which drops
  // the return value: the old pattern's listeners would go on truncating input.
  onCleanup(off)
  return off
}

// $money stub — basic digit pattern based on current input length
// Full implementation (thousands separators, precision) deferred
function _moneyStub(input) {
  const digits = (input || '').replace(/[^0-9.]/g, '')
  const intLen = digits.split('.')[0].length || 1
  return '9'.repeat(Math.max(intLen, 1)) + (digits.includes('.') ? '.99' : '')
}

/**
 * bind:group={arr} — checkbox/radio group binding.
 *
 * Checkbox: `arr` is an array. The element's value is included/excluded on change.
 *   el.checked reflects whether the value is in the array.
 *
 * Radio: `arr` is a scalar. Set to element's value when selected.
 *   el.checked reflects whether the value matches the scalar.
 *
 * @param {Element}  el       The input element
 * @param {Function} getArr   () => current signal value (array or scalar)
 * @param {Function} setArr   Signal setter
 * @param {Function} getVal   () => this element's value
 */
export function bindGroup(el, getArr, setArr, getVal) {
  const isCheckbox = el.type === 'checkbox'

  // Sync DOM → signal on change
  addEvent(el, 'change', () => {
    const val = getVal()
    if (isCheckbox) {
      const arr = getArr() ?? []
      if (el.checked) {
        if (!arr.includes(val)) setArr([...arr, val])
      } else {
        setArr(arr.filter((v) => v !== val))
      }
    } else {
      // radio
      if (el.checked) setArr(val)
    }
  })

  // Sync signal → DOM (checked state)
  createEffect(() => {
    const val = getVal()
    const current = getArr()
    if (isCheckbox) {
      el.checked = Array.isArray(current) ? current.includes(val) : false
    } else {
      el.checked = current === val
    }
  })
}

export function addEvent(el, event, fn, opts) {
  if (!fn) return
  const batched = (e) => batch(() => fn(e))
  el.addEventListener(event, batched, opts)
  onCleanup(() => el.removeEventListener(event, batched, opts))
}

/**
 * <mesa:window|document|body onevent={fn}> — add listener to a global target.
 * target: 'window' | 'document' | 'body'
 */
export function addGlobalEvent(target, event, fn, opts) {
  if (!_isBrowser || !fn) return
  const el = target === 'window' ? window
           : target === 'document' ? document
           : document.body
  const batched = (e) => batch(() => fn(e))
  el.addEventListener(event, batched, opts)
  onCleanup(() => el.removeEventListener(event, batched, opts))
}

// ── Event Delegation ────────────────────────────────────────────────────────
// Instead of addEventListener on every element, delegated events are stored as
// __eventname properties on DOM nodes. A single listener per delegation root
// walks composedPath() and dispatches to matching __eventname handlers.
//
// Delegation roots are registered by mount() — one per mounted component tree.
// This means shadow DOM works correctly (delegate to the shadow root's host
// container, not document.body) and multiple Mesa apps on the same page get
// isolated delegation scopes.
//
// $$delegate(['click', 'input']) is called at module scope by compiled components.
// It records which event types the component uses. mount() then wires them up
// to the container it was given.

const _delegatedEventTypes = new Set()   // all event types across all components
const _delegateRoots = new Map()          // container → Set<eventType>
const _delivered = new WeakMap()          // event → the nodes whose handler it has run

function _makeDelegatedHandler(root) {
  return function _delegatedHandler(event) {
    const prop = '__' + event.type
    const path = event.composedPath()

    // Ownership is decided per NODE, not per event: the nearest root at or
    // above a node delivers to it, and bubbling reaches the nearest root
    // first. So a root delivers to every node below it the event has not
    // already been delivered to.
    //
    // Roots nest whenever two mounted trees sit at different depths — an app
    // at the page container, an island inside it, a portal into a modal
    // <dialog> — and the event bubbles through both. Abandoning the dispatch
    // at the first inner root killed every handler written on a wrapper
    // BETWEEN the two (`FJS-833`). Asking the registry which roots lie below
    // fired twice instead whenever the handler closed a portal: the flush
    // released its root before the event reached this one (`FJS-1983`).
    let rootIndex = path.indexOf(root)
    if (rootIndex < 0) rootIndex = path.length
    let delivered = _delivered.get(event)
    if (!delivered) _delivered.set(event, delivered = new Set())

    // `currentTarget` is the element the handler is WRITTEN on, which is what
    // it means under addEventListener and what every handler assumes. One
    // listener on the root gives every delegated handler the root instead, so
    // `e.target === e.currentTarget` — which is what `onclick|self` compiles
    // to — was false for exactly the events it is meant to admit. Overridden
    // per node and dropped again after, so a native listener further up the
    // same dispatch still reads its own.
    try {
      for (let i = 0; i < rootIndex; i++) {
        const node = path[i]
        const handler = node[prop]
        if (handler && !delivered.has(node)) {
          delivered.add(node)
          Object.defineProperty(event, 'currentTarget', { configurable: true, get: () => node })
          let result
          batch(() => result = handler(event))
          // An async handler's read after its own await rejects this promise,
          // which the catch below never sees (`FJS-4328`). Re-thrown so the
          // page's unhandledrejection report still gets it.
          if (_onReadThrow) result?.then?.(null, (e) => { _onReadThrow(null, e); throw e })
          if (event.cancelBubble) break
        }
      }
    } catch (e) {
      _onReadThrow?.(null, e)
      throw e
    } finally {
      delete event.currentTarget
    }
  }
}

/**
 * Register event types used by a component module. Called at module scope by
 * compiled output — e.g. `$runtime.$$delegate(['click', 'input'])`.
 * Records the types; actual listeners are attached by mount() to its container.
 * Safe to call multiple times with overlapping sets.
 */
export function $$delegate(events) {
  if (!_isBrowser) return
  for (const type of events) {
    _delegatedEventTypes.add(type)
    // Also wire to any roots already registered (hot-reload / late-loaded modules)
    for (const [root, { attached, handler }] of _delegateRoots) {
      if (!attached.has(type)) {
        attached.add(type)
        root.addEventListener(type, handler)
      }
    }
  }
}

/**
 * Register a DOM node as a delegation root for a mounted component tree.
 * Called internally by mount(). Returns a cleanup fn that removes all listeners.
 * @param {Element|ShadowRoot} root
 */
export function _registerDelegateRoot(root) {
  if (!_isBrowser || !root) return () => {}

  // Registrations are counted. document.body is a delegation root for every
  // open portal at once (a menu and a toast stack, say), so the first one to
  // close must not take the listener away from the others — it used to return
  // a no-op cleanup for the second caller, which made teardown order decide
  // whether the remaining overlay still responded to clicks.
  const existing = _delegateRoots.get(root)
  if (existing) {
    existing.refs++
    return () => _releaseDelegateRoot(root)
  }

  const handler  = _makeDelegatedHandler(root)
  const attached = new Set()

  // Attach listeners for all event types registered so far
  for (const type of _delegatedEventTypes) {
    attached.add(type)
    root.addEventListener(type, handler)
  }

  _delegateRoots.set(root, { handler, attached, refs: 1 })

  return () => _releaseDelegateRoot(root)
}

function _releaseDelegateRoot(root) {
  const entry = _delegateRoots.get(root)
  if (!entry) return
  if (--entry.refs > 0) return
  for (const type of entry.attached) root.removeEventListener(type, entry.handler)
  _delegateRoots.delete(root)
}

/**
 * The nearest delegation root at or above `el`, or null when no mounted tree
 * holds it. Walks through a shadow boundary by way of the host, since a portal
 * into a ShadowRoot registers the ShadowRoot itself (Invariant 11).
 * @param {Node|null|undefined} el
 * @returns {Element|ShadowRoot|null}
 */
export function delegationRootOf(el) {
  for (let n = el; n; n = n.parentNode ?? n.host ?? null) if (_delegateRoots.has(n)) return n
  return null
}

/**
 * <mesa:portal to={expr}> — render children into a different DOM node.
 * `getTarget` is a reactive getter — if it changes, the portal moves.
 * `blockFactory` is a makeBlock factory — called once to produce the DOM.
 * Removes the inserted nodes on component destroy.
 */
export function portal(getTarget, blockFactory) {
  const withContext = captureContext()
  if (!_isBrowser) return
  let start = null
  let end = null
  let currentTarget = null
  let unregisterRoot = null
  let contentNode = null

  // The content is the range between two markers the portal owns. An inner
  // {#if} that is false at mount holds only its anchor in the fragment, and
  // the branch it inserts later lands beside that anchor -- outside any list of
  // the nodes recorded at mount -- and stayed in the target for good.
  const removeContent = () => {
    _leave(contentNode, start, end?.nextSibling)
    contentNode = start = end = null
  }

  createEffect(() => {
    const target = getTarget()
    if (!target) return
    if (target === currentTarget) return

    // Remove from old target
    removeContent()
    unregisterRoot?.()

    // A target-scoped owner, the same shape ifBlock's branch node has. Built
    // straight under this effect instead, the portal's content is what the
    // effect's own body created — so the next evaluation of `to={…}` disposes
    // it, and the early return above means it is not rebuilt: an alert that
    // showed once and then never changed its text again.
    contentNode = {
      _fn: null,
      _deps: new Set(),
      _cleanups: [],
      _children: [],
      _owner: _owner,
      _notify() {},
      _run() {}
    }
    if (_owner) _owner._children.push(contentNode)

    // Build fresh DOM and insert into new target
    const prevOwner = _owner
    _owner = contentNode
    let $dom
    try {
      $dom = withContext(blockFactory)
    } finally {
      _owner = prevOwner
    }
    start = document.createComment(ANCHOR_DATA)
    end = document.createComment(ANCHOR_DATA)
    target.appendChild(start)
    target.appendChild($dom)
    target.appendChild(end)
    currentTarget = target

    // The portal target is a delegation root of its own.
    //
    // Delegated handlers are `__click` properties found by walking up from the
    // event target to a REGISTERED root, and mount() only registers the app's
    // own container. Portalled content is appended to document.body, outside
    // it, so no root ever sees the event: every menu item, command-palette row
    // and toast dismiss button in @frontierjs/ui was inert. Clicking did
    // nothing at all — no error, correct markup, correct ARIA.
    unregisterRoot = _registerDelegateRoot(target)
  })

  onCleanup(() => {
    removeContent()
    unregisterRoot?.()
  })
}

/**
 * subscribe(start) — one platform listener shared by every effect that reads it.
 *
 * Returns `track()`. An effect or memo that calls it re-runs whenever `start`'s
 * `update` is called. `start(update)` runs when the FIRST node reads and returns
 * a stop; the stop runs when the LAST node is disposed. The caller keeps the
 * value itself and reads it after `track()`:
 *
 *   const track = subscribe((update) => { mql.addEventListener('change', update)
 *                                         return () => mql.removeEventListener('change', update) })
 *   get matches() { track(); return mql.matches }
 *
 * On a server render there is no reactive graph, so `track()` is a plain call
 * and `start` never runs — the wrapper answers its default. Outside an effect
 * (a handler, `untrack`) it tracks nothing and starts nothing either.
 *
 * Readers are counted per NODE, not per run, and the stop is deferred one
 * microtask. An effect's re-run clears its cleanups and then reads again in the
 * same tick, so a per-run count tore the listener down and started it again on
 * every update — and a memo, whose cleanups also clear per recompute, did the
 * same. A node that is gone for a whole microtask is gone.
 *
 * `start` runs with no owner and no listener. It outlives the reader that
 * happened to start it: under that reader's owner, a root or effect made there
 * was disposed with the reader while the others still read, and under its
 * listener a signal read there subscribed that one reader to it.
 */
export function subscribe(start) {
  const [version, bump] = createSignal(0)
  const readers = new Set()
  let started = false, stop, v = 0
  const update = () => bump(++v)
  const settle = () => {
    if (readers.size > 0 || !started) return
    started = false
    const s = stop
    stop = undefined
    s?.()
  }
  return function track() {
    if (!_isClient || !_listener) return
    version()
    const node = _listener
    if (readers.has(node)) return
    readers.add(node)
    if (!started) {
      started = true
      const prevOwner = _owner
      _owner = null
      _listener = null
      try { stop = start(update) } finally { _owner = prevOwner; _listener = node }
    }
    onCleanup(() => { readers.delete(node); if (readers.size === 0) _resolved.then(settle) })
  }
}

// One subscriber per EVENT, shared by every <mesa:window> on the page —
// innerWidth and innerHeight are one resize listener, and a second component
// binding either adds a reader, not a listener.
const _windowTracks = new Map()
function _windowTrack(event) {
  let track = _windowTracks.get(event)
  if (!track) {
    track = subscribe((update) => {
      window.addEventListener(event, update, { passive: true })
      return () => window.removeEventListener(event, update)
    })
    _windowTracks.set(event, track)
  }
  return track
}

/**
 * <mesa:window bind:prop={var}> — sync a window property to a signal.
 * Reads the initial value synchronously, then re-reads on the matching window
 * event through `subscribe`. Under renderToHTML the initial read lands and no
 * listener is added; on a terminal there is no window and nothing happens.
 * scrollX / scrollY are writable: `getter` reads the variable, and a value the
 * window is not at scrolls it there.
 */
export function bindWindow(prop, setter, getter) {
  if (!_isBrowser) return
  const read = () => window[prop]
  const event = WINDOW_BINDS[prop]
  if (!event || !_isClient) { setter(read()); return }
  const track = _windowTrack(event)
  createEffect(() => { track(); setter(read()) }, { derived: true })
  if (getter) createEffect(() => {
    const to = getter()
    if (to !== read()) window.scrollTo({ [prop === 'scrollY' ? 'top' : 'left']: to })
  })
}

/**
 * <mesa:head> — insert a DOM fragment into document.head.
 * Removes all inserted nodes on component destroy.
 */
export function addToHead(domOrFragment, titled) {
  if (!_isBrowser) return
  // template() may return a DocumentFragment (multiple children) or a single Element.
  // Collect the nodes before inserting (fragment empties on appendChild).
  const nodes = domOrFragment.nodeType === Node.DOCUMENT_FRAGMENT_NODE
    ? [...domOrFragment.childNodes]
    : [domOrFragment]
  // The document shows its FIRST <title>, so one written here goes ahead of
  // every title and every block that can still draw one: the last mounted wins,
  // and the one before it shows again when it goes.
  const head = document.head
  // `document.title = x` writes into whichever title is first, so a router's
  // title for the next page lands in the one this page is about to take away.
  // It replaces the element's text node, which is how the write is told apart
  // from a binding's: that title stays with the document.
  const own = nodes.filter((n) => n.nodeName === 'TITLE').map((n) => [n, n.firstChild])
  const remove = (take) => {
    const written = own.find(([n, text]) => n.isConnected && n.firstChild !== text)?.[0].textContent
    take()
    if (written !== undefined) document.title = written
  }
  const first = () => [...head.childNodes].find((n) => n.nodeName === 'TITLE' || n.__titled) ?? null
  // A block anchor among them means content can be inserted later, which only
  // a range takes off again.
  if (nodes.some((n) => n.nodeType === 8)) {
    const start = document.createComment(ANCHOR_DATA), end = document.createComment(ANCHOR_DATA)
    const at = titled ? first() : null
    start.__titled = titled
    for (const n of [start, ...nodes, end]) head.insertBefore(n, at)
    onCleanup(() => remove(() => { _removeRange(start, end); end.remove() }))
    return
  }
  nodes.forEach((n) => head.insertBefore(n, n.nodeName === 'TITLE' ? first() : null))
  onCleanup(() => remove(() => nodes.forEach((n) => n.parentNode?.removeChild(n))))
}

/**
 * <mesa:head><style> — a raw stylesheet for the document, taken off on destroy.
 * A constructed sheet where the engine has them, so a `style-src` without
 * 'unsafe-inline' does not refuse it (FJS-3232); a <style> element otherwise.
 */
export function addHeadStyle(css) {
  if (!_isBrowser) return
  if (typeof CSSStyleSheet !== 'undefined' && document.adoptedStyleSheets) {
    try {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(css)
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
      onCleanup(() => { document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== sheet) })
      return
    } catch { /* fall through to <style> element */ }
  }
  const el = document.createElement('style')
  el.textContent = css
  addToHead(el)
}

/**
 * Debounce an event handler. If `ms` is a function (reactive getter),
 * it is called each time to get the current delay.
 */
export function debounce(fn, ms) {
  let cancel
  // A keystroke a moment before unmount would otherwise run its handler
  // against a torn-down component.
  if (_owner) _owner._cleanups.push(() => cancel?.())
  return function(...args) {
    cancel?.()
    const delay = typeof ms === 'function' ? ms() : ms
    cancel = clock.after(delay, () => { cancel = undefined; fn.apply(this, args) }, 'debounce')
  }
}

/**
 * `$.after(ms, fn, { key, when })` and `$.every(ms, fn, { key, when })`
 * (`FJS-D2059`). A timer controlled by its declaration, not by a handle: armed
 * while `when` holds and its owner lives, re-armed fresh when `key` changes,
 * cancelled with the owner. A bare effect that re-arms on every re-run is the
 * leak this replaces, so arming is decided by comparing `key` and `when`
 * themselves, never by the effect having run again — and a paused timer never
 * re-arms on a `key` change (VueUse's `useIntervalFn`).
 *
 * `ms`, `key` and `when` are values or getters; the compiler passes getters
 * for an options literal. `ms` is read untracked at each arm, so a change to
 * it alone re-arms nothing.
 *
 * An `every` whose `fn` returned a pending promise skips the ticks due while it
 * is pending, or a slow poll stacks a second request on the first
 * (`FJS-D2064`); a `key` change re-arms without waiting on the old one.
 */
function declaredTimer(kind, ms, fn, opts) {
  const label = '$.' + kind
  if (typeof fn !== 'function') {
    throw new TypeError(`${label}(ms, fn) takes the function to run as its second argument`)
  }
  const { key, when } = opts ?? {}
  const read = (v) => (typeof v === 'function' ? v() : v)
  // The compiler's getter returns what the author wrote, which may itself be a
  // function to call: `{ when: isOn }` arrives as `() => isOn`.
  const gate = (v) => read(read(v))
  let cancel = null
  let armed = false
  let lastKey
  let busy = null
  const stop = () => { cancel?.(); cancel = null }
  const tick = () => {
    if (busy) return
    const r = fn()
    if (!r || typeof r.then !== 'function') return
    // A rejection still surfaces as the page's unhandled rejection, as an
    // unwrapped `fn` would have; only the skip is released.
    const mine = busy = {}
    Promise.resolve(r).finally(() => { if (busy === mine) busy = null })
  }
  const arm = () => {
    stop()
    busy = null
    const delay = untrack(() => read(ms))
    cancel = kind === 'after'
      ? clock.after(delay, () => { cancel = null; fn() }, label)
      : clock.every(delay, tick, label)
  }
  createEffect(() => {
    const on = when === undefined ? true : !!gate(when)
    const k = gate(key)
    if (!on) {
      if (armed) { armed = false; stop() }
      return
    }
    if (armed && Object.is(k, lastKey)) return
    armed = true
    lastKey = k
    arm()
  })
  onCleanup(stop)
}

/** `$.after` — run `fn` once, `ms` after the timer arms. Returns nothing. */
export function after(ms, fn, opts) { declaredTimer('after', ms, fn, opts) }

/** `$.every` — run `fn` every `ms` while the timer is armed. Returns nothing. */
export function every(ms, fn, opts) { declaredTimer('every', ms, fn, opts) }

/**
 * `$.sleep(ms)` for one component instance (`FJS-D2063`): a Promise that
 * resolves `ms` later on the runtime clock. A sleep is awaited after an `await`
 * or in a handler, where there is no owner to hand a cleanup to, so the
 * instance's sleeps are bound here, at setup. Once the instance is destroyed a
 * pending sleep is cancelled and NEVER settles — a rejection would surface as
 * an unhandled error from every handler mid-sleep — so a `finally` around it
 * does not run and the continuation cannot write into a torn-down component.
 */
export function sleeper() {
  const pending = new Set()
  let gone = false
  onCleanup(() => {
    gone = true
    for (const cancel of pending) cancel()
    pending.clear()
  })
  return function sleep(ms) {
    return new Promise((resolve) => {
      if (gone) return
      const cancel = clock.after(ms, () => { pending.delete(cancel); resolve() }, '$.sleep')
      pending.add(cancel)
    })
  }
}

/**
 * Throttle an event handler. If `ms` is a function (reactive getter),
 * it is called each time to get the current interval.
 */
export function throttle(fn, ms) {
  let last = 0
  return function(...args) {
    const now = clock.now()
    const delay = typeof ms === 'function' ? ms() : ms
    if (now - last >= delay) {
      last = now
      fn.apply(this, args)
    }
  }
}

/**
 * {@attach expr} — element-level lifecycle function.
 *
 * Runs `getFn()` inside a reactive effect, passing the DOM node.
 * The attachment function may return a cleanup — called before re-run and on destroy.
 * Re-runs automatically when any reactive value read inside getFn() changes.
 *
 * @param {Element} el     The DOM element to attach to
 * @param {Function} getFn  () => attachmentFn  — evaluated in reactive context
 */
/**
 * {@attach expr} — element-level lifecycle function.
 *
 * Runs `getFn()` inside a reactive effect, passing the DOM node.
 * The attachment function may return:
 *   - A function: called as cleanup before re-run and on destroy
 *   - A Promise: element kept in DOM until promise resolves (deferred removal)
 *   - Nothing: no cleanup
 *
 * @param {Element} el     The DOM element to attach to
 * @param {Function} getFn  () => attachmentFn — evaluated in reactive context
 */
export function attach(el, getFn) {
  // An attachment runs when the element MOUNTS, and a server render has no
  // mount — the same rule that already keeps onMount off the SSR path
  // (render.js, RULE 19). Running it there hands the function a happy-dom
  // element, which implements no Web Animations API: an attachment that
  // animates threw `el.animate is not a function` and took the WHOLE render
  // with it, so a component could not be server-rendered at all.
  if (!_isClient) return

  createEffect(() => {
    const fn = getFn()           // tracked — re-runs when expression deps change
    if (!fn) return

    let result
    let disposed = false
    const owner = _owner

    const invoke = () => {
      if (disposed) return
      // Run the attachment fn itself untracked so reads inside it (e.g. signal
      // reads in logging helpers) don't subscribe and cause the effect to re-fire.
      // Owned by this effect even when deferred to a microtask, or what the
      // attachment creates outlives the component.
      const prevOwner = _owner
      _owner = owner
      try { result = untrack(() => fn(el)) } finally { _owner = prevOwner }
    }

    // Cleanup is registered SYNCHRONOUSLY, whether or not the attachment has run
    // yet: it must land on this effect's owner, and the deferral below can
    // outlive the effect body.
    onCleanup(() => {
      disposed = true
      // The function may itself have answered the promise (VISION 10.6)
      const exit = typeof result === 'function' ? result() : result
      if (typeof exit?.then === 'function') _exits?.push([el, exit])
    })

    // ── The attachment runs when the element MOUNTS (VISION §10.6) ──────────
    //
    // It used to run the moment the element was BUILT, which is before anything
    // inserts it: a component builds its tree and appends it afterwards, so
    // `el.isConnected` was false and `el.parentNode` was null in every
    // attachment in the repo. Everything an attachment is for needs a connected
    // node — `focus()` is a no-op, `getBoundingClientRect()` is all zeros, an
    // IntersectionObserver never fires — and one case is worse than useless:
    //
    //   el.animate([{ opacity: 0 }, { opacity: 1 }], { fill: 'forwards' })
    //
    // on a detached element returns an animation with `startTime: null` that
    // NEVER starts, even once the element is connected, and is not even listed
    // in `el.getAnimations()`. The element is then painted at keyframe 0 —
    // opacity 0 — forever. That is what `@frontierjs/ui`'s CommandPalette was:
    // a `position: fixed; inset: 0; z-index: 9000` backdrop, fully invisible,
    // swallowing every click on the page. ⌘K "did nothing" and froze the app.
    //
    // Deferred on a microtask, which is the same queue `onMount` uses, so an
    // attachment now sees exactly what `onMount` sees. An element that is
    // already connected keeps running synchronously, so nothing that was
    // ordered correctly before is reordered now — and a detached element that
    // never gets inserted still runs, one tick later, rather than silently
    // never running at all.
    if (!_isClient || el.isConnected) invoke()
    else _resolved.then(() => {
      // No flush is running to route this throw to the boundary around `el`
      try { invoke() } catch (e) { _raise(owner, e) }
    })
  })
}

/**
 * Apply component-level attachments from $option.attachments.
 */
export function applyAttachments(el, fns) {
  if (!fns?.length) return
  if (!_isClient) return   // same rule as attach() above — no mount, no attachment
  for (const fn of fns) {
    createEffect(() => {
      if (!fn) return
      const result = untrack(() => fn(el))
      if (typeof result === 'function') onCleanup(result)
      else if (result && typeof result.then === 'function') {
        onCleanup(() => {
          const parent = el.parentNode
          if (!parent) return
          result.then(() => { if (parent.contains(el)) parent.removeChild(el) })
        })
      }
    })
  }
}

/**
 * $.transition(fn) — wrap a state change in the View Transitions API.
 * Falls back to a plain batch() in browsers without View Transitions support.
 *
 *   $.transition(() => show = !show)
 *   $.transition(() => { tab = 'home'; items = newItems })
 */
export function transition(fn) {
  if (_isBrowser && document.startViewTransition) {
    document.startViewTransition(() => batch(fn))
  } else {
    batch(fn)
  }
}

/**
 * entrance({ in: inFn, out: outFn }) — enter/exit animation attachment factory.
 *
 * Designed to work with Motion's animate() or any Web Animations API call:
 *
 *   import { animate } from 'motion'
 *
 *   const fade = entrance({
 *     in:  (el) => animate(el, { opacity: [0, 1] }, { duration: 0.3 }),
 *     out: (el) => animate(el, { opacity: [1, 0] }, { duration: 0.3 }).finished
 *   })
 *
 *   {#if show}
 *     <div {@attach fade}>content</div>
 *   {/if}
 *
 * If `out` returns a Promise, the element stays in the DOM until it resolves.
 *
 * @param {{ in?: Function, out?: Function }} opts
 * @returns {Function}  Attachment function  (el) => cleanup
 */
export function entrance({ in: inFn, out: outFn } = {}) {
  return (el) => {
    inFn?.(el)
    if (outFn) return () => outFn(el)
  }
}

/**
 * CSS transition primitives — zero-dependency animations using CSS transitions.
 * Each returns an entrance()-compatible attachment function.
 * No WAAPI, no external library, works everywhere.
 *
 * $.fade({ duration?, easing? })
 * $.slide({ duration?, easing? })       — height collapse/expand
 * $.fly({ x?, y?, duration?, easing? }) — translate + fade
 *
 * Usage:
 *   const fade = $.fade()
 *   {#if show}<div {@attach fade}>content</div>{/if}
 */

const _INLINE = ['opacity', 'transform', 'height', 'overflow', 'transition']

// Runs `done` once: at the element's own `transitionend` (it bubbles, so a
// child's hover color would end its parent's), or by the clock, since a zero
// duration or a hidden element fires none. Answers a function that ends it now.
function _onTransitionEnd(el, duration, done) {
  let cancel = null
  const end = (e) => {
    if (!cancel || (e && e.target !== el)) return
    cancel()
    cancel = null
    el.removeEventListener('transitionend', end)
    done()
  }
  el.addEventListener('transitionend', end)
  cancel = clock.after(duration + 50, () => end(), 'transition')
  return () => end()
}

// Enter from the `away` styles and leave to them. The element arrives at what
// its author wrote inline, kept in `__mesa_own` while it leaves: an attachment
// that re-runs enters again from an element whose inline styles are `away`.
function _cssTransition(away, duration, easing) {
  const moves = Object.keys(away).map((p) => `${p} ${duration}ms ${easing}`).join()
  return (el) => {
    const { style } = el
    const inline = () => Object.fromEntries(_INLINE.map((p) => [p, style[p]]))
    const full = () => away.height && { height: el.scrollHeight + 'px', overflow: 'hidden' }
    const own = el.__mesa_own ?? inline()
    el.__mesa_own = null
    const { opacity, transform, ...after } = own
    Object.assign(style, own)
    const open = full()
    Object.assign(style, away, open && { overflow: 'hidden' }, { transition: 'none' })
    // Lay the start out, or the browser goes straight to the end
    void el.offsetHeight
    Object.assign(style, { opacity, transform, transition: moves }, open)
    const arrive = _onTransitionEnd(el, duration, () => Object.assign(style, after))
    return () => {
      arrive()
      el.__mesa_own = inline()
      Object.assign(style, full())
      if (away.height) void el.offsetHeight
      Object.assign(style, away, { transition: moves })
      return new Promise((resolve) => _onTransitionEnd(el, duration, resolve))
    }
  }
}

export function fade({ duration = 200, easing = 'ease' } = {}) {
  return _cssTransition({ opacity: '0' }, duration, easing)
}

export function slide({ duration = 250, easing = 'ease' } = {}) {
  return _cssTransition({ height: '0', opacity: '0' }, duration, easing)
}

export function fly({ x = 0, y = -12, duration = 220, easing = 'ease-out' } = {}) {
  return _cssTransition({ opacity: '0', transform: `translate(${x}px, ${y}px)` }, duration, easing)
}

export function makeEmitter($option) {
  // $emit('click', data) calls the onclick prop if provided.
  // The prop name is 'on' + capitalized event name — e.g. 'click' → 'onclick'.
  // Both camelCase (onClick) and lowercase (onclick) are checked.
  return (name, detail) => {
    const prop = $option.props?.[`on${name}`] ?? $option.props?.[`on${name[0].toUpperCase()}${name.slice(1)}`]
    if (typeof prop !== 'function') return
    prop(detail)
  }
}
/**
 * A listener for a handler that state picks. `read` re-runs only after a
 * dependency moves, so a factory call in it is not made again for every event.
 */
export function liveHandler(read) {
  const current = createMemo(read, { late: true })
  return function (...args) { return current()?.apply(this, args) }
}

/** A spread onto a component: the child takes `class` as `$class`, and a key
 *  left under its own name reaches neither `{class}` nor `$attributes`. */
export function componentSpread(props) {
  if (!props || !('class' in props)) return props
  const { class: $class, ...rest } = props
  return { ...rest, $class }
}

export function mergeEvents(...cbs) {
  cbs = cbs.filter(Boolean)
  if (!cbs.length) return null
  if (cbs.length === 1) return cbs[0]
  return (e) => cbs.forEach((cb) => cb(e))
}
export function mergeAllEvents($events, local) {
  const result = Object.assign({}, $events)
  for (const e in local) {
    result[e] = result[e] ? mergeEvents(result[e], local[e]) : local[e]
  }
  return result
}

/**
 * Creates a delegated event system on a component's root node(s).
 *
 * @param {Node|Node[]} root  Component root — a fragment (pre-insertion, children intact),
 *                            a single element, or an explicit array of element nodes.
 *                            The compiler should prefer passing an explicit node array when
 *                            the fragment may already have been inserted into the DOM.
 */
export function makeRootEvent(root) {
  if (!_isBrowser) return () => {} // no-op on server — no DOM events
  const events = {},
    nodes = []

  if (Array.isArray(root)) {
    // Explicit array — compiler passed first/last or a collected node list.
    nodes.push(...root)
  } else if (root.nodeType === Node.DOCUMENT_FRAGMENT_NODE) {
    // Fragment: collect element children. Works correctly pre-insertion (children
    // are present) and post-insertion (children have moved — warn and bail cleanly).
    let n = root.firstElementChild
    if (!n) {
      // Fragment is empty — it was already inserted before makeRootEvent was called.
      // Event delegation will be a no-op. The compiler should call makeRootEvent
      // before returning $dom from the init function to avoid this.
      console.warn(
        '[Mesa] makeRootEvent(): fragment has no children — was it already inserted? Pass an explicit node array instead.'
      )
    }
    while (n) {
      nodes.push(n)
      n = n.nextElementSibling
    }
  } else {
    nodes.push(root)
  }

  onCleanup(() => {
    for (const name in events) nodes.forEach((n) => n.removeEventListener(name, events[name]))
  })

  return (target, eventName, cb) => {
    const key = `_$$${eventName}`
    if (!events[eventName]) {
      events[eventName] = ($e) => {
        const top = $e.currentTarget
        let el = $e.target
        while (el) {
          el[key]?.($e)
          if (el === top || $e.cancelBubble) break
          el = el.parentNode
        }
      }
      nodes.forEach((n) => n.addEventListener(eventName, events[eventName]))
    }
    target[key] = cb
  }
}

export function makeComponent(init) {
  return ($option = {}) => {
    const ctxMap = new Map()
    _contextStack.push(ctxMap)

    const prevOwner = _owner
    const prevListener = _listener
    const prevMount = _mountList
    const prevProps = _propRegistry

    const rootNode = {
      _fn: null,
      _deps: new Set(),
      _cleanups: [],
      _children: [],
      _owner: null,
      _notify() {},
      _run() {}
    }

    _owner = rootNode
    _listener = null
    _mountList = []
    _propRegistry = new Map() // filled by makeExternalProperty calls inside init

    // Capture before restoring so $push/$apply close over this instance's map.
    // Both captures and both restores live in the try/finally: an init() that
    // threw used to skip the restores below it, leaving _mountList and
    // _propRegistry pointing at the dead instance for every component that
    // mounted afterwards.
    let $dom, registry, mountList
    try {
      $dom = init($option)
      registry = _propRegistry
      mountList = _mountList
    } finally {
      _owner = prevOwner
      _listener = prevListener
      _mountList = prevMount
      _propRegistry = prevProps
      _contextStack.pop()
    }

    const component = {
      $dom,

      /**
       * Map<name, { get, set }> — one entry per `export let` prop.
       * Parents use this to wire the child→parent direction of bind:.
       *   createEffect(() => parentSignal.set(instance.$props.get('qty').get()))
       */
      $props: registry,

      /**
       * Push specific prop values into the child's reactive signals.
       * Called by the parent when a bound signal changes (parent→child).
       *
       * @param {object} props  { [propName]: newValue, … }
       */
      $push(props) {
        if (!props) return
        batch(() => {
          for (const name in props) {
            const p = registry.get(name)
            if (p) p.set(givenProp(p, props[name]))
          }
        })
      },

      /**
       * Re-sync all registered props from a plain props object.
       * Called by the parent when it re-renders and passes a new $option.props.
       * Only updates props that are actually registered (i.e. `export let`).
       *
       * @param {object} [props]  Defaults to $option.props ?? $option.
       */
      $apply(props) {
        const source = props ?? $option.props ?? $option
        if (!source) return
        batch(() => {
          for (const [name, p] of registry) {
            if (name in source) p.set(givenProp(p, source[name]))
          }
        })
      },

      destroy() {
        _disposeNode(rootNode, true)
        rootNode._cleanups = []
      }
    }

    _resolved.then(() => {
      if (!_runMounts(rootNode, mountList)) return

      // Apply parent-provided attachments to the component's root DOM element.
      // Attachments are passed via $option.attachments — an array of (el) => cleanup fns.
      if ($option.attachments?.length && $dom) {
        const el = $dom.nodeType === Node.DOCUMENT_FRAGMENT_NODE
          ? $dom.firstChild
          : $dom
        if (el) applyAttachments(el, $option.attachments)
      }
    })
    return component
  }
}

// ─── hydrate: adopt a hydratable server page ─────────────────────────────────
//
// One TreeWalker pass reads every marker into instance → key → node, then the
// component runs once over it (`IDEAS/hydration.md` Phase 2). A flagged
// compile asks `claim()` at a component root and `adopting()` at a block body;
// both answer null when nothing is being adopted, and the code renders as
// `mount()` does. A mismatch re-renders the smallest enclosing block, and one
// at a component root the page (FJS-D2260).

let _hydration   = null   // the page hydrate() is adopting, until its root claims it
let _pendingBlock = null  // the handle a block hands the body it calls next

class HydrationMismatch extends Error {}

function _collectMarkers(root) {
  const instances = new Map()
  const at = (id) => {
    let inst = instances.get(id)
    if (!inst) instances.set(id, (inst = _instance(id)))
    return inst
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_COMMENT)
  for (let c = walker.nextNode(); c; c = walker.nextNode()) {
    const m = parseMarker(c.data)
    if (!m) continue
    if (m.kind === HYD.INSTANCE) { const inst = at(m.id); inst.start = c; inst.scope = m.key }
    else if (m.kind === HYD.MARK) at(m.id).marks.set(m.key, c)
    else if (m.kind === HYD.OPEN) at(m.id).opens.set(m.key, c)
    else if (m.kind === HYD.CLOSE) at(m.id).closes.set(m.key, c)
  }
  return { instances, rootTaken: false }
}

const _instance = (id) => ({ id, start: null, scope: null, marks: new Map(), opens: new Map(), closes: new Map() })

const _mismatch = (opts, what) => Object.assign(new HydrationMismatch(`[Mesa hydrate] ${opts?.file}: ${what}`), { dev: !!opts?.dev })

// A dev build names what it re-rendered; production re-renders quietly.
const _hydWarn = (opts, msg) => { if (opts?.dev) console.warn(msg) }

// The server's nodes move into a fragment the block inserts back where they
// were: they keep their identity, which is what adoption promises.
function _takeRange(from, stop) {
  const frag = document.createDocumentFragment()
  for (let n = from.nextSibling; n && n !== stop; n = from.nextSibling) frag.appendChild(n)
  return frag
}

function _handle(page, inst, opts, first, frag) {
  return {
    frag,
    dev: !!opts.dev,
    /** The one root node of a single-element template, which carries no key. */
    // A template of one element IS that element, which the page holds right
    // after the marker; flag 0 still yields a fragment when there are several
    // top-level nodes, so only the parsed template can say which it is.
    // The node a body binds is makeBlock's to say: it unwraps an svg
    // fragment of one element, and a text template is one text node.
    root(tpl) {
      let type
      makeBlock(tpl, (el) => { type = el.nodeType })()
      if (type === 11) return null
      if (first?.nodeType !== type) throw _mismatch(opts, `the root element of ${inst.id} is not on the page`)
      return first
    },
    take(key) {
      const mark = inst.marks.get(key)
      if (mark) {
        const { state } = parseMarker(mark.data)
        if (state === HYD.INNER) {
          const el = mark.previousElementSibling
          if (!el) throw _mismatch(opts, `binding ${key} in ${inst.id} has no element before its marker`)
          return el.firstChild ?? el.appendChild(document.createTextNode(''))
        }
        if (state === HYD.EMPTY) {
          const text = document.createTextNode('')
          mark.before(text)
          return text
        }
        if (!mark.previousSibling) throw _mismatch(opts, `binding ${key} in ${inst.id} has no node before its marker`)
        return mark.previousSibling
      }
      const open = inst.opens.get(key)
      if (open) {
        const close = inst.closes.get(key)
        if (!close) throw _mismatch(opts, `block ${key} in ${inst.id} never closes`)
        close.__hyd = { page, inst, opts, key, open, close, state: parseMarker(open.data).state }
        return close
      }
      const child = page.instances.get(inst.id + '.' + key)
      if (child?.start) {
        // Carried on the anchor, not in module state: a block adopted between
        // this take and the call it feeds would otherwise drop the claim.
        const anchor = document.createComment('')
        anchor.__claim = { page, id: child.id }
        child.start.before(anchor)
        return anchor
      }
      throw _mismatch(opts, `no marker for binding ${key} (source offset ${parseInt(key, 36)}) in ${inst.id}`)
    },
  }
}

/**
 * A flagged component root's half of adoption: its instance, or null when
 * nothing is being adopted. `opts.scope` is the component's own scope id, so a
 * page written by another build of it fails closed (FJS-D2177); `opts.unkeyed`
 * names root nodes its code reads with no key.
 */
export function claim(anchor, opts) {
  let page, id
  if (anchor?.__claim) { ({ page, id } = anchor.__claim); anchor.__claim = null }
  else if (_hydration && !_hydration.rootTaken) { page = _hydration; id = '0'; page.rootTaken = true }
  if (!page) return null
  const inst = page.instances.get(id)
  if (!inst?.start) throw _mismatch(opts, `no instance marker for ${id}`)
  if (opts.scope && inst.scope !== '-' && inst.scope !== opts.scope)
    throw _mismatch(opts, `${id} was rendered by scope ${inst.scope} and this build is ${opts.scope}, a page and a bundle from different builds`)
  if (opts.unkeyed) throw _mismatch(opts, `${opts.unkeyed} has no hydration key`)
  return _handle(page, inst, opts, inst.start.nextSibling, null)
}

/** A flagged block body's half: the handle its block is adopting it with, or null. */
export function adopting(file, unkeyed) {
  const h = _pendingBlock
  _pendingBlock = null
  if (h && unkeyed) throw _mismatch({ file, dev: h.dev }, `${unkeyed} has no hydration key`)
  return h
}

// Run a body over the server's nodes under an owner of its own, so a mismatch
// halfway disposes what it bound and the block renders afresh in their place.
function _adopt(h, opts, what, make) {
  const prev = _owner, comps = _compStack.length, ctxs = _contextStack.length
  const owner = { _fn: null, _deps: new Set(), _cleanups: [], _children: [], _owner: prev, _notify() {}, _run() {} }
  if (prev) prev._children.push(owner)
  _owner = owner
  _pendingBlock = h
  try {
    return make()
  } catch (e) {
    if (!(e instanceof HydrationMismatch)) throw e
    _unwindComponents(comps, ctxs)
    _owner = prev
    _disposeNode(owner)
    _hydWarn(opts, `${e.message}; re-rendered ${what}`)
    return _fresh(make)
  } finally {
    _owner = prev
    _pendingBlock = null
  }
}

function _fresh(make) {
  const saved = _hydration
  _hydration = null
  _pendingBlock = null
  try { return make() } finally { _hydration = saved }
}

// A factory may hand back another factory, as an {#await} branch's does.
const _call = (f, ...args) => {
  const r = f.$dom ?? (typeof f === 'function' ? f(...args) : f)
  return typeof r === 'function' ? r() : r
}

/** `makeBlock` under the flag: a body its block is adopting binds the server's nodes and clones nothing. */
export function hydBlock(fr, fn) {
  const make = makeBlock(fr, fn)
  return (v, i) => {
    const h = _pendingBlock
    if (!h) return make(v, i)
    if (!fn) _pendingBlock = null
    else fn(h.frag, v, i)
    return h.frag
  }
}

/**
 * A `{@render}` or slot site under the flag: the snippet's first block adopts
 * the content the server wrote between this site's boundaries, under the id
 * the server's call gave it.
 */
export function hydRender(anchor, run) {
  const b = anchor?.__hyd
  if (!b) return run(anchor)
  anchor.__hyd = null
  const id = b.inst.id + '.' + b.key
  const inst = b.page.instances.get(id) ?? _instance(id)
  const frag = _takeRange(b.open, b.close)
  b.open.remove()
  return _adopt(_handle(b.page, inst, b.opts, frag.firstChild, frag), b.opts, `{@render} ${b.key} in ${b.inst.id}`, () => run(anchor))
}

/** `ifBlock` under the flag: the server's branch is adopted when the client takes the same one. */
export function hydIf(anchor, condFn, blocks, noAnchor) {
  const b = anchor?.__hyd
  if (!b) return ifBlock(anchor, condFn, blocks, noAnchor)
  anchor.__hyd = null
  let server = Number(b.state)
  const cond = () => {
    const next = condFn() ?? null
    if (server != null && (next ?? -1) !== server) {
      _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#if} ${b.key} in ${b.inst.id} took branch ${server} on the server and ${next ?? -1} here; re-rendered the block`)
      _takeRange(b.open, b.close)
      server = null
    }
    if (server === -1) server = null
    if (server == null) b.open.remove()
    return next
  }
  const wrapped = blocks.map((f, i) => f && (() => {
    if (server !== i) return _call(f)
    server = null
    const frag = _takeRange(b.open, b.close)
    b.open.remove()
    return _adopt(_handle(b.page, b.inst, b.opts, frag.firstChild, frag), b.opts, `{#if} ${b.key} in ${b.inst.id}`, () => _call(f))
  }))
  return ifBlock(anchor, cond, wrapped, noAnchor)
}

/** `keyBlock` under the flag: the first run adopts the server's content; a later key builds afresh. */
export function hydKey(anchor, keyFn, makeBlock, noAnchor) {
  const b = anchor?.__hyd
  if (!b) return keyBlock(anchor, keyFn, makeBlock, noAnchor)
  anchor.__hyd = null
  let first = true
  return keyBlock(anchor, keyFn, () => {
    if (!first) return _call(makeBlock)
    first = false
    const frag = _takeRange(b.open, b.close)
    b.open.remove()
    return _adopt(_handle(b.page, b.inst, b.opts, frag.firstChild, frag), b.opts, `{#key} ${b.key} in ${b.inst.id}`, () => _call(makeBlock))
  }, noAnchor)
}

/** `$$eachBlock` under the flag: each server row is adopted by its key. */
export function hydEach(anchor, mode, getArray, keyFn, makeItem, elseBlock) {
  const b = anchor?.__hyd
  if (!b) return $$eachBlock(anchor, mode, getArray, keyFn, makeItem, elseBlock)
  anchor.__hyd = null
  let rows = null   // each row's [id, nodes] by index, for the first render only
  let checked = false
  const items = () => {
    const list = getArray()
    if (checked) return list
    checked = true
    const server = []
    for (let n = b.open.nextSibling; n && n !== b.close; n = n.nextSibling) {
      const m = n.nodeType === 8 ? parseMarker(n.data) : null
      if (m?.kind === HYD.ROW && m.id.startsWith(b.inst.id + '[') && !m.id.slice(b.inst.id.length + 1).includes('[')) server.push([m.id, n])
    }
    let ids = []
    const idOf = HYD.rowIds(b.inst.id)
    try { ids = eachItems(list).map((item, i) => idOf(keyFn ? keyFn(item, i) : i, i)) } catch {}
    if (server.length && ids.join('\n') === server.map(([id]) => id).join('\n')) {
      // Every row's nodes are read before any row is inserted: an adopted row
      // goes back in before the close marker, behind rows still waiting.
      rows = server.map(([id, at], k) => {
        const stop = server[k + 1]?.[1] ?? b.close, nodes = []
        for (let n = at.nextSibling; n && n !== stop; n = n.nextSibling) nodes.push(n)
        return [id, nodes]
      })
      for (const [, at] of server) at.remove()
    } else {
      if (server.length || ids.length)
        _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#each} ${b.key} in ${b.inst.id} wrote rows [${server.map(([id]) => id)}] on the server and [${ids}] here; re-rendered the block`)
      _takeRange(b.open, b.close)
    }
    b.open.remove()
    return list
  }
  const make = (getItem, getIndex) => {
    if (!rows) return makeItem(getItem, getIndex)
    const [id, nodes] = rows[untrack(getIndex)]
    const frag = document.createDocumentFragment()
    frag.append(...nodes)
    const inst = b.page.instances.get(id) ?? _instance(id)
    return _adopt(_handle(b.page, inst, b.opts, frag.firstChild, frag), b.opts, `row ${id}`, () => makeItem(getItem, getIndex))
  }
  const out = $$eachBlock(anchor, mode, items, keyFn, make, elseBlock)
  rows = null
  return out
}

/** `awaitBlock` under the flag: the server's settled branch stays on screen and is adopted when the client settles the same way. */
export function hydAwait(anchor, getPromise, pendingBlock, thenBlock, catchBlock, waits, deps = null) {
  const b = anchor?.__hyd
  if (!b) return awaitBlock(anchor, getPromise, pendingBlock, thenBlock, catchBlock, waits)
  catchBlock ??= unshownRejection
  anchor.__hyd = null
  let nodes = null, done = false
  const grab = () => {
    if (!nodes) { nodes = [..._takeRange(b.open, b.close).childNodes]; b.open.remove() }
    const frag = document.createDocumentFragment()
    frag.append(...nodes)
    return frag
  }
  // A factory deeper than awaitBlock unwraps shows nothing while a re-run waits.
  const pending = () => (done ? pendingBlock?.() : grab())
  // The server's settled value, read instead of the expression: evaluated, a
  // fetch the server already made goes out again (`IDEAS/hydration.md` 3.1).
  let first = true
  const server = b.page.state
  const sid = b.inst.id + ' ' + b.key
  const read = () => {
    if (!first) return getPromise()
    first = false
    if (server && Object.hasOwn(server, sid)) {
      if (b.state === 'then' && deps) { deps(); return server[sid] }
      if (b.state === 'then') {
        _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#await} ${b.key} in ${b.inst.id} reads through a call or a member chain the compiler cannot separate from its fetch; evaluated it again`)
        return getPromise()
      }
      _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#await} ${b.key} in ${b.inst.id} has server state but settled ${b.state} on the server; evaluated it again`)
      return getPromise()
    }
    const p = getPromise()
    if (server && p?.then) _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#await} ${b.key} in ${b.inst.id} has no server state; evaluated it again`)
    return p
  }
  const settle = (state, f) => (v) => {
    if (done) return f ? _call(f, v) : null
    done = true
    const frag = grab()
    if (b.state !== state || !f) {
      _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: {#await} ${b.key} in ${b.inst.id} settled ${b.state} on the server and ${state} here; re-rendered the block`)
      return f ? _fresh(() => _call(f, v)) : null
    }
    return _adopt(_handle(b.page, b.inst, b.opts, frag.firstChild, frag), b.opts, `{#await} ${b.key} in ${b.inst.id}`, () => _call(f, v))
  }
  return awaitBlock(anchor, read, pending, settle('then', thenBlock), settle('catch', catchBlock), waits)
}

/**
 * `boundaryBlock` under the flag: the server's content is adopted when the
 * client's first branch is content too, which a seeded `$async` const makes it.
 * Until a branch mounts, whatever the server wrote stays on screen as the
 * pending branch, so a const loaded again does not blank the page first.
 */
export function hydBoundary(anchor, getStates, contentBlock, pendingBlock, failedBlock) {
  const b = anchor?.__hyd
  if (!b) return boundaryBlock(anchor, getStates, contentBlock, pendingBlock, failedBlock)
  anchor.__hyd = null
  let nodes = null
  const grab = () => {
    if (nodes) return null
    nodes = _takeRange(b.open, b.close)
    b.open.remove()
    return nodes
  }
  const what = `<mesa:boundary> ${b.key} in ${b.inst.id}`
  const content = () => {
    const frag = grab()
    if (!frag) return contentBlock()
    if (b.state !== 'content') {
      _hydWarn(b.opts, `[Mesa hydrate] ${b.opts.file}: ${what} wrote ${b.state} on the server and content here; re-rendered the block`)
      return _fresh(contentBlock)
    }
    return _adopt(_handle(b.page, b.inst, b.opts, frag.firstChild, frag), b.opts, what, contentBlock)
  }
  const pending = (...a) => grab() ?? pendingBlock?.(...a)
  const failed = failedBlock && ((...a) => { grab(); return failedBlock(...a) })
  // With no `failed` to mount, an error mounts nothing, and the server's nodes would stay.
  const states = () => {
    const s = getStates()
    if (!nodes && s.some((x) => x.error !== null)) grab()
    return s
  }
  return boundaryBlock(anchor, states, content, pending, failed)
}

// The server's `<mesa:head>` output, marked by a hydratable render. Hydration
// mounts those blocks again, so their first copy would stay beside the live one.
function _dropServerHead() {
  const marks = [...document.head.childNodes].filter((n) => n.nodeType === 8)
  for (const open of marks.filter((n) => n.data === HEAD_OPEN)) {
    let close = open.nextSibling
    while (close && !(close.nodeType === 8 && close.data === HEAD_CLOSE)) close = close.nextSibling
    // With no close, the rest of the head is not the server's to take.
    if (!close) continue
    _removeRange(open, close)
    close.remove()
  }
}

/**
 * Adopt the page a `hydratable: true` server render wrote into `target`: the
 * server's nodes stay, and the component's bindings attach to them. A mismatch
 * at a component root re-renders the whole target (FJS-D2260).
 *
 * `options.state` is the server render's `state`: a flagged `{#await}` reads
 * its entry instead of evaluating its expression, and one with no entry
 * evaluates it and, in dev, says so.
 *
 * @param {Element} target
 * @param {Function} component
 * @param {object} [props]
 * @param {{ state?: Record<string, unknown> }} [options]
 */
export function hydrate(target, component, props, options) {
  _dropServerHead()
  const label = document.createComment('')
  target.append(label)
  _hydration = _collectMarkers(target)
  _hydration.state = options?.state ?? null
  _hydSeed = _hydration.state ? { state: _hydration.state, label } : null
  try {
    // The adopted nodes stay before the label, so destroy() sweeps from the
    // root's instance marker rather than from the label.
    return mount(label, component, { props, from: _hydration.instances.get('0')?.start })
  } catch (e) {
    if (!(e instanceof HydrationMismatch)) throw e
    if (e.dev) console.warn(`${e.message}; re-rendered the page`)
    _hydration = null
    target.replaceChildren(label)
    return mount(label, component, { props })
  } finally {
    _hydration = _pendingBlock = _hydSeed = null
  }
}

// Outlives a mismatch: the page re-rendered in its place still has the
// server's values, and loading them again is the request hydration saves.
let _hydSeed = null

/**
 * A flagged awaited `const`'s server value, as `{ value }`, or null to load
 * it. Read before its component claims its markers, so the instance id comes
 * from the anchor: a call site's claim, or the root's place after the label.
 */
export function hydAsync(anchor, key, opts) {
  if (!_hydSeed) return null
  const id = anchor?.__claim?.id ?? (anchor?.previousSibling === _hydSeed.label ? '0' : null)
  const sid = id + ' ' + key
  if (id !== null && Object.hasOwn(_hydSeed.state, sid)) return { value: _hydSeed.state[sid] }
  _hydWarn(opts, `[Mesa hydrate] ${opts?.file}: the awaited const at ${key} in ${id ?? 'a re-rendered child'} has no server state; loaded it again`)
  return null
}

export function mount(label, component, option) {
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: mount() called in a non-browser environment. ' +
        'Use renderToString() for SSR.'
    )
  if (!label.parentNode)
    throw new Error(
      '@frontierjs/mesa-runtime mount(): anchor node has no parentNode — ' +
        'attach the anchor comment to the DOM before calling mount()'
    )

  // Register delegation root (scopes event delegation to container)
  const delegateRoot = option?.root ?? label.parentNode
  const cleanupDelegation = _registerDelegateRoot(delegateRoot)

  // A shadow root takes this tree's styles; a frame under the component names
  // it to addStyles, and blocks that render later capture the frame with the rest.
  const styleRoot = option?.root instanceof ShadowRoot ? option.root : null
  const cleanupStyles = styleRoot ? _registerStyleRoot(styleRoot) : () => {}

  const anchor = document.createComment(ANCHOR_DATA)
  label.parentNode.insertBefore(anchor, label.nextSibling)
  // A root mount runs outside any effect, so the flush loop's unwind cannot see
  // it. The error still propagates to the caller — it is theirs to handle — but
  // the stacks must not be left corrupted for the next mount.
  const comps = _compStack.length
  const ctxs = _contextStack.length
  // The component's own owner node is created by push_component and parented to
  // whatever `_owner` is at the time. A root mount runs outside every effect, so
  // without a root here that is null: the node is reachable from nothing, and
  // `destroy()` can dispose neither the effects nor the graph nor the onDestroy
  // callbacks. Every long-lived caller had compensated by hand — mesa's own
  // tests write `disposeRoot(); instance.destroy()` — which is the shape that
  // says the handle is missing half a teardown.
  let disposeRoot = () => {}
  const rootFrame = new Map()
  if (styleRoot) rootFrame.set(STYLE_ROOT, styleRoot)
  if (option?.island) rootFrame.set(ISLAND_ROOT, option.island)
  if (rootFrame.size) _contextStack.push(rootFrame)
  try {
    createRoot((dispose) => {
      disposeRoot = dispose
      component(anchor, option?.props ?? {})
    })
    _contextStack.length = ctxs
  } catch (e) {
    _unwindComponents(comps, ctxs)
    disposeRoot()
    throw e
  }
  let destroyed = false
  return {
    $dom: anchor,
    // Only what this mount rendered: the container may hold other content
    find(sel) {
      for (let n = option?.from ?? label.nextSibling; n && n !== anchor; n = n.nextSibling) {
        if (n.nodeType !== 1) continue
        const hit = n.matches(sel) ? n : n.querySelector(sel)
        if (hit) return hit
      }
      return null
    },
    destroy() {
      // A second release would take another app's click delegation with it
      if (destroyed) return
      destroyed = true
      // What this mount rendered is everything between the node we were handed
      // and the anchor inserted after it. That range starts EMPTY — the anchor
      // goes in at `label.nextSibling` before the component runs — and a
      // component appends before its anchor, so the range is the render and
      // nothing else. It is walked here rather than recorded at mount because
      // block content queued during setup lands at anchors already inside the
      // range, i.e. after mount() has returned.
      //
      // Collect first, remove only on reaching the anchor. A walk that never
      // meets it — destroy called twice, the anchor removed by a host, the
      // label reparented — would otherwise take every following sibling of the
      // label with it.
      const rendered = []
      let reached = false
      for (let n = option?.from ?? label.nextSibling; n; n = n.nextSibling) {
        if (n === anchor) { reached = true; break }
        rendered.push(n)
      }
      // Effects before DOM: a cleanup may reach for the node it was attached
      // to, and disposal removes no DOM of its own.
      disposeRoot()
      if (reached) for (const n of rendered) n.remove()
      anchor.remove()
      cleanupDelegation()
      cleanupStyles()
    }
  }
}

export function mountStatic(label, component, option) {
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: mountStatic() called in a non-browser environment. ' +
        'Use renderToString() for SSR.'
    )
  const anchor = document.createComment(ANCHOR_DATA)
  label.appendChild(anchor)
  component(anchor, option?.props ?? {})
  return { $dom: anchor }
}

export function makeBlock(fr, fn) {
  // (v, i) — an {#each} row factory is called by $$eachBlock as
  // makeItem(getItem, getIndex); the compiler emits ($parentElement, item, i)
  // for `{#each xs as x, i}`. Taking only `v` here dropped the index getter and
  // every indexed each threw "i is not a function" on first render.
  return (v, i) => {
    // fr may be a raw DOM fragment or a template() factory function.
    // Guard: if fr has no cloneNode and isn't a function, emit a clear error.
    let $dom
    if (typeof fr === 'function') {
      $dom = fr()
    } else if (fr && typeof fr.cloneNode === 'function') {
      $dom = fr.cloneNode(true)
    } else {
      // fr is null/undefined/invalid — log and return empty fragment
      if (typeof console !== 'undefined') {
        console.error('[Mesa] makeBlock: invalid template ref', fr,
          '— expected a template factory function or DOM node with cloneNode.')
      }
      return document.createDocumentFragment()
    }
    // svgToFragment() returns a DocumentFragment containing a single SVG element.
    // The compiler emits `let el0 = $parentElement` (no .firstChild descent) which
    // works fine for HTML fragments but breaks for SVG since DocumentFragment lacks
    // setAttribute. Unwrap single-child SVG fragments so fn receives the element.
    const SVG_NS = 'http://www.w3.org/2000/svg'
    const $el = ($dom && $dom.nodeType === 11 /* DOCUMENT_FRAGMENT_NODE */ &&
                 $dom.childNodes.length === 1 &&
                 $dom.firstChild?.namespaceURI === SVG_NS)
      ? $dom.firstChild
      : $dom
    fn?.($el, v, i)
    return $dom
  }
}
export function makeBlockBound(fr, fn) {
  const parentOwner = _owner
  return () => {
    const $dom = typeof fr === 'function' ? fr() : fr.cloneNode(true)
    const prevO = _owner
    const blockNode = {
      _fn: null,
      _deps: new Set(),
      _cleanups: [],
      _children: [],
      _owner: parentOwner,
      _notify() {},
      _run() {}
    }
    if (parentOwner) parentOwner._children.push(blockNode)
    _owner = blockNode
    try {
      fn($dom)
      return $dom
    } finally {
      _owner = prevO
    }
  }
}
export const attachBlock = (anchor, $dom) => {
  if (!$dom) return
  insertAfter(anchor, $dom.$dom ?? $dom)
}
export const addBlock = (parent, $dom) => {
  if (!$dom) return
  parent.appendChild($dom.$dom ?? $dom)
}
export const insertBlock = (anchor, $dom) => {
  if (!$dom) return
  anchor.parentNode.insertBefore($dom.$dom ?? $dom, anchor)
}

/**
 * The key an {#each} with no key expression uses: the INDEX.
 *
 * Keying by the item itself is unique only when the values are, and two
 * ordinary shapes are not — a list of repeated primitives, and an array-like
 * (`{ length: 6 }`), whose every item is `undefined`. A collision does not
 * degrade: the Map overwrites, two positions claim one block, and the first
 * reorder throws out of _moveBlock with nothing bringing the list back.
 *
 * Index keying never collides, and the trade is node identity across a
 * reorder — a moved item is rebound in place rather than moved, so DOM state
 * a row owns (focus, an uncontrolled input, scroll) stays with the POSITION.
 * An author who needs identity states a key: {#each rows as r (r.id)}.
 */
export const eachDefaultKey = (_item, index) => index

/**
 * $$virtualEach — windowed virtual list renderer.
 *
 * Renders only the visible rows in a scrollable container plus an overscan
 * buffer, with spacer divs above/below to maintain correct scrollbar height.
 *
 * Requirements:
 *   - A fixed-height, overflow-y:auto/scroll element holds the list, its parent
 *     or one further up; with none, the window is the scroller
 *   - All rows must have the same height (measures the first rendered item
 *     unless `height` says what it is)
 *
 * @param {Comment|Element} anchor — the comment the rows go before, or the
 *                                element they are appended to
 * @param {Function} getArray   — reactive getter returning the full array
 * @param {Function} keyFn      — (item, i) => key, or null for index keying
 * @param {Function} makeRow    — makeBlock factory for one row
 * @param {object}   [options]  — the block's declared options
 * @param {number}   [options.height]   — row height in px. Skips measurement,
 *                                        which is what a row whose height comes
 *                                        from a stylesheet the first paint has
 *                                        not applied yet needs
 * @param {string}   [options.viewport] — height for the container, which IS the
 *                                        scroller; `overflow-y` is set with it
 *                                        unless the caller wrote one inline
 */
export function $$virtualEach(anchor, getItems, keyFn, makeRow, options = {}) {
  const withContext = captureContext()
  if (!_isBrowser) return
  // Same contract as {#each} (eachItems), but an array-like is read by index
  // rather than copied: render reads only length and the window's indexes, and
  // a million-row source copied on every change is the cost a virtual list is
  // for avoiding (FJS-4188). An iterable with no length is still copied.
  const getArray = () => {
    const v = getItems()
    if (v && typeof v === 'object' && typeof v.length === 'number' &&
        typeof v[Symbol.iterator] !== 'function') return v
    return eachItems(v)
  }

  const OVERSCAN    = 5     // extra rows to render above and below viewport
  const DEFAULT_ROW = 40    // fallback row height (px) before measurement
  const before = anchor?.nodeType === 8 ? anchor : null
  const parent = before ? before.parentNode : anchor
  if (!parent) return

  if (options.viewport && parent.style) {
    parent.style.height = options.viewport
    // Only when the caller wrote none: a stylesheet may already scroll this
    // element, and an inline overflow would win over it.
    if (!parent.style.overflowY && !parent.style.overflow) parent.style.overflowY = 'auto'
  }

  // The container IS the scroller (overflow:auto/scroll set by the user)
  // Find the nearest scrollable ancestor
  function getScroller() {
    // Check the container itself first, then walk up
    let el = parent
    while (el && el !== document.body) {
      const s = typeof getComputedStyle !== 'undefined' ? getComputedStyle(el) : { overflowY: '' }
      if (s.overflowY === 'auto' || s.overflowY === 'scroll') return el
      el = el.parentElement
    }
    return window
  }

  // Spacer elements maintain scroll height without rendering DOM
  const topSpacer = document.createElement('div')
  const botSpacer = document.createElement('div')
  topSpacer.style.cssText = 'position:relative;pointer-events:none;'
  botSpacer.style.cssText = 'pointer-events:none;'
  // Holds the list's whole height while rows are swapped. A removed row's height
  // is gone at once and the spacer's new one waits for a style update, and
  // WebKitGTK, scrolling off the main thread, can lay out between the two: the
  // list is a few rows short and a scroll resting at the bottom is clamped up by
  // them, again on every wheel event (FJS-4929).
  const extent = document.createElement('div')
  extent.style.cssText = 'position:absolute;top:0;left:0;width:1px;visibility:hidden;pointer-events:none;'
  topSpacer.appendChild(extent)
  // Spacers go inside the container, framing the rendered row range
  parent.insertBefore(topSpacer, before)
  parent.insertBefore(botSpacer, before)

  let rowHeight  = options.height > 0 ? options.height : DEFAULT_ROW
  // How many rows the pitch was measured off. One or two leave out a gap or
  // carry the first row's own height, so a list that grows measures again.
  let measured   = options.height > 0 ? 3 : 0
  let renderedBlocks = new Map()  // key → row (see makeRowBlock)
  let scroller   = null
  const outerOwner = _owner

  // A row's effects hang off an inert owner of their own, as in {#each}: made
  // inside the render effect they would be its self-owned children, and its
  // next run (any array change) would dispose every drawn row's effects.
  function makeRowBlock(item, index) {
    const [getItem, setItem]   = createSignal(item)
    const [getIndex, setIndex] = createSignal(index)
    const owner = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: outerOwner, _notify() {}, _run() {}
    }
    if (outerOwner) outerOwner._children.push(owner)
    const prevOwner = _owner
    _owner = owner
    let result
    try { result = untrack(() => withContext(() => makeRow(getItem, getIndex))) }
    finally { _owner = prevOwner }
    // makeBlock hands back a fragment, which is empty once inserted: removing or
    // moving the row has to name its range, and a block at the row's root edits
    // what is inside it.
    const [, first, last] = _guardRange(result?.$dom ?? result)
    return {
      first, last,
      item, index,
      sync(nextItem, nextIndex, force) {
        if (!force && nextItem === this.item && nextIndex === this.index) return
        this.item = nextItem
        this.index = nextIndex
        setItem(nextItem, force)
        setIndex(nextIndex)
        result?.rebind?.(nextItem, nextIndex, force)
      },
      dispose() {
        if (first) removeElements(first, last)
        _disposeNode(owner)
      }
    }
  }

  // The pitch is the distance between row tops, not one row's height: a margin
  // or gap counts, and the first row (often a different one) does not set it.
  // The first drawn row is left out of the span for that reason.
  function measure(els) {
    const n = els.length
    if (measured >= Math.min(n, 3)) return
    const last = els[n - 1].getBoundingClientRect()
    const h = n < 3 ? last.height : (last.top - els[1].getBoundingClientRect().top) / (n - 2)
    if (h > 0) { rowHeight = h; measured = n }
  }

  // scrollTop and clientHeight force a layout when the DOM is dirty, and
  // render() runs inside the flush that just wrote it: a read there lays the
  // page out once for the list and again for the app's next measurement. So
  // the position is read once, then kept by the scroll listener and a
  // ResizeObserver, which see it when the browser already has it.
  let metrics = null
  const readTop = () => scroller === window ? window.scrollY : scroller.scrollTop
  const readView = () => scroller === window ? window.innerHeight : scroller.clientHeight
  // How far down the scroller's content the list starts: a header or a page
  // above it moves every row by as much. Summed off offsetTop, which neither
  // the scroll position nor a transform changes.
  const pageTop = (el) => {
    let top = 0
    for (; el; el = el.offsetParent) top += el.offsetTop + (el.offsetParent?.clientTop ?? 0)
    return top
  }
  const readStart = () => pageTop(topSpacer) - (scroller === window ? 0 : pageTop(scroller) + scroller.clientTop)
  function getScrollerMetrics() {
    if (metrics) return metrics
    if (!scroller) scroller = getScroller()
    return (metrics = { scrollTop: readTop(), viewHeight: readView(), start: readStart() })
  }

  let drawnTop = null
  function render(arr, force) {
    if (!arr || arr.length === 0) {
      extent.style.height = '0px'
      topSpacer.style.height = '0px'
      botSpacer.style.height = '0px'
      renderedBlocks.forEach(b => b.dispose())
      renderedBlocks.clear()
      drawnTop = null
      return
    }

    const total = arr.length
    const { scrollTop, viewHeight, start: listStart } = getScrollerMetrics()
    drawnTop = scrollTop

    // In test environments (happy-dom), viewHeight may be 0 — render initial window
    const effectiveViewHeight = viewHeight > 0 ? viewHeight : rowHeight * 10
    // A list that shrank under a scroll position is drawn at its end: the browser
    // moves the scroll back only once the spacers have the new height.
    // One still below the view (a negative top) is drawn at its start.
    const top      = Math.max(0, Math.min(scrollTop - listStart, total * rowHeight - effectiveViewHeight))
    const visStart = Math.floor(top / rowHeight)
    const visEnd   = Math.ceil((top + effectiveViewHeight) / rowHeight)
    const start    = Math.max(0, visStart - OVERSCAN)
    const end      = Math.min(total, visEnd + OVERSCAN)

    // An unmoved window is no reason to stop: an array change under the same
    // keys still owes every drawn row its new item and index.
    const keys = []
    const newKeys = new Set()
    for (let i = start; i < end; i++) {
      const key = keyFn ? keyFn(arr[i], i) : i
      keys.push(key)
      newKeys.add(key)
    }

    renderedBlocks.forEach((b, key) => {
      if (!newKeys.has(key)) {
        b.dispose()
        renderedBlocks.delete(key)
      }
    })

    // Walk the window in order with a cursor, moving a node only when it is out
    // of place: a row scrolled in above the drawn ones, or a key that moved,
    // lands where it belongs without disturbing rows already in position.
    const container = botSpacer.parentNode
    let cursor = topSpacer.nextSibling
    const drawn = []
    for (let i = start; i < end; i++) {
      const key = keys[i - start]
      let block = renderedBlocks.get(key)
      if (block) {
        block.sync(arr[i], i, force)
      } else {
        block = makeRowBlock(arr[i], i)
        renderedBlocks.set(key, block)
      }
      const { first, last } = block
      if (!first || !container) continue
      if (first === cursor) cursor = last.nextSibling
      else for (let n = first, next; n; n = n === last ? null : next) {
        next = n.nextSibling
        container.insertBefore(n, cursor)
      }
      let el = first
      while (el !== last && el.nodeType !== 1) el = el.nextSibling
      if (el.nodeType === 1) drawn.push(el)
    }
    const guess = rowHeight
    measure(drawn)
    // The window was cut for the guessed height; shorter rows leave it short.
    if (rowHeight < guess || (start && rowHeight !== guess)) return render(arr)

    // Update spacers
    extent.style.height = (total * rowHeight) + 'px'
    topSpacer.style.height = (start * rowHeight) + 'px'
    botSpacer.style.height = Math.max(0, (total - end) * rowHeight) + 'px'
  }

  // Wire scroll listener
  let cancelScrollFrame = null
  let cancelConnectFrame = null
  let detachScroll = null
  // A programmatic scrollTop write lands in the cache only here, so an array
  // change in the same tick draws the old window and this frame redraws it
  // before paint.
  function onScroll() {
    const top = readTop()
    if (metrics) metrics.scrollTop = top
    if (cancelScrollFrame) return
    // A horizontal scroll moves no row, and a frame requested from a scroll
    // event keeps the browser's frame clock running, so the next keystroke
    // paints a frame late (FJS-4210).
    if (drawnTop !== null && top === drawnTop) return
    if (metrics) metrics.start = readStart()
    redraw()
  }

  function redraw() {
    cancelScrollFrame ??= clock.frame(() => {
      cancelScrollFrame = null
      render(getArray())
    }, 'virtual list scroll')
  }

  function attachScroll() {
    if (detachScroll) return  // already attached
    const found = getScroller()
    // A first render on a detached element found no scroller but the window.
    if (found !== scroller) metrics = null
    scroller = found
    const target = scroller === window ? window : scroller
    const onResize = () => {
      if (!metrics) return
      const viewHeight = readView(), start = readStart()
      if (viewHeight === metrics.viewHeight && start === metrics.start) return
      metrics.viewHeight = viewHeight
      metrics.start = start
      redraw()
    }
    target.addEventListener('scroll', onScroll, { passive: true })
    let resizeObs = null
    if (scroller === window) window.addEventListener('resize', onResize)
    else if (typeof ResizeObserver === 'function') {
      resizeObs = new ResizeObserver(onResize)
      resizeObs.observe(scroller)
    }
    detachScroll = () => {
      target.removeEventListener('scroll', onScroll)
      if (scroller === window) window.removeEventListener('resize', onResize)
      resizeObs?.disconnect()
    }
  }

  // Reactive effect — re-renders when array changes
  let lastList
  let seenForce = _forceClock
  const disposeEffect = createEffect(() => {
    // `rows = rows` says the rows were mutated in place, as in {#each}
    const list = getItems()
    const force = list === lastList || forcedSince(_listener, seenForce)
    seenForce = _forceClock
    lastList = list
    const arr = getArray()
    // Attached before drawing: a detached first render cached the window's
    // scroll and height, and a change that lands before the connect frame would
    // draw from them with nothing left to redraw it (FJS-4737).
    if (!detachScroll && parent.isConnected) attachScroll()
    render(arr, force)
    // Attach scroll listener lazily once the container is in the live DOM.
    // On first render the element is typically in a detached fragment (inside
    // makeBlock/ifBlock), so parent.isConnected is false. Retry via rAF —
    // by then ifBlock will have inserted the element into the live DOM.
    if (!detachScroll) {
      cancelConnectFrame?.()
      cancelConnectFrame = clock.frame(() => {
        cancelConnectFrame = null
        if (!detachScroll && parent.isConnected) {
          attachScroll()
          render(getArray())  // re-render with real viewHeight now available
        }
      }, 'virtual list connect')
    }
  })

  // Cleanup on component destroy via onCleanup / owner
  // A frame left armed renders rows into a list that was already torn down.
  const cleanup = () => {
    disposeEffect()
    cancelScrollFrame?.()
    cancelConnectFrame?.()
    detachScroll?.()
    topSpacer.remove()
    botSpacer.remove()
    renderedBlocks.forEach(b => b.dispose())
    renderedBlocks.clear()
  }
  if (_owner) {
    _owner._cleanups = _owner._cleanups ?? []
    _owner._cleanups.push(cleanup)
  }
}

/**
 * What an {#each} may iterate.
 *
 * The block used to call `.map()` on whatever it was handed, so anything that
 * was not a real array died as `array.map is not a function` — no block name,
 * no expression, nothing to search for. An array-LIKE is the case that bit:
 * `{#each { length: 6 } as _, i}` is how a fixed-size grid gets written, and
 * `@frontierjs/ui`'s DatePicker used it in both panes, so the component threw
 * on first render and had never rendered at all.
 *
 * Anything iterable (a Set, a Map, a NodeList, a string) or array-like is
 * taken. A number or a plain object is refused BY NAME rather than converted:
 * both are typos with an obvious intent, and guessing at one produces an empty
 * list where the author expected rows.
 */
export function eachItems(v) {
  if (Array.isArray(v)) return v
  if (v == null) return []
  if (typeof v === 'object' || typeof v === 'string') {
    if (typeof v[Symbol.iterator] === 'function') return Array.from(v)
    if (typeof v.length === 'number') return Array.from(v)
  }
  throw new TypeError(
    `[Mesa] {#each} needs an array, an iterable or an array-like, got ${typeof v === 'object' ? 'a plain object' : typeof v}. ` +
    (typeof v === 'number'
      ? `Write {#each { length: ${v} } as _, i} to repeat something ${v} times.`
      : `Iterate Object.entries(obj) or Object.keys(obj) to walk an object.`)
  )
}

export function $$eachBlock(anchor, mode, getArray, keyFn, makeItem, elseBlock) {
  const withContext = captureContext()
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: $$eachBlock() called in a non-browser environment. ' +
        'Use the Mesa SSR compiler target.'
    )
  if (!anchor) {
    console.warn('[Mesa] $$eachBlock(): anchor is null — check compiled output')
    return
  }

  const getParent  = () => mode === 1 ? anchor : anchor.parentNode
  const insertBefore = mode === 0 ? anchor : null
  const outerOwner = _owner

  // blocks: Map<key, block>
  // prevKeys, prevBlocks: the last rendered key order and its blocks, parallel
  // to the DOM order
  let blocks     = new Map()
  let prevKeys   = []
  let prevBlocks = []
  // Original key → the stand-in keys its repeats were filed under last render,
  // so a duplicated row keeps its block instead of being rebuilt every time.
  // Rebuilt each render from the duplicates that are still there, so it empties
  // itself the moment the data stops repeating.
  let dupKeys = null
  let elseNode      = null
  let elseNodeFirst = null   // first DOM node of the else block (for removal)
  let elseNodeLast  = null   // last DOM node of the else block
  let elseOwner     = null   // owner node for the else block's effects

  const _showElse = () => {
    if (!elseBlock || elseNode) return
    const parent = getParent()
    if (!parent) return  // anchor detached (e.g. inside a swapped-out {#if} branch)
    // Scope the else block's effects to their own owner, the same way
    // _makeBlock does for rows.
    //
    // This used to run with whatever _owner was ambient — the eachBlock effect —
    // and teardown relied on `elseNode?.dispose?.()`, which is dead code: the
    // compiler passes a plain makeBlock factory that returns DOM and has no
    // dispose method. Since an effect never disposes its own children on re-run,
    // every empty→non-empty toggle stranded another live copy of the else
    // block's effects, growing without bound for the life of the page.
    const owner = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: outerOwner, _disposed: false, _notify() {}, _run() {}
    }
    if (outerOwner) outerOwner._children.push(owner)
    elseOwner = owner
    const prevOwner = _owner
    _owner = owner
    try {
      elseNode = withContext(elseBlock)
    } finally {
      _owner = prevOwner
    }
    const [$d, first, last] = _guardRange(elseNode.$dom ?? elseNode)
    elseNodeFirst = first
    elseNodeLast  = last
    insertBefore ? parent.insertBefore($d, insertBefore) : parent.appendChild($d)
  }
  const _hideElse = () => {
    if (!elseNode) return
    _leave(elseOwner, elseNodeFirst, elseNodeLast?.nextSibling)
    elseOwner = elseNode = elseNodeFirst = elseNodeLast = null
  }

  // ── _makeBlock ────────────────────────────────────────────────────────────
  // Create a new reactive block for one array item. Does NOT insert into DOM.
  const _makeBlock = (item, index) => {
    const [getItem, setItem]   = createSignal(item)
    const [getIndex, setIndex] = createSignal(index)
    const prevOwner = _owner
    const blockOwner = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: outerOwner, _notify() {}, _run() {}
    }
    if (outerOwner) outerOwner._children.push(blockOwner)
    _owner = blockOwner
    let result
    // Untracked: a {@const} reading outer state would subscribe the whole list
    try { result = untrack(() => withContext(() => makeItem(getItem, getIndex))) }
    catch (e) { _disposeNode(blockOwner); throw e }
    finally { _owner = prevOwner }
    const [$dom, $domFirst, $domLast] = _guardRange(result?.$dom ?? result)
    return {
      $dom, $domFirst, $domLast,
      _item: item,
      _index: index,
      rebind: (newItem, newIdx, force) => {
        // Always update signals first — effects re-run from the signal, not the
        // closure variable. The compiler no longer emits raw-assignment rebinds
        // for plain item/index; only destructure patterns return a custom rebind.
        setItem(newItem, force)
        setIndex(newIdx)
        result?.rebind?.(newItem, newIdx)
      },
      $owner: blockOwner
    }
  }

  // ── _sync ─────────────────────────────────────────────────────────────────
  // Re-point an existing block at its new (item, index).
  //
  // This used to test the item alone. A pure reorder — a keyed move, a reverse,
  // a splice — hands every surviving block the SAME item object at a new
  // position, so the test said "unchanged" and the index signal was never
  // written: `{#each xs as x, i}` rendered stale indices after any move, and
  // two rows could end up displaying the same i. The index is a signal in its
  // own right, so it has to be part of the comparison.
  //
  // `list = list` hands back the same array to say its rows were mutated in
  // place (RULE 43), and every row holds the same item, so the test alone left
  // `{#if t.dirty}` reading the old field forever. A list that arrives as the
  // reference it was last time rewrites every row's item past the equality guard.
  // So does one whose source was assigned to itself since the last run: a
  // replacement and then `list = list` in one tick arrive as one new array.
  let lastList
  let sameList = false
  let seenForce = _forceClock
  const _sync = (block, item, index) => {
    if (!sameList && item === block._item && index === block._index) return
    block._item = item
    block._index = index
    block.rebind?.(item, index, sameList)
  }

  // ── _insertBlock ──────────────────────────────────────────────────────────
  // Insert a block's DOM before `before` (null = append).
  const _insertBlock = (block, before) => {
    const parent = getParent()
    if (!parent) return  // anchor detached (branch disposed by ifBlock)
    const $d = block.$dom
    // Fragment may have been emptied by a prior insertion — use $domFirst
    const node = ($d?.nodeType === Node.DOCUMENT_FRAGMENT_NODE && !$d.firstChild)
      ? block.$domFirst
      : ($d ?? block.$domFirst)
    before ? parent.insertBefore(node, before) : parent.appendChild(node)
  }

  // ── _moveBlock ────────────────────────────────────────────────────────────
  // Move all DOM nodes in a block before `before`.
  // Checks position first — bail if already correct.
  // Explicit removeChild before insertBefore for cross-env safety.
  const _moveBlock = (block, before) => {
    const parent = getParent()
    if (block.$domFirst &&
        block.$domFirst.parentNode === parent &&
        block.$domLast.nextSibling === before) return
    if (block.$domFirst === block.$domLast) {
      const node = block.$domFirst
      if (node.parentNode) node.parentNode.removeChild(node)
      parent.insertBefore(node, before)
      return
    }
    // Multi-node: snapshot before any mutation
    const nodes = []
    let node = block.$domFirst
    while (true) {
      nodes.push(node)
      if (node === block.$domLast) break
      node = node.nextSibling
    }
    for (const n of nodes) {
      if (n.parentNode) n.parentNode.removeChild(n)
      parent.insertBefore(n, before)
    }
  }

  // A row threw part way: `blocks` holds exactly the live rows, so the order
  // the next diff starts from is read back off the DOM.
  const _resync = () => {
    const live = [...blocks].sort(([, a], [, b]) =>
      a.$domFirst.compareDocumentPosition(b.$domFirst) & 4 ? -1 : 1)
    prevKeys   = live.map(([key]) => key)
    prevBlocks = live.map(([, block]) => block)
  }

  const _reconcile = () => {
    const list   = getArray()
    sameList     = list === lastList || forcedSince(_listener, seenForce)
    seenForce    = _forceClock
    lastList     = list
    const array  = eachItems(list)
    const newLen = array.length

    // ── Fast path: clear ────────────────────────────────────────────────────
    if (newLen === 0) {
      if (blocks.size > 0) {
        // Exactly the ranges this {#each} owns: sibling markup and the anchors
        // of other blocks share the parent. Every owner is disposed before any
        // DOM moves, or a `class:` effect on each of 10k rows re-runs first.
        // Last row first: each owner is then the last of the outer owner's
        // children, so `_remove` finds it at once; first-to-last was an
        // `indexOf` plus `splice` per row, quadratic.
        const rows = [...blocks.values()].reverse()
        const nodes = rows.flatMap((b) => _range(b.$domFirst, b.$domLast?.nextSibling))
        const exits = _exitsOf(() => { for (const b of rows) _disposeNode(b.$owner) })
        blocks.clear()
        // One write for the whole list, unless a row is still leaving
        if (mode === 1 && !exits.length && !_leaving) anchor.textContent = ''
        else _takeOut(nodes, exits)
      }
      prevKeys   = []
      prevBlocks = []
      dupKeys    = null
      _showElse()
      return
    }
    _hideElse()

    const newKeys = array.map((item, i) => keyFn(item, i))
    const oldLen  = prevKeys.length

    // ── Fast path: same keys ────────────────────────────────────────────────
    // Selecting a row or editing one in place keeps every key, and the key
    // count, the block arrays and both scans below cost ~100 µs at a thousand
    // rows to learn that. Last render's keys held no repeat (`dupKeys` is null),
    // so an identical list holds none either.
    if (dupKeys === null && newLen === oldLen) {
      let i = 0
      while (i < newLen && prevKeys[i] === newKeys[i]) i++
      if (i === newLen) {
        for (let k = 0; k < newLen; k++) _sync(prevBlocks[k], array[k], k)
        prevKeys = newKeys
        return
      }
    }

    // ── Duplicate keys ──────────────────────────────────────────────────────
    //
    // A declared key that repeats is corruption, not a slow path. `blocks` is a
    // Map, so the second row's block replaced the first under the same key and
    // the first was orphaned: in the DOM, never disposed, unreachable. The
    // removal pass then declined to take it away, because the key it was filed
    // under was still in the new key set — so deleting the duplicate from the
    // data never repaired the list (`FJS-856`).
    //
    // Every repeat after the first is filed under a stand-in key of its own,
    // reused across renders so a duplicated row keeps its DOM, and dropped the
    // moment the data stops repeating — at which point the stale row is a key
    // nothing asks for and the ordinary removal pass takes it.
    //
    // `keyCount` is the render's key set as well, which the removal pass below
    // would otherwise build a second time.
    const keyCount = new Map()
    let stillDup = null
    let warnedDup = false
    for (let i = 0; i < newLen; i++) {
      const k = newKeys[i]
      const n = keyCount.get(k)
      if (n === undefined) { keyCount.set(k, 1); continue }
      keyCount.set(k, n + 1)

      if (!warnedDup && (typeof process === 'undefined' || process?.env?.NODE_ENV !== 'production')) {
        warnedDup = true
        console.warn(
          `[Mesa] {#each} duplicate key "${k}" at index ${i}. ` +
          `Each item must have a unique key — use a unique id instead of the value itself.`
        )
      }

      const held = dupKeys?.get(k)
      const stand = held?.[n] ?? { $dup: n }
      if (!stillDup) stillDup = new Map()
      let kept = stillDup.get(k)
      if (!kept) { kept = []; stillDup.set(k, kept) }
      kept[n] = stand
      newKeys[i] = stand
      keyCount.set(stand, 1)
    }
    dupKeys = stillDup

    // ── Fast path: first render ─────────────────────────────────────────────
    if (oldLen === 0) {
      const made = new Array(newLen)
      for (let i = 0; i < newLen; i++) {
        const b = _makeBlock(array[i], i)
        _insertBlock(b, insertBefore)
        blocks.set(newKeys[i], b)
        made[i] = b
      }
      prevKeys   = newKeys
      prevBlocks = made
      return
    }

    const oldBlocks = prevBlocks

    // newBlocks[i] = the block that should occupy new position i
    const newBlocks = new Array(newLen)

    // ── Head scan ───────────────────────────────────────────────────────────
    // Skip matching keys at the start — these blocks are already in place
    let j = 0
    while (j < oldLen && j < newLen && prevKeys[j] === newKeys[j]) {
      const b = oldBlocks[j]
      _sync(b, array[j], j)
      newBlocks[j] = b
      j++
    }

    // ── Tail scan ───────────────────────────────────────────────────────────
    // Skip matching keys at the end — these blocks are already in place
    let a_end = oldLen - 1
    let b_end = newLen - 1
    while (a_end >= j && b_end >= j && prevKeys[a_end] === newKeys[b_end]) {
      const b = oldBlocks[a_end]
      _sync(b, array[b_end], b_end)
      newBlocks[b_end] = b
      a_end--
      b_end--
    }

    // ── Destroy removed blocks ──────────────────────────────────────────────
    // Any old key not present in the new key set is removed now. This pass and
    // the `blocks.set` on every created block are what keep `blocks` current:
    // rebuilding it from `newKeys` at the end cost 69 µs of a 123 µs no-change
    // update at a thousand rows, for a Map that already held the answer.
    const newKeySet = keyCount
    for (let i = j; i <= a_end; i++) {
      const key = prevKeys[i]
      if (!newKeySet.has(key)) {
        const b = oldBlocks[i]
        _leave(b.$owner, b.$domFirst, b.$domLast?.nextSibling)
        blocks.delete(key)
      }
    }

    // ── Trivial: only additions ─────────────────────────────────────────────
    if (j > a_end) {
      // All old blocks matched — just insert new ones between j and b_end
      // Insert before the first tail block (or the anchor)
      const beforeNode = newBlocks[b_end + 1]?.$domFirst ?? insertBefore
      for (let i = j; i <= b_end; i++) {
        const b = _makeBlock(array[i], i)
        _insertBlock(b, beforeNode)
        blocks.set(newKeys[i], b)
        newBlocks[i] = b
      }
      prevKeys   = newKeys
      prevBlocks = newBlocks
      return
    }

    // ── Trivial: only removals ──────────────────────────────────────────────
    if (j > b_end) {
      // All new blocks matched — removals already handled above
      prevKeys   = newKeys
      prevBlocks = newBlocks
      return
    }

    // ── Middle reconciliation with LIS ──────────────────────────────────────
    // Handles the general case: the middle section [j..b_end] of the new array
    // may contain moves, additions, and removals.
    //
    // Build a map: old_key → old_index (within the middle section)
    const oldKeyIndex = new Map()
    for (let i = j; i <= a_end; i++) oldKeyIndex.set(prevKeys[i], i - j)

    // sources[i] = 1-based old index of the block now at new middle position i
    //              0 = new block (no old counterpart)
    const midLen  = b_end - j + 1
    const sources = new Int32Array(midLen)
    let moved   = false
    let pos     = 0
    let _patched = 0

    for (let i = 0; i < midLen; i++) {
      const key     = newKeys[j + i]
      const oldIdx  = oldKeyIndex.get(key)
      if (oldIdx !== undefined) {
        const b = oldBlocks[j + oldIdx]
        _sync(b, array[j + i], j + i)
        newBlocks[j + i] = b
        sources[i] = oldIdx + 1       // 1-based
        if (pos > oldIdx) moved = true
        else pos = oldIdx
        _patched++
      }
      // sources[i] stays 0 for new blocks
    }

    // ── LIS — find which blocks DON'T need moving ───────────────────────────
    const seq = moved ? _lis(sources) : null
    let seqJ  = seq ? seq.length - 1 : -1

    // ── Right-to-left placement pass ────────────────────────────────────────
    // Process from b_end back to j.
    // `before` = first node of the block to our right (or anchor).
    let before = newBlocks[b_end + 1]?.$domFirst ?? insertBefore

    for (let i = midLen - 1; i >= 0; i--) {
      const newPos = j + i
      if (sources[i] === 0) {
        // New block — create and insert
        const b = _makeBlock(array[newPos], newPos)
        _insertBlock(b, before)
        blocks.set(newKeys[newPos], b)
        newBlocks[newPos] = b
        before = b.$domFirst
      } else if (!seq || (seqJ >= 0 && i === seq[seqJ])) {
        // Nothing moved, or in LIS — already in correct relative position. Not
        // asked of the DOM: a row still leaving sits between two that stay.
        seqJ--
        before = newBlocks[newPos].$domFirst
      } else {
        // Not in LIS — move to correct position
        _moveBlock(newBlocks[newPos], before)
        before = newBlocks[newPos].$domFirst
      }
    }

    prevKeys   = newKeys
    prevBlocks = newBlocks
  }

  createEffect(() => {
    try { _reconcile() } catch (e) { _resync(); throw e }
  })
}

// ── LIS (Longest Increasing Subsequence) ─────────────────────────────────────
// Returns the indices of the LIS within `arr` (1-based values, 0 = skip).
// Used by $$eachBlock to find the minimum set of DOM moves needed.
// O(n log n) — adapted from Ripple / Vue 3 / Inferno.

let _lisResult = new Int32Array(0)
let _lisP      = new Int32Array(0)
let _lisMaxLen = 0

function _lis(arr) {
  const len = arr.length
  if (len > _lisMaxLen) {
    _lisMaxLen = len
    _lisResult = new Int32Array(len)
    _lisP      = new Int32Array(len)
  }

  let k = 0
  for (let i = 0; i < len; i++) {
    const arrI = arr[i]
    if (arrI === 0) continue

    const j = _lisResult[k]
    if (arr[j] < arrI) {
      _lisP[i] = j
      _lisResult[++k] = i
      continue
    }

    // Binary search for insertion point
    let u = 0, v = k
    while (u < v) {
      const c = (u + v) >> 1
      if (arr[_lisResult[c]] < arrI) u = c + 1
      else v = c
    }

    if (arrI < arr[_lisResult[u]]) {
      if (u > 0) _lisP[i] = _lisResult[u - 1]
      _lisResult[u] = i
    }
  }

  // Reconstruct sequence
  let u = k + 1
  const seq = new Int32Array(u)
  let v = _lisResult[u - 1]
  while (u-- > 0) {
    seq[u] = v
    v = _lisP[v]
    _lisResult[u] = 0   // reset for next call
  }
  return seq
}

export function ifBlock(anchor, condFn, blocks, noAnchor) {
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: ifBlock() called in a non-browser environment. ' +
        'Use the Mesa SSR compiler target.'
    )
  if (!anchor) {
    console.warn('[Mesa] ifBlock(): anchor is null — check compiled output')
    return
  }
  const withContext = captureContext()

  let current = -1,
    // A comment inserted immediately before the branch content, marking where
    // this branch starts. The branch used to be tracked by holding its first and
    // last DOM nodes, but an inner block that swaps its own content — {#await}
    // replacing the pending node when the promise resolves — removes exactly
    // those nodes. Removal then walked from a detached node whose nextSibling is
    // null, removed nothing, and the branch stayed on screen forever.
    //
    // The marker is created and owned by ifBlock, so nothing inside the branch
    // can remove it, and removal walks live siblings from it to the anchor —
    // whatever the branch did to its own contents in between.
    startMarker = null,
    currentBranchNode = null   // owner node for the active branch's effects

  const _removeBlock = () => {
    if (startMarker == null) return
    _leave(currentBranchNode, startMarker, noAnchor ? null : anchor)
    startMarker = currentBranchNode = null
  }

  createEffect(() => {
    const parent = noAnchor ? anchor : anchor.parentNode
    if (!parent) return

    const next = condFn() ?? null
    if (next === current) return
    _removeBlock()
    current = next
    if (next == null || !blocks[next]) return

    // Create a branch-scoped owner so all effects (eachBlock, bindText…)
    // are children of this node and get disposed when the branch is removed.
    const branchNode = {
      _fn: null,
      _deps: new Set(),
      _cleanups: [],
      _children: [],
      _owner: _owner,
      _notify() {},
      _run() {}
    }
    if (_owner) _owner._children.push(branchNode)
    currentBranchNode = branchNode

    const prevOwner = _owner
    _owner = branchNode
    let $dom
    try {
      const factory = blocks[next]
      // The context stack is reinstated as well as the owner: a branch that
      // flips later builds its content from inside a reactive effect, where
      // the stack has already unwound past the provider.
      $dom = withContext(() => factory.$dom ?? (typeof factory === 'function' ? factory() : factory))
    } finally {
      _owner = prevOwner
    }

    const node = $dom.$dom ?? $dom
    const marker = document.createComment(ANCHOR_DATA)
    if (noAnchor) {
      parent.appendChild(marker)
      parent.appendChild(node)
    } else {
      parent.insertBefore(marker, anchor)
      parent.insertBefore(node, anchor)
    }
    startMarker = marker
  })
}

export const ifBlockReadOnly = ifBlock

/**
 * keyBlock — destroy and recreate content whenever `keyFn()` changes.
 *
 * Used for {#key expr}...{/key}. Every time the key expression produces
 * a new value the inner block is torn down (effects disposed, DOM removed)
 * and a fresh instance is mounted. Useful for resetting component state or
 * replaying CSS enter animations when a dependency changes.
 *
 * @param {Comment}  anchor    Anchor comment node
 * @param {Function} keyFn     () => key value — tracked reactively
 * @param {Function} makeBlock Block factory — called with no args, returns DOM
 * @param {boolean}  noAnchor  True when anchor is the parent element (root)
 */
export function keyBlock(anchor, keyFn, makeBlock, noAnchor) {
  if (!_isBrowser)
    throw new Error('@frontierjs/mesa-runtime: keyBlock() called in a non-browser environment.')
  if (!anchor) return
  _keyed(anchor, keyFn, (key, parent) => {
    const $dom = makeBlock()
    const node = $dom?.$dom ?? $dom
    if (!node) return null
    const marker = document.createComment(ANCHOR_DATA)
    const before = noAnchor ? null : anchor
    parent.insertBefore(marker, before)
    parent.insertBefore(node, before)
    return marker
  }, noAnchor)
}

/**
 * `{@render name(args)}` where `name` is a prop or a variable: a snippet that
 * is replaced takes the old one's content with it, as `<C/>` does. Read once,
 * a snippet handed over after mount never appeared and a swapped one stayed.
 * A null draws nothing, except that a `{@render name()}` with no `?.` still
 * throws at mount, where the name was never given.
 */
export function renderSnippet(anchor, read, draw, optional) {
  if (!anchor) return
  let first = true
  _keyed(anchor, read, (snippet, parent) => {
    // The server's content for this site is adopted by the first draw or by none.
    const server = first ? anchor.__hyd : (anchor.__hyd = null)
    const skip = !snippet && (optional || !first)
    first = false
    if (skip) return null
    const marker = document.createComment(ANCHOR_DATA)
    parent.insertBefore(marker, server?.open ?? anchor)
    untrack(() => draw(anchor, snippet))
    return marker
  })
}

function _keyed(anchor, keyFn, place, noAnchor) {
  const withContext = captureContext()

  // A comment inserted immediately before the keyed content, owned by keyBlock.
  // Removal walks live siblings from it to the anchor, so an inner block that
  // rewrites its own content between mount and teardown — an {#await} swapping
  // its pending node for the resolved one — cannot strand anything. Holding the
  // content's first/last nodes left the resolved content on screen and appended
  // the new key's copy beside it.
  let startMarker = null
  let blockNode   = null
  // Track the last key value so we only remount when it actually changes.
  // Without this, if the key expression is a memo that re-runs due to an upstream
  // signal change (e.g. chain prop updating) but returns the same value (e.g. same
  // component function reference), keyBlock would still tear down and remount its
  // content — causing layout components to re-run their instance scripts on every nav.
  const _UNSET = Symbol()
  let prevKey = _UNSET

  const _remove = () => {
    _leave(blockNode, startMarker, noAnchor ? null : anchor)
    startMarker = blockNode = null
  }

  createEffect(() => {
    const key = keyFn()  // subscribe to key — track its value
    // Only remount if the key value actually changed (strict equality)
    if (prevKey !== _UNSET && key === prevKey) return
    prevKey = key
    const parent = noAnchor ? anchor : anchor.parentNode
    if (!parent) return

    _remove()

    // Scope all child effects to a fresh owner so they're disposed cleanly
    const owner = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: _owner, _notify() {}, _run() {}
    }
    if (_owner) _owner._children.push(owner)
    blockNode = owner

    const prevOwner = _owner
    _owner = owner
    try { startMarker = withContext(() => place(key, parent)) } finally { _owner = prevOwner }
  })
}



// A server render waits on every `{#await}` it started and writes the branch
// the promise settled into (`FJS-D1647`); `settleAwaits` is how renderToHTML
// waits. Only a server render collects: a tab would keep every promise alive.
const _serverAwaits = []

/** Resolve when every `{#await}` a server render started, and every one its
 *  settled branches started in turn, has mounted its branch; null when none
 *  is pending, so a render with no `{#await}` never yields — a yield lets an
 *  `$async` load settle and redraw the DOM path, which the string mode wrote
 *  once. */
export function settleAwaits() {
  return _serverAwaits.length ? _settleAwaits() : null
}
async function _settleAwaits() {
  while (_serverAwaits.length) {
    const failed = (await Promise.allSettled(_serverAwaits.splice(0))).find((r) => r.status === 'rejected')
    if (failed) throw failed.reason
    flushSync()
  }
}

/**
 * The owner and `$context` stack where a block is declared, for content it
 * builds after setup has returned: a branch built in a promise callback
 * otherwise runs under whatever owner the microtask finds, so its effects are
 * never disposed, and every `$context` read in it is `undefined` (`FJS-311`).
 *
 * @returns {(fn: Function) => any} run `fn` under a child of the captured owner
 */
export function captureScope() {
  const withContext = captureContext()
  const outer = _owner
  return (fn) => {
    const prev = _owner
    _owner = outer
    try { return createRoot(() => withContext(fn)) } finally { _owner = prev }
  }
}

/*
 * A `pending` or `failed` snippet as the compiler hands it to a block: it takes
 * the anchor to draw before. Marked, because a block also takes a factory that
 * returns its DOM, and telling the two apart by calling one built the snippet
 * twice, the first copy keeping its effects and attachments.
 */
const ANCHORED = Symbol.for('mesa.anchored')

export function anchored(fn) {
  fn[ANCHORED] = true
  return fn
}

/** What `fn` draws before an anchor, as a fragment, or null when it draws nothing. */
function _drawAnchored(fn, args) {
  const frag = document.createDocumentFragment()
  const tempAnchor = document.createComment(ANCHOR_DATA)
  frag.appendChild(tempAnchor)
  fn(tempAnchor, ...args)
  frag.removeChild(tempAnchor)
  return frag.hasChildNodes() ? frag : null
}

/** A `pending` or `failed` block's DOM, whichever of the two forms it has. */
function _callSnippetBlock(fn, ...args) {
  if (!fn) return null
  if (!fn[ANCHORED]) {
    let result
    try { result = fn(...args) } catch (_) { result = undefined }
    if (result && (result.$dom || result.nodeType)) return result
  }
  return _drawAnchored(fn, args)
}

/** The {:catch} of an {#await} written without one: draws nothing and says so. */
export function unshownRejection(e) {
  console.error('[Mesa] UNHANDLED_FAILURE: a promise rejected and nothing shows it; give the {#await} a {:catch error}, or the <mesa:mounted> a failed snippet or an onerror.', e)
  return _isBrowser ? document.createDocumentFragment() : null
}

export function awaitBlock(anchor, getPromise, pendingBlock, thenBlock, catchBlock, waits = true) {
  catchBlock ??= unshownRejection
  const withContext = captureContext()
  if (!_isBrowser)
    throw new Error(
      '@frontierjs/mesa-runtime: awaitBlock() called in a non-browser environment. ' +
        'Use the Mesa SSR compiler target.'
    )

  // Resolve a block result to actual DOM.
  // Block factories may be:
  //   1. A wrapper fn: ($parentElement) => makeBlock($tpl) — call to get factory
  //   2. A makeBlock factory: (v) => DOM — call to get DOM
  //   3. A snippet wrapper: (anchor, ...args) => inserts before anchor
  //   4. A DOM node or {$dom} object — use directly
  // A settled branch that throws during a server render fails the render, as
  // the string mode's does (`FJS-D1647`); swallowed, the page shipped without it.
  const _resolve = (fn, ...args) => {
    if (!fn) return null
    if (fn[ANCHORED]) return _drawAnchored(fn, args)
    // Call the outer wrapper fn (e.g. ($parentElement) => makeBlock(...)). A
    // snippet throws here for want of its anchor, so the throw is held until the
    // anchored call below has had its turn; one that draws nothing either way was
    // the branch's own error.
    let result, failed = null
    try { result = fn(...args) } catch (e) { failed = { e } }
    // If result is still a factory function (e.g. makeBlock returns (v) => DOM), call it
    if (typeof result === 'function') result = result()
    // Unwrap {$dom} wrapper
    if (result && result.$dom) result = result.$dom
    // If we got a DOM node/fragment, return it
    if (result && result.nodeType) return result
    // Snippet style — fn inserts before a temp anchor
    let drawn
    try { drawn = _drawAnchored(fn, args) } catch (e) { throw failed ? failed.e : e }
    if (!drawn && failed) throw failed.e
    return drawn
  }

  // The branch is delimited by a marker comment awaitBlock owns, not by the
  // branch's own first/last nodes — a nested block whose anchor is the first
  // node of this branch renders *before* that anchor, i.e. outside a
  // first/last range, and the old branch stayed on screen beside the new one.
  let startMarker = null
  let contentNode = null   // owner for the effects inside the mounted branch

  const _drop = () => {
    _leave(contentNode, startMarker, anchor)
    contentNode = startMarker = null
  }

  const _insert = ($dom) => {
    const parent = anchor.parentNode
    if (!parent || !$dom) return
    startMarker = document.createComment(ANCHOR_DATA)
    parent.insertBefore(startMarker, anchor)
    parent.insertBefore($dom, anchor)
  }

  // Build a branch under its own owner, tearing down the previous branch's
  // owner first.
  //
  // {:then} and {:catch} content is created inside promise callbacks, where the
  // module-global _owner is whatever happens to be running at microtask time —
  // normally null, occasionally an unrelated component mid-setup. Effects
  // created there were parented to nothing, so no disposal path could ever
  // reach them: they survived the component that created them and kept
  // responding to signal writes for the life of the page.
  const _mount = (outerOwner, factory, ...args) => {
    _drop()
    if (!factory) return
    const node = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: outerOwner, _disposed: false, _notify() {}, _run() {}
    }
    if (outerOwner) outerOwner._children.push(node)
    contentNode = node
    const prev = _owner
    _owner = node
    // Untracked: a branch is built inside the effect that reads the promise, and a
    // signal read while building it would rebuild the branch on every write.
    try { _insert(untrack(() => withContext(() => _resolve(factory, ...args)))) } finally { _owner = prev }
  }

  createEffect(() => {
    // The enclosing effect node — branch owners hang off it, and are removed
    // from its children on swap so re-runs cannot accumulate them.
    const outerOwner = _owner
    const promise = getPromise()
    if (!promise?.then) {
      _mount(outerOwner, thenBlock, promise)
      return
    }
    _mount(outerOwner, pendingBlock)
    let active = true
    onCleanup(() => { active = false })
    const server = waits && _isBrowser && !_isClient
    const settle = (factory, v) => {
      if (!active) return
      // Inside a promise callback a throw is an unhandled rejection no boundary
      // hears, so it is raised from here. A server render fails instead.
      try { _mount(outerOwner, factory, v) } catch (e) {
        if (server) throw e
        _drop()
        _raise(outerOwner, e)
      }
    }
    const settled = promise.then((value) => settle(thenBlock, value), (err) => settle(catchBlock, err))
    // A branch a re-run or a failed render disposed is not waited on: the
    // next render would otherwise wait on this one's promise.
    if (server) {
      _serverAwaits.push(settled)
      onCleanup(() => {
        const at = _serverAwaits.indexOf(settled)
        if (at !== -1) _serverAwaits.splice(at, 1)
      })
    }
  })
}

// ─── MOUNTED / BOUNDARY BLOCKS ────────────────────────────────────────────────

/**
 * onMounted(fn) — wraps an async function in a Promise that resolves after the
 * component mounts to the DOM. Used with <mesa:mounted> to gate the template.
 * Only one call per component is allowed — compiler error if used twice.
 */
export function onMounted(fn) {
  return new Promise((resolve, reject) => {
    onMount(() => {
      try {
        Promise.resolve(fn?.()).then(resolve, reject)
      } catch (err) {
        reject(err)
      }
    })
  })
}

/**
 * mountedBlock — gate the entire component template behind a mount Promise.
 *
 * Shows pendingBlock while the promise is in flight.
 * On rejection: calls onerror(err) if provided AND shows failedBlock(err) if
 * provided — both run independently.
 * On resolution: shows contentBlock().
 *
 * @param {Comment}   anchor        Anchor comment node
 * @param {Function}  getPromise    () => Promise — the $mounted() promise
 * @param {Function}  pendingBlock  () => DOM | null — shown while loading
 * @param {Function}  contentBlock  (v) => DOM | null — shown on success
 * @param {Function}  failedBlock   (err) => DOM | null — shown on rejection
 * @param {Function}  onerror       (err) => void — programmatic error side-effect
 */
export function mountedBlock(anchor, getPromise, pendingBlock, contentBlock, failedBlock, onerror) {
  // wrappedCatch is a factory-style function (returns DOM node, frag, or null).
  // It's passed directly to awaitBlock's catchBlock — NOT through _callSnippetBlock —
  // by wrapping it so it always returns a non-null sentinel (empty div) when there's
  // no failedBlock, preventing the snippet retry path from double-firing onerror.
  const wrappedCatch = (failedBlock || onerror)
    ? (err) => {
        onerror?.(err)
        return _callSnippetBlock(failedBlock, err) ?? document.createDocumentFragment()
      }
    : null

  // Wrap contentBlock to check the resolved value — only suppress if explicitly false.
  // undefined/null (plain $mounted with no return value) → show content as before.
  // false / 0 / '' → suppress — caller is explicitly gating.
  // Truthy → show content normally.
  const wrappedContent = contentBlock
    // An empty fragment, not null: null is retried in the snippet calling style,
    // which builds the gated content
    ? (value) => (value === false || value === 0 || value === '')
      ? document.createDocumentFragment()
      : contentBlock(value)
    : null

  // `$.mounted` settles in `onMount`, which a server render never runs, so a
  // render that waited on it would never return.
  awaitBlock(anchor, getPromise, pendingBlock, wrappedContent, wrappedCatch, false)
}

// Run a failed load again: the load it waited on where that is what failed, since
// its own loader was never called (`FJS-D2393`).
function retryLoad(state) {
  if (untrack(() => state.error) === null) return
  const failed = (state._upstream ?? []).filter((u) => untrack(() => u.error) !== null)
  if (!failed.length) state.refresh?.()
  for (const u of failed) retryLoad(u)
}

/**
 * boundaryBlock — reactively gate template content behind $async state objects.
 *
 * Reads .loading / .error / .status from each state object inside a createEffect
 * so the block re-evaluates whenever any async state changes. The state objects
 * are produced by makeAsyncState() and their properties are signal getters, so
 * accessing them here subscribes to the underlying signals automatically.
 *
 * States:
 *   - the content threw          → failedBlock(err, reset)  [FJS-D372]
 *   - any state.error !== null  → failedBlock(err, reset)  [error wins; reset loads again]
 *   - any state.loading === true → pendingBlock()   [first-load gate]
 *   - any state with no answer yet → pendingBlock()  [retry of a failed first load]
 *   - all resolved              → contentBlock()    [mounted once, stays]
 *
 * A throw is caught only where a `failed` exists to show — with no failedBlock
 * it carries on up the owner tree to the next boundary. The content is disposed
 * rather than left half-built, and `reset` builds it again (`FJS-D375`). In a
 * server render nothing is caught: a prerendered `failed` is an error page
 * published with nothing reporting it, so the throw fails the render
 * (`FJS-D377`).
 *
 * @param {Comment}   anchor        Anchor comment node
 * @param {Function}  getStates     () => makeAsyncState[] — reactive getter
 * @param {Function}  contentBlock  () => DOM | null
 * @param {Function}  pendingBlock  () => DOM | null
 * @param {Function}  failedBlock   (err, reset?) => DOM | null
 */
export function boundaryBlock(anchor, getStates, contentBlock, pendingBlock, failedBlock) {
  const withContext = captureContext()
  if (!_isBrowser)
    throw new Error('@frontierjs/mesa-runtime: boundaryBlock() called in a non-browser environment.')

  let contentMounted = false
  let startMarker  = null   // comment delimiting the mounted branch, owned here
  let branchNode   = null   // owner node for the mounted branch's effects
  let pendingUp    = false  // the mounted branch is the pending one

  const catches = !!failedBlock && _isClient
  const NONE = {}
  let caught = NONE
  let tries  = 0
  const [attempt, setAttempt] = createSignal(0)
  const reset = () => {
    if (caught === NONE) return
    caught = NONE
    contentMounted = false
    setAttempt(++tries)
  }
  // A throw from a node inside the content, during a flush. The content goes
  // now, so nothing else queued inside it runs against a half-built region;
  // the failed branch is mounted by the boundary's own effect when it re-runs.
  const _catch = (e) => {
    if (branchNode) {
      _disposeNode(branchNode)
      branchNode = null
    }
    caught = e
    setAttempt(++tries)
  }

  const _drop = () => {
    _leave(branchNode, startMarker, anchor)
    branchNode = startMarker = null
  }

  const _insert = ($dom) => {
    const parent = anchor.parentNode
    const node = $dom?.$dom ?? $dom
    if (!parent || !node) return
    startMarker = document.createComment(ANCHOR_DATA)
    parent.insertBefore(startMarker, anchor)
    parent.insertBefore(node, anchor)
  }

  // Build a branch under its own owner, disposing the previous branch's owner
  // first.
  //
  // Branch content used to be built with whatever _owner was ambient — the
  // boundary's own effect node — and an effect never disposes its own children
  // on re-run. So every swap (pending → content, content → failed, …) left the
  // outgoing branch's effects alive: they kept re-running on every write to
  // anything they read, rendering into DOM that had already been detached, for
  // the life of the page, one more set per swap.
  const _mountBranch = (outerOwner, factory, ...args) => {
    pendingUp = false
    // Before the build: content that throws would leave the last branch on
    // screen, disposed and answering nothing.
    _drop()
    if (!factory) return
    const node = {
      _fn: null, _deps: new Set(), _cleanups: [], _children: [],
      _owner: outerOwner, _disposed: false, _notify() {}, _run() {}
    }
    if (outerOwner) outerOwner._children.push(node)
    branchNode = node
    // The content is a block factory and is called once. `_callSnippetBlock`
    // retries a call that threw in the snippet calling style, which would build
    // content that threw a second time, under the same owner.
    const content = factory === contentBlock
    if (content && failedBlock) node._catch = catches ? _catch : _rethrow
    const prev = _owner
    _owner = node
    try {
      _insert(withContext(() => content ? factory() : _callSnippetBlock(factory, ...args)))
    } finally { _owner = prev }
  }

  createEffect(() => {
    // The enclosing effect node — branch owners hang off it, and are removed
    // from its children on swap so re-runs cannot accumulate them.
    const outerOwner = _owner
    attempt()
    if (caught !== NONE) {
      contentMounted = false
      _mountBranch(outerOwner, failedBlock, caught, reset)
      return
    }
    const states = getStates()
    // Error wins — show failed if any state has an error
    const errState = states.find(s => s.error !== null)
    if (errState) {
      contentMounted = false
      _mountBranch(outerOwner, failedBlock, errState.error, () => {
        for (const s of untrack(getStates)) retryLoad(s)
      })
      return
    }
    // First-load gate — show pending while any state is still loading, or is
    // running again after a first load that failed: not `loading`, and no value
    if (states.some(s => s.loading || s._answered === false)) {
      // A rebuild would discard the pending branch's DOM state (a focused input)
      if (pendingUp && branchNode) return
      _mountBranch(outerOwner, pendingBlock)
      pendingUp = !!pendingBlock
      return
    }
    // All resolved — mount content once and leave it
    if (!contentMounted) {
      contentMounted = true
      const comps = _compStack.length
      const ctxs = _contextStack.length
      try {
        _mountBranch(outerOwner, contentBlock)
      } catch (e) {
        // Building the content threw — this effect's own first run, or a
        // rebuild after `reset`. Not a flush throw, so `_runNode` never saw it.
        if (!catches) { _drop(); throw e }
        _unwindComponents(comps, ctxs)
        console.error(e)
        caught = e
        contentMounted = false
        _mountBranch(outerOwner, failedBlock, e, reset)
      }
    }
  })
}

/*
 * A snippet written inside a component tag — `slot=` content and unslotted
 * content are rewritten to one by the compiler (`FJS-D668`) — is marked, so the
 * child can tell content it drops from a function prop it does not declare.
 */
const CONTENT = Symbol.for('mesa.content')

export function content(fn) {
  fn[CONTENT] = true
  return fn
}

/*
 * Content handed to a component that takes no prop of its name is dropped, and
 * was dropped in silence: `<Button>Go</Button>` against a component whose label
 * is a `text` prop rendered an empty button, and nothing said so at any layer
 * (`FJS-926`).
 *
 * Graded against the props the component DECLARES, a `<slot>` declaring one,
 * not against what it has rendered so far. Svelte's equivalent asks the second
 * question and has answered the same false positive twice (their #4546,
 * reopened as #6325): a component that renders its content conditionally —
 * `{#if children}{@render children()}{/if}` — has rendered nothing at the
 * moment the check runs, and an accordion whose content sits behind
 * `{#if expanded}` is the same trap one step further out.
 *
 * Their other false positive cannot arise here: whitespace-only children
 * compile to no snippet, so `<Child>\n</Child>` passes nothing.
 *
 * Once per component-and-name, because a list renders one component many times
 * and a warning per row is a warning nobody reads. Not gated on a dev build —
 * the check is a lookup against a static list, and dropped content is a bug in
 * every build, including the server render an email goes out on.
 */
const _warnedContent = new Set()

export function unclaimedContent(props, declared, componentName, renders = []) {
  if (!props) return
  for (const name of Object.keys(props)) {
    if (!props[name]?.[CONTENT] || declared.includes(name)) continue
    const key = `${componentName}:${name}`
    if (_warnedContent.has(key)) continue
    _warnedContent.add(key)
    console.warn(
      `[Mesa] <${componentName}> was given ${name === 'children' ? 'children' : `content for "${name}"`} ` +
      `and renders no {@render ${name}}, so it has been dropped. ` +
      (renders.length ? `It renders: ${renders.join(', ')}.` : 'It renders no content at all — pass it as a prop.') +
      (declared.length ? ` It takes: ${declared.join(', ')}.` : '')
    )
  }
}

/** Test seam: the warning fires once per component-and-name for the process. */
export function resetContentWarnings() { _warnedContent.clear() }

/**
 * restProps — everything the caller passed that the component did not declare.
 *
 * Backs `$attributes`. A component kit cannot enumerate every attribute a
 * caller might need — `id`, `aria-label`, `title`, `data-*`, `form` — and
 * before this, `$attributes` was `$option.props` unfiltered, so spreading it
 * put `tone="danger" variant="ghost"` on the DOM node beside them.
 *
 * `class` never comes through: it arrives as the `$class` prop and is applied
 * by bindClassPassthrough, which MERGES. Spreading it here would replace the
 * element's own classes — including the scope class — instead.
 *
 * @param {object} props     — $option.props
 * @param {string[]} declared — prop names the component declared
 */
export const REST_PROPS = Symbol.for('mesa.restProps')

export function restProps(props, declared) {
  // Content is not an attribute. A component that receives content it does not
  // declare would otherwise spread the snippet onto its own root element, and
  // `children` is getter-only on Element — so passing content to a component
  // that renders none threw from inside spreadAttributes and took the render
  // with it. `unclaimedContent` is what reports it.
  const skip = new Set([...(declared ?? []), 'class', '$class', 'children'])
  // OWN keys only. A caller spreading a class instance, or a payload built with
  // Object.create, hands over an object whose prototype carries data — and a
  // `for…in` walk paints every one of those onto the element as an attribute.
  const pick = (src) => {
    const out = {}
    if (src) for (const k of Object.keys(src)) if (!skip.has(k) && !src[k]?.[CONTENT]) out[k] = src[k]
    return out
  }

  // Shallow equality, so a push carrying only declared props does not wake
  // every element spreading this object. The value is rebuilt on every push,
  // so reference equality would never hold.
  const same = (a, b) => {
    const ka = Object.keys(a)
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && Object.is(a[k], b[k]))
  }
  const [read, write] = createSignal(pick(props), { equals: same })

  // The sink pushProps writes through. Registered under a symbol so it cannot
  // collide with a declared prop name, and skipped by every consumer that walks
  // the registry expecting prop accessors.
  if (_propRegistry) _propRegistry.set(REST_PROPS, { setRest: (next, forced) => {
    const rest = pick(next)
    write(rest, forced && Object.values(rest).some((v) => v !== null && typeof v === 'object'))
  } })

  // A live view rather than a copy. The copy was taken once at init, so a
  // forwarded dynamic attribute was frozen at its first value while the
  // component's own children — the same expression — tracked correctly.
  return new Proxy({}, {
    get: (_t, k) => read()[k],
    has: (_t, k) => k in read(),
    ownKeys: () => Reflect.ownKeys(read()),
    getOwnPropertyDescriptor: (_t, k) => {
      const cur = read()
      if (!(k in cur)) return undefined
      return { value: cur[k], enumerable: true, configurable: true, writable: true }
    },
  })
}

/**
 * Settable property descriptors for an element, from its WHOLE prototype chain.
 *
 * One level is not enough and the difference is not academic: `value` is on
 * HTMLInputElement.prototype, but `onclick` is on HTMLElement.prototype and
 * `id` on Element.prototype. Reading only getPrototypeOf(el) found the first
 * and missed the other two, so spread sent them down the setAttribute path.
 * Cached per prototype — the chain never changes for a given element type.
 */
const _protoDescCache = new WeakMap()
function _protoDescs(el) {
  const proto = Object.getPrototypeOf(el)
  let descs = _protoDescCache.get(proto)
  if (!descs) {
    descs = {}
    for (let o = proto; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
      for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(o))) {
        if (!(k in descs)) descs[k] = d
      }
    }
    _protoDescCache.set(proto, descs)
  }
  return descs
}

// `SPREAD_REFUSED` is the server's list: a spread may not carry a key that
// parses data as markup, on either path.

/* `later` answers the names written after this spread on the same element, by an
   attribute or another spread: those are not this one's to write. */
export function spreadAttributes(el, fn, later) {
  const propDescs = _protoDescs(el)
  let prev = {}
  // What the element was written with, under each key this spread has taken.
  const authored = new Map()
  // The class tokens this spread put there, the only ones it may take away: the
  // markup's own and the scope class stay, as the server render keeps them.
  let classes = new Set()
  const setSpreadClass = (v) => {
    const next = new Set(v == null || v === false ? [] : ('' + v).split(/\s+/).filter(Boolean))
    for (const c of classes) {
      if (!next.has(c) && holdClass(el, c, -1) <= 0) el.classList.remove(c)
    }
    const mine = new Set()
    for (const c of next) {
      if (classes.has(c)) mine.add(c)
      else if (!el.classList.contains(c) || el.__held?.get(c) > 0) { holdClass(el, c, 1); mine.add(c) }
      el.classList.add(c)
    }
    classes = mine
    if (el.getAttribute('class') === '') el.removeAttribute('class')
  }
  // A spread's KEYS come from data, so one of them can be a string the DOM
  // refuses as an attribute name. `setAttribute` answers that with a thrown
  // `InvalidCharacterError`, and an unguarded throw here escapes the effect and
  // takes the whole page render down over one key. Skipping is the same move
  // this function already makes for a getter-only property, and for the same
  // reason. The DOM is asked rather than a name pattern restated here, because
  // a second definition of *what is a legal attribute name* would be wrong in
  // exactly the cases that matter (FJS-872).
  const _set = (k, v) => {
    try { _setOne(k, v) } catch (e) {
      if (e?.name !== 'InvalidCharacterError') throw e
      warnRefusedName(el.tagName?.toLowerCase() ?? '?', k)
    }
  }
  const _setOne = (key, v) => {
    const k = PROP_ATTR[key] ?? key
    if (SPREAD_REFUSED.has(k)) {
      if (v != null) warnRefusedMarkup(el.tagName?.toLowerCase() ?? '?', k)
      return
    }
    if (refusedURL(k, v)) {
      warnRefusedURL(el, k, v, '{...spread} — ')
      el.removeAttribute(k)
      return
    }
    // An `on*` key holding a FUNCTION is the forwarded handler the block below
    // exists for. Holding a string it is a handler COMPILED FROM DATA, which is
    // the same sink one door along.
    if (isHandlerName(k) && v != null && typeof v !== 'function') {
      warnRefusedHandler(el.tagName?.toLowerCase() ?? '?', k, v)
      return
    }
    if (k === 'class') return setSpreadClass(v)
    if (k === 'style') {
      if (_isClient) set_attribute(el, 'style', v)
      else el.setAttribute('style', joinStyle(styleParts(v ?? '')))
      return
    }
    // A function is never a meaningful attribute string. `<Btn onclick={fn}>`
    // forwarded through {...$attributes} used to reach the DOM as
    // onclick="() => $$set_clicks(…)" — the handler stringified into an inline
    // attribute, where it silently never fires.
    // A getter with no setter is a dead end in both directions: assigning
    // throws, and a function cannot be serialized into an attribute either.
    // Skipping is the only move left, and it keeps one stray prop from taking
    // the whole render down — `children` is getter-only on Element.
    //
    // The test is a getter WITHOUT a setter, not the absence of a setter: an
    // event-handler property is a plain own property in some DOM
    // implementations, and refusing to assign where no descriptor exists stops
    // `onclick` being forwarded at all.
    // `<option>` keeps the value itself, which its `value` property cannot.
    if (k === 'value' && el.tagName === 'OPTION') return set_attribute(el, k, v)
    const desc = propDescs[k]
    const readOnly = !!desc && !desc.set && !desc.writable
    if (typeof v === 'function' || typeof prev[key] === 'function') {
      if (!readOnly) el[k] = v ?? null
      return
    }
    // A string meant for a boolean property is markup: `spellcheck="false"`
    // assigned to the property is true, since any non-empty string is, where
    // the attribute parser reads "false" as false. `set_attribute` already
    // answers the same string with setAttribute; _DOM_PROPS keys keep the
    // property because the attribute stops reflecting once it is written.
    if (desc?.set && !(typeof v === 'string' && typeof el[k] === 'boolean' && !_DOM_PROPS.has(k))) {
      if (v != null) { el[k] = v; return }
      // No value removes the attribute. A string property stringifies null, so
      // assigning it left title="null" behind. What no attribute holds
      // (`textContent`, `srcObject`, `ariaLabel`) is still cleared by null, once
      // this spread has written it.
      if (_BOOL_DOM_PROPS.has(k) || _TEXT_DOM_PROPS.has(k) || el.hasAttribute(k)) set_attribute(el, k, null)
      else if (prev[key] != null ? el[k] !== '' : el.localName.includes('-') && !(k in HTMLElement.prototype)) el[k] = null
      return
    }
    // A spread's `false` is the word on a key that is not boolean, and a
    // property name an element lacks is only an attribute.
    if (v === false ? !BOOL.has(k) : v != null && _DOM_PROPS.has(k)) el.setAttribute(k, '' + v)
    else set_attribute(el, k, v)
  }
  createEffect(() => {
    const state = fn() ?? {}
    const taken = new Set(later?.())
    for (const k in state) {
      if (taken.has(k)) { delete prev[k]; continue }
      if (prev[k] !== state[k]) {
        if (!authored.has(k)) authored.set(k, el.getAttribute(PROP_ATTR[k] ?? k))
        _set(k, state[k])
        prev[k] = state[k]
      }
    }
    for (const k in prev) {
      if (!(k in state)) {
        _set(k, null)
        delete prev[k]
        const was = authored.get(k)
        if (was != null && k !== 'class') set_attribute(el, PROP_ATTR[k] ?? k, was)
      }
    }
  })
}

/**
 * Ordered watch group — $: { dep, handler \n dep, handler }
 *
 * Entries subscribe individually so only changed-dep handlers run.
 * When any dep fires, the group schedules a microtask flush.
 * On flush: entries whose deps fired run in declared order, all inside batch().
 * Multiple dep changes in the same tick coalesce into one flush.
 *
 * Creating the group subscribes every entry and runs no handler: like the
 * unbraced `$: dep, handler`, a group answers changes, not the mount.
 *
 * A handler that takes the value gets `(value, prev)`, and its cleanup runs
 * before its next run and when the group goes.
 *
 * @param {Array<{ deps: Function[], handler: Function, value?: Function }>} entries
 */
export function orderedGroup(entries) {
  let scheduled = false
  const dirty = new Set()

  const flush = () => {
    scheduled = false
    if (!dirty.size) return
    const toRun = entries.filter((e) => dirty.has(e))
    dirty.clear()
    batch(() => {
      for (const entry of toRun) entry.node._run()
    })
  }

  const schedule = (entry) => {
    dirty.add(entry)
    if (!scheduled) {
      scheduled = true
      _resolved.then(flush)
    }
  }

  // One effect per entry reads its deps to subscribe; after the first run,
  // which only subscribes, a wake schedules the handler for the group's flush.
  let mounting = true

  for (const entry of entries) {
    // Never run by the queue: it owns what the handler registers.
    let next, prev
    entry.node = _makeNode(() => untrack(() => {
      const was = prev
      prev = next
      return entry.handler(next, was)
    }))
    createEffect(() => {
      // Read all deps to subscribe this effect node to their signals.
      // A dep is a read function (watchPath) or a tracked object (track) —
      // the compiler emits both shapes, so read through get(), which handles
      // each. Calling dep() directly threw "dep is not a function" on mount
      // for every `$: { dep, () => … }` group with a local signal dep.
      for (const dep of entry.deps) get(dep)
      next = entry.value?.()
      if (mounting) prev = next
      else schedule(entry)
    })
  }

  mounting = false
}

// ─── Watch trie ───────────────────────────────────────────────────────────────
//
// A watch declared at path P covers P and everything beneath it:
//
//   $: page                     → the whole object opts into deep reactivity
//   $: page.user.preferences    → that subtree only
//   $: page.user.name           → unaffected by writes under .preferences
//
// The declared paths are stored as a trie of key segments rather than as
// dot-joined strings. Strings looked simpler but could not express the rule
// correctly:
//
//   * A key containing a dot was indistinguishable from a path. Writing
//     `obj['a.real'] = 1` produced the path "a.real", whose textual parent is
//     "a" — so it woke a watcher on `obj.a`, an unrelated property. i18n
//     catalogs, API payloads and CSS-ish maps all hit this.
//   * Resolving a read to its covering watch meant slicing the string once per
//     level, inside a get trap that already runs once per level — quadratic in
//     nesting depth.
//
// Segments fix both by construction: a key is one segment whatever it contains,
// ancestry is a parent pointer, and `cover` is precomputed so a read resolves in
// constant time.
//
// Each node holds:
//   sig      the watch declared exactly here, or null
//   cover    the nearest watch at or above here — what a read subscribes to
//   children Map<segment, node>
//   parent   for the ancestor walk on write
function _watchNode(parent) {
  const n = { sig: null, cover: parent ? parent.cover : null, children: new Map(), parent, root: null }
  n.root = parent ? parent.root : n
  return n
}

function _watchChild(node, key) {
  return node ? node.children.get(key) ?? null : null
}

// Descending into a property nobody declared a watch for still has to remember
// where it is: a write down there must notify the ancestors that cover it. The
// trie is not grown to record it — every read would allocate a node — so the
// position is an off-trie marker that carries the ancestor's cover and points
// back at it. All unwatched siblings resolve identically, so one marker per
// parent is enough, and descending further reuses it rather than chaining.
const _NO_CHILDREN = new Map()
function _watchDescend(node, key) {
  const child = _watchChild(node, key)
  if (child) return child
  if (!node || node.children === _NO_CHILDREN) return node
  return node._off ??
    (node._off = { sig: null, cover: node.cover, children: _NO_CHILDREN, parent: node, root: node.root })
}

function _watchEnsure(root, segments) {
  let n = root
  for (const seg of segments) {
    let c = n.children.get(seg)
    if (!c) { c = _watchNode(n); n.children.set(seg, c) }
    n = c
  }
  return n
}

// Declaring a watch changes what everything beneath it resolves to, so `cover`
// is recomputed for the affected subtree. Only nodes without their own `sig`
// inherit — a finer watch already covering itself keeps winning. Registration
// happens during component init; reads happen on every render, which is why the
// cost lives here rather than in the get trap.
function _watchRefreshCover(node) {
  node.cover = node.sig ?? (node.parent ? node.parent.cover : null)
  if (node._off) node._off.cover = node.cover
  for (const child of node.children.values()) _watchRefreshCover(child)
}

// A read of node[key] subscribes to the nearest watch covering it: the child's
// own cover when that segment is declared, otherwise the container's.
//
// A read no watch covers yet waits on its store's ARM instead (`FJS-D2391`).
// Subscribing only to a cover that existed at read time made the page's answer
// depend on mount order: a reader mounted before the component declaring the
// `$:` never followed it. The arm is fired by a registration, never by a write,
// so a path nobody watches stays inert and a write to it wakes nobody. The
// mark keeps that read out of an imported helper's dev warning: no change to
// an unwatched path reaches anyone, so there is nothing for it to miss.
function _watchSubscribe(node, key) {
  const child = _watchChild(node, key)
  const sig = child ? child.cover : node && node.cover
  if (sig) sig.read()
  else if (node) {
    const [read] = node.root.arm ??= createSignal(undefined, { equals: () => false })
    read._src._arm = true
    read()
  }
}

// A read that finds nothing at node[key] stops there: `s.sel?.n` never reaches
// the `n` a soft watch, `$: s.sel?.n`, sits on. What it is waiting for is that
// parent arriving, which fires the watches declared beneath it, so it subscribes
// to those.
function _watchSubscribeBeneath(node, key) {
  const child = _watchChild(node, key)
  if (child) for (const c of child.children.values()) _watchReadSubtree(c)
}

function _watchReadSubtree(n) {
  if (n.sig) n.sig.read()
  for (const c of n.children.values()) _watchReadSubtree(c)
}

// A write at node[key] notifies every watch that covers it — the exact segment
// if declared, then each ancestor up to the root. Firing only the immediate
// parent, as the string version did, meant `$: a` saw `a.e` but not `a.b.c`: a
// subtree watch that worked at depth one and silently stopped at depth two.
// Everything BENEATH it as well: replacing the object at `page.data` changes
// the value of `page.data.title`, and walking upward alone left that watch
// silent, so a router that swaps the whole payload on navigation rendered the
// previous page (`FJS-832`). The subtree is the DECLARED watches under the
// written key — a key nobody declared has no node and no descendants, which is
// the hot case and costs the walk nothing.
function _watchFire(node, key) {
  const child = _watchChild(node, key)
  if (child) _watchFireSubtree(child)
  let n = child ? child.parent : node
  while (n) {
    if (n.sig) n.sig.fire()
    n = n.parent
  }
}

/*
 * Fire the node itself and every watch above it, touching no key.
 *
 * A symbol-keyed write is a change to the OBJECT — it just is not a change at
 * a path, because a symbol cannot be a watch segment and the get trap never
 * subscribes to one. Firing nothing at all left the whole-object watch silent
 * where the same write with a string key wakes it, which is the difference a
 * `$: store` is there to catch.
 */
/*
 * A write that the target refused. Object.freeze is the ordinary cause, and
 * the native message names the property and `#<Object>` — so on a store of any
 * size the reader is told a `b` somewhere is read-only. The path and the fact
 * that it is frozen are what make that actionable.
 */
/*
 * A write from inside a memo, refused in a dev build (`FJS-D1367`).
 *
 * A memo is LAZY: it recomputes when something reads it, and stops the moment
 * nothing does. So a memo written for its side effect works while a screen
 * happens to be reading it and then quietly stops — the write does not fail,
 * it just never happens again, which is the shape that gets diagnosed as a
 * data problem. The compiler refuses the write it can see in a `const`
 * initializer; this catches one reached through a call. A production build
 * does not check, so the write goes through there.
 *
 * Only a memo node carries `_out`: an effect in the derived tier writes by
 * design and is not refused.
 */
function _refuseMemoWrite(written) {
  const memo = __dev._bySrc.get((_listener ?? _boundaryMemo)._out)?.name
  throw new Error(
    `[Mesa] ${memo ? `'${memo}'` : 'A derived value'} wrote ${written} while it computed, ` +
    `and a derived value runs only when read. Write it in a '$:' or an event handler.`,
  )
}

// `const { rows, loading } = r.tethered()` reads each key once, at setup, and a
// resource handle's keys are getters over signals: the screen stays on the
// first answer. The compiler cannot see the handle's shape, so a dev build
// reads the descriptors of the one value the destructure was bound to (FJS-D667).
// Once per site, since a component mounts many times.
const _warnedDestructures = new Set()

function _accessorDescriptor(obj, key) {
  for (let o = obj; o != null && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    const d = Object.getOwnPropertyDescriptor(o, key)
    if (d) return d
  }
  return undefined
}

export function warnDestructuredAccessors(source, keys, site) {
  if (source == null || typeof source !== 'object' || _warnedDestructures.has(site)) return
  const getters = keys.filter((k) => _accessorDescriptor(source, k)?.get)
  if (!getters.length) return
  _warnedDestructures.add(site)
  console.warn(
    `[Mesa] \`${site}\` reads ${getters.join(', ')} once, when the component is set up, ` +
    `and ${getters.length > 1 ? 'they are getters' : 'it is a getter'} on what the call handed back, ` +
    `so the value will not follow. Read through the handle in the markup, or write ` +
    `$: ${getters[0]} = … to follow it.`
  )
}

/** Test seam: the destructure warning is once per site per process. */
export function resetDestructureWarnings() { _warnedDestructures.clear() }

function _frozenWriteError(cause, key, pathPrefix) {
  const at = pathPrefix ? `${pathPrefix}.${String(key)}` : String(key)
  const frozen = /read only|not extensible|read-only/i.test(cause?.message ?? '')
  const err = new TypeError(
    `[Mesa] cannot write ${at} — ` +
    (frozen
      ? `the object holding it is frozen. Object.freeze() and reactive state are ` +
        `different answers to the same question; keep the frozen value outside the ` +
        `store, or write a copy back to ${pathPrefix || 'the store'} instead of mutating in place.`
      : cause?.message ?? 'the write was refused'),
    { cause },
  )
  return err
}

function _watchFireSelf(node) {
  for (let n = node; n; n = n.parent) if (n.sig) n.sig.fire()
}

function _watchFireSubtree(n) {
  if (n.sig) n.sig.fire()
  for (const c of n.children.values()) _watchFireSubtree(c)
}

// One proxy per raw object per store. Keyed by the TARGET rather than by the
// path it was reached along, because a path key gives one object two proxies
// the moment it is reachable twice — `state.selected = state.items[0]` then
// made `state.selected === state.items[0]` false, `indexOf` -1, `Set.has`
// false and an {#each} keyed on the object rebuild every row.
//
// The path key was carrying a second job: the watch NODE, which differs per
// path and is what a read subscribes to and a write fires. That moves onto the
// entry as a list — an object reached at two paths is genuinely at both, so
// reads subscribe to both covers and writes notify both, which is a superset of
// what the path-keyed version did rather than a narrowing.
//
// The outer key is the store's trie root, so entries die with the store and a
// local `let`'s proxies cannot be reached from an imported store's.
const _proxyRegistry    = new WeakMap() // trieRoot → WeakMap<target, { proxy, nodes }>
const _signalRegistry   = new WeakMap() // rootObj → root watch node

const _ARRAY_MUTATORS = new Set([
  'push',
  'pop',
  'shift',
  'unshift',
  'splice',
  'sort',
  'reverse',
  'fill',
  'copyWithin'
])

function _storeProxies(trieRoot) {
  let m = _proxyRegistry.get(trieRoot)
  if (!m) _proxyRegistry.set(trieRoot, m = new WeakMap())
  return m
}

// The one door to a child proxy. A cache hit merges the node the value was
// reached through, so an alias registers its watch position without minting a
// second proxy. A replaced value self-heals for free: a new object is a new key.
//
// `byTarget` is passed rather than looked up, and the child path is joined on a
// MISS only: both run once per nested read on every render, and a WeakMap
// lookup plus a string concat there is the whole read cost of the store.
function _proxyFor(obj, byTarget, node, pathPrefix, key) {
  const hit = byTarget.get(obj)
  if (hit) {
    if (hit.nodes[0] !== node && !hit.nodes.includes(node)) hit.nodes.push(node)
    return hit.proxy
  }
  const path = key === undefined ? pathPrefix
             : pathPrefix ? `${pathPrefix}.${key}` : key
  const entry = { proxy: null, nodes: [node], raw: obj }
  entry.proxy = _buildProxy(obj, byTarget, entry, path)
  byTarget.set(obj, entry)
  _proxyTarget.set(entry.proxy, entry)
  return entry.proxy
}

// proxy → its entry, root and nested alike: `raw` strips it on write, `nodes`
// is where a watch on it belongs.
const _proxyTarget = new WeakMap()

// Objects that carry internal slots break when their methods are invoked with
// `this` bound to a Proxy — `p.when.getTime()` threw "this is not a Date
// object", `p.tags.add(x)` threw "incompatible receiver". Wrapping them bought
// nothing anyway: their contents live in slots the get/set traps never observe,
// so they could never have been reactive. Hand them through untouched, where
// they work normally and are simply inert state.
//
// A class instance with private fields has the same problem and is NOT excluded
// here — excluding it would silently drop reactivity for ordinary classes, which
// do work. Private-field classes remain unsupported inside watched state.
function _isOpaque(v) {
  const c = v.constructor
  if (c === Object || c === Array || c === undefined) return false // fast path
  // A platform object names its own kind here: '[object Map]', '[object URL]'.
  return !/ (Object|Array)\]$/.test(Object.prototype.toString.call(v))
}

// A Map, a Set or a Date reached through watched state is inert, and inert is
// indistinguishable from broken from the outside: `state.tags = new Set()` then
// `state.tags.add('x')` compiles clean, runs clean and renders nothing. The
// contents live in internal slots no trap observes, so making them reactive is
// a different question; saying so is not. Once per value, the shape
// `_warnAccessorWatch` uses for a watch that can never fire.
const _warnedOpaque = new WeakSet()
function _warnOpaqueWatch(value, path) {
  if (typeof console === 'undefined' || !console.warn) return
  const kind = value instanceof Map ? 'Map'
             : value instanceof Set ? 'Set'
             : value instanceof Date ? 'Date'
             : null
  if (!kind || _warnedOpaque.has(value)) return
  _warnedOpaque.add(value)
  console.warn(
    `[Mesa] ${path || 'a watched property'} holds a ${kind}, which is inert state: ` +
    `mutating it in place notifies nothing and re-renders nothing. Replace the ` +
    `whole value instead (e.g. \`s = new ${kind}(s)\` after the change), or keep ` +
    `it in a plain object or array.`
  )
}

// The watched value itself, rather than something inside it: `let s = new Map()`
// under `$: s` is handed back as it is, as a nested one is (RULE 49). A proxy is
// asked nothing: reading its `constructor` would subscribe the caller.
function _isOpaqueRoot(obj) {
  if (_proxyTarget.has(obj) || !_isOpaque(obj)) return false
  _warnOpaqueWatch(obj, 'a watched value')
  return true
}

// A data property that can neither be written nor redefined. The object it holds
// is handed back unwrapped, so nothing below it is watched.
function _isLocked(target, key) {
  const d = Reflect.getOwnPropertyDescriptor(target, key)
  return d !== undefined && d.configurable === false && d.writable === false
}

// Unwrapped is right for a deep-frozen value, which cannot change. A MUTABLE
// object under a frozen parent is the shape that fails quietly: a write to it
// reaches the raw object and fires no watch. Once per value, as
// `_warnOpaqueWatch` does.
const _warnedLocked = new WeakSet()
function _warnLockedWatch(value, path) {
  if (typeof console === 'undefined' || !console.warn) return
  if (Object.isFrozen(value) || _warnedLocked.has(value)) return
  _warnedLocked.add(value)
  console.warn(
    `[Mesa] ${path || 'a watched property'} is a read-only property of a frozen ` +
    `object, so the object it holds cannot be watched: a write inside it ` +
    `re-renders nothing. Freeze it too if it is constant, or leave the parent unfrozen.`
  )
}

// True for a plain object or array — something that cannot have private fields,
// so its accessors are safe to invoke with the proxy as `this`. Computed once
// per proxy rather than per read.
function _isPlainContainer(o) {
  if (Array.isArray(o)) return true
  const p = Object.getPrototypeOf(o)
  return p === Object.prototype || p === null
}

// Strip watch proxies out of a value on its way into raw state.
//
// Reading an object-valued property hands back a proxy, so the ordinary
// patterns write proxies into the user's plain object:
//
//   state.selected = state.items[0]        // stores a Proxy
//   state.items    = state.items.filter(…) // stores an array OF proxies
//
// after which `items.indexOf(selected)` is -1, structuredClone throws, and the
// store the producing module is supposed to own is no longer plain JavaScript.
// Fresh containers built by user code are cleaned too, since filter/map/spread
// carry proxies out element-wise. Nothing is allocated unless something
// actually needs replacing.
function _unwrapValue(v, seen) {
  if (v === null || typeof v !== 'object') return v
  const held = _proxyTarget.get(v)
  if (held !== undefined) return held.raw // a proxy's target is already clean
  if (_isOpaque(v)) return v
  // What each object became, so a second reference to it is cleaned too
  if (seen) { const done = seen.get(v); if (done !== undefined) return done } else seen = new Map()
  seen.set(v, v)
  if (Array.isArray(v)) {
    let out = null
    for (let i = 0; i < v.length; i++) {
      const c = _unwrapValue(v[i], seen)
      if (c !== v[i]) { if (!out) out = v.slice(); out[i] = c }
    }
    if (out) seen.set(v, out)
    return out ?? v
  }
  if (!_isPlainContainer(v)) return v
  let out = null
  for (const k of Object.keys(v)) {
    const c = _unwrapValue(v[k], seen)
    if (c !== v[k]) { if (!out) out = { ...v }; out[k] = c }
  }
  if (out) seen.set(v, out)
  return out ?? v
}

function _buildProxy(obj, byTarget, entry, pathPrefix) {
  // Accessors must run with the proxy as `this` so their own reads subscribe —
  // `get full() { return this.first + ' ' + this.last }` was invoked against the
  // raw object, so nothing inside it was ever tracked and the value froze.
  // Restricted to plain containers: a class instance reached through Reflect
  // with a proxy receiver cannot touch its private fields.
  const viaReceiver = _isPlainContainer(obj)

  return new Proxy(obj, {
    get(target, key, receiver) {
      // Symbols are protocol lookups (Symbol.iterator, Symbol.toPrimitive…),
      // never watchable state — they must not create subscriptions or paths.
      if (typeof key === 'symbol') return target[key]
      const value = viaReceiver ? Reflect.get(target, key, receiver) : target[key]
      const nodes = entry.nodes
      if (Array.isArray(target) && _ARRAY_MUTATORS.has(key) && typeof value === 'function') {
        return (...args) => {
          for (let i = 0; i < args.length; i++) args[i] = _unwrapValue(args[i])
          const result = target[key].apply(target, args)
          // A mutator changes the container itself, so fire every watch above it
          // and every watch beneath it: `length` and any element may have moved.
          for (let i = 0; i < nodes.length; i++) {
            _watchFireSubtree(nodes[i])
            if (nodes[i].parent) _watchFireSelf(nodes[i].parent)
          }
          return result
        }
      }
      // The array holds raw objects and hands out their proxies, so a search
      // for the raw one misses through the proxy.
      if (typeof value === 'function' && Array.isArray(target) && /^(includes|(lastI|i)ndexOf)$/.test(key)) {
        return (...args) => {
          const found = value.apply(receiver, args)
          return found === false || found === -1 ? value.apply(target, args) : found
        }
      }
      // Subscribe the current reactive effect to the watch covering this
      // property. This wires template bindings (bindText(() => proxy.count))
      // to re-run when a covering watch fires.
      if (_listener) for (let i = 0; i < nodes.length; i++) {
        _watchSubscribe(nodes[i], key)
        if (value == null) _watchSubscribeBeneath(nodes[i], key)
      }
      if (typeof value === 'object' && value !== null) {
        // A Proxy must return a non-writable, non-configurable property's own
        // value, so wrapping it threw on the READ — `Object.freeze(config)` then
        // `$: config` failed at `config.tax.rate` before anything was written.
        if (_isLocked(target, key)) {
          _warnLockedWatch(value, pathPrefix ? `${pathPrefix}.${key}` : key)
          return value
        }
        if (!_isOpaque(value)) {
          const child = _proxyFor(value, byTarget, _watchDescend(nodes[0], key), pathPrefix, key)
          // An aliased parent puts the child at as many positions as the parent
          // has; the loop is skipped in the ordinary single-position case.
          for (let i = 1; i < nodes.length; i++)
            _proxyFor(value, byTarget, _watchDescend(nodes[i], key), pathPrefix, key)
          return child
        }
        _warnOpaqueWatch(value, pathPrefix ? `${pathPrefix}.${key}` : key)
      }
      return value
    },
    set(target, key, value) {
      // A frozen target throws here, and the bare message names the property
      // and `#<Object>` — neither the path it sits at nor the store it belongs
      // to, which is everything a reader needs to find it.
      if (_devOn && (_listener ?? _boundaryMemo)?._out) _refuseMemoWrite(`'${pathPrefix ? `${pathPrefix}.${String(key)}` : String(key)}'`)
      const length = Array.isArray(target) ? target.length : undefined
      try {
        target[key] = _unwrapValue(value)
      } catch (e) {
        throw _frozenWriteError(e, key, pathPrefix)
      }
      // `items[n] = x` past the end moves `length`, and `items.length = 0`
      // takes the elements with it, though neither write names the other key.
      const resized = length !== undefined && target.length !== length
      for (const n of entry.nodes) {
        if (typeof key === 'symbol') _watchFireSelf(n)
        else _watchFire(n, key)
        if (!resized) continue
        for (const [name, child] of n.children)
          if (key === 'length' ? name !== 'length' : name === 'length') _watchFireSubtree(child)
      }
      return true
    },
    // Which keys an object HAS is read here and never through `get`, so
    // `Object.keys(store)` and `'k' in store` followed nothing.
    has(target, key) {
      if (_listener && typeof key !== 'symbol') for (const n of entry.nodes) _watchSubscribe(n, key)
      return key in target
    },
    getOwnPropertyDescriptor(target, key) {
      if (_listener && typeof key !== 'symbol') for (const n of entry.nodes) _watchSubscribe(n, key)
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    ownKeys(target) {
      if (_listener) for (const n of entry.nodes) _watchSubscribe(n)
      return Reflect.ownKeys(target)
    },
    // Without this trap `delete obj.k` reached the raw object directly and fired
    // nothing, so a whole-object watch — which is supposed to catch any change —
    // kept rendering the deleted value.
    deleteProperty(target, key) {
      const had = Object.hasOwn(target, key)
      delete target[key]
      if (had) {
        for (const n of entry.nodes) {
          if (typeof key === 'symbol') _watchFireSelf(n)
          else _watchFire(n, key)
        }
      }
      return true
    }
  })
}

export function watchProxy(obj, plainOnly) {
  if (!_isClient) return obj // Rule 19: path watches are no-ops on server
  if (typeof obj !== 'object' || obj === null) return obj
  // An import read by a file that declares no `$:` on it is proxied only when
  // it is plain data: a class instance's methods would run with the proxy as
  // `this`, where its private fields throw.
  if (plainOnly && !_isPlainContainer(obj) && !_proxyTarget.has(obj)) return obj

  // Already a watch proxy — hand it straight back.
  //
  // Wrapping a proxy again used to build a second layer, and the result failed
  // silently: watchPath would key its signal by the OUTER proxy while the inner
  // set trap fires signals keyed by the raw object, so a write never reached a
  // watcher and nothing re-rendered. That happens whenever a module exports
  // `watchProxy(state)` rather than the plain object — an easy and reasonable
  // thing to write. Idempotent is the only safe behavior here.
  if (_proxyTarget.has(obj)) return obj

  if (_isOpaqueRoot(obj)) return obj
  if (!_signalRegistry.has(obj)) _signalRegistry.set(obj, _watchNode(null))
  const root = _signalRegistry.get(obj)
  return _proxyFor(obj, _storeProxies(root), root, '')
}

// A watch whose final segment is a getter can never fire: no write ever targets
// that path, because the value is derived. Since getters now run against the
// proxy, watching what the getter *reads* works — so the fix is always to hand.
// Silently inert reactivity is the failure mode this whole design is trying to
// avoid, so say so rather than let it look like a runtime bug.
const _warnedAccessors = new WeakSet()
function _warnAccessorWatch(target, path) {
  if (!path || typeof console === 'undefined' || !console.warn) return
  const segs = path.split('.')
  let o = target
  for (let i = 0; i < segs.length - 1; i++) {
    o = o?.[segs[i]]
    if (o === null || typeof o !== 'object') return
  }
  if (o === null || typeof o !== 'object') return
  const last = segs[segs.length - 1]
  for (let proto = o; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, last)
    if (!d) continue
    // A setter means the path really is written, so the watch is meaningful.
    if (d.get && !d.set && !_warnedAccessors.has(d.get)) {
      _warnedAccessors.add(d.get)
      console.warn(
        `[Mesa] $: ${path} watches a getter, so it will never fire — nothing ever ` +
        `writes that path. Watch what the getter reads instead (e.g. the properties ` +
        `it derives from), or watch the whole object.`
      )
    }
    return
  }
}

// A watch over a primitive, null or undefined can never fire: a watch observes an
// object's fields (RULE 44). The registry is a WeakMap, so it threw `WeakMap keys
// must be objects` at mount, naming neither the watch nor its line. Keyed by the
// label rather than the value, since a primitive cannot go in a WeakSet.
const _warnedPrimitive = new Set()
function _warnPrimitiveWatch(obj, path, label) {
  if (typeof console === 'undefined' || !console.warn) return
  const name = label ? (path ? `${label}.${path}` : label) : (path || 'a watched value')
  const kind = obj === null ? 'null' : typeof obj
  const key = `${name}|${kind}`
  if (_warnedPrimitive.has(key)) return
  _warnedPrimitive.add(key)
  console.warn(
    `[Mesa] $: ${name} watches a ${kind}, so it will never fire — a watch observes an ` +
    `object's fields, and an imported primitive is a constant (RULE 44). Put the ` +
    `state on an exported object and watch its field instead (e.g. $: store.count).`
  )
}

export function watchPath(obj, path, label) {
  if (!_isClient) return [() => undefined, () => {}] // Rule 19: no-op on server
  if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) {
    _warnPrimitiveWatch(obj, path, label)
    return [() => undefined, () => {}]
  }

  // Normalize a proxy to its root. The signal registry is keyed by the raw
  // object because that is what the proxy's set trap fires against — registering
  // against a proxy instead would create a signal nothing ever notifies.
  const held = _proxyTarget.get(obj)
  const target = held ? held.raw : obj

  _warnAccessorWatch(target, path)
  // A source that only listens once read (`tab`) is told a watch is on it.
  target[Symbol.for('mesa.watched')]?.()
  if (!held && !_signalRegistry.has(target)) _signalRegistry.set(target, _watchNode(null))
  // An empty path is the whole-object watch, which is simply the root node —
  // no sentinel key needed once paths are segments.
  const node = _watchEnsure(held ? held.nodes[0] : _signalRegistry.get(target), path ? path.split('.') : [])
  if (!node.sig) {
    // equals:()=>false makes every write notify, so the value carried is
    // irrelevant — these signals are pure edge triggers.
    const [read, write] = createSignal(undefined, { equals: () => false })
    const fire = _devOn ? __dev._watch(read, write, label ? (path ? `${label}.${path}` : label) : path) : () => write(undefined)
    node.sig = { read, fire, tuple: [read, fire] }
    if (_devOn) read._src._watchNode = node
    _watchRefreshCover(node)
    node.root.arm?.[1](undefined)
  }
  return node.sig.tuple
}

/**
 * unproxy — unwrap a Mesa watch proxy to its underlying plain object.
 * Deep-clones the result so it can be safely logged without proxy interference.
 * Non-proxy values are returned as-is.
 */
export function unproxy(value) {
  if (value === null || typeof value !== 'object') return value
  const target = _proxyTarget.get(value)?.raw ?? value
  // Deep clone via structuredClone if available, fallback to JSON round-trip
  try {
    return typeof structuredClone === 'function'
      ? structuredClone(target)
      : JSON.parse(JSON.stringify(target))
  } catch (_) {
    return target  // non-serializable — return raw target
  }
}

/**
 * inspect — reactive dev-mode inspector.
 *
 * Auto-tracks its arguments and logs them whenever they change.
 * Unwraps Mesa proxies so the actual object is shown, not `Proxy {}`.
 * Stripped entirely in production builds (config.dev === false).
 *
 * Called by compiled code only. `$.inspect(cart, count).with(fn)` compiles to
 *   inspect({ label: 'cart, count', getters: [() => cart, () => count], print: fn })
 *
 * @param {{ label: string, getters: Array<() => any>, print?: (label: string, values: any[], prev: any[] | null) => void }} call
 */
export function inspect({ label, getters, print = _defaultInspect }) {
  let prevValues = null

  createEffect(() => {
    const values = getters.map(g => {
      const v = g()
      // The clone reads the raw object, so what is under the proxy is subscribed here.
      _proxyTarget.get(v)?.nodes.forEach((n) => { _watchSubscribe(n); _watchReadSubtree(n) })
      return unproxy(v)
    })

    // a printer that reads a signal must not subscribe the inspector to it
    untrack(() => print(label, values, prevValues))
    prevValues = values
  })
}

function _defaultInspect(label, values, prev) {
  const tag = `%c[Mesa inspect]%c ${label}`
  const style1 = 'color:#EE380D;font-weight:bold'
  const style2 = 'color:inherit;font-weight:normal'
  if (values.length === 1) {
    console.log(tag, style1, style2, values[0])
  } else {
    console.group(tag, style1, style2)
    values.forEach((v, i) => console.log(`[${i}]`, v))
    console.groupEnd()
  }
}

/**
 * Watch proxy for a LOCAL `let` — the compiler hands the watches over as a flat
 * { dotPath: [read, fire] } map with '' for the whole object.
 */
export function localWatchProxy(obj, signalMap) {
  if (!_isClient) return obj // Rule 19: path watches are no-ops on server
  if (typeof obj !== 'object' || obj === null) return obj
  if (_isOpaqueRoot(obj)) return obj
  const root = _localTrie(signalMap)
  return _proxyFor(obj, _storeProxies(root), root, '')
}

// The compiler hands local watches over as a flat { dotPath: [read, fire] } map
// with '' for the whole object. Compiling it into the same trie the imported
// path watches use means one set of subtree rules for both, instead of two
// engines with the same intent and different edge cases. The old prefix-match
// version had the depth bug in its own shape: _fireLocalSignals returned as soon
// as it found an exact match, so declaring `$: a.b.c` alongside `$: a` stopped
// the write at a.b.c from ever reaching `a`.
const _localTrieCache = new WeakMap() // signalMap → root watch node

function _callLocalRead(r) {
  // Either a raw getter (old style) or a track() wrapper (new style).
  if (typeof r === 'function') r()
  else if (r?._read) r._read()
  else if (r?._isMemo) r._memo()
}

function _localTrie(signalMap) {
  let root = _localTrieCache.get(signalMap)
  if (root) return root
  root = _watchNode(null)
  for (const [path, fns] of Object.entries(signalMap)) {
    const node = _watchEnsure(root, path ? path.split('.') : [])
    node.sig = { read: () => _callLocalRead(fns[0]), fire: fns[1] }
  }
  _watchRefreshCover(root)
  _localTrieCache.set(signalMap, root)
  return root
}

// ─── ASYNC STATE ──────────────────────────────────────────────────────────────

// `upstream` is the states of the awaited consts this one reads, through any
// derived hops. On a refetch of one, this one re-runs only when it LANDS, so for
// that whole flight the value here is stale; reading pending through them says
// so, and a chain is pending end to end. `asyncDerived` holds the first run
// until each has `_answered`.
//
// `_answered` is not `!loading`: a first load that failed is not loading, and a
// refresh of it clears its error while it still has no value.
//
// `unshown` is the const's name when nothing in the component shows it failing
// (`FJS-4290`); its rejection is then printed, in production too (`FJS-D2136`).
// An `adopted` error is an upstream's, printed where it failed or shown there,
// so printing it again here named one `Error` twice (`FJS-D2396`).
// `dependentShows` is a load only a dependent shows failing: the dependent
// adopts a failed first load and nothing after it, so a refetch that fails
// once this has answered reaches no one unless it prints.
export function makeAsyncState(upstream = [], unshown = null, dependentShows = false) {
  const [loading, setLoading] = createSignal(true)
  const [pending, setPending] = createSignal(true)
  const [error, setError] = createSignal(null)
  const [status, setStatus] = createSignal('pending')
  const [answered, setAnswered] = createSignal(false)
  const upstreamPending = () => {
    let any = false
    for (const u of upstream) if (u.pending) any = true
    return any
  }
  let waiters = null
  return {
    _upstream: upstream,
    get _answered() {
      return answered()
    },
    /** Resolves once the first load has landed, either way. */
    settled() {
      return untrack(loading) ? new Promise((r) => (waiters ??= []).push(r)) : Promise.resolve()
    },
    get loading() {
      return loading()
    },
    get pending() {
      return pending() || upstreamPending()
    },
    get error() {
      return error()
    },
    get status() {
      const s = status()
      return s === 'success' && upstreamPending() ? 'pending' : s
    },
    _update(phase, err = null, adopted = false) {
      if (phase === 'start') {
        setPending(true)
        setError(null)
        setStatus('pending')
      } else if (phase === 'done') {
        setLoading(false)
        setPending(false)
        setStatus('success')
        if (waiters) { for (const r of waiters) r(); waiters = null }
        setAnswered(true)
      } else {
        // `null` is "no error" to everything that reads `.error`
        err ??= new Error('the load rejected with no error')
        if (unshown && !adopted && !(dependentShows && !untrack(answered))) console.error(`[Mesa] UNHANDLED_FAILURE: the load of '${unshown}' rejected and nothing shows it; read $async.${unshown}.error or wrap its read in a <mesa:boundary> with a failed snippet.`, err)
        setLoading(false)
        setPending(false)
        setError(err)
        setStatus('error')
        if (waiters) { for (const r of waiters) r(); waiters = null }
      }
    }
  }
}

/**
 * The `$async.<name>` state of a top-level `async function` — the same four
 * fields an awaited `const` has, so a template reads a write the way it reads
 * a load. `'idle'` is the one status a function adds: it may never have run.
 *
 * `run` hands back a promise that settles as the call does, rejection
 * included, so a caller that awaits keeps its control flow. Recording the
 * rejection must not swallow it. `handled` is set by the compiler where the
 * template reads `.error`: that read IS the handling, and without it every
 * failed click would also land on `unhandledrejection`.
 *
 * Overlapping calls are counted, not refused: `pending` holds while any is in
 * flight, and `error`/`status` are the most recently settled call's.
 *
 * `for(key)` is the same state over only the calls whose FIRST argument is
 * `key` (SameValueZero, as a Map compares). Without it a row action reads
 * `pending`, and one delete shows every row's button as busy (`FJS-D591`).
 * One version signal stands for every key, so each row re-reads on any call;
 * a row read is two Map lookups.
 */
export function makeCallState(handled = false) {
  const [loading, setLoading] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal(null)
  const [status, setStatus] = createSignal('idle')
  const [version, setVersion] = createSignal(0)
  const byKey = new Map()
  // Counted here, not read off the signal: a call made from inside an effect
  // would otherwise subscribe that effect to every later call.
  let changes = 0
  let inFlight = 0
  let settled = false
  const settle = (key, err, failed) => {
    settled = true
    setLoading(false)
    setError(failed ? err : null)
    if (--inFlight === 0) {
      setPending(false)
      setStatus(failed ? 'error' : 'success')
    }
    const k = byKey.get(key)
    k.error = failed ? err : null
    if (--k.inFlight === 0) k.status = failed ? 'error' : 'success'
    setVersion(++changes)
  }
  const keyed = (key) => ({
    get pending() {
      version()
      return (byKey.get(key)?.inFlight ?? 0) > 0
    },
    get error() {
      version()
      return byKey.get(key)?.error ?? null
    },
    get status() {
      version()
      return byKey.get(key)?.status ?? 'idle'
    }
  })
  return {
    get loading() {
      return loading()
    },
    get pending() {
      return pending()
    },
    get error() {
      return error()
    },
    get status() {
      return status()
    },
    for: keyed,
    run(fn, self, args) {
      const key = args[0]
      inFlight++
      if (!settled) setLoading(true)
      setPending(true)
      setError(null)
      setStatus('pending')
      const k = byKey.get(key) ?? { inFlight: 0, error: null, status: 'idle' }
      byKey.set(key, k)
      k.inFlight++
      k.error = null
      k.status = 'pending'
      setVersion(++changes)
      // `then` on the call's own promise marks it handled whatever is passed,
      // so the caller gets a second promise — one that is unhandled until
      // somebody handles it.
      const out = Promise.resolve(fn.apply(self, args)).then(
        (value) => { settle(key, null, false); return value },
        (err) => { settle(key, err, true); throw err }
      )
      if (handled) out.catch(() => {})
      return out
    }
  }
}

// `refresh` is the same run a dependency change makes, so it aborts the run in
// flight and the later run's reply is the one kept (`FJS-D2058`). It runs
// untracked: called from inside an effect, the loader's synchronous reads
// would otherwise subscribe that effect to them.
//
// `name` is the const's, held in `_unanswered` until the first run settles.
//
// A run waits for every upstream's first answer, and the effect reads
// `_answered` so it starts when one lands with a value equal to what the deps
// already held. An upstream whose first load failed is this load's failure,
// adopted with the loader never called (`FJS-D2393`). A seed skips the wait.
export function asyncDerived(getAsyncState, fn, deps, setValue, name, seed = null) {
  let controller = null
  const up = deps && getAsyncState()._upstream || []
  let adopted = up
  const held = () => {
    let wait = false
    for (const u of up) {
      if (u._answered) continue
      if (u.status === 'error') return u
      wait = true
    }
    return wait
  }
  const entry = name ? { name, owner: _owner } : null
  const answered = () => { if (entry) _unanswered.delete(entry) }
  if (entry) {
    _onReadThrow = _reportUnanswered
    _unanswered.add(entry)
    if (_owner) onCleanup(answered)
  }
  const run = () => {
    if (seed) {
      const { value } = seed
      seed = null
      setValue(value)
      answered()
      getAsyncState()._update('done')
      return
    }
    controller?.abort()
    controller = new AbortController()
    const state = getAsyncState()
    state._update('start')
    const signal = controller.signal
    fn(signal).then(
      (value) => {
        if (signal.aborted) return
        setValue(value)
        answered()
        state._update('done')
      },
      (err) => {
        if (signal.aborted) return
        // A read inside a function the loader calls is invisible to the gate
        // and throws here, as a rejection no effect's catch sees (`FJS-D2397`).
        // `answered()` first, or the loader would be named as its own cause.
        answered()
        if (entry) _reportUnanswered(entry.owner, err, name)
        state._update('error', err)
      }
    )
  }
  if (deps) {
    createEffect(() => {
      deps.forEach((d) => d())
      const h = seed || !up.length ? false : held()
      if (!h) run()
      else if (h !== true && adopted !== h.error) {
        adopted = h.error
        answered()
        getAsyncState()._update('error', adopted, true)
      }
      onCleanup(() => controller?.abort())
    })
  } else {
    // `null` deps is a load with nothing to watch (`FJS-D2062`): inside an
    // effect, a loader that reads a signal synchronously would re-run on every
    // write to it, where it used to run once.
    untrack(run)
    if (_owner) onCleanup(() => controller?.abort())
  }
  getAsyncState().refresh = () => { untrack(() => { if (!up.length || !held()) run() }) }
}

// ─── MISC ─────────────────────────────────────────────────────────────────────

export const noop = (x) => x
export const addClass = (el, cls) => el.classList.add(cls)

/**
 * Register an `export let` prop signal with the current component.
 * Called by compiler-generated code inside the component init function.
 * The returned { get, set } pair is also used directly by compiled bindings.
 *
 * @param {string}   name    Prop name as declared in source.
 * @param {function} getter  Signal read fn  — () => value
 * @param {function} setter  Signal write fn — (value) => void
 * @returns {{ get: function, set: function }}
 */
// makeExternalProperty and version are defined in the new API section below

// ─── NEW REACTIVE API ─────────────────────────────────────────────────────────
//
// track / get / set — unified signal/derived factory matching the new compiler
// output. child / sibling / pop — sequential DOM traversal. render — reactive
// block with __prev dirty-checking. template — cloning factory. append — mount.
// push_component / pop_component — scoped reactive ownership for named fns.//
// ── New runtime API ────────────────────────────────────────────────────────────
//
// track / get / set — unified signal/derived factory matching the compiler
// output. child / sibling / pop — sequential DOM traversal. render — reactive
// block with __prev dirty-checking. template — cloning factory. append — mount.
// push_component / pop_component — scoped reactive ownership for named fns.

// ── Component lifecycle ───────────────────────────────────────────────────────

// ── Dev instrumentation ───────────────────────────────────────────────────────
// Active only when the compiler emits dev:true — registration calls are only
// present in dev-compiled output, so these structures stay empty in production.
// __dev is always exported; the overhead in prod is a single Map.size check in
// set() and a couple of assignments in push/pop_component.

let _devCompId    = null   // current component instance id during setup
let _devInstCount = 0
let _devSigCount  = 0
const _MAX_LOG    = 200

// Runs inside set(), on every write to a registered signal, so it must end.
// A DOM node is named, not walked: its enumerable accessors lead to its form,
// the form's indexed controls lead back, and an unbounded walk froze the page
// on the click that stored a button (`FJS-1558`). The depth bound and `seen`
// hold the same line for any other host object with a cycle in it.
const _MAX_DEPTH = 3

function _describeDomNode(v) {
  if (v.nodeType !== 1) return `<${v.nodeName}>`
  const cls = v.getAttribute('class')?.trim().split(/\s+/).filter(Boolean).join('.')
  return `<${v.localName}${v.id ? '#' + v.id : ''}${cls ? '.' + cls : ''}>`
}

function _serializeValue(v, depth = 0, seen = new Set()) {
  if (v === null || v === undefined) return v
  if (typeof v === 'function')  return '[Function]'
  if (typeof v === 'symbol')    return v.toString()
  if (typeof v !== 'object')    return v
  try {
    if (typeof Node !== 'undefined' && v instanceof Node) return _describeDomNode(v)
    if (seen.has(v)) return '[Circular]'
    if (depth >= _MAX_DEPTH) return Array.isArray(v) ? '[Array]' : '[Object]'
    seen.add(v)
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => _serializeValue(x, depth + 1, seen))
    const out = {}
    let n = 0
    for (const k in v) {
      if (n++ > 10) { out['…'] = true; break }
      out[k] = _serializeValue(v[k], depth + 1, seen)
    }
    return out
  } catch { return '[Object]' }
}

function _readSignalValue(sig) {
  if (!sig) return undefined
  if (sig.__v !== undefined || '_isMemo' in sig) return sig.__v
  if (typeof sig === 'function') {
    try { return untrack(sig) } catch { return undefined }
  }
  return undefined
}

const _MAX_RUNS = 500
let _devWriteCount = 0
let _devNodeCount  = 0

// A registered binding's signal node — the object whose `_subs` are its
// dependents. `track()` hands out `{ _read }`, `trackDerived()` `{ _memo }`,
// and a writable derived registers its bare reader.
function _srcOf(tracked) {
  return tracked?._read?._src ?? tracked?._memo?._src ?? tracked?._src ?? null
}

function _nodeKind(node) {
  if (node._isDerived) return 'derived'
  if (node._isUserEffect) return 'effect'
  return 'block'
}

// The component a node was created inside — the nearest owner that is a
// dev-registered component root.
function _nodeComponent(node) {
  for (let o = node._owner; o; o = o._owner) {
    if (o._devComp != null) return o._devComp
  }
  return null
}

function _describeSignal(src) {
  const rec = __dev._bySrc.get(src)
  return rec
    ? { signalId: rec.id, name: rec.name, kind: rec.kind, componentId: rec.componentId }
    : { signalId: null, name: null, kind: src._node ? 'derived' : 'signal', componentId: null }
}

function _describeNode(node) {
  const rec = node._out ? __dev._bySrc.get(node._out) : null
  return {
    nodeId:      node._devId ??= ++_devNodeCount,
    kind:        _nodeKind(node),
    name:        rec?.name ?? (node._fn?.name || null),
    signalId:    rec?.id ?? null,
    componentId: _nodeComponent(node),
    pending:     _queue.has(node),
  }
}

// What woke a node: each link is what notified the one before it, back to a
// write — and past it, to the node that made the write, when one did.
// Snapshotted when the node runs, since `_cause` is overwritten by the next wake.
function _causeChain(node) {
  const chain = []
  const seen = new Set()
  for (let c = node._cause; c && !seen.has(c); c = c._isWrite ? c._by : c._cause) {
    seen.add(c)
    chain.push(c._isWrite
      ? { write: c.write, signalId: c.signalId, name: c.name, value: c.value }
      : _describeNode(c))
  }
  return chain
}

export const __dev = {
  _signals:    new Map(),   // sig → { id, name, kind, componentId }
  _bySrc:      new Map(),   // signal node → the same record, for naming an edge
  _components: new Map(),   // instanceId → { id, name, file, signals: Set, mountTime }
  _log:        [],          // writes that moved a value, with what each woke
  _runs:       [],          // nodes the flush ran, with the chain that woke each
  _listeners:  new Set(),

  /** Register a signal. Called by compiler-emitted __dev.r() calls in dev builds. */
  r(sig, name, kind) {
    if (!sig) return
    _devOn = true
    const id = ++_devSigCount
    const record = { id, name, kind, componentId: _devCompId }
    this._signals.set(sig, record)
    const src = _srcOf(sig)
    if (src) this._bySrc.set(src, record)
    if (_devCompId !== null) {
      const comp = this._components.get(_devCompId)
      if (comp) comp.signals.add(sig)
    }
  },

  /** Called from set() before a registered signal is written. What it wakes
   *  is read off the signal's own `_subs` before they are notified. */
  _beginWrite(sig, value) {
    const record = this._signals.get(sig)
    if (!record) return null
    const src = _srcOf(sig)
    return {
      _isWrite:    true,
      // The node running when the write happened — an effect writing a
      // signal is itself caused by something, and the chain continues there.
      _by:         _devCause,
      write:       ++_devWriteCount,
      ts:          Date.now(),
      signalId:    record.id,
      name:        record.name,
      kind:        record.kind,
      componentId: record.componentId,
      value:       _serializeValue(value),
      woke:        src ? [...src._subs].map(_describeNode) : [],
      by:          _devCause && !_devCause._isWrite ? _describeNode(_devCause) : null,
    }
  },

  /** A watch signal's fire, logged as an update whose cause names the
   *  component whose `$:` armed the path: a reader in another component
   *  follows it page-wide (`FJS-D2391`), and nothing in that reader's own
   *  source says why it re-ran. */
  _watch(read, write, path) {
    read._src._watchPath = path
    const armedBy = this._components.get(_devCompId)?.name ?? null
    return () => {
      const entry = {
        _isWrite: true, _by: _devCause, write: ++_devWriteCount, ts: Date.now(),
        signalId: null, name: path, kind: 'watch', armedBy, componentId: null, value: undefined,
        woke: [...read._src._subs].map(_describeNode),
        by: _devCause && !_devCause._isWrite ? _describeNode(_devCause) : null,
      }
      const prev = _devCause
      _devCause = entry
      try { write(undefined) } finally { _devCause = prev }
      this._endWrite(entry)
    }
  },

  _endWrite(entry) {
    const { _isWrite, _by, ...data } = entry
    if (this._log.length >= _MAX_LOG) this._log.shift()
    this._log.push(data)
    this._emit({ type: 'update', data })
  },

  /** Called by the flush for every node it runs. */
  _onRun(node) {
    if (node._disposed) return
    const data = { ts: Date.now(), ...(_describeNode(node)), cause: _causeChain(node) }
    if (this._runs.length >= _MAX_RUNS) this._runs.shift()
    this._runs.push(data)
    this._emit({ type: 'run', data })
  },

  /** A registered signal's edges, read off the live graph: what it reads
   *  (a derivation's `_deps`) and what reads it (`_subs`). */
  graph(signalId) {
    let src = null, rec = null
    for (const [s, r] of this._bySrc) if (r.id === signalId) { src = s; rec = r; break }
    if (!src) return null
    return {
      ...rec,
      dependencies: src._node ? [...src._node._deps].map(_describeSignal) : [],
      dependents:   [...src._subs].map(_describeNode),
    }
  },

  /** A node's most recent run and the chain that woke it. The id is one
   *  `graph()` handed out; null means the flush has not run it since. */
  why(nodeId) {
    for (let i = this._runs.length - 1; i >= 0; i--) {
      if (this._runs[i].nodeId === nodeId) return this._runs[i]
    }
    return null
  },

  _emit(event) {
    for (const fn of this._listeners) {
      try { fn(event) } catch { /* listener errors must not break reactive graph */ }
    }
  },

  subscribe(fn)   { this._listeners.add(fn) },
  unsubscribe(fn) { this._listeners.delete(fn) },

  /** Full state snapshot for devtools page on load. */
  snapshot() {
    const signals = []
    for (const [sig, rec] of this._signals) {
      const g = this.graph(rec.id)
      signals.push({
        ...rec,
        value:        _serializeValue(_readSignalValue(sig)),
        dependencies: g ? g.dependencies.map((d) => d.name ?? `<${d.kind}>`) : [],
        dependents:   g ? g.dependents.length : 0,
      })
    }
    const components = []
    for (const [, comp] of this._components) {
      components.push({
        id:        comp.id,
        name:      comp.name,
        file:      comp.file,
        mountTime: comp.mountTime,
        signals:   [...comp.signals].map(s => this._signals.get(s)?.id).filter(Boolean),
        statics:   comp.statics,
      })
    }
    return { signals, components, log: [...this._log], runs: [...this._runs] }
  },
}

// Expose on window so the injected devtools client can access it without
// re-importing the module (avoids duplicate module instance issues).
if (typeof window !== 'undefined') window.__MESA_DEV__ = __dev

const _compStack = []

export function push_component(devName, devFile, devStatic) {
  const rootNode = {
    _fn: null, _deps: new Set(), _cleanups: [],
    _children: [], _owner: _owner, _notify() {}, _run() {}
  }
  if (_owner) _owner._children.push(rootNode)
  _compStack.push({
    owner: _owner, listener: _listener,
    mounts: _mountList, props: _propRegistry, exports: _exportRegistry,
    ctx: null, rootNode,
    devCompId: _devCompId,   // save caller's component id for restore in pop
  })
  const ctxMap = new Map()
  _compStack[_compStack.length - 1].ctx = ctxMap
  _contextStack.push(ctxMap)
  _owner       = rootNode
  _listener    = null
  _mountList   = []
  _propRegistry = new Map()
  _exportRegistry = null   // stays null unless the component declares a method

  // Dev registration — only when compiler emitted name (dev: true build)
  if (devName) {
    const id = ++_devInstCount
    _devCompId = id
    _devOn = true
    rootNode._devComp = id
    // `statics`: imported reads nothing in this component watches, as the
    // compiler found them (`FJS-1340`), and absent when there are none.
    __dev._components.set(id, {
      id, name: devName, file: devFile ?? '',
      signals: new Set(), mountTime: Date.now(), statics: devStatic,
    })
    __dev._emit({ type: 'mount', data: { id, name: devName, file: devFile ?? '', statics: devStatic } })
    // Cleanup fires when the component is destroyed
    rootNode._cleanups.push(() => {
      const comp = __dev._components.get(id)
      if (comp) for (const sig of comp.signals) {
        __dev._signals.delete(sig)
        __dev._bySrc.delete(_srcOf(sig))
      }
      __dev._components.delete(id)
      __dev._emit({ type: 'unmount', data: { id } })
    })
  } else {
    _devCompId = null
  }
}

export function pop_component() {
  const frame = _compStack.pop()
  if (!frame) return
  const mountList = _mountList
  const rootNode  = _owner
  const registry  = _propRegistry
  const exports   = _exportRegistry
  _owner          = frame.owner
  _listener       = frame.listener
  _mountList      = frame.mounts
  _propRegistry   = frame.props
  _exportRegistry = frame.exports
  _devCompId      = frame.devCompId   // restore enclosing component's id
  _contextStack.pop()
  _resolved.then(() => _runMounts(rootNode, mountList))
  rootNode._registry = registry
  rootNode._exports  = exports
}

/**
 * registerExports — the child half of `bind:this` on a component.
 *
 * Emitted once per component that declares `export function`, with the methods
 * as a plain object. Props are not passed here: they are already in the prop
 * registry, and reading them through it is what keeps `ref.count` live rather
 * than a copy taken at mount.
 */
export function registerExports(methods) {
  _exportRegistry = _exportRegistry ? { ..._exportRegistry, ...methods } : methods
}

// ── Component prop registry — keyed by anchor comment node ────────────────────
// When a parent mounts a child with reactive props, it needs to push new values
// into the child's prop signals. The child registers its prop signals via
// makeExternalProperty into _propRegistry, which pop_component stores on
// rootNode._registry. We map anchor → registry so the parent can call pushProps.

const _componentRegistry = new WeakMap()
const _componentExports  = new WeakMap()

export function registerComponentAnchor(anchor) {
  // Called immediately after ComponentFn(anchor, props) returns.
  // At that point _owner is back to the parent, and the child rootNode is the
  // last child of the current owner (added by push_component's rootNode setup).
  const parentOwner = _owner
  const childNode = parentOwner?._children?.[parentOwner._children.length - 1]
  if (childNode?._registry) {
    _componentRegistry.set(anchor, childNode._registry)
  }
  if (childNode?._exports) {
    _componentExports.set(anchor, childNode._exports)
  }
}

// What the parent last pushed to each anchor — a remount starts from it, since
// the props the child was mounted with are as old as the page.
const _lastPushed = new WeakMap()

// What to run again when a hot update replaces the instance at an anchor.
const _rewire = new WeakMap()
const _onRemount = (anchor, wire) => {
  if (!_rewire.has(anchor)) _rewire.set(anchor, [])
  _rewire.get(anchor).push(wire)
}

/**
 * captureRemount — how a hot update re-renders one instance in place.
 *
 * Called by the HMR boundary right after `pop_component`, when the parent's
 * owner and context stack are still the ones this instance was mounted under.
 * A swap runs from the HMR client with neither in place, so a bare
 * `newFn(anchor, props)` mounted a child no parent owned: it rendered the
 * mount-time props, `registerComponentAnchor` found nothing to map, and every
 * later push went to the old instance's signals, off screen (`FJS-4097`).
 *
 * The returned function disposes the old instance, mounts `fn` under the same
 * owner and context with the parent's latest props, and re-maps the anchor if
 * the parent had registered it.
 *
 * @param {Comment} anchor
 * @returns {(fn: Function, props: any) => void}
 */
export function captureRemount(anchor) {
  const owner = _owner
  const child = owner?._children?.[owner._children.length - 1]
  const withContext = captureContext()
  return (fn, props) => {
    const registered = _componentRegistry.has(anchor) || _componentExports.has(anchor)
    const latest = _lastPushed.get(anchor) ?? props
    if (child) _disposeNode(child)
    const prevOwner = _owner, prevListener = _listener
    _owner = owner
    _listener = null
    try {
      withContext(() => fn(anchor, latest))
      if (registered) {
        registerComponentAnchor(anchor)
        // `bind:this` and `bind:value` were wired to the instance just disposed.
        _rewire.get(anchor)?.forEach((wire) => wire())
      }
    } finally {
      _owner = prevOwner
      _listener = prevListener
    }
  }
}

/**
 * componentApi — what `bind:this={ref}` on a component resolves to (VISION
 * §10.2, RULE 36): the child's exported interface, never a DOM node.
 *
 * Props are accessors onto the child's own signals, so `ref.count` is the
 * current value and `ref.count = 2` writes it — a snapshot taken at mount would
 * be stale by the first interaction. Methods come from `export function`.
 *
 * The anchor is a comment node the parent owns, so a component that exports
 * nothing still answers an object rather than a node the caller would then try
 * to call `.focus()` on.
 */
export function componentApi(anchor) {
  const api = {}
  _fillApi(api, anchor)
  // The parent keeps this object, so a hot update refills it in place.
  _onRemount(anchor, () => {
    for (const name of Object.keys(api)) delete api[name]
    _fillApi(api, anchor)
  })
  return api
}

function _fillApi(api, anchor) {
  const registry = _componentRegistry.get(anchor)
  const methods  = _componentExports.get(anchor)
  if (registry) {
    for (const [name, prop] of registry) {
      // The rest-props sink is registered here too and is not a prop accessor.
      if (typeof name !== 'string') continue
      Object.defineProperty(api, name, {
        enumerable: true,
        configurable: true,
        get: () => prop.get(),
        set: (v) => prop.set(v),
      })
    }
  }
  if (methods) for (const name in methods) api[name] = methods[name]
}

/**
 * bindProp — the child→parent half of `<Child bind:value={x} />`.
 *
 * `pushProps` already carries parent→child. This subscribes to the child's own
 * prop signal and writes changes back out, which is what makes the binding
 * two-way. No loop: the write lands on the parent's signal, whose equality check
 * stops it when the value is the one that came from the child.
 *
 * Emitted by the compiler immediately after `registerComponentAnchor`, so the
 * child's registry exists by the time this runs.
 *
 * @param {Comment}  anchor    — the child's anchor node
 * @param {string}   name      — prop name, without the `bind:` prefix
 * @param {Function} setParent — the parent's setter for the bound variable
 */
export function bindProp(anchor, name, setParent) {
  _wireProp(anchor, name, setParent)
  _onRemount(anchor, () => _wireProp(anchor, name, setParent))
}

function _wireProp(anchor, name, setParent) {
  const registry = _componentRegistry.get(anchor)
  if (!registry) return
  const prop = registry.get(name)
  // The parent compiled without seeing the child, so this is where RULE 22's
  // parent side is caught. An `export var` prop is never registered, which
  // makes it indistinguishable here from an undeclared one.
  if (!prop || prop.readOnly) {
    const found = prop
      ? `declares \`export const ${name}\`, which it never writes`
      : `declares no \`export let ${name}\` (an \`export var\` is a snapshot taken at mount; an undeclared prop has nothing to bind)`
    console.warn(
      `[Mesa] bind:${name} — the child component ${found}. ` +
      `Two-way binding needs a writable \`export let\` on both sides (RULE 22).`
    )
    return
  }
  // A parent whose `let` has path watches hands down its watch proxy. Echoed
  // back as-is, the signal took the proxy, the proxy was wrapped again into a
  // new object and pushed down again, until the cycle guard abandoned the
  // flush (`FJS-2093`). Its raw target is what the parent holds, so the echo
  // stops at the signal's equality check.
  // `items = items` after a change in place is news to the parent as well.
  const toParent = (v, force) => {
    const outer = _forcing
    _forcing = !!force
    try { setParent(_rawOf(v)) } finally { _forcing = outer }
    if (force) prop._echo = _forceClock
  }
  if (!prop.tracked) {
    createEffect(() => toParent(prop.get()))
    return
  }
  // Written through at the child's own write, not from an effect after the
  // flush: the effect delivered the child's value over whatever the parent had
  // written in the callback the child calls right after writing (`FJS-2509`).
  toParent(untrack(prop.get))
  prop.tracked._onChange = toParent
}

const _rawOf = (v) => _proxyTarget.get(v)?.raw ?? v

export function pushProps(anchor, newProps) {
  if (!newProps) return
  const registry = _componentRegistry.get(anchor)
  if (!registry) return
  // A key that left a spread is pushed as undefined, so the child's default returns.
  const gone = Object.keys(_lastPushed.get(anchor) ?? {}).filter((k) => !(k in newProps))
  _lastPushed.set(anchor, newProps)
  // `rows = rows` in the parent: the same array, changed inside.
  const seenForce = registry._seenForce
  const forced = forcedSince(_listener, seenForce)
  registry._seenForce = _forceClock
  batch(() => {
    // Everything the child did NOT declare is its `$attributes`, and it has no
    // prop signal to receive it — so without this the undeclared half of a push
    // was dropped and `$attributes` stayed at its mount-time value for ever.
    // Written wholesale, which is what lets a key LEAVE a spread.
    const rest = registry.get(REST_PROPS)
    if (rest) rest.setRest(newProps, forced)
    // Own enumerable keys only. `for…in` walks the prototype, so a class
    // instance or an Object.create(defaults) passed as props wrote the child's
    // OWN declared prop from a key the parent never passed — quieter than the
    // sibling in `pick`, which painted the same keys onto the element.
    for (const name of [...Object.keys(newProps), ...gone]) {
      const p = registry.get(name)
      if (!p) continue
      // Compared with what the PARENT last sent, not with what the child holds.
      // The push re-runs whenever any prop moves, and a child that wrote its own
      // copy of an unbound prop had that edit reverted by the parent's unchanged
      // value — `<Form record={row} bind:dirty>` lost the keystroke that flipped
      // `dirty` (`FJS-2589`).
      const given = newProps[name]
      if ('pushed' in p && Object.is(p.pushed, given)) {
        // An object changed in place is news to a child still holding it, and
        // not to one that has put its own value there, nor to the one whose
        // write through a `bind:` this is.
        if (forced && given !== null && typeof given === 'object' &&
            forcedSince(_listener, Math.max(seenForce, p._echo ?? 0)) &&
            _rawOf(untrack(p.get)) === _rawOf(given)) p.directWrite(given, true)
        continue
      }
      p.pushed = given
      // Use directWrite when available — it bypasses the compiled setter's
      // "function as updater" logic (typeof v === 'function' ? v(cur) : v).
      // That logic is correct for user mutations (count++) but wrong here:
      // pushProps always delivers a plain value, never an updater function.
      // Without this, passing a snippet function as a prop calls it with the
      // current signal value as __anchor → TypeError: can't read before.
      const value = givenProp(p, given)
      if (p.directWrite) p.directWrite(value)
      else p.set(value)
    }
  })
}

// Remove the old mountComponent helper — no longer needed

// ── Islands — server-render markers for client:* components ───────────────────
//
// A prerendered page is inert HTML. A client loader that wants to make one
// island interactive has to find it, and the markup alone does not say which
// nodes came from which component — `<article><p>x</p><button>0</button></article>`
// carries nothing to distinguish the island from the static text beside it.
// These markers are that missing identity.
//
// Why comments and not a `<mesa-island>` element. An element wrapper is easier
// to query, and it is what the first sketch used, but it is wrong in
// two ways that fail silently:
//
//   - HTML parsing. An element between `<table>` and `<td>` is foster-parented
//     out of the table by the real parser, so an island rendering rows would
//     have its wrapper — and the association it carries — relocated before any
//     loader ran. Comments are legal wherever content is.
//   - Layout and selectors. A wrapper element takes part in `>` selectors and
//     in flex/grid layout, so a page would style differently prerendered than
//     it does client-rendered. `display: contents` fixes the layout half and
//     nothing fixes the selector half.
//
// Comments cost the loader a TreeWalker instead of querySelectorAll, and buy
// output that is byte-for-byte the same shape the client runtime produces.
// They also fit Mesa's own convention: every block directive already delimits
// itself with comment anchors, and `renderToHTML({ keepAnchors: true })` exists
// to preserve them.
//
// Shape:
//   <!--mesa-island {"component":"Counter","directive":"load","props":{…}}-->
//   …prerendered markup…
//   <!--/mesa-island-->
//
// Mounting one on the client needs no new protocol, because the markers are
// ordinary comment nodes: remove everything between them, then
//
//   mount(openComment, Comp, { props })
//
// `mount` inserts its anchor immediately after the node it is given and the
// component renders before that, so the component lands exactly in the range
// the prerendered markup vacated. It must be `mount` and not a bare
// `Comp(anchor, props)`: a direct call produces the right markup and
// registers no delegation root, so the island comes back inert. Pinned by a
// click in render-ssr.test.js.
//
// The payload is written in runtime-server.js, because the string mode
// (`target: 'server'`) pushes the same marker as text and a loader parses one
// shape.

/**
 * Mount a component that carries a `client:*` directive.
 *
 * Emitted by the compiler in place of a direct component call, and only when
 * compiling with `{ islands: true }` (VISION RULE 26). Behavior splits on the
 * environment, not on the flag:
 *
 *   - Real client: identical to the direct call the compiler used to emit. The
 *     component is already live there, and a marker would put comment nodes
 *     into a DOM no loader ever reads.
 *   - Server render: the output is wrapped in island markers.
 *
 * @param {Comment}  anchor — the call site's anchor node
 * @param {Function} Comp   — the component factory
 * @param {object}   props
 * @param {{component: string, directive: string, media?: string}} meta
 */
export function island(anchor, Comp, props, meta) {
  if (_isClient || !_isBrowser) return Comp(anchor, props)

  const parent = anchor?.parentNode
  // Block directives already bail when an anchor is detached; matching that
  // means a marker can never be the thing that breaks a render.
  if (!parent) return Comp(anchor, props)

  const open  = document.createComment(ISLAND_OPEN + islandPayload(props, meta))
  const close = document.createComment(ISLAND_CLOSE)
  parent.insertBefore(open, anchor)
  parent.insertBefore(close, anchor)

  // Render against the closing marker. Components append before their anchor,
  // and any block content queued during setup appends at anchors that are
  // themselves already inside this range, so the whole subtree lands between
  // the two markers — including content that only materializes at flushSync.
  return Comp(close, props)
}

/**
 * Run `fn` when a `client:*` directive's trigger fires; answers a teardown.
 * The one schedule for both paths: Sierra's islands loader mounts on it, and a
 * flagged page's `hydIsland` attaches on it. `static` never runs: it means no
 * JS even for a reactive component (VISION §18.5).
 *
 * @param {string} directive — `load`, `idle`, `visible`, `media` or `static`
 * @param {string} [media]   — the query `client:media` waits on
 * @param {Node}   target    — `visible` observes the next element after it
 * @param {() => void} fn
 * @returns {() => void}
 */
export function schedule(directive, media, target, fn) {
  switch (directive) {
    case 'static':
      return () => {}

    case 'load':
      fn()
      return () => {}

    case 'idle': {
      if (typeof requestIdleCallback === 'function') {
        const id = requestIdleCallback(fn)
        return () => cancelIdleCallback(id)
      }
      // Safari <17 has no requestIdleCallback; a timeout is later than idle
      // would be, and never never.
      const id = setTimeout(fn, 1)
      return () => clearTimeout(id)
    }

    case 'visible': {
      if (typeof IntersectionObserver !== 'function') { fn(); return () => {} }
      const io = new IntersectionObserver((entries) => {
        for (const e of entries) {
          if (e.isIntersecting) { io.disconnect(); fn(); return }
        }
      })
      // A comment cannot be observed, and with no element after the marker
      // nothing ever becomes visible, so it runs rather than strand the subtree.
      let el = target?.nextSibling
      while (el && el.nodeType !== 1) el = el.nextSibling
      if (!el) { fn(); return () => {} }
      io.observe(el)
      return () => io.disconnect()
    }

    case 'media': {
      if (!media || typeof matchMedia !== 'function') { fn(); return () => {} }
      const mq = matchMedia(media)
      if (mq.matches) { fn(); return () => {} }
      const onChange = (e) => { if (e.matches) { mq.removeEventListener('change', onChange); fn() } }
      mq.addEventListener('change', onChange)
      return () => mq.removeEventListener('change', onChange)
    }

    default:
      console.warn(`[Mesa] unknown client:${directive} — running it at once`)
      fn()
      return () => {}
  }
}

/**
 * A `client:*` component in a `hydratable` client compile (`FJS-D2174`): the
 * server bounds its site, the page's hydrate leaves the range as it is, and
 * the component claims it when its trigger fires. Until then a parent's
 * pushes and `bind:` wait on the anchor, so the child starts from the
 * parent's latest props. A mismatch then re-renders the range (`FJS-D2260`).
 * Rendered fresh (nothing to adopt), it loads at once: a trigger guards
 * server nodes, and there are none.
 *
 * @param {Comment} anchor
 * @param {() => Function | Promise<Function>} load — the component, from its
 *   own chunk when the compiler could split it off
 * @param {object} props
 * @param {{component: string, directive: string, media?: string}} meta
 */
export function hydIsland(anchor, load, props, meta) {
  const owner = { _fn: null, _deps: new Set(), _cleanups: [], _children: [], _owner: _owner, _notify() {}, _run() {} }
  if (_owner) _owner._children.push(owner)
  const withContext = captureContext()
  const seed = _hydSeed
  const site = anchor.__hyd
  if (site) {
    anchor.__hyd = null
    anchor.__claim = { page: site.page, id: site.inst.id + '.' + site.key }
  }
  const claimed = !!anchor.__claim
  const wait = anchor.__island = { props, binds: [], refs: [] }
  let stopped = false

  const mountIt = (Comp) => {
    const comps = _compStack.length, ctxs = _contextStack.length
    try {
      Comp(anchor, wait.props)
    } catch (e) {
      if (!(e instanceof HydrationMismatch) || !site) throw e
      _unwindComponents(comps, ctxs)
      for (const c of owner._children.splice(0)) _disposeNode(c)
      anchor.__claim = null
      _takeRange(site.open, site.close)
      _hydWarn({ dev: e.dev || site.opts?.dev }, `${e.message}; re-rendered the client:${meta.directive} <${meta.component}>`)
      _fresh(() => Comp(anchor, wait.props))
    }
    registerComponentAnchor(anchor)
    for (const [name, set] of wait.binds) bindProp(anchor, name, set)
    for (const set of wait.refs) set(componentApi(anchor))
  }
  const run = (Comp) => {
    if (stopped || !anchor.parentNode) return
    anchor.__island = null
    const prevOwner = _owner, prevListener = _listener, prevSeed = _hydSeed
    const comps = _compStack.length, ctxs = _contextStack.length
    _owner = owner
    _listener = null
    _hydSeed = seed
    try {
      withContext(() => mountIt(Comp))
    } catch (e) {
      // A throw in a promise callback reaches no boundary by itself.
      _unwindComponents(comps, ctxs)
      _raise(owner, e)
    } finally {
      _owner = prevOwner
      _listener = prevListener
      _hydSeed = prevSeed
    }
  }
  const attach = () => {
    if (stopped) return
    Promise.resolve(load()).then(run, (e) => {
      console.error(`[Mesa] client:${meta.directive} <${meta.component}> did not load: ${e?.message ?? e}`)
    })
  }

  const cancel = claimed ? schedule(meta.directive, meta.media, site?.open ?? anchor, attach) : (attach(), null)
  owner._cleanups.push(() => { stopped = true; cancel?.() })
}

/** `pushProps` for a `client:*` child under the flag: held until it attaches. */
export function islandPush(anchor, newProps) {
  const wait = anchor.__island
  if (wait && newProps) wait.props = { ...wait.props, ...newProps }
  else pushProps(anchor, newProps)
}

/** `bindProp` for a `client:*` child under the flag: held until it attaches. */
export function islandBind(anchor, name, setParent) {
  const wait = anchor.__island
  if (wait) wait.binds.push([name, setParent])
  else bindProp(anchor, name, setParent)
}

/**
 * `bind:this` on a `client:*` child under the flag: the ref stays unset until
 * the child attaches, since its interface is read off a registry that does not
 * exist before then.
 */
export function islandThis(anchor, setRef) {
  const wait = anchor.__island
  if (wait) wait.refs.push(setRef)
  else setRef(componentApi(anchor))
}


/**
 * Store a value in a signal. The value is stored as-is — including functions.
 *
 * This used to decide value-vs-derivation at runtime from `value.length === 0`,
 * on the reasoning that the compiler always emits derivations as `() => expr`
 * while snippets are `(__anchor, …) => {}`. But a zero-argument function is
 * exactly what a user writes for a callback:
 *
 *   <Child ondone={() => n++} />        // arrow, length 0
 *   <Child handler={bump} />            // named fn, length 0
 *
 * and the child's `export let ondone` compiles to track($option.props.ondone).
 * Both were therefore memoized and *invoked during setup*, so `onclick={ondone}`
 * bound the callback's return value instead of the callback. `let f = () => …`
 * had the same problem. Arity cannot distinguish a derivation the compiler
 * generated from a callback the user passed — both are `() => …` — so the
 * compiler now says which it means by calling trackDerived() instead.
 */
export function track(value, _getInterceptor, _setInterceptor, _alwaysNotify) {
  const [read, write] = createSignal(value, _alwaysNotify ? { equals: () => false } : undefined)
  // _directWrite is now identical to write since createSignal no longer has an
  // updater-function check. Kept for API compatibility with pushProps.
  const _directWrite = write
  // `_onChange` is the child half of a `bind:` — see bindProp. It runs inside
  // the write, so a bound parent hears the child's value BEFORE anything the
  // child calls next, and a parent write made in that callback is the later one.
  const tracked = {
    _isMemo: false,
    _read: read,
    _write(next, force) {
      const changed = write(next, force)
      if (changed && tracked._onChange) tracked._onChange(next, force)
      return changed
    },
    _directWrite,
    get __v() { return untrack(read) },
  }
  return tracked
}

/**
 * Store a derivation — a compiler-generated `() => expr` — as a memo.
 * The counterpart to track(): the caller states the intent rather than the
 * runtime guessing it from the shape of the value.
 */
export function trackDerived(fn) {
  const memo = createMemo(fn)
  return {
    _isMemo: true,
    _memo: memo,
    get __v() { return untrack(memo) },
  }
}

export function get(tracked) {
  if (tracked == null) return tracked
  if (tracked._isMemo) return tracked._memo()
  if (tracked._read)   return tracked._read()
  if (typeof tracked === 'function') return tracked()  // raw createSignal/createMemo getter
  return tracked
}

/**
 * Write a signal, and ANSWER what was written.
 *
 * The return value is what makes `++n` and `n += 1` worth the value they
 * evaluate to: the compiler emits both as `$$set_n($$runtime.get($$sig_n) + 1)`,
 * so whatever this answers is what `const a = ++n` binds. Answering nothing
 * made that `undefined` — valid JavaScript, no warning, and the whole
 * expression silently wrong.
 */
export function set(tracked, value, force = _forcing) {
  if (!tracked || tracked._isMemo) return value
  if (tracked._write) {
    // Direct write — the compiler now emits the full expression for compound ops
    // (count++ → set(sig, get(sig) + 1)) so the value passed here is always the
    // final value, never an updater function. Calling a function value would
    // accidentally invoke snippet functions stored in signals (e.g. sidebarFn).
    if (!_devOn) {
      tracked._write(value, force)
      return value
    }
    if ((_listener ?? _boundaryMemo)?._out) {
      const name = __dev._signals.get(tracked)?.name
      _refuseMemoWrite(name ? `'${name}'` : 'a signal')
    }
    // The entry is the cause while the write notifies, so every node it wakes
    // is stamped with it; it is logged only if the write moved the value.
    const entry = __dev._beginWrite(tracked, value)
    const prevCause = _devCause
    if (entry) _devCause = entry
    let changed
    try {
      changed = tracked._write(value, force)
    } finally {
      _devCause = prevCause
    }
    if (entry && changed) __dev._endWrite(entry)
  }
  // tracked is a raw setter fn (e.g. from createWritableSignal)
  return value
}

/**
 * `x++` / `x--` as an expression: write the new value, answer the OLD one.
 *
 * A runtime call rather than the arrow the compiler could inline, because the
 * emitted form is usually a STATEMENT and this house writes no semicolons: a
 * line beginning `(` continues the previous line, so `throw new Error('x')`
 * followed by an inlined `(($$v) => …)(…)` parses as a CALL on the Error and
 * the increment never runs at all. Starting with an identifier cannot do that.
 */
export function postUpdate(tracked, setter, delta) {
  let v = get(tracked)
  // `s++` on a string (bind:value) is arithmetic, not concatenation
  if (typeof v !== 'number' && typeof v !== 'bigint') v = Number(v)
  setter(v + delta)
  return v
}

// ── DOM traversal ─────────────────────────────────────────────────────────────

export function child(node, _isText) { return node.firstChild }
export function sibling(node)        { return node.nextSibling }
export function pop(_node)           {}   // no-op: hydration adopts by key (`claim`), not by this cursor

// ── template() factory ────────────────────────────────────────────────────────

const TEMPLATE_FRAGMENT = 1

/**
 * A template's HTML parsed against the server's document, uncached.
 *
 * A server render clones what this returns, so the clone must reproduce the
 * attributes as written: a `formaction` the clone invented or absolutised
 * overrides its form's action, and a prerendered page would post to the
 * machine that built it. An earlier happy-dom did that to every `<input>`;
 * 20.11.6, where the peer range starts, does not, and `test/render-ssr.test.js`
 * § no attribute the author did not write fails if a clone does it again.
 */
function parseServerTemplate(html, asFragment) {
  const t = document.createElement('template')
  t.innerHTML = html.replace(/<>/g, `<!--${ANCHOR_DATA}-->`)
  const content = t.content
  if (!asFragment && content.firstChild === content.lastChild) return content.firstChild
  return content
}

export function template(html, flags) {
  const isFragment = flags & TEMPLATE_FRAGMENT
  let parsed = null, doc
  return function () {
    // Parsing every row's template was most of a server render's cost
    // (`FJS-2993`). Keyed on the document because initRenderer can install
    // another, and a node from the old one is adopted without complaint.
    if (!_isClient && doc !== document) { doc = document; parsed = parseServerTemplate(html, !!isFragment) }
    if (!parsed) parsed = htmlToFragment(html, isFragment ? 2 : 1)
    return parsed.cloneNode(true)
  }
}

// ── dynamicElement() — the template factory behind <mesa:element> ────────────

/**
 * Build one instance of `<mesa:element this={tag}>`.
 *
 * A tag cannot be interpolated into a template string: the string is parsed
 * once, and the parse is what decides the element. So the compiler emits the
 * element under a placeholder tag, and this transplants it — attributes copied,
 * children moved — onto an element created from the live expression. The block
 * source that follows then binds against the real element, so every directive
 * (`class`, `onclick`, `style:`, `bind:`, `{@attach}`) works as it does anywhere.
 *
 * Wrapped in a keyBlock by the compiler, so a tag that changes rebuilds rather
 * than mutating — an element's tag is not writable, and the alternative is a
 * `<h2>` that keeps reporting itself as an `<h3>` to every selector on the page.
 *
 * The placeholder is a custom-element name so nothing is foster-parented out of
 * it during parse and no user agent gives it default properties. It is never in
 * the document: the parse happens inside a detached <template>.
 */
export function dynamicElement(tagFn, tplFn) {
  return () => {
    // The refused list is runtime-server.js's: the string mode writes the
    // same tag, so one list answers both paths.
    const tag = dynamicTag(tagFn())
    const proto = tplFn()
    // Inside an <svg> the placeholder was parsed as SVG, and an HTML element
    // of the same name draws nothing there.
    const svg = proto.namespaceURI === 'http://www.w3.org/2000/svg'
    // `<svg>` and `<math>` outside one are reparsed, so they and their children
    // land in the namespace that draws them.
    const ns = !svg && (tag === 'svg' || tag === 'math') && tag
    if (ns) {
      const name = proto.localName
      return _parseHTML(`<${tag}${proto.outerHTML.slice(name.length + 1, -(name.length + 3))}</${tag}>`, ns)[0]
    }
    const el = svg ? document.createElementNS(proto.namespaceURI, tag) : document.createElement(tag)
    // Attributes first: moving children invalidates nothing, but a live
    // NamedNodeMap read after the node is emptied is one more thing to reason
    // about for no gain.
    for (const a of [...proto.attributes]) el.setAttribute(a.name, a.value)
    while (proto.firstChild) el.appendChild(proto.firstChild)
    return el
  }
}

// ── append() ─────────────────────────────────────────────────────────────────

export function append(anchor, dom) { anchor.before(dom) }

/**
 * `bind:this={name}` on an element: the variable holds the node while it is
 * drawn and null after. The clear waits a microtask, so an `$.onDestroy` or an
 * effect's cleanup in the same teardown still reads the node, and it leaves
 * alone a variable another element has taken since.
 */
export function bindThis(el, getter, setter) {
  setter(el)
  onCleanup(() => queueMicrotask(() => { if (untrack(getter) === el) setter(null) }))
}

// ── render() — reactive block with __prev dirty-checking ─────────────────────

export function render(fn, init) {
  const prev = Object.assign({}, init)
  createEffect(() => fn(prev))
}

// One binding of a `render()` threw. Every binding at a level shares that one
// effect, so a throw let out of the body stopped each binding after it from
// ever updating again. Reported instead, and answers the binding's last value
// to keep, which is what a binding with an effect of its own already does
// (`FJS-D379`). The first run still throws: a failure while building is the
// caller's to see, as it is for every effect.
export function contain(e, last) {
  const node = _listener
  if (!node || node._runs === 1) throw e
  _raise(node, e)
  // A boundary took its content and this node with it. The bindings still to
  // run would subscribe a node nothing will run again.
  if (node._disposed) _listener = null
  return last
}

// ── set_text / set_attribute ─────────────────────────────────────────────────

export function set_text(node, value) {
  const str = value == null ? '' : typeof value === 'object' ? '' + value : value
  if (str !== node.__t) { node.__t = str; node.textContent = str }
}

// {@html expr} — inserts raw HTML before the anchor comment.
// Replaces previously injected nodes on each reactive re-run.
// Where an element of a foreign namespace holds HTML again.
const _HTML_INSIDE = new Set(['foreignObject', 'desc', 'title', 'mi', 'mo', 'mn', 'ms', 'mtext'])

// The namespace markup inserted before `anchor` is read in: its parent's, else
// (a block still being built in a fragment) the one the compiler saw around it.
function _foreignAt(anchor, written) {
  const p = anchor.parentNode
  if (p?.nodeType !== 1) return written
  if (_HTML_INSIDE.has(p.localName)) return undefined
  if (p.localName === 'annotation-xml' && /html/i.test(p.getAttribute('encoding') ?? '')) return undefined
  if (p.namespaceURI === 'http://www.w3.org/2000/svg') return 'svg'
  if (p.namespaceURI === 'http://www.w3.org/1998/Math/MathML') return 'math'
}

// A `<template>` reads `<circle>` as an unknown HTML element, which paints
// nothing inside an <svg>, so foreign markup is parsed inside its own root.
function _parseHTML(html, ns) {
  const tpl = document.createElement('template')
  tpl.innerHTML = ns ? `<${ns}>${html}</${ns}>` : html
  return [...(ns ? tpl.content.firstChild : tpl.content).childNodes]
}

export function setInnerHTML(anchor, html, written) {
  const ns = _foreignAt(anchor, written)
  // An adopted anchor is the close of the range the server wrote; its nodes
  // stay when they are the parse of this same markup, as text bindings do.
  const b = anchor.__hyd
  if (b) {
    anchor.__hyd = null
    const nodes = [..._takeRange(b.open, b.close).childNodes]
    b.open.remove()
    const mine = document.createElement('template'), theirs = document.createElement('template')
    mine.content.append(..._parseHTML(html ?? '', ns))
    theirs.content.append(...nodes.map((n) => n.cloneNode(true)))
    anchor.__htmlNodes = nodes
    nodes.forEach((n) => anchor.before(n))
    if (mine.innerHTML === theirs.innerHTML) return
  }
  if (anchor.__htmlNodes) {
    anchor.__htmlNodes.forEach(n => n.remove())
  }
  if (html == null || html === '') { anchor.__htmlNodes = []; return }
  const nodes = _parseHTML(html, ns)
  anchor.__htmlNodes = nodes
  nodes.forEach(n => anchor.before(n))
}

// The ARIA states whose default is `undefined` rather than `false`, so that
// removing the attribute says something different from writing "false".
const _ARIA_UNDEFINED_DEFAULT = new Set([
  'aria-expanded', 'aria-selected', 'aria-checked', 'aria-pressed',
])

/*
 * Apply one attribute to one element — the ONE owner of that translation, for
 * the static path and the reactive one alike.
 *
 * Removing the attribute is not enough to turn a control off. `el.checked` and
 * `el.value` stop tracking their attribute the moment either is written to —
 * the DOM's own dirty flag — so once something has set `checked` to true,
 * `removeAttribute('checked')` leaves the box ticked for the life of the
 * component. Measured: `<Switch bind:checked={x}>` could be switched ON by the
 * app and never OFF again; the parent read `false`, the input read `true`, and
 * nothing anywhere reported the disagreement. The reactive path had the reset
 * and this one did not, and which path a component gets is the compiler's
 * choice per attribute — so the same component was correct or broken depending
 * on whether the value was static.
 */
/*
 * The two prefixes that are real namespaces rather than part of the name.
 * `setAttribute('xlink:href', …)` creates an attribute whose literal NAME
 * contains a colon, in no namespace. An HTML parser forgives that and Chrome
 * renders it, but an XHTML document, a standalone `.svg` file and anything
 * that re-serializes the DOM as XML do not — so the reference is simply not
 * there, in exactly the output that is hardest to notice.
 */
const _NS = {
  xlink: 'http://www.w3.org/1999/xlink',
  xml:   'http://www.w3.org/XML/1998/namespace',
}

export function set_attribute(el, name, value) {
  // `<option value={obj}>` — keep the real value beside the attribute.
  // An attribute is a string, so an object became "[object Object]" and the
  // binding could never hand it back. bindInput() reads __value first.
  if (name === 'value' && el.tagName === 'OPTION') el.__value = value

  if (refusedURL(name, value)) {
    warnRefusedURL(el, name, value)
    el.removeAttribute(name)
    return
  }

  // CSSOM, which a CSP does not gate: `setAttribute('style', …)` is refused
  // under any `style-src` without 'unsafe-inline' (FJS-D1464). A server render
  // writes the bytes: happy-dom re-serializes cssText, which split an email's
  // hand-written shorthand, and a CSP gates only what a browser applies.
  if (name === 'style' && el.style) {
    if (value == null || value === false) el.removeAttribute('style')
    else if (_isClient) el.style.cssText = '' + value
    else el.setAttribute('style', '' + value)
    // A `style:` wins over the whole-text write, whichever runs last.
    for (const k in el.__styles) set_style(el, k, el.__styles[k])
    return
  }

  // `aria-expanded={false}` must WRITE "false" rather than remove the attribute.
  // These four are the ARIA states whose default is **undefined**, not false,
  // so absent and "false" are different statements: absent says *this is not
  // expandable / not selectable / not checkable / not a toggle*, and "false"
  // says *it is, and it currently is not*. Removing it announces the control as
  // a different KIND of thing in exactly the state that matters, silently, on a
  // page that looks correct.
  //
  // Only those four. Every other aria-* either defaults to false already
  // (aria-hidden, aria-disabled, aria-required — absent and "false" agree) or
  // takes a string, where writing "false" would be a lie: `aria-label={false}`
  // must remove the label, not name the element "false".
  //
  // `null` still removes in every case, which is what the `x || null` idiom
  // through the components is for.
  if (value === false && _ARIA_UNDEFINED_DEFAULT.has(name)) {
    el.setAttribute(name, 'false')
    return
  }

  const ns = name.includes(':') ? _NS[name.slice(0, name.indexOf(':'))] : undefined
  if (ns) {
    if (value == null || value === false) el.removeAttributeNS(ns, name.slice(name.indexOf(':') + 1))
    else el.setAttributeNS(ns, name, '' + value)
    return
  }

  // A property handed an object keeps it until told otherwise
  if (el.__objProps?.has(name) && (value === null || (typeof value !== 'object' && typeof value !== 'function'))) {
    el.__objProps.delete(name)
    el[name] = value
  }

  if (value == null || value === false) {
    if (_BOOL_DOM_PROPS.has(name)) el[name] = false
    else if (_TEXT_DOM_PROPS.has(name)) el[name] = ''
    el.removeAttribute(name)
  } else if (_DOM_PROPS.has(name)) {
    el[name] = value
  } else if (BOOL.has(name)) {
    // Boolean attribute: any truthy value → set as empty string (canonical form)
    if (value) el.setAttribute(name, '')
    else el.removeAttribute(name)
  } else if ((typeof value === 'object' || typeof value === 'function') && isCustomElement(el) && name in el) {
    // A custom element handed an object or a function. An attribute is a string, so this is
    // the one case where the name list cannot be right: `[object Object]` is
    // not a value the element can do anything with, and the element itself has
    // already answered the question by DEFINING the property.
    //
    // Narrowed to a non-primitive on purpose. Svelte prefers the property
    // whenever one exists and carries open reports from both directions for it
    // (sveltejs/svelte#12624, #15455) — and had to force `spellcheck` and
    // `translate` back to `setAttribute` (#12734), which are built-ins. A
    // string still goes to the attribute here, so nothing that works today
    // changes: a `[foo="bar"]` selector keeps matching.
    ;(el.__objProps ??= new Set()).add(name)
    el[name] = value
  } else {
    const str = '' + value
    if (str === '[object Object]') warnStringifiedObject(el, name)
    el.setAttribute(name, str)
  }
}

/** A dash in the tag name is what makes an element custom. */
function isCustomElement(el) {
  return typeof el.tagName === 'string' && el.tagName.includes('-')
}

/*
 * An object written into an attribute reaches the DOM as `[object Object]`,
 * which no reader can use and which looks like a rendered value in devtools.
 * Once per element-name and attribute, since a list writes the same mistake
 * on every row.
 */
const _warnedStringified = new Set()

function warnStringifiedObject(el, name) {
  const tag = el.tagName?.toLowerCase() ?? '?'
  const key = `${tag}:${name}`
  if (_warnedStringified.has(key)) return
  _warnedStringified.add(key)
  console.warn(
    `[Mesa] <${tag} ${name}={…}> was given an object, and an attribute is a string, ` +
    `so it reached the DOM as "[object Object]". ` +
    (isCustomElement(el)
      ? `<${tag}> declares no \`${name}\` property for it to be assigned to — define one, ` +
        `or pass a string.`
      : `Pass a string, or a custom element that declares a property of that name.`)
  )
}

/** Test seam: the warning is once per element-name and attribute per process. */
export function resetAttributeWarnings() { _warnedStringified.clear() }

/** A class passthrough the rule writes once: it adds, since the element's own classes stay. */
export function set_classes(el, raw) {
  if (raw != null && raw !== false) for (const c of ('' + raw).split(/\s+/)) if (c) { holdClass(el, c, 1); el.classList.add(c) }
}
/*
 * The `{class}` passthrough — MERGE, never replace.
 *
 * `<button class="btn primary" {class}>` has to end up with all three of the
 * component's own classes and the consumer's. Routing it through
 * set_attribute() overwrote the whole attribute instead: with no class prop
 * the element lost `btn primary` entirely, and with one it kept only the
 * consumer's. Every component that combined a base class with the passthrough
 * rendered unstyled, which is invisible until you look at the DOM — the
 * component still renders, it just has no classes.
 *
 * Only the tokens this function added are removed on update, so an element's
 * own classes (and anything another binding added) survive — also when the
 * consumer passed the same token, which is what `own` (the static classes the
 * compiler saw) and the hold count are for. The DOM cannot answer it: a server
 * page being adopted already carries the consumer's classes.
 */
export function bindClassPassthrough(el, fn, own) {
  let applied = []
  if (own) for (const c of own.split(/\s+/)) if (c) holdClass(el, c, 1)
  const update = () => {
    const raw = fn()
    const next = raw == null || raw === false
      ? []
      : [...new Set(('' + raw).split(/\s+/).filter(Boolean))]
    for (const c of applied) if (!next.includes(c) && holdClass(el, c, -1) < 1) el.classList.remove(c)
    for (const c of next) if (!applied.includes(c)) { holdClass(el, c, 1); el.classList.add(c) }
    applied = next
  }
  // Same shape as bindAttribute: subscribe so a changing prop re-applies.
  createEffect(update)
}

// ── Updated makeExternalProperty — accepts track() objects or v1 fn getters ──

// An `export const` prop is still registered so the parent can push, but the
// compiler sets `.readOnly` on what this returns, since a parent's `bind:` to it
// can never hear back (RULE 22). Set there, not here, so a component with no
// `export const` ships no bytes for it — the sierra bench gates every one.
export function makeExternalProperty(name, getter, setter, fallback) {
  const readFn = typeof getter === 'function'
    ? getter
    : getter?._isMemo ? () => getter._memo() : () => getter._read()
  // directWrite bypasses the compiled setter's "function as updater" logic.
  // Uses directWrite to bypass any signal equality checks for raw function values.
  // for pushProps, which passes raw values (including snippet functions) from parent to child.
  // directWrite writes the value straight to the signal without calling it as an updater.
  // directWrite: write the raw prop value, bypassing the compiled setter's
  // "function as updater" logic. Uses track()'s _directWrite if available —
  // that wraps function values in () => v so createSignal stores them correctly.
  const directWrite = getter?._directWrite ?? ((v) => setter(v))
  const prop = { get: readFn, set: (v) => setter(v), directWrite, fallback, tracked: getter?._write ? getter : null }
  if (_propRegistry) _propRegistry.set(name, prop)
  return prop
}

/**
 * A prop's declared default, for a default that cannot be written when the prop
 * is registered because it reads something declared later in the script.
 */
export function propDefault(name, fallback) {
  const prop = _propRegistry?.get(name)
  if (prop) prop.fallback = fallback
}

/**
 * What a parent's `undefined` means: not given, so the declared default
 * applies and only an explicit `null` clears it. The first render already read
 * the default; this is every later write, which used to put `undefined` in the
 * signal and blank `<Logo source={settings.image} />` one effect after mount
 * (`FJS-1538`).
 */
function givenProp(prop, value) {
  return value === undefined && prop.fallback ? untrack(prop.fallback) : value
}

export const version = '1.1.0'

/**
 * The one place a string render starts: the component's pushes under a root,
 * its dispose, and `waiting` when an `{#await}` has yet to settle. `renderToHTML`
 * and `renderString` both begin here, so a page and a packed module write the
 * same bytes for one source. A throw disposes the root before it leaves.
 */
export function startRender(ComponentFactory, props) {
  const out = []
  let dispose = null
  try {
    createRoot((d) => {
      dispose = d
      ComponentFactory(out, props ?? {})
    })
    return { out, dispose, waiting: settle(out) }
  } catch (e) {
    dispose?.()
    throw e
  }
}

/**
 * A component compiled `target: 'server'`, rendered to its markup with no
 * document — for a module bundled where `render.js` cannot go, since it
 * top-level-awaits happy-dom. It lives here and not in `runtime-server.js`,
 * which the compiler imports: that edge would evaluate this runtime before
 * `initRenderer` installs a document, and `mount` would read no browser.
 * Synchronous, so an `{#await}` still pending is refused (`renderToHTML` waits
 * on one), and so is a `<mesa:head>`, which has no page here to land in and
 * would otherwise vanish.
 */
export function renderString(ComponentFactory, props) {
  const { out, dispose, waiting } = startRender(ComponentFactory, props)
  dispose()
  if (waiting) {
    waiting.catch(() => {})
    throw new Error('[Mesa renderString] the component has an {#await} still pending; render it with renderToHTML, which waits.')
  }
  if (out.head) {
    throw new Error('[Mesa renderString] the component writes a <mesa:head>, and a bare render has no page to put it in; render it with renderToHTML({ full: true }).')
  }
  return out.join('').trim()
}
