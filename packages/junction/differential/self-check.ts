#!/usr/bin/env bun
// Plants defects in a temporary copy of Junction and says which ones the run
// catches in a fixed number of cases, each through the layer it belongs to:
// HTTP, the frames every socket is sent, or the list a client holds. The
// package's own src/ is never written.
//
//   bun differential/self-check.ts [--cases 300] [--seed 5000]
//   bun differential/self-check.ts --only removed   the defects whose name holds the word
//   bun differential/self-check.ts --layer resource   one layer's defects: http, frames or resource
//   bun differential/self-check.ts --anchors   only that each defect still finds its line; `test` runs this
//   bun differential/self-check.ts --exam <file.json>   grade a list written elsewhere, by number alone
//
// An exam is the same list written by someone who has not read this directory
// and kept outside the repo. Its names and what each breaks are not printed, so
// whoever builds the run can grade it without learning what to aim at.
//
// The copy sits under the repo's .cache/ and not the system's temp directory:
// Junction's imports resolve through the workspace's node_modules, which a
// directory outside the repo cannot see.

import { mkdirSync, mkdtempSync, cpSync, symlinkSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'

const argv  = process.argv.slice(2)
const arg   = (name: string, fallback: string) => { const at = argv.indexOf(`--${name}`); return at < 0 ? fallback : argv[at + 1] }
const cases = Number(arg('cases', '300'))
const seed  = Number(arg('seed', '5000'))
const pkg   = path.resolve(import.meta.dir, '..')
const cache = path.resolve(pkg, '../../.cache')

// `through` names the layer a defect belongs to, graded by `run.ts --through <layer>`.
type Mutant = { name: string; file: string; breaks: string; find: string; replace: string; all?: boolean; weak?: boolean; through?: 'frames' | 'resource' }

const ADAPTER  = 'src/core/litestone.ts'
const CHANNELS = 'src/transport/channels.ts'
const CLIENT   = 'src/client/index.ts'

// `weak` marks a defect the run is not expected to catch, with the reason in
// its `breaks`; a miss there is printed and does not fail the check.
const MUTANTS: Mutant[] = [
  { name: 'stranger-reaches-the-method', file: ADAPTER, breaks: 'a caller with no principal is not refused before the method, so a gated model answers 403 where it owes 401',
    find: 'if (levels[op] > 0 && !ctx.user) {', replace: 'if (false) {' },
  { name: 'create-answers-200', file: 'src/transport/bridge.ts', breaks: 'a create answers 200',
    find: "const status = ctx.statusCode ?? (ctx.method === 'create' ? 201 : 200)", replace: 'const status = ctx.statusCode ?? 200' },
  { name: 'conflict-answers-gone', file: 'src/core/errors.ts', breaks: 'a thrown 409 answers 410',
    find: '    409: Conflict,', replace: '    409: Gone,' },
  { name: 'refused-rows-walked-for-redaction', file: 'src/core/errors.ts', breaks: 'an array create that wrote nothing answers each refused row a 500 on a model with a protected column',
    find: 'fe.data = redactRefusal(fe.data, fields)', replace: 'fe.data = redactProtected(fe.data, fields)' },
  { name: 'total-is-the-page', file: ADAPTER, breaks: "a list's total is the rows on its page",
    find: 'total = counted.total', replace: 'total = counted.rows.length' },
  { name: 'has-more-at-the-last-row', file: ADAPTER, breaks: 'a list that ends on its last row says more follow',
    find: 'more  = total > offset + rows.length', replace: 'more  = total >= offset + rows.length' },
  { name: 'offset-dropped', file: ADAPTER, breaks: '$offset reaches no list read',
    find: '        limit:  q.limit,\n        offset: q.offset,', replace: '        limit:  q.limit,', all: true },
  { name: 'only-deleted-ignored', file: ADAPTER, breaks: '$onlyDeleted reaches no statement',
    find: 'if (q.onlyDeleted)   args.onlyDeleted   = true', replace: '', all: true },
  { name: 'absent-row-answers-nothing', file: ADAPTER, breaks: 'a read by id of an absent row is not a 404',
    find: 'if (!record) throw new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} not found`)', replace: '' },
  { name: 'first-of-nothing-answers-nothing', file: ADAPTER, breaks: '$first with no row is not a 404',
    find: 'if (!record) throw new NotFound(`${modelLabel(ctx)} not found`)', replace: '' },
  { name: 'missed-write-is-always-404', file: ADAPTER, breaks: 'a write by id the caller can read and not write answers 404',
    find: 'if (readable == null) return null', replace: 'return null' },
  { name: 'restore-of-nothing-answers-200', file: ADAPTER, breaks: 'a restore by id that restored nothing is not a 404',
    find: 'if (!row) throw new NotFound(`${modelLabel(ctx)} with ${idField}=${ctx.id} is not deleted`)', replace: '' },
  { name: 'filtered-write-allowed-everywhere', file: ADAPTER, breaks: 'a filtered patch or remove runs on a service that did not set allowBulk',
    find: 'if (!allowBulk) {', replace: 'if (false) {' },
  { name: 'unfiltered-remove-runs', file: ADAPTER, breaks: 'a remove with no id and no filter removes every row',
    find: "ensureFiltered('remove', q.where)", replace: '' },
  { name: 'filtered-write-forgets-the-version', file: ADAPTER, breaks: 'a filtered patch writes each row without the version selected with it',
    find: 'const row = await apply(id, versionField ? { [versionField]: target[versionField] } : {})', replace: 'const row = await apply(id, {})' },
  { name: 'filtered-write-counts-refused-rows', file: ADAPTER, breaks: "a filtered write's total counts the rows it refused",
    find: 'return { data, total: data.length, errors }', replace: 'return { data, total: data.length + errors.length, errors }' },
  { name: 'filtered-write-hides-refused-rows', file: ADAPTER, breaks: 'a row a filtered write could not write is left out of errors',
    find: 'if (refused) errors.push(toBulkFailure({ [idField]: id }, refused))', replace: '' },
  { name: 'array-create-counts-every-row', file: ADAPTER, breaks: "an array create's total counts the rows it refused",
    find: 'return { data: created, total: created.length, errors: failures }', replace: 'return { data: created, total: created.length + failures.length, errors: failures }' },
  { name: 'none-written-answers-200', file: 'src/core/service.ts', breaks: 'a write of many that wrote no row answers 2xx with an empty list',
    find: "if (!result || result.kind !== 'list' || !result.errors.length || (result.data as unknown[]).length) return null", replace: 'return null' },
  { name: 'guarded-key-reaches-the-data-realm', file: ADAPTER, breaks: 'a @guarded key in a body is not refused by name',
    find: '? Object.keys(row).filter(k => guarded.has(k))', replace: '? []' },
  // From the first hidden exam, which is spent: the ten it found unsent, and the three still not sent.
  { name: "uncounted-hasmore-off-by-one", file: "src/core/litestone.ts", breaks: "with $total=false a page its rows exactly fill says more follow",
    find: "more  = fetched.length > limit\n", replace: "more  = fetched.length >= limit\n" },
  { name: "offset-page-carries-cursor", file: "src/core/litestone.ts", breaks: "a page reached by an offset carries a cursor",
    find: "const endCursor = (offset === 0 && rows.length > 0", replace: "const endCursor = (rows.length > 0" },
  { name: "limit-zero-returns-a-row", file: "src/core/directives.ts", breaks: "$limit=0 answers a row and a limit of 1",
    find: "limit:  Math.max(0, Math.min(", replace: "limit:  Math.max(1, Math.min(" },
  { name: "maximum-page-refused", file: "src/core/service.ts", breaks: "a $limit equal to the service's maximum page is refused",
    find: "if (Number(stated) <= max) return", replace: "if (Number(stated) < max) return" },
  { name: "over-max-reports-wrong-value", file: "src/core/service.ts", breaks: "the refusal of a $limit above the maximum reports the maximum as the value asked",
    find: "extra: { value: Number(stated), max } })", replace: "extra: { value: max, max } })" },
  { name: "bulk-max-off-by-one", file: "src/core/litestone.ts", breaks: "a filtered write matching one row more than bulkMax is carried out",
    find: "if (matched > bulkMax) {", replace: "if (matched > bulkMax + 1) {" },
  { name: "bulk-patch-accepts-version", file: "src/core/litestone.ts", breaks: "a filtered patch carrying a version is applied",
    find: "if (versionField && versionField in (ctx.data as Record<string, unknown>)) {", replace: "if (versionField && Object.keys(ctx.data as object).length === 0) {" },
  { name: "bulk-offset-silently-dropped", file: "src/core/service.ts", breaks: "a filtered write carrying $offset writes every match",
    find: "const NARROWS_PAGE = ['limit', 'offset', 'after', 'recursive']", replace: "const NARROWS_PAGE = ['limit', 'after', 'recursive']" },
  { name: "refused-row-keeps-instance", file: "src/transport/bridge.ts", breaks: "a refused row's error carries instance",
    find: "const { instance: _, ...error } = errorBody(row.error, ctx)", replace: "const error = errorBody(row.error, ctx)" },
  { name: "negative-limit-accepted", file: "src/transport/bridge.ts", breaks: "a count of -1 is answered 200",
    find: "if (Number.isFinite(n) && n < 0) {", replace: "if (Number.isFinite(n) && n < -1) {" },
  { name: "grouped-aggregate-hasmore-off-by-one", file: "src/core/litestone.ts", weak: true, breaks: "a group list whose groups exactly fill the page says more follow (WEAK: the window of a group list is not compared, FJS-5147)",
    find: "limit, offset, hasMore: groups.length > limit,", replace: "limit, offset, hasMore: groups.length >= limit," },
  { name: "unreadable-miss-graded-by-filter", file: "src/core/litestone.ts", weak: true, breaks: "a write by id whose filter misses a readable row answers 403 (WEAK: a call by id carrying a filter is not sent; the documents do not say what it answers)",
    find: "const readable = await table.findFirst({\n      where, ", replace: "const readable = await table.findFirst({\n      where: { [idField]: id }, " },
  { name: "wrap-false-drops-errors", file: "src/transport/bridge.ts", weak: true, breaks: "$wrap=false on a write of many with refused rows loses them (WEAK: $wrap is not generated)",
    find: "list:   rawWrap === false && !refused ? 'data' : 'envelope',", replace: "list:   rawWrap === false ? 'data' : 'envelope'," },
  // ── the frames layer ──
  { name: 'refused-reader-is-sent-the-row', through: 'frames', file: CHANNELS, breaks: 'a socket the gate or the row policy refuses is sent the stored row',
    find: 'try { visible = await readAsOf(graded, base, whos, key, bare) }', replace: 'try { visible = graded }' },
  { name: 'frame-graded-on-the-writers-copy', through: 'frames', file: CHANNELS, breaks: 'a frame is graded on what the writer was handed, so a reader loses a column the writer may not read',
    find: 'const graded = stored?.row ?? given', replace: 'const graded = given' },
  { name: 'service-write-is-sent-ungraded', through: 'frames', file: CHANNELS, breaks: 'a write through its service is sent to every socket in the channel as the caller was answered it',
    find: "const graded = await gradeRecipients(targets, event, payload, src, 'row', claimsFor, channelsOf, resolverFor)\n      // Serialized ONCE", replace: 'const graded = null as Cohort[] | null\n      // Serialized ONCE' },
  { name: 'removed-to-every-refused-reader', through: 'frames', file: CHANNELS, breaks: 'an update tells removed to every socket the new row refuses, whether or not the old one admitted it (FJS-1742)',
    find: 'if (had) out.push({ conns, frame: removal })', replace: 'out.push({ conns, frame: removal })' },
  { name: 'no-removed-when-a-row-leaves', through: 'frames', file: CHANNELS, breaks: 'a reader an update takes the row from is told nothing',
    find: 'const removal = before ? removalFrameFor(db, accessor, event, payload) : null', replace: 'const removal = null as string | null' },
  { name: 'tap-update-sends-no-removal', through: 'frames', file: ADAPTER, breaks: 'an update through no service tells no reader the row left them',
    find: 'announce(true)\n    }\n  })', replace: 'announce(false)\n    }\n  })' },
  { name: 'covered-update-sends-no-removal', through: 'frames', file: ADAPTER, breaks: 'a patch through its service tells no reader the row left them',
    find: "if (before) sendToChannel(name, past, row, 'row', e.tenants ?? null, { before, removalsOnly: true })", replace: '' },
  { name: 'removed-carries-the-row', through: 'frames', file: CHANNELS, breaks: 'a removed frame carries the row and not its key alone (FJS-4673)',
    find: 'const data = removing ? rowKeyOf(db, accessor, payload) : framed(visible)', replace: 'const data = framed(visible)' },
  { name: 'changed-sent-past-the-gate', through: 'frames', file: CHANNELS, breaks: 'a count-only changed reaches a socket below the model\'s read level',
    find: 'if (!standings.some(s => principalGateLevel(db, accessor, s, s ?? group.user) >= (readLevel as number))) continue', replace: '' },
  { name: 'count-write-announces-nothing', through: 'frames', file: ADAPTER, breaks: 'a bulk statement through no service announces nothing (FJS-307)',
    find: "        sendToChannel(name, 'changed', detail, 'gate', e.tenants ?? null)\n        continue\n      }\n\n      announce(true)", replace: '        continue\n      }\n\n      announce(true)' },
  { name: 'regrade-never-sent', through: 'frames', file: ADAPTER, breaks: 'a write that moves who may read another model\'s rows tells that model\'s service nothing (FJS-1738)',
    find: "if (e.event === 'transition' || PAST[e.event as string]) regrade(e)", replace: '' },
  { name: 'tap-announces-a-covered-write-too', through: 'frames', file: ADAPTER, breaks: 'a write through its service is announced twice, once by the call and once by the tap',
    find: "if (row !== null && row !== undefined && coveredByCall(name, row, () => announce(), e.event === 'remove')) {", replace: 'if (false) {' },
  { name: 'second-tab-is-sent-nothing-by-the-tap', through: 'frames', file: CHANNELS, breaks: 'of two sockets of one principal only the first is sent a write made through no service',
    find: '        for (const conn of conns)\n          if (conn.socket.readyState === 1) wsSend(conn.socket, frame)\n    },', replace: '        for (const conn of conns.slice(0, 1))\n          if (conn.socket.readyState === 1) wsSend(conn.socket, frame)\n    },' },
  { name: 'second-tab-is-sent-nothing-by-a-call', through: 'frames', file: CHANNELS, breaks: 'of two sockets of one principal only the first is sent a write made through its service',
    find: '          for (const conn of conns)\n            if (conn.socket.readyState === 1) wsSend(conn.socket, frame)\n      } else {', replace: '          for (const conn of conns.slice(0, 1))\n            if (conn.socket.readyState === 1) wsSend(conn.socket, frame)\n      } else {' },
  { name: 'patch-announces-as-updated', through: 'frames', file: 'src/core/events.ts', breaks: 'a patch through its service announces `updated`',
    find: "  patch:   'patched',", replace: "  patch:   'updated'," },
  { name: 'relation-in-a-tap-frame', through: 'frames', file: CHANNELS, weak: true, breaks: 'a frame for a write through no service carries the relations the write answered (WEAK: no write on the client asks for a relation back)',
    find: "if (mode === 'row') payload = withoutRelations(src.db, src.accessor, payload)", replace: '' },
  { name: 'relation-in-a-service-frame', through: 'frames', file: CHANNELS, breaks: 'a frame for a write through its service carries the relations the call answered',
    find: 'if (ctx.dispatch === undefined) payload = withoutRelations(src.db, src.accessor, payload)', replace: '' },
  // From the frames layer's hidden exam, which is spent: 21 of 24 at its first sitting.
  { name: "tap-rows-ungraded", through: 'frames', file: "src/transport/channels.ts", breaks: "Writes outside a service call reach every channel member ungraded",
    find: "      const graded = await gradeRecipients(targets, event, payload, src, mode, claimsFor, channelsOf, resolverFor)\n", replace: "      const graded = mode === 'gate' ? await gradeRecipients(targets, event, payload, src, mode, claimsFor, channelsOf, resolverFor) : null\n" },
  { name: "second-tab-dropped", through: 'frames', file: "src/transport/channels.ts", breaks: "Only one of several tabs of one principal receives a graded frame",
    find: "    if (entry) entry.conns.push(conn)\n", replace: "    if (entry) entry.conns = [conn]\n" },
  { name: "tap-remove-misnamed", through: 'frames', file: "src/core/litestone.ts", breaks: "A direct removal arrives as 'deleted', not 'removed'",
    find: "const PAST: Record<string, string> = { create: 'created', update: 'updated', remove: 'removed' }", replace: "const PAST: Record<string, string> = { create: 'created', update: 'updated', remove: 'deleted' }" },
  { name: "covered-write-announced-twice", through: 'frames', file: "src/core/litestone.ts", breaks: "A service write is broadcast twice, once by the call and once by the tap",
    find: "removalsOnly: true })\n        continue\n      }", replace: "removalsOnly: true })\n      }" },
  { name: "revocation-carries-row", through: 'frames', file: "src/transport/channels.ts", breaks: "A reader who lost access gets the whole new row in the removed frame instead of the key",
    find: "return id && encodeEventFrame(event.replace(UPDATE_SUFFIX, AUTO_EVENT_MAP.remove), id)", replace: "return id && encodeEventFrame(event.replace(UPDATE_SUFFIX, AUTO_EVENT_MAP.remove), payload)" },
  { name: "revocation-patch-only", through: 'frames', file: "src/transport/channels.ts", breaks: "A direct update that takes a row from a reader sends no removed frame",
    find: "`\\\\b(${AUTO_EVENT_MAP.update}|${AUTO_EVENT_MAP.patch})$`", replace: "`\\\\b(${AUTO_EVENT_MAP.patch})$`" },
  { name: "revocation-to-strangers", through: 'frames', file: "src/transport/channels.ts", breaks: "A reader who could never read the row is told it was removed",
    find: "        if (had) out.push({ conns, frame: removal })", replace: "        if (had !== undefined) out.push({ conns, frame: removal })" },
  { name: "withheld-column-not-restored", through: 'frames', file: "src/transport/channels.ts", breaks: "A recipient allowed to read a field the writer could not gets a frame without it",
    find: "if (Object.hasOwn(given, k) || (!src.stated && stored.restored.has(k))) out[k] = v", replace: "if (Object.hasOwn(given, k)) out[k] = v" },
  { name: "populated-relation-broadcast", through: 'frames', file: "src/transport/channels.ts", breaks: "A populated write puts the loaded relation on the frame",
    find: "      if (ctx.dispatch === undefined) payload = withoutRelations(src.db, src.accessor, payload)", replace: "      if (ctx.dispatch !== undefined) payload = withoutRelations(src.db, src.accessor, payload)" },
  { name: "tap-function-channel-first-dropped", through: 'frames', file: "src/core/litestone.ts", breaks: "A direct write on a function channel service reaches no socket",
    find: "      targets = [...found]\n", replace: "      targets = [...found].slice(1)\n" },
  { name: "anonymous-gets-gated-count", through: 'frames', file: "src/transport/channels.ts", breaks: "An anonymous socket receives 'changed' for a model its gate refuses",
    find: "      if (!standings.some(s => principalGateLevel(", replace: "      if (key !== ANON && !standings.some(s => principalGateLevel(" },
  { name: "covered-update-owes-no-removal", through: 'frames', file: "src/core/litestone.ts", breaks: "A service patch that takes a row from a reader sends them no removed frame",
    find: "        if (before) sendToChannel(", replace: "        if (before && !row) sendToChannel(" },
  { name: "restore-loses-its-name", through: 'frames', file: "src/core/events.ts", breaks: "A restore no longer arrives as 'restored'",
    find: "  restore: 'restored',\n", replace: "" },
  { name: "open-model-removal-full-row", through: 'frames', file: "src/transport/channels.ts", breaks: "A removal on an ungraded model carries the whole row rather than the key",
    find: "  return isRemovalEvent(event) ? rowKeyOf(db, accessor, data) : data", replace: "  return data" },
  { name: "hook-bulk-first-row-lost", through: 'frames', file: "src/transport/channels.ts", breaks: "Through the announce() hook a list result sends no frame for its first row",
    find: "      for (const row of rows) await manager.announce(", replace: "      for (const row of rows.slice(1)) await manager.announce(" },
  { name: "tap-removal-graded-on-new-row", through: 'frames', file: "src/core/litestone.ts", breaks: "A direct update that revokes access sends no removed frame because the before-image is the new row",
    find: "withRemoval && before ? { before } : null", replace: "withRemoval && before ? { before: row as object } : null" },
  { name: "soft-deleted-stored-row-missed", through: 'frames', file: "src/core/litestone.ts", breaks: "A soft-delete removal is graded on the writer's partial copy, so the wrong sockets receive it",
    find: "where, withDeleted: true, withTemplates: true, withExpired: true,", replace: "where, withTemplates: true, withExpired: true," },
  { name: 'template-stored-row-missed', through: 'frames', file: 'src/core/litestone.ts', weak: true, breaks: 'a frame for a template is graded without its stored row, so a reader of it is sent nothing (WEAK: a write to a template is told as a count off its own copy (FJS-D2674), so the stored row is read only under a narrow select, which the run does not generate; test/data-write-announcement.test.ts pins it)',
    find: 'where, withDeleted: true, withTemplates: true, withExpired: true,', replace: 'where, withDeleted: true, withExpired: true,' },
  { name: 'gone-row-graded-on-the-writers-copy', through: 'frames', file: 'src/core/litestone.ts', breaks: 'a removed frame for a hard-deleted row its read rule hid reaches every socket',
    find: 'verdictReadsMissing(client, accessor, payload) ? UNDECIDABLE : null', replace: 'null' },
  { name: 'gone-row-told-to-nobody', through: 'frames', file: 'src/transport/channels.ts', breaks: 'a hard delete the rule cannot be asked of sends no changed, so a reader holding the row keeps it',
    find: 'return removing && !removalsOnly ? toldAsCount() : []', replace: 'return []' },
  { name: 'gone-row-count-ungated', through: 'frames', file: 'src/transport/channels.ts', breaks: 'the changed sent in place of an ungradeable removal reaches a socket below the read gate',
    find: "{ ...src, tenants }, 'gate', claimsFor, channelsOf, resolverFor)\n    return cohorts ??", replace: "{ ...src, tenants }, 'gate', claimsFor, channelsOf, resolverFor)\n    return null ??" },
  { name: 'counted-children-removal-keyed', through: 'frames', file: 'src/transport/channels.ts', breaks: 'a removal that took the children its read rule counts is graded after them, and a socket the row never admitted is told its key',
    find: 'removalMovesRead(db, accessor)) return toldAsCount()', replace: 'false) return toldAsCount()' },
  { name: 'unlisted-row-sent-whole', through: 'frames', file: 'src/transport/channels.ts', breaks: 'a write to a soft-deleted row or a template goes out as the row, and a list that asked for neither places it',
    find: 'if (unlisted) {', replace: 'if (false) {' },
  { name: 'unlisted-row-removal-untold', through: 'frames', file: 'src/transport/channels.ts', weak: true, breaks: 'a write through no service that takes a soft-deleted row or a template from a reader sends the count and not the removal that reader is owed (WEAK: about one case in 3,000 hides a set-aside row from a reader through no service; test/frame-is-graded-on-the-stored-row.test.ts form d pins it)',
    find: 'const gone = removal\n', replace: 'const gone = false\n' },
  { name: 'unlisted-row-asked-of-the-copy-alone', through: 'frames', file: 'src/transport/channels.ts', weak: true, breaks: 'a write whose announced copy lacks the column is never asked of the stored row, so it goes out as the row (WEAK: only a service write under a select announces a partial copy, and the run generates no select; test/data-write-announcement.test.ts pins it)',
    find: "return !!stored && c.$listed(accessor, stored) === false", replace: 'return false' },
  { name: 'ruleless-model-count-ungated', through: 'frames', file: 'src/core/litestone.ts', weak: true, breaks: 'a bulk write on a model that declares no access rule sends its changed to every socket (WEAK: about one case in 200 writes such a model in bulk through no service; test/realtime-grading.test.ts pins it)',
    find: 'return declaresNoAccess(client, accessor) ? SYSTEM_LEVEL : null', replace: 'return null' },
  { name: "guarded-column-not-reread", through: 'frames', file: "src/core/litestone.ts", breaks: "A policy over a guarded column is graded without it, changing who receives the frame",
    find: "[...cols, ...guardedFieldNames(client, accessor)].every(", replace: "[...cols].every(" },
  { name: "bulk-coverage-first-row-only", through: 'frames', file: "src/core/service.ts", breaks: "A bulk service write sends duplicate frames for every row after the first",
    find: "for (const row of [...rowsOf(result), ...rowsOf(ctx.dispatch)]) {", replace: "for (const row of [...rowsOf(result).slice(0, 1), ...rowsOf(ctx.dispatch)]) {" },
  { name: "open-model-removal-pass-sends-frame", through: 'frames', file: "src/transport/channels.ts", weak: true, breaks: "On an ungraded model the removals-only pass sends a second full frame (WEAK: the pass answers ungraded only where the app has no Data boundary, and every case has one)",
    find: "const data = src.removalsOnly ? null : wireData(", replace: "const data = wireData(" },
  { name: "changed-operation-wrong", through: 'frames', file: "src/core/litestone.ts", breaks: "A bulk write's 'changed' frame names the wrong operation",
    find: "const detail = { model: e.model, operation: e.operation ?? past, count: e.count ?? null }", replace: "const detail = { model: e.model, operation: past, count: e.count ?? null }" },
  { name: 'hook-removal-never-sent', file: ADAPTER, through: 'frames', weak: true, breaks: 'a service announcing through announce() sends no removed to the reader an update took the row from; about one case in 800 is a hook service whose update takes a row from a listener, and test/realtime-grading.test.ts pins it',
    find: 'if (narrowed?.removalsOnly) whenAnnouncedTo(name, id, to => send(to as Target[]))', replace: '' },
  { name: 'list-keeps-a-row-patched-out', through: 'resource', file: CLIENT, breaks: 'a row a patch takes out of a list\'s filter stays on the list',
    find: '        drop(record, record?.[key])\n', replace: '' },
  { name: 'list-keeps-a-removed-row', through: 'resource', file: CLIENT, breaks: 'a removed row stays on the list',
    find: '        drop(record, record?.[key], true)\n', replace: '' },
  { name: 'list-takes-a-row-past-page-one', through: 'resource', file: CLIENT, breaks: 'a list past its first page places a new row and does not count it',
    find: '      if (offset > 0) { stale.bump(); return }', replace: '' },
  { name: 'list-first-page-never-trims', through: 'resource', file: CLIENT, breaks: 'a row placed on a full first page pushes none off its end',
    find: 'tether.place(record, key, cmp, limit ?? undefined)', replace: 'tether.place(record, key, cmp)' },
  { name: 'list-unordered-grows', through: 'resource', file: CLIENT, breaks: 'a list with a limit and no order appends at its page size (FJS-766)',
    find: 'if (limit !== null && tether.members().length >= limit) { stale.bump(); return }', replace: '' },
  { name: 'list-gap-not-counted', through: 'resource', file: CLIENT, breaks: 'a row leaving a page with rows behind it is not counted on stale',
    find: '      if (hasMore()) stale.bump()', replace: '' },
  { name: 'list-ignores-changed', through: 'resource', file: CLIENT, breaks: 'a list told changed does not ask again',
    find: "    offs.push(svc.on('changed', () => refetch()))", replace: '' },
  { name: 'list-patch-on-the-page-dropped', through: 'resource', file: CLIENT, breaks: 'a patch to a row already on the page is not placed again, so it keeps its old place in the order',
    find: '        if (!cmp) { tether.upsert(record, key); return }\n        tether.place(record, key, cmp)\n', replace: '        if (!cmp) return\n' },
  { name: 'list-limit-off-the-params', through: 'resource', file: CLIENT, breaks: 'a list loaded with no limit trims nothing, where the server answered a page',
    find: "limit  = typeof first.limit  === 'number' ? first.limit  : (params.limit ?? null)", replace: 'limit  = params.limit ?? null' },
  { name: 'list-stale-survives-a-load', through: 'resource', file: CLIENT, breaks: 'a load leaves the stale count standing',
    find: '        stale.reset()\n', replace: '' },
  { name: 'list-removal-past-page-one-uncounted', through: 'resource', file: CLIENT, breaks: 'a list past its first page does not count a removed row it does not hold',
    find: 'if (offset > 0) stale.bump()\n        return', replace: 'if (offset > 0 && !keyOnly) stale.bump()\n        return' },
  { name: 'list-ignores-other-events', through: 'resource', file: CLIENT, breaks: 'a list applies created and patched alone, so an update through no service or a restore never reaches it',
    find: "      if (method === 'changed') return\n      apply(raw)", replace: "      if (method === 'changed') return" },
  { name: 'list-patched-out-past-page-one-uncounted', through: 'resource', file: CLIENT, weak: true, breaks: 'a list past its first page does not count a row it does not hold that a patch took out of its filter (FJS-5199) (WEAK: not caught in 2,500 cases: it takes a list at an offset under a filter, and a patch that takes a row of an earlier page out of that filter; test/client-views-keep-the-newest.test.ts pins it)',
    find: 'if (offset > 0) stale.bump()\n        return', replace: 'if (offset > 0 && keyOnly) stale.bump()\n        return' },
  { name: 'list-resorted-to-the-edge-silent', through: 'resource', file: CLIENT, breaks: 'a row a patch sorts to the edge of its page stays with nothing counted (FJS-5202)',
    find: 'if (last || (offset > 0 && rows[0]?.[key] === record[key])) stale.bump()', replace: '' },
  { name: 'list-crossed-create-silent', through: 'resource', file: CLIENT, weak: true, breaks: 'a created row that crossed a reload past the window is taken as counted with nothing said (FJS-5204) (WEAK: caught in 2,500 cases and not in 600: the row has to be created past the window of a list whose own reload is in flight and still compared; test/client-views-keep-the-newest.test.ts pins it)',
    find: 'if (guessed) stale.bump()', replace: '' },
  { name: 'list-keeps-an-unjudged-row', through: 'resource', file: CLIENT, breaks: 'a row the matcher cannot judge is placed, where the list owes a reload',
    find: '      if (answer !== true) { refetch(); return }', replace: '' },
  // From the held-list layer's hidden exam, which is spent: 14 of 24 at its first sitting.
  { name: "empty-later-page-accepts-rows", through: 'resource', file: "src/client/index.ts", breaks: "An empty page past the first takes in pushed rows that belong earlier in the list",
    find: "if (offset > 0) { stale.bump(); return }\n\n      const cmp = orderOf()", replace: "if (offset > 0 && tether.members().length > 0) { stale.bump(); return }\n\n      const cmp = orderOf()" },
  { name: "unordered-page-overfills", through: 'resource', file: "src/client/index.ts", breaks: "An unordered limited list grows one row past its page size",
    find: "if (limit !== null && tether.members().length >= limit) { stale.bump(); return }", replace: "if (limit !== null && tether.members().length > limit) { stale.bump(); return }" },
  { name: "end-growth-uses-load-time-flag", through: 'resource', file: "src/client/index.ts", weak: true, breaks: "An ordered window grows or trims according to whether it held the end at load time, not now; FJS-5196 is open on whether such a window grows at all, so the run takes either answer",
    find: "if (limit !== null && atEnd) limit++", replace: "if (limit !== null && ended) limit++" },
  { name: "holds-end-off-by-one", through: 'resource', file: "src/client/index.ts", weak: true, breaks: "A window holding the last row is not recognized as such and trims rows off; FJS-5196 is open on whether such a window grows at all, so the run takes either answer",
    find: "total !== null ? total <= offset + tether.members().length : ended", replace: "total !== null ? total < offset + tether.members().length : ended" },
  { name: "later-page-removal-not-stale", through: 'resource', file: "src/client/index.ts", breaks: "Removing a row from a later page never reports that a row should slide up",
    find: "if (hasMore()) stale.bump()", replace: "if (hasMore() && offset === 0) stale.bump()" },
  { name: "earlier-page-removal-silent", through: 'resource', file: "src/client/index.ts", breaks: "A row removed ahead of a later page is not counted as a gap",
    find: "if (offset > 0) stale.bump()\n        return", replace: "if (offset > 0 && !keyOnly) stale.bump()\n        return" },
  { name: "removed-id-stays-counted", through: 'resource', file: "src/client/index.ts", breaks: "A row removed then restored is not counted again, so the total runs low",
    find: "      counted.delete(entryKey(id))\n      tether.remove(id, key)", replace: "      tether.remove(id, key)" },
  { name: "counted-survives-reload", through: 'resource', file: "src/client/index.ts", breaks: "Ids counted before a reload are not counted when they re-enter later",
    find: "        counted.clear()\n        for (const row of rows)", replace: "        for (const row of rows)" },
  { name: "refetch-forgets-window-extent", through: 'resource', file: "src/client/index.ts", weak: true, breaks: "A refetch shrinks a window that had grown past its page size; only more() and the growth FJS-5196 is open on widen a window, and the run asks a grown list again itself",
    find: "const extent = issuedQuery === lastQuery && issuedParams === lastParams ? tether.members().length : 0", replace: "const extent = issuedQuery === lastQuery && issuedParams === lastParams ? (limit ?? 0) && 0 : 0" },
  { name: "refetch-drops-offset", through: 'resource', file: "src/client/index.ts", breaks: "A later page re-asked after a bulk write comes back as the first page",
    find: "void answer(issuedQuery ?? {}, issuedParams, extent).catch(() => {})", replace: "void answer(issuedQuery ?? {}, { orderBy: issuedParams.orderBy, limit: issuedParams.limit }, extent).catch(() => {})" },
  { name: "changed-ignored-past-first-page", through: 'resource', file: "src/client/index.ts", breaks: "A later page ignores bulk writes",
    find: "offs.push(svc.on('changed', () => refetch()))", replace: "offs.push(svc.on('changed', () => { if (offset === 0) refetch() }))" },
  { name: "refetch-gate-held-through-read", through: 'resource', file: "src/client/index.ts", breaks: "A change announced while a refetch is in flight triggers no further read",
    find: "        refetchQueued = false\n        if (disposed) return\n        const extent = issuedQuery === lastQuery && issuedParams === lastParams ? tether.members().length : 0\n        void answer(issuedQuery ?? {}, issuedParams, extent).catch(() => {})", replace: "        if (disposed) return\n        const extent = issuedQuery === lastQuery && issuedParams === lastParams ? tether.members().length : 0\n        void answer(issuedQuery ?? {}, issuedParams, extent).catch(() => {}).finally(() => { refetchQueued = false })" },
  { name: "later-page-patch-keeps-position", through: 'resource', file: "src/client/index.ts", breaks: "A patch that moves the sort key on a later page leaves the row where it was",
    find: "        tether.place(record, key, cmp)\n        // A row whose sort key moved", replace: "        if (offset === 0) tether.place(record, key, cmp)\n        // A row whose sort key moved" },
  { name: "custom-event-only-updates-held", through: 'resource', file: "src/client/index.ts", breaks: "A row brought in by a custom-named event never appears",
    find: "      if (method === 'changed') return\n      apply(raw)", replace: "      if (method === 'changed') return\n      if (tether.members().some((r) => r[key] === unwrap(raw)?.[key])) apply(raw)" },
  { name: "place-trim-off-by-one", through: 'resource', file: "src/client/index.ts", breaks: "A full ordered page keeps one row too many after an insert",
    find: "this._replace(max !== undefined && rest.length > max ? rest.slice(0, max) : rest)", replace: "this._replace(max !== undefined && rest.length > max + 1 ? rest.slice(0, max) : rest)" },
  { name: "upsert-drops-neighbor", through: 'resource', file: "src/client/index.ts", breaks: "Patching a row in an unordered list makes the row after it vanish",
    find: ": [...rows.slice(0, idx), record, ...rows.slice(idx + 1)]", replace: ": [...rows.slice(0, idx), record, ...rows.slice(idx + 2)]" },
  { name: "later-page-total-not-grown", through: 'resource', file: "src/client/index.ts", breaks: "A later page undercounts the total and later misses a gap",
    find: "if (total !== null && !had && !guessed) total++", replace: "if (total !== null && !had && !guessed && offset === 0) total++" },
  { name: "stale-reset-only-decrements", through: 'resource', file: "src/client/index.ts", breaks: "The stale counter stays above zero after a fresh load",
    find: "    if (this._n === 0) return\n    this._n = 0", replace: "    if (this._n === 0) return\n    this._n = this._n - 1" },
  { name: "no-removal-frame-for-covered-write", through: 'resource', file: "src/transport/channels.ts", breaks: "A reader who loses a row through a service write is never told",
    find: "if (had) out.push({ conns, frame: removal })", replace: "if (had && !removalsOnly) out.push({ conns, frame: removal })" },
  { name: "count-frame-gate-strict", through: 'resource', file: "src/transport/channels.ts", breaks: "A reader exactly at the gate level misses bulk-write announcements",
    find: ">= (readLevel as number))) continue", replace: "> (readLevel as number))) continue" },
  { name: "frame-omits-restored-columns", through: 'resource', file: "src/transport/channels.ts", breaks: "A pushed row lacks a column the reader may see but the writer could not",
    find: "if (Object.hasOwn(given, k) || (!src.stated && stored.restored.has(k))) out[k] = v", replace: "if (Object.hasOwn(given, k)) out[k] = v" },
  { name: "cohort-ignores-identity", through: 'resource', file: "src/transport/channels.ts", weak: true, breaks: "Different users with the same standing share one verdict and frame; no two generated principals differ by id alone",
    find: "const k   = stableKey(user)", replace: "const k   = stableKey({ ...(user as Record<string, unknown>), id: undefined, userId: undefined, sessionId: undefined, email: undefined, name: undefined })" },
  { name: "bulk-remove-unannounced", through: 'resource', file: "src/core/litestone.ts", breaks: "A bulk removal made directly on the database reaches no list",
    find: "        sendToChannel(name, 'changed', detail, 'gate', e.tenants ?? null)\n        continue\n      }\n\n      announce(true)", replace: "        if (past !== 'removed') sendToChannel(name, 'changed', detail, 'gate', e.tenants ?? null)\n        continue\n      }\n\n      announce(true)" },
  { name: "dependent-regrade-ignores-read-columns", through: 'resource', file: "src/core/litestone.ts", weak: true, breaks: "A change to a parent column the child read rule uses does not re-read child lists; a single-row parent update that moves a held child list and sends its reader no other frame is about one case in five hundred, which three in 1,500 found and 300 do not",
    find: "return columnsUnmoved(tenant ? [...read, tenant] : read, e.before, e.result)", replace: "return columnsUnmoved(tenant ? [tenant] : [], e.before, e.result)" },
]

const say = (text: string) => process.stdout.write(`${text}\n`)

const exam = arg('exam', '')
if (exam) {
  const hidden = JSON.parse(readFileSync(exam, 'utf8')) as Mutant[]
  MUTANTS.length = 0
  MUTANTS.push(...hidden.map((m, k) => ({ ...m, name: `exam-${String(k + 1).padStart(2, '0')}`, breaks: '(hidden)', weak: false })))
}

// `--only <text>` grades the defects whose name holds the text, while one is being worked on.
const only = arg('only', '')
if (only) { const kept = MUTANTS.filter(m => m.name.includes(only)); MUTANTS.length = 0; MUTANTS.push(...kept) }

// `--layer <http|frames|resource>` grades one layer's defects.
const layer = arg('layer', '')
if (layer) { const kept = MUTANTS.filter(m => (m.through ?? 'http') === layer); MUTANTS.length = 0; MUTANTS.push(...kept) }

// A defect whose line has moved is not planted, and a control that plants
// nothing passes for one the run missed.
function anchorError(m: Mutant, dir: string) {
  const hits = readFileSync(path.join(dir, m.file), 'utf8').split(m.find).length - 1
  return hits < 1 || (hits > 1 && !m.all) ? `anchor matched ${hits} times` : null
}

if (argv.includes('--anchors')) {
  const stale = MUTANTS.map(m => [m, anchorError(m, pkg)] as const).filter(([, error]) => error)
  for (const [m, error] of stale) say(`  NOT PLANTED ${m.name} — ${m.file}: ${error}`)
  say(stale.length
    ? `${stale.length} of ${MUTANTS.length} planted defects no longer find their line in src/ — move each anchor in differential/self-check.ts with the code`
    : `differential self-check: ${MUTANTS.length} planted defects still find their line in src/`)
  process.exit(stale.length ? 1 : 0)
}

mkdirSync(cache, { recursive: true })
const root = mkdtempSync(path.join(cache, 'junction-differential-'))

function plant(m: Mutant | { name: string }) {
  const dir = path.join(root, m.name)
  cpSync(path.join(pkg, 'src'), path.join(dir, 'src'), { recursive: true })
  for (const file of ['index.ts', 'package.json', 'tsconfig.json']) cpSync(path.join(pkg, file), path.join(dir, file))
  symlinkSync(path.join(pkg, 'node_modules'), path.join(dir, 'node_modules'))
  if (!('file' in m)) return { dir }
  const error = anchorError(m, dir)
  if (error) return { dir, error }
  const file = path.join(dir, m.file)
  writeFileSync(file, readFileSync(file, 'utf8').split(m.find).join(m.replace))
  return { dir }
}

async function grade(dir: string, through?: string) {
  const layer = through ? ['--through', through] : []
  const child = Bun.spawn(['bun', path.join(import.meta.dir, 'run.ts'), ...layer, '--src', dir, '--seed', String(seed), '--cases', String(cases), '--json', '--no-shrink', '--max', '40'], { stdout: 'pipe', stderr: 'pipe' })
  const out = await new Response(child.stdout).text()
  const err = await new Response(child.stderr).text()
  await child.exited
  try { return JSON.parse(out.trim().split('\n').pop()!) } catch { return { crash: `${out.slice(-200)} ${err.slice(-300)}` } }
}

let failed = 0
try {
  // One unplanted run a layer: what it says of clean code is not a defect's doing.
  const clean = plant({ name: 'baseline' }).dir
  const known: Record<string, Set<string>> = {}
  for (const through of [...new Set(MUTANTS.map(m => m.through ?? ''))]) {
    const base = await grade(clean, through)
    if (base.crash) throw new Error(`the unplanted copy does not run: ${base.crash}`)
    known[through] = new Set(base.disagreements.map((d: any) => d.sig))
    say(`baseline${through ? ` through ${through}` : ''}: ${base.cases} cases, ${base.ops} ops, ${known[through].size} disagreement(s) of its own${known[through].size ? `: ${[...known[through]].join(' ; ')}` : ''}`)
  }
  const queue = [...MUTANTS]
  const results: { m: Mutant; verdict: string; detail: string }[] = []
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      const planted = plant(m)
      if (planted.error) { results.push({ m, verdict: 'NOT PLANTED', detail: planted.error }); continue }
      const got = await grade(planted.dir, m.through)
      if (got.crash) { results.push({ m, verdict: 'CRASHED', detail: got.crash.replace(/\s+/g, ' ').slice(0, 160) }); continue }
      const fresh = got.disagreements.filter((d: any) => !known[m.through ?? ''].has(d.sig))
      const firstAt = fresh.length ? Math.min(...fresh.map((d: any) => d.seed)) - seed + 1 : null
      results.push({ m, verdict: fresh.length ? 'caught' : 'MISSED', detail: fresh.length ? `after ${firstAt} case(s): ${fresh[0].sig}` : `${got.cases} cases, nothing new` })
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
  for (const m of MUTANTS) {
    const r = results.find(x => x.m === m)!
    if (r.verdict !== 'caught' && !m.weak) failed++
    say(`  ${(m.weak && r.verdict === 'MISSED' ? 'weak miss' : r.verdict).padEnd(12)}${m.name.padEnd(38)}${m.breaks} — ${r.detail}`)
  }
  const caught = results.filter(r => r.verdict === 'caught').length
  say(`\n${caught} of ${MUTANTS.length} planted defects caught in ${cases} cases each; ${failed} missed that the run is expected to catch`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
process.exit(failed ? 1 : 0)
