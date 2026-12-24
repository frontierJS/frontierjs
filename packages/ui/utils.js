// @frontierjs/ui — shared utilities
// Plain JS — no Mesa, no store API

// A field name as a person reads it. The kit owns it because sierra needs the
// same answer for a different reason — a stored value whose row it could not
// read still has to render (`FJS-D225`) — and two copies of *what does this
// identifier say* drift the moment one of them learns about initialisms.
import { humanize } from '@frontierjs/toolbelt/inflect'
export { humanize }

/**
 * Generate a stable random id suffix for label/input association.
 * Not cryptographically secure — only used for DOM id attributes.
 */
export function uid(prefix = 'id') {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`
}

/*
 * ── Form context ─────────────────────────────────────────────────────
 *
 * A control under <Form> can learn two things from it without being handed
 * them: its own server error, and its own rules from db/schema.lite. Both
 * resolvers take the consumed `$context.form` — the read itself has to happen
 * in the component (Mesa RULE 25: provides and consumes are top level) — and
 * both treat an absent form as "nothing to add", so every control still works
 * standing on its own.
 *
 * An explicitly-passed prop always wins. That is what keeps the form context
 * an affordance rather than a thing you have to fight.
 */

/**
 * The message to show under a control.
 * Order: the `error` prop, then an `errors` map passed directly, then the
 * enclosing form's map. First hit wins; '' when there is nothing to say.
 */
export function resolveError(form, name, error, errors) {
  return error || errors?.[name] || (name ? form?.errors?.[name] : '') || ''
}

/**
 * The field's rule object from the schema — `{ type, required, maxLength,
 * title, enum, format, … }` as buildFieldRules() emits it — or null when there
 * is no form, no name, or no schema behind it.
 */
export function resolveRule(form, name) {
  if (!name) return null
  const rule = form?.fields?.[name] ?? null
  if (!rule) return null

  // `@required(where: …)` is required in the rows a predicate admits, so
  // `rule.required` is *not unconditionally required* and the answer for THIS
  // row is in the record. `<Form>` resolves it — the evaluator is
  // `@frontierjs/toolbelt/predicate`, which is litestone's own, so the
  // affordance and the boundary read the rule the same way — and passes the
  // names, the way it already passes `sealed` for the frozen ones.
  //
  // Folded in HERE rather than given a `requiredBy()` of its own, which is what
  // `lockedBy` is: twelve controls read `rule?.required` and a thirteenth will,
  // so the choice is one line here or twelve edits and a rule for the next
  // control to remember. A rule resolved for the row IS the rule this control
  // is under.
  //
  // The copy is only made for a field the form actually named, so a form with
  // no conditional column allocates nothing.
  if (rule.required || !Array.isArray(form.required)) return rule
  return form.required.includes(name) ? { ...rule, required: true } : rule
}

/**
 * What a field's LABEL says when the caller stated none: `@label` verbatim,
 * else the column's name humanized — and for a foreign key, its RELATION's.
 * The same answer as sierra's `columnLabel`, which names the table header, so
 * the form and the list over one model agree; without the relation the form
 * read *Assignee Id* over a column whose header said *Assignee* (FJS-1962).
 * Restated rather than imported: this kit and sierra are siblings.
 */
export function ruleLabel(name, rule) {
  if (!name) return undefined
  return rule?.title ?? humanize(rule?.references?.relation ?? name)
}

/**
 * Is this control locked by the form above it?
 *
 * Five reasons and one answer, because a control that spelled them out
 * separately would have to be told about the next one. The caller disabled the
 * form, a save is in flight, the column is FROZEN for the row being edited —
 * an `@immutable` field on a model that seals, once the row has reached a
 * sealed state — the column was WITHHELD from the read, or the row is of a type
 * that must leave the column empty. The last three are in the row rather than
 * the schema, so no `readOnly` keyword can carry them and the form resolves them
 * and passes the lists.
 *
 * Withheld is the one that is not about permission to WRITE. A field
 * `@allow(read, …)` strips the key, so the form holds no value for it, and an
 * editable empty box would save that emptiness over whatever is stored — which
 * the boundary accepts, because a read policy is not a write policy. Locking it
 * is not an affordance stricter than the rule: there is no value here to send.
 *
 * A stated `disabled` still wins over all of them: the seal is an affordance
 * here, and the Data boundary refuses the write whatever this renders
 * (Invariant 6). What a `disabled={false}` cannot do is put the value back in
 * the payload — `<Form>` drops a frozen key on the way out.
 */
export function lockedBy(form, name) {
  if (!form) return false
  if (form.disabled || form.submitting) return true
  if (Array.isArray(form.sealed) && form.sealed.includes(name)) return true
  if (Array.isArray(form.inapplicable) && form.inapplicable.includes(name)) return true
  return withheldBy(form, name)
}

/**
 * Was this column kept back by the server rather than empty?
 *
 * Its own predicate and not folded into `lockedBy` alone, because the two
 * answers are read by different things: a control asks whether it is locked, and
 * the field around it asks whether to SAY why. An empty disabled box and a
 * withheld one look identical, which is the whole defect.
 */
export function withheldBy(form, name) {
  return Array.isArray(form?.withheld) && form.withheld.includes(name)
}

/**
 * Pick the first value that was actually stated.
 *
 * `undefined` and `null` mean "not stated" and everything else is a real
 * answer, including `false`, `0` and `''` — so `required={false}` beats a
 * schema that says required, and `??` is the operator rather than `||`. `null`
 * is unstated so a nullable column handed to a prop falls back to the schema;
 * `optionsError=""` is how a caller states *no error*.
 */
export function stated(...values) {
  for (const v of values) if (v !== undefined && v !== null) return v
  return undefined
}

/*
 * ── Native validation, in a form the kit does not own ────────────────
 *
 * A kit control puts a REAL `required` (and `minlength`, `pattern`, `min`…)
 * on its element, deliberately: that attribute is what assistive tech
 * announces. The cost is that the browser then refuses to fire `submit` and
 * shows its own bubble instead — with a message that is not the schema's, in a
 * place the layout did not plan for. It reads as "the submit handler is
 * broken", and nothing anywhere says otherwise.
 *
 * `<Form>` is `novalidate` by default so this cannot happen there. A
 * hand-written `<form>` has no such default and is the whole of what remains
 * (`FJS-055`), so a control mounting into one says so — once per form, naming
 * a field that is currently blocking it.
 *
 * `data-native-validation` on the form is the way to say the browser's own UI
 * is what you want, and suppresses it.
 */
const _warnedForms = new WeakSet()

export function nativeValidationGuard(el) {
  const form = el?.form
  // No form: nothing submits, so nothing is blocked. Already novalidate, or
  // opted in to the browser's UI on purpose: both are answers.
  if (!form || form.noValidate || form.hasAttribute('data-native-validation')) return
  // `validity`, never `checkValidity()` — the method fires an `invalid` event,
  // which is a real event this kit's controls listen for.
  if (!el.willValidate || el.validity.valid) return
  if (_warnedForms.has(form)) return
  _warnedForms.add(form)

  const field = el.name || el.id || el.tagName.toLowerCase()
  console.warn(
    `[@frontierjs/ui] "${field}" carries a native constraint inside a <form> that is not ` +
    `novalidate, so the browser will refuse to fire submit and show its own message ` +
    `instead of the schema's. Use <Form>, which is novalidate by default, or put ` +
    `novalidate on the form. To keep the browser's validation UI on purpose, mark the ` +
    `form data-native-validation.`
  )
}

