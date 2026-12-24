// site/content/routes/reports/[report]/[edition].meta.js — one dated edition,
// kept at its own address after a newer one replaces it.

import { loadReports, loadEdition, reportHead } from '../../../data/reports.js'

export const getStaticPaths = async () => (await loadReports())
  .flatMap((r) => r.editions.map((e) => ({ report: r.id, edition: e.date })))
export const load = ({ params }) => loadEdition(params.report, params.edition)
export const head = reportHead
