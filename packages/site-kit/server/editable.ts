// server/editable.ts — which files an owner may change here: site-kit's rule
// (`src/editable.js`, `FJS-D1226`), and with `components` one more kind of
// file, a `.mesa` under `content/`.
//
// `components` is an app's decision because a component is code: what a client
// writes runs in the build and in every visitor's browser, and one on a preview
// page can read the key of whoever signs in to edit there. An app that turns it
// on builds in a box that holds no other site's secrets.

import { changeRefusal as siteChangeRefusal, pathRefusal as sitePathRefusal } from '../src/editable.js'

export interface EditableRules {
  components: boolean
  /** Whether `path` is a component this app opens to an owner. */
  isCode(path: unknown): boolean
  /** Null when an owner may write `path`, otherwise why not. */
  pathRefusal(path: string): string | null
  /** Null when an owner may turn `before` into `after` at `path`; either is null for a file that is not there. */
  changeRefusal(path: string, before: string | null, after: string | null): string | null
}

export function editableRules({ components = false }: { components?: boolean } = {}): EditableRules {
  const isCode = (path: unknown): boolean => {
    if (!components || typeof path !== 'string') return false
    const segments = path.split('/')
    if (segments.some((s) => s === '' || s === '.' || s === '..')) return false
    return segments[0] === 'content' && segments.length >= 2 && path.endsWith('.mesa')
  }
  return {
    components,
    isCode,
    pathRefusal: (path) => isCode(path) ? null : sitePathRefusal(path),
    changeRefusal: (path, before, after) => isCode(path) ? null : siteChangeRefusal(path, before, after),
  }
}