/*
 * ── Tones ────────────────────────────────────────────────────────────
 *
 * @frontierjs/css has exactly seven tones, and a tone is one free-standing
 * class that works on every element that takes one — a btn, a card, a <tr>,
 * a feed-dot. No component here keeps a color list; they call tone().
 *
 * Only the seven names resolve. A hue (`red`) or another kit's word (`error`)
 * is a second spelling of a tone, and an unrecognized name renders untoned
 * (the component's own default) instead of silently wrong.
 */
export const TONES = [
  'primary', 'secondary', 'muted', 'info', 'success', 'warning', 'danger',
]

/**
 * Resolve a prop to one of the seven @frontierjs/css tones, or '' for
 * "untoned" -- every component in the package falls back to its own default
 * that way.
 *
 *   tone('danger') → 'danger'
 *   tone('error')  → ''
 */
export function tone(name) {
  return TONES.includes(name) ? name : ''
}

/**
 * Join class fragments, dropping anything falsy, and collapse whitespace.
 * Mesa interpolates `{a} {b}` literally, so an empty tone would otherwise
 * leave a double space in the attribute — harmless but noisy in the DOM
 * and in test assertions.
 *
 *   cx('btn', tone(variant), square && 'square')  → 'btn danger square'
 */
export function cx(...parts) {
  return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
}

