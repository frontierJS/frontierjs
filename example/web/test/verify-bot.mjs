/**
 * web/test/verify-bot.mjs — a bot acts for a person, and both must allow.
 *
 * **bun, and no server.** `app.withDelegate` is reached only in process, so this
 * imports the shop's own app and calls its services: its gates, its row
 * policies, its `sessionFields` and its level mapping, over the seeded shop.
 *
 *   gate    an administrator reads a discount. An assistant with a staff
 *           standing asked by that administrator does not.
 *   rows    a staff bot reads the whole roster as itself. Asked by a shopper,
 *           it reads the shopper's own row and nobody else's.
 *
 * Each refusal sits beside the call that is admitted, since a pair that refused
 * everything would look the same.
 */

import { seedShop }        from './lib/seed.mjs'
import { results, report } from './lib/report.mjs'

seedShop()
const { default: app }     = await import('../../api/src/app.ts')
const { db, DEFAULT_SHOP } = await import('../../api/src/core/db.ts')

await app._startForTest()

const { got, t: set } = results()
const sys = db.asSystem()

const idOf = async (email) => (await sys.user.findFirst({ where: { email } })).id
const bot  = async (name, fields) => {
  const email = `${name}@bots.invalid`
  const held  = await sys.user.findFirst({ where: { email } })
  return (held ?? await sys.user.create({ data: { email, name, kind: 'bot', ...fields } })).id
}

const admin   = await idOf('alex@shop.test')
const shopper = await idOf('robin@buyer.test')
const helper  = await bot('helper',  { role: 'user',  isStaff: true })
const manager = await bot('manager', { role: 'admin', isStaff: true })

const discount = await sys.discount.findFirst({})
const as = (person, delegate, fn) => app.runAs(person, { tenant: DEFAULT_SHOP, delegate }, fn)
const status = (p) => p.then(() => 200, (e) => e.status ?? String(e))

const readDiscount = (person, delegate) => as(person, delegate, () => status(app.service('discounts').get(discount.id)))
set('gate.theAdministratorReadsIt',        await readDiscount(admin, null))
set('gate.andThroughABotThatMay',          await readDiscount(admin, manager))
set('gate.theirStaffBotIsRefused',         await readDiscount(admin, helper))
set('gate.aBotThatMayIsRefusedForAShopper', await readDiscount(shopper, manager))

const roster = (person, delegate) => as(person, delegate, async () => (await app.service('users').find({})).data.map((u) => u.id))
const one    = (person, delegate, id) => as(person, delegate, () => status(app.service('users').get(id)))
set('rows.theBotAloneReadsTheRoster',   (await roster(helper, null)).length > 1)
set('rows.askedByAShopperItReadsOne',   JSON.stringify(await roster(shopper, helper)) === JSON.stringify([shopper]))
set('rows.theBotAloneReadsTheAdmin',    await one(helper, null, admin))
set('rows.askedByAShopperItDoesNot',    await one(shopper, helper, admin))
set('rows.askedByTheAdministratorItDoes', await one(admin, helper, shopper))

const failed = report(got, {
  'gate.theAdministratorReadsIt': 200,
  'gate.andThroughABotThatMay': 200,
  'gate.theirStaffBotIsRefused': 403,
  'gate.aBotThatMayIsRefusedForAShopper': 403,
  'rows.theBotAloneReadsTheRoster': true,
  'rows.askedByAShopperItReadsOne': true,
  'rows.theBotAloneReadsTheAdmin': 200,
  'rows.askedByAShopperItDoesNot': 404,
  'rows.askedByTheAdministratorItDoes': 200,
})
process.exit(failed ? 1 : 0)
