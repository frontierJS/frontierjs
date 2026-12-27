// site/content/routes/docs/concepts.meta.js — the Concepts page's code samples.
//
// One model, Lead, shown in each realm. The model and what it derives are
// data/lead.js.

import { block, line, esc } from '../../data/code.js'
import { docsNav } from '../../data/docs-nav.js'
import { LEAD, DERIVED } from '../../data/lead.js'
import { realmStyleFor } from '../../data/packages.js'

const SAMPLES = {
  SERVICE: `// api/src/services/leads.service.ts
import { createService } from '@frontierjs/junction'

export default createService({})`,

  RESOURCE: `<!-- web/src/resources/Lead.mesa -->
<script module>
  import { createResource } from '@frontierjs/sierra/resource'

  export const leads = createResource('leads')
</script>`,
}

const LANG = { SERVICE: 'ts', RESOURCE: 'mesa' }

export async function load() {
  return {
    nav:     docsNav(),
    samples: Object.fromEntries(Object.entries(SAMPLES).map(
      ([n, src]) => [n, block(src, LANG[n])])),
    // One node per line, because the page lights individual ones.
    seed: LEAD.split('\n').map((src, i) => ({ i, html: line(src, 'lite') })),
    realms: [...new Set(DERIVED.map((d) => d.realm))].map((realm) => ({
      realm, items: DERIVED.filter((d) => d.realm === realm).map(({ id, label }) => ({ id, label })),
    })),
    derived: DERIVED.map((d) => ({
      id: d.id, label: d.label, realm: d.realm, blurb: d.blurb,
      accent: realmStyleFor(d.realm),
      from:   esc(d.from),
      code:   block(d.code, d.lang),
      lines:  d.lines.join(','),
    })),
    first: DERIVED[0].id,
  }
}