const TEXT_RUNG = /(?:^|\s)text-(?:2xs|xs|sm|md|lg|xl)(?:\s|$)/

/**
 * The `.text-*` class a `size` prop writes, or nothing when the caller's own
 * class already names a rung (`FJS-D1782`). Both in one class list tie on
 * layer and specificity, so the rung later in utilities.css wins whichever
 * the caller meant.
 *
 *   sizeClass({ sm: 'text-sm' }, 'sm', 'text-xs')  → ''
 */
export function sizeClass(map, size, callerClass) {
  return TEXT_RUNG.test(callerClass || '') ? '' : (map[size] ?? '')
}

/**
 * Where a portaled `position: fixed` panel sits against its trigger.
 *
 * `placement` is `'<side>-<align>'`: side `top | bottom | left | right`, align
 * `start | center | end` (a bare side is `-start`). The side is a PREFERENCE
 * that flips only when the panel does not fit there and does fit on the other
 * side. The align is the edge, or the middle, the panel lines up with along
 * the trigger, kept 8px inside the viewport. Three overlays each carried a
 * copy that read only the end, so `top-*` opened below like `bottom-*` did.
 *
 * `vp` is `$.viewport()`, so a phone, which has no `window`, places too.
 *
 *   const [tr, pr, vp] = await Promise.all([$.measure(triggerEl), $.measure(panelEl), $.viewport()])
 *   const { x, y } = placeAgainst(tr, pr, vp, { placement, offset })
 */
export function placeAgainst(tr, pr, vp, { placement = 'bottom-start', offset = 4 } = {}) {
  const winW = vp.width
  const winH = vp.height
  const [side, align = 'start'] = placement.split('-')

  // The 8px margin never pushes the panel past its own trigger's edge: a
  // trigger flush with the viewport keeps a panel flush with it.
  const along = (size, trStart, trSize, winSize) => {
    const start = align === 'end' ? trStart + trSize - size
      : align === 'center' ? trStart + (trSize - size) / 2
      : trStart
    const floor = Math.max(0, Math.min(8, trStart))
    return Math.max(floor, Math.min(start, winSize - size - 8))
  }

  if (side === 'left' || side === 'right') {
    const after  = tr.right + offset
    const before = tr.left - pr.width - offset
    const fitsAfter  = after + pr.width <= winW
    const fitsBefore = before >= 0
    const x = side === 'left'
      ? (fitsBefore || !fitsAfter ? before : after)
      : (fitsAfter || !fitsBefore ? after : before)
    return { x, y: along(pr.height, tr.top, tr.height, winH) }
  }

  const below = tr.bottom + offset
  const above = tr.top - pr.height - offset
  const fitsBelow = below + pr.height <= winH
  const fitsAbove = above >= 0

  const x = along(pr.width, tr.left, tr.width, winW)

  // Neither side holds it: take the side with more room and hand back the
  // height that side has, 8px inside the viewport, for the caller to cap the
  // panel to. Left to the preference it opened past the window's edge.
  if (!fitsBelow && !fitsAbove) {
    const roomBelow = winH - below - 8
    const roomAbove = tr.top - offset - 8
    return roomBelow >= roomAbove
      ? { x, y: below, maxHeight: Math.max(0, roomBelow) }
      : { x, y: tr.top - offset - Math.max(0, roomAbove), maxHeight: Math.max(0, roomAbove) }
  }

  const y = side === 'top'
    ? (fitsAbove || !fitsBelow ? above : below)
    : (fitsBelow || !fitsAbove ? below : above)

  return { x, y }
}

/**
 * Which side of its trigger an in-flow dropdown (Combobox, MultiSelect) opens
 * on, and the height it is capped to when neither side holds it. The panel is
 * positioned by CSS under its container, so only the side and the cap are
 * answered here: `flip` opens it above, `maxHeight` (px, or null for the
 * panel's own cap) keeps it inside the window. `ph` is the panel's natural
 * height.
 *
 *   const { flip, maxHeight } = fitDropdown(containerRect, panelHeight, vp)
 */
