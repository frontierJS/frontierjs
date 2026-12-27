// site/content/routes/why/index.meta.js — the Why page's one comparison.
//
// The samples are Before & after's own, so the two pages cannot show different
// code for the same rule.

import { load as beforeAfter } from './before-after.meta.js'

export async function load() {
  const { samples } = await beforeAfter()
  return { usual: [
    { where: 'Database', code: samples.S0 },
    { where: 'API',      code: samples.S1 },
    { where: 'UI',       code: samples.S2 },
  ], here: samples.S3 }
}
