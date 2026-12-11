// src/editor/reload.js — the page refreshing itself once the preview has a change.
//
// A page loaded before the rebuild shows only the words `live.js` could swap
// into it, so when the preview has built the change the editor reloads the page
// by itself, but only while the person is idle: nothing typed and unsaved in an
// inline edit, the form or the Ask box, and no ask running. Otherwise the
// button or the note stays and nothing reloads.
//
// At most one automatic reload per rebuilt commit: the commit is written to
// sessionStorage before the reload, and a page that finds it there never
// reloads for it again, so a rebuild that somehow still reads as pending after
// the reload cannot loop. What the editor needs to come back as it was (the Ask
// panel open, picking or browsing) is written beside it and read once.

/** The rebuilt commit last reloaded for, as `<draft>@<commit>`. Stays, so it can never loop. */
export const RELOADED = 'fjs-editor:reloaded'
/** `{ draft, commit, asking, picking }`, written just before the reload and removed by the first read. */
export const RESTORE = 'fjs-editor:restore'

/** How long the page says it is refreshing before it does, so the jump is not unexplained. */
export const REFRESH_MS = 1000

/**
 * Whether the person is idle: no unsaved input in an inline edit or the form,
 * nothing typed in the Ask box, and no ask running or being sent.
 * @param {{ unsaved?: boolean, typed?: string, running?: boolean }} state
 */
export const isIdle = ({ unsaved = false, typed = '', running = false } = {}) =>
  !unsaved && !String(typed ?? '').trim() && !running

/**
 * Whether a rebuild of `commit` may reload the page, given the last one reloaded for.
 * @param {string | null} last — `RELOADED`'s value
 * @param {string} draft
 * @param {string | null | undefined} commit — the commit the preview has built
 */
export const mayReload = (last, draft, commit) => !!commit && last !== `${draft}@${commit}`

/**
 * Records an automatic reload for `commit` and what to restore after it, or
 * refuses: a commit already reloaded for, or storage that cannot be written
 * (without the record a reload could not be held to once).
 * @param {Pick<Storage, 'getItem' | 'setItem'>} store
 * @param {{ draft: string, commit: string, asking?: boolean, picking?: boolean }} at
 * @returns {boolean} whether the page may reload now
 */
export function planReload(store, { draft, commit, asking = false, picking = true }) {
  try {
    if (!mayReload(store.getItem(RELOADED), draft, commit)) return false
    store.setItem(RELOADED, `${draft}@${commit}`)
    store.setItem(RESTORE, JSON.stringify({ draft, commit, asking: !!asking, picking: !!picking }))
    return true
  } catch {
    return false
  }
}

/**
 * What to restore after an automatic reload of this draft's preview, once: the
 * record is removed by this read whatever it holds.
 * @param {Pick<Storage, 'getItem' | 'removeItem'>} store
 * @param {string} draft
 * @returns {{ draft: string, commit: string, asking: boolean, picking: boolean } | null}
 */
export function takeRestore(store, draft) {
  try {
    const raw = store.getItem(RESTORE)
    if (raw == null) return null
    store.removeItem(RESTORE)
    const back = JSON.parse(raw)
    return back && back.draft === draft ? back : null
  } catch {
    return null
  }
}

/**
 * Whether a hand save (an inline edit or the form) left the page short of the
 * change, so its rebuild may reload the page: `waiting` is what `liveWords().show`
 * (plus a diff's unplaced lines) counted as waiting for the rebuild, and
 * `unshown` a save nothing of which could be shown at once (a component saved
 * whole, an arrangement, a photo). Words that already showed never reload.
 * @param {{ waiting?: number, unshown?: boolean } | null | undefined} left
 */
export const saveNeedsReload = (left) => !!left && (!!left.unshown || (left.waiting ?? 0) > 0)
