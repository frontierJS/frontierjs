// site/content/routes/reports/[report]/index.meta.js — a report's newest edition.
// Its address never changes, so it is the one to link to.

import { loadReports, loadEdition, reportHead } from '../../../data/reports.js'

export const getStaticPaths = async () => (await loadReports()).map((r) => ({ report: r.id }))
export const load = ({ params }) => loadEdition(params.report)
export const head = reportHead
