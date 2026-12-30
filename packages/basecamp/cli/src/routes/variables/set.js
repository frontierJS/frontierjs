// cli/src/routes/variables/set.js — `variables set <app> --key K --value V`.
//
// The derived pair is a create and a patch by row id, and the patch also needs
// the row's `version`, which no flag of it carries.

import { readFileSync } from 'node:fs'
import { command, lines, planned, Stop, YES } from '../../lib/command.js'
import { APP, NARROW, findApp, labelOf } from '../../lib/apps.js'
import { variablesOf } from '../../lib/variables.js'

export default command({
  description: 'Sets one variable on an app, for its next release. Says what would change unless given --yes.',
  uses:        ['apps_find', 'variables_find', 'variables_create', 'variables_patch'],
  input: {
    type: 'object',
    properties: {
      id: APP, ...NARROW,
      key:    { type: 'string', description: 'The variable\'s name.' },
      value:  { type: 'string', description: 'Its value, or - to read it from a pipe. A secret is only read from a pipe.' },
      secret: { type: 'boolean', description: 'Keep a new variable secret. It cannot be changed afterwards.' },
      yes:    YES,
    },
    required: ['id', 'key'], additionalProperties: false,
  },

  async run({ args, call }) {
    if (!args.key) throw new Stop('name the variable: --key <NAME>')
    if (args.value === undefined) throw new Stop('give its value: --value <text>, or --value - to read it from a pipe')

    const app      = await findApp(call, args)
    const vars     = await variablesOf(call, app)
    const known    = vars.find(v => v.key === args.key)
    const own      = known?.appId ? known : null
    const isSecret = own ? own.isSecret : args.secret === true
    if (own && args.secret !== undefined && args.secret !== own.isSecret)
      throw new Stop(`${args.key} is already set and is ${own.isSecret ? 'a secret' : 'not a secret'}, which cannot be changed — remove it first: variables remove ${own.id}`)
    // An environment's secret set over by a plain one would put the credential in every read.
    if (!own && known?.isSecret && !isSecret)
      throw new Stop(`${args.key} is a secret on the environment — add --secret to set it on ${app.name} too`)
    // On the command line it would be in the shell's history and an agent's transcript.
    if (isSecret && args.value !== '-') throw new Stop(`${args.key} is a secret, so its value is read from a pipe: --value - < file`)

    if (!args.yes) return plan(app, args.key, { own, known, isSecret })

    const value = args.value === '-' ? piped() : args.value
    const saved = own
      ? await call('variables_patch', { id: own.id, data: { value, version: own.version } })
      : await call('variables_create', { appId: app.id, key: args.key, value, isSecret })
    return {
      data: { applied: true, id: saved.id, key: saved.key, isSecret: saved.isSecret, appId: app.id },
      text: `${args.key} is set on ${labelOf(app)}. It reaches the app at its next release: apps deploy ${app.slug}`,
    }
  },
})

function plan(app, key, { own, known, isSecret }) {
  const now = own ? 'replaces the value it has' : known ? 'set over the environment\'s own, for this app only' : 'new'
  return planned(
    { action: own ? 'update' : 'create', app: { id: app.id, slug: app.slug, name: app.name }, key, isSecret,
      environment: app.environment?.name ?? null, isProtected: app.environment?.isProtected ?? false },
    lines(
      `Set ${key} on ${labelOf(app)}${app.environment?.isProtected ? ' (protected)' : ''}`,
      `  value     ${now}`,
      `  kept as   ${isSecret ? 'a secret' : 'plain text everyone in the workspace can read'}${!own && !isSecret ? ' — add --secret for a credential' : ''}`,
      `  reaches   the app at its next release, not before`,
    ))
}

function piped() {
  if (process.stdin.isTTY) throw new Stop('nothing was piped in: --value - < file')
  const text = readFileSync(0, 'utf8').replace(/\r?\n$/, '')
  if (!text) throw new Stop('the value read from the pipe is empty')
  return text
}
