// web/src/lib/displays.js — what this console renders differently from the kit.
//
// One registration, and it is the RENDERING half only: `displayFor` already
// answers `relation` for any foreign key, so there is nothing left to name
// (`FJS-D17` — a contributed renderer is two registrations and one name across
// them, and the naming half is only needed where the built-in table has no
// name for the thing).
//
// What the kit cannot know is that this app's reads carry the related row.
// `Cell` renders a relation as its id and is right to: it is handed one record
// and cannot fetch another. Every list here declares an `include`, so the name
// is already on the record — and a fleet console showing a machine's id where
// it could show its hostname is the failure this whole surface exists to end,
// one column along from a price rendered in cents.
import { registerDisplayComponent } from '@frontierjs/ui/controls'
import RelationCell from '../components/RelationCell.mesa'

registerDisplayComponent('relation', RelationCell)

/** A commit as the console shows it: seven characters, and the `-dirty` mark a
 *  release from a computer carries (`FJS-3561`) kept past the cut, or the one row that
 *  says its tree was never committed reads like every other. */
export const shortSha = (sha) => sha == null ? sha : String(sha).replace(/^([0-9a-f]{7})[0-9a-f]*/, '$1')

/** The door a release came through, as a screen names it. The stored value for
 *  fli basecamp:deploy is still `laptop` until FJS-4759 renames it; a person
 *  deploying from a tower reads `computer`. */
export const doorOf = (trigger) => trigger === 'laptop' ? 'computer' : trigger
