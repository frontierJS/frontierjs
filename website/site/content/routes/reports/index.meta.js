// site/content/routes/reports/index.meta.js — the list of reports, built.

import { listReports } from '../../data/reports.js'

export const load = async () => ({ reports: await listReports() })