export function fitDropdown(cr, ph, vp, { offset = 4 } = {}) {
  const roomBelow = vp.height - cr.bottom - offset - 8
  const roomAbove = cr.top - offset - 8
  if (ph <= roomBelow) return { flip: false, maxHeight: null }
  if (ph <= roomAbove) return { flip: true, maxHeight: null }
  return roomBelow >= roomAbove
    ? { flip: false, maxHeight: Math.max(0, roomBelow) }
    : { flip: true, maxHeight: Math.max(0, roomAbove) }
}

/**
 * Where a kit overlay mounts: the topmost open modal `<dialog>`, else `<body>`
 * (`FJS-D904`). `showModal()` puts the dialog in the top layer and makes the
 * rest of the document inert, so an overlay on `<body>` is drawn beneath it
 * and a press aimed at it lands on the backdrop and closes the dialog
 * (`FJS-1983`, `FJS-2599`). Still `fixed` inside it: an open `.dialog` or
 * `.drawer` is `transform: none`, so the viewport stays the containing block.
 *
 * Asked when the overlay mounts, never at load: a terminal has no document.
 * An overlay mounted once at the root asks again each time it changes.
 */
export function overlayHost() {
  const open = document.querySelectorAll('dialog:modal')
  return open[open.length - 1] ?? document.body
}

/**
 * The keyboard walk of a menu level, one per level so each keeps its own
 * type-ahead buffer: ArrowUp/Down wrap, Home and End name their ends, and
 * letters typed within half a second narrow one match on the row's label
 * (the same letter alone walks on to the next row starting with it).
 *
 *   const walk = menuWalk()
 *   const step = walk(rows, cursor, e)     // rows: { el, disabled, label } getters
 *   if (step) { e.preventDefault(); $.focus(step.next?.el()) }
 *
 * `undefined` means the key is not the walk's. Opening focuses the panel, so
 * on the first press `cursor` is in no list and `indexOf` is -1: stepping from
 * -1 arithmetically is right going down by accident and wrong going up, so
 * both ends are named rather than computed.
 */
export function menuWalk() {
  let ahead = ''
  let timer

  function jumpTo(items, cur, key) {
    ahead += key.toLowerCase()
    clearTimeout(timer)
    timer = setTimeout(() => { ahead = '' }, 500)
    const cycle  = [...ahead].every((c) => c === ahead[0])
    const needle = cycle ? ahead[0] : ahead
    const from   = cycle || cur === -1 ? cur + 1 : cur
    for (let i = 0; i < items.length; i++) {
      const item = items[(from + i) % items.length]
      if (item.label().trim().toLowerCase().startsWith(needle)) return item
    }
    return undefined
  }

  return function walk(rows, cursor, e) {
    const typed = e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key !== ' ' || ahead)
    if (!typed && !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return undefined

    // Registration is mount order; a row behind an `{#if}` can mount after
    // the rows below it, so a browser puts them back in document order.
    const items = rows.filter((r) => r.el() && !r.disabled())
    items.sort((a, b) => {
      const pos = a.el().compareDocumentPosition?.(b.el())
      return pos & 4 ? -1 : pos & 2 ? 1 : 0
    })
    if (!items.length) return { next: undefined }

    const cur = items.indexOf(cursor)
    let next
    if (e.key === 'Home')     next = items[0]
    else if (e.key === 'End') next = items[items.length - 1]
    else if (typed)           next = jumpTo(items, cur, e.key)
    else if (cur === -1)      next = e.key === 'ArrowDown' ? items[0] : items[items.length - 1]
    else next = e.key === 'ArrowDown'
      ? items[(cur + 1) % items.length]
      : items[(cur - 1 + items.length) % items.length]
    return { next }
  }
}

/*
 * ── A list that was cut ───────────────────────────────────────────────
 */

/**
 * What a control says when the server had more rows than it sent.
 *
 * `resource.options()` answers `{ options, total, truncated }` and a caller
 * that renders only the rows cannot tell a list of a hundred from the first
 * hundred of four hundred — the row somebody is looking for is simply absent,
 * with nothing on screen saying why (`FJS-391`).
 *
 * `total` is `null`/`undefined` where the service reported none, and *unknown*
 * is not *complete*: no number, no sentence, because a wrong count is worse
 * than none. One owner, so three controls cannot word it three ways.
 */
