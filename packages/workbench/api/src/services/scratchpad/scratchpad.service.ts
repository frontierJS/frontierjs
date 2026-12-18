// src/services/scratchpad/scratchpad.service.ts
// The scratchpad (`domain/scratchpad/scratchpad.ts`): one Markdown file of notes
// in Workbench's folder. No model: it is a file on this machine, not a row.
//
// Gated at ADMINISTRATOR like the computer: it is a file on disk the API writes.
//
//   GET  /scratchpad  read   the notes -> { path, text, updatedAt }; '' and null before the first save
//   POST /scratchpad  save   { text, base } base is the updatedAt the text was typed against;
//                            a 409 when the file changed since, so the page reloads rather than overwrite -> { path, text, updatedAt }

import { createService, BadRequest, Conflict, $ } from '@frontierjs/junction'
import { LEVELS }                                 from '@frontierjs/litestone'
import { readPad, savePad }                       from '../../domain/scratchpad/scratchpad.ts'

export default createService({
  name: 'scratchpad',

  methods: [
    { method: 'read', read: true, gate: LEVELS.ADMINISTRATOR },
    { method: 'save',             gate: LEVELS.ADMINISTRATOR },
  ],

  async read() {
    return readPad()
  },

  async save() {
    const data = ($.data ?? {}) as { text?: unknown, base?: unknown }
    const out = savePad({ text: data.text, base: data.base })
    if ('refused' in out) throw new BadRequest(out.refused)
    if ('stale' in out) throw new Conflict('The scratchpad changed somewhere else since this page loaded it', out.stale)
    return out
  },
})
