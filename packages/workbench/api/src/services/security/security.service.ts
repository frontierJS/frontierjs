// src/services/security/security.service.ts
// Every Basecamp's machine grades as one list (`domain/security/security.ts`).
// No model: the grades are each Basecamp's, read live on every call.
//
// Gated at ADMINISTRATOR like `basecamps`, whose admin keys it spends. It only reads.
//
//   POST /security   overview   findings by control across every Basecamp, each machine's state, and what could not be read

import { createService } from '@frontierjs/junction'
import { LEVELS }        from '@frontierjs/litestone'
import { readSecurity }  from '../../domain/security/security.ts'

export default createService({
  name: 'security',

  methods: [
    { method: 'overview', read: true, gate: LEVELS.ADMINISTRATOR },
  ],

  async overview() {
    return readSecurity()
  },
})
