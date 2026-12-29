/* frontier.spec.js — the signed chain of a member's machines. */

import { rootLink, readChain } from '../../src/frontier/frontier.js'
import { generateSigningKeys } from '../../src/signature/signature.js'

test('frontier: a field the root signature does not cover is refused', async function () {
  // The root's hash covers `rsig` and its signature does not, so whoever relayed
  // a chain could change which root it reported.
  const root = await rootLink({ ...(await generateSigningKeys()), sealing: { publicKey: 'S1' } })
  assert.equal((await readChain([root])).refused, undefined)
  assert.ok((await readChain([{ ...root, rsig: 'junk' }])).refused)
})