export function truncationNote(shown, total, { searchable = false } = {}) {
  if (!Number.isFinite(total) || !Number.isFinite(shown) || total <= shown) return ''
  return searchable
    ? `Showing ${shown} of ${total} — type to search the rest.`
    : `Showing ${shown} of ${total}.`
}

/**
 * A picker that could not ASK, said where the count goes.
 *
 * An empty list and a list nobody could fetch render identically, and a person
 * reads both as *there are none* — which is how a service no name resolved to
 * looked like a shop with no variants in it (`FJS-587`). `resource.options()`
 * answers `error` for exactly this; without a reader it was thrown away.
 *
 * A note and not a field error, deliberately: the value may be legitimately
 * absent, so marking the field invalid would refuse a submit on every optional
 * relation whose rows happened not to arrive.
 */
export function optionsNote(error) {
  return error ? `Options could not be loaded — ${String(error)}` : ''
}

/** The caller's hint and the count, in that order, as one line. */
export function withNote(hint, note) {
  return [hint, note].filter(Boolean).join(' ')
}

/**
 * A picker's list, split into the three things it can hold.
 *
 * `resource.options()` answers one array with two flags on it: `unavailable`
 * pins the value in the box back onto a list that no longer contains it
 * (`FJS-D225`), and `recent` marks the head — the values this caller reached
 * for last (`FJS-D121`). Both are pinned at the FRONT, so a control that
 * renders the array as it arrives shows entries at the top that are neither
 * alphabetical nor whatever the set declared, with nothing saying why they are
 * there — which reads as a broken sort (`FJS-973`).
 *
 * Three buckets rather than two, because the pinned value is not part of the
 * head and must not be captioned as one: it is the value the field is holding,
 * and the reason it is at the top is that it is selected.
 *
 * A list with no head comes back with `recent: []`, which is every list a set
 * declaring no `recent(…)` produces — so a control checks that and renders
 * exactly what it rendered before.
 */
export function splitRecent(options = []) {
  const pinned = [], recent = [], rest = []
  for (const o of options) {
    if (o?.unavailable)  pinned.push(o)
    else if (o?.recent)  recent.push(o)
    else                 rest.push(o)
  }
  return { pinned, recent, rest }
}

/** What a head is called on screen. One spelling, read by every control. */
export const RECENT_GROUP = 'Recently used'
/** …and the rest of the list. NOT "All": the head is not in it. */
export const REST_GROUP   = 'Everything else'

/*
 * ── Banded scales ────────────────────────────────────────────────────
 */

/**
 * Which band a value falls in, given ascending thresholds.
 *
 * A threshold is the END of its band and is INCLUSIVE, so
 * `bandIndex([10, 30], 10)` is 0 and `bandIndex([10, 30], 11)` is 1. N
 * thresholds make N+1 bands; the last one is open-ended.
 *
 * It is here rather than inside `Thresholds.mesa` because the component is
 * never the only reader: the caller that tuned the cuts is coloring a map, a
 * table or a chart from the same numbers, and `values.filter(t => v > t).length`
 * written out at the far end is the copy that disagrees the first time an
 * endpoint changes hands.
 */
export function bandIndex(thresholds, value) {
  let band = 0
  for (const t of thresholds) if (value > t) band++
  return band
}

/*
 * ── Plotted values ───────────────────────────────────────────────────
 */

/**
 * A value as a chart plots it: a finite number, or `null` for a gap.
 *
 * `Number(null)` and `Number('')` are 0, so coercing first draws a missing
 * point as a real zero and announces it as one; and one `undefined` reaching
 * `Math.min(...data)` makes every coordinate NaN, so the whole line vanishes.
 */
