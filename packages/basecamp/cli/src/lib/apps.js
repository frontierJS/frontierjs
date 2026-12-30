// cli/src/lib/apps.js — an App named on a command line.
//
// `web` and `api` exist in most projects and in every environment of each, so a
// name is often several Apps. One that is not exactly one App is refused with
// the matches: a deploy sent to the first `web` found is a release in
// production that somebody meant for staging.

import { Stop, all, table } from './command.js'

export const APP = { type: 'string', description: 'The app: its id, slug or name.' }

/** The flags that tell two Apps of one name apart, spread into a command's `input.properties`. */
export const NARROW = {
  project:     { type: 'string', description: 'Only this project, by name or slug.' },
  environment: { type: 'string', description: 'Only this environment, by name, slug or tier.' },
}

const same = (a, b) => String(a ?? '').toLowerCase() === String(b).toLowerCase()

export const placeOf = app => `${app.environment?.project?.name ?? 'no project'} / ${app.environment?.name ?? 'no environment'}`
export const labelOf = app => `${app.name} in ${placeOf(app)}`

/** Whether an App is in the project and environment the flags name. */
export function within(app, { project, environment }) {
  const env = app.environment ?? {}
  if (project && !same(env.project?.name, project) && !same(env.project?.slug, project)) return false
  if (environment && ![env.name, env.slug, env.tier].some(v => same(v, environment))) return false
  return true
}

/** The one App these arguments name, or a refusal listing what they matched. */
export async function findApp(call, args) {
  const apps  = await all(call, 'apps_find')
  const exact = apps.find(a => a.id === args.id)
  const found = exact ? [exact] : apps.filter(a => (same(a.slug, args.id) || same(a.name, args.id)))
  const left  = found.filter(a => within(a, args))
  if (left.length === 1) return left[0]

  if (!found.length) throw new Stop(`no app here is named '${args.id}' — see: apps list`)
  const shown = left.length ? left : found
  const why   = left.length
    ? `'${args.id}' is ${left.length} apps — name one by id or slug, or narrow with --project and --environment:`
    : `'${args.id}' is not in that project or environment. It is in:`
  throw new Stop([why, ...table(shown.map(a => [`  ${a.id}`, a.slug, placeOf(a)]))].join('\n'),
    { matches: shown.map(a => ({ id: a.id, slug: a.slug, name: a.name, place: placeOf(a) })) })
}