export function plotValue(v) {
  if (v == null || v === '' || typeof v === 'boolean') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/**
 * The runs of consecutive plotted values, as arrays of indices — one stroke
 * each, so a gap is a break in the line rather than a dive to the floor.
 */
export function plotRuns(values) {
  const runs = []
  let run = null
  values.forEach((v, i) => {
    if (v == null) { run = null; return }
    if (!run) runs.push(run = [])
    run.push(i)
  })
  return runs
}

/*
 * ── Saving a file ────────────────────────────────────────────────────
 */

// How long the object URL outlives the click. `click()` only queues the save,
// and a URL revoked in the same task can cancel it (Firefox, Safari); the
// window is FileSaver.js's.
const SAVE_GRACE_MS = 40_000

/**
 * The name a response gives its file in `Content-Disposition`, or null.
 * `filename*` wins over `filename` (RFC 6266 § 4.3), and junction's file route
 * sends only `filename*` — a reader of `filename="…"` alone never sees its name.
 */
export function fileNameOf(res) {
  const header = res.headers.get('content-disposition') ?? ''
  const star = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header)
  if (star) {
    try { return decodeURIComponent(star[2].trim()) } catch { /* a malformed escape falls through to filename= */ }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(header)
  if (plain) return (plain[1]?.replace(/\\(.)/g, '$1') ?? plain[2].trim()) || null
  return null
}

/**
 * Hand the person a file: a `Blob` named `filename`, or a `Response` named as
 * the server named it, `filename` when it names nothing.
 *
 *   download(new Blob([csv], { type: 'text/csv' }), 'orders.csv')
 *   await download(await client.fetch('/exports/orders'), 'orders.csv')
 *
 * The second line is the authenticated case: `client.fetch` carries the
 * session, which a link cannot (`client.fetch` in the junction client).
 * A Blob is saved before the call returns, inside the click that asked for it;
 * a Response is read first, so its promise settles once the save is queued.
 * The anchor goes in the document for the click: older Firefox ignores a
 * click on a detached one.
 */
export function download(file, filename) {
  if (file instanceof Response) return file.blob().then(blob => download(blob, fileNameOf(file) ?? filename))
  if (!(file instanceof Blob)) {
    throw new TypeError(`download: expected a Blob or a Response, got ${file === null ? 'null' : typeof file}`)
  }
  const blob = file
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.hidden = true
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), SAVE_GRACE_MS)
}

/**
 * Show the person a file in a new tab — a PDF to read or print — or save it.
 * `fetchFile` answers the `Response`; it is a function because the tab must
 * open inside the click, before the first `await`, or the browser blocks it as
 * a popup.
 *
 *   openFile(() => client.fetch(`/invoices/${id}/pdf`), { name: 'invoice.pdf' })
 *
 * A blocked popup leaves no tab, so the file is saved instead of lost, as it
 * is with `save: true`. A failure closes the blank tab and rethrows.
 */
export async function openFile(fetchFile, { name, save = false } = {}) {
  const tab = save ? null : window.open('', '_blank')
  try {
    const res = await fetchFile()
    if (!tab) return await download(res, name)
    const url = URL.createObjectURL(await res.blob())
    tab.location.href = url
    // The tab holds the bytes once it has loaded them; the grace covers a slow load.
    setTimeout(() => URL.revokeObjectURL(url), SAVE_GRACE_MS)
  } catch (e) {
    tab?.close()
    throw e
  }
}

/**
 * Object URLs for the Files a component previews, one per File and given back
 * when the File leaves the list. A URL is registered with the document until
 * it is revoked, so one minted in markup stays for the page's life -- and an
 * `{#each}` that re-keys a row mints a second for the same File.
 *
 *   const previews = filePreviews()
 *   $: previews.keep(files)            // revoke what is no longer listed
 *   $.onDestroy(previews.release)
 *   <img src={previews.url(file)}>
 */
export function filePreviews() {
  const held = new Map()
  return {
    url(file) {
      let u = held.get(file)
      if (!u) held.set(file, u = URL.createObjectURL(file))
      return u
    },
    keep(files) {
      for (const [file, u] of held) {
        if (files.includes(file)) continue
        URL.revokeObjectURL(u)
        held.delete(file)
      }
    },
    release() {
      for (const u of held.values()) URL.revokeObjectURL(u)
      held.clear()
    },
  }
}

// What a click can hand focus to. An overlay closing on a click-away leaves
// focus alone when the click landed on one of these, and restores it to the
// trigger otherwise.
export const FOCUSABLE = 'input, select, textarea, button, a[href], [tabindex], [contenteditable=""], [contenteditable="true"]'
