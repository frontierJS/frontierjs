// domain/blueprint/interpolate.ts
// Compose's `${NAME}` over one blueprint value. `apps.fromBlueprint` fills it
// at deploy and the file reader grades it at read, so a file that names
// something no deploy can answer is refused before it is a row.

import { BadRequest } from '@frontierjs/junction'

/** Compose's interpolation over one value: `${NAME}`, `${NAME:-default}` and
 *  `$$` for a literal `$`, from the param values and the `BLUEPRINT_` built-ins
 *  (`FJS-D2016`). Every other form compose reads — bare `$NAME`, `${NAME-x}`,
 *  `${NAME:?x}` — is refused, since passing it through as text would put
 *  something in the container the file did not mean. Answers whether a secret
 *  param's value went in. */
export function interpolate(text: string, where: string, scope: Interpolation): { value: string, isSecret: boolean } {
  if (text.replace(/\$\$|\$\{[^}]*\}/g, '').includes('${')) throw new BadRequest(`${where} has a '\${' that is never closed`)
  let isSecret = false
  const value = text.replace(/\$\$|\$\{([^}]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (whole, inner: string | undefined, bare: string | undefined) => {
    if (whole === '$$') return '$'
    if (bare) throw new BadRequest(`${where} has '$${bare}'; write \${${bare}}, or $$ for a literal '$'`)
    const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/s.exec(inner!)
    if (!m) throw new BadRequest(`${where} has '\${${inner}}', which is not \${NAME} or \${NAME:-default}`)
    const [, name, fallback] = m
    if (name.startsWith('BLUEPRINT_')) {
      // The App's address is not known until a release, so the template stays
      // in the Variable and `fillDeferred` answers it then (`FJS-D2156`).
      if (scope.deferred?.includes(name)) return whole
      if (!(name in scope.builtins)) throw new BadRequest(`${where} names '${name}', which is not a BLUEPRINT_ built-in this deploy can answer`)
      return scope.builtins[name] || (fallback ?? '')
    }
    if (name in scope.builtins) return scope.builtins[name] || (fallback ?? '')
    if (!scope.declared.has(name)) throw new BadRequest(`${where} names '\${${name}}', which is not one of this blueprint's params`)
    const p = scope.values.get(name)
    if (p?.value && p.isSecret) isSecret = true
    return p?.value || (fallback ?? '')
  })
  return { value, isSecret }
}

/** A sibling's built-in (`FJS-D2016`): the service name upper-cased with every
 *  other character `_`, then `_HOST`. Its value is the service name itself, never
 *  an address, so the file stays plain compose wherever the sibling runs (`FJS-D2531`). */
export const serviceHostKey = (service: string) => `${service.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_HOST`

/** The `<SERVICE>_HOST` built-ins of a file with several services; a file with
 *  one has none, so a single-service param such as `N8N_HOST` is never shadowed. */
export function serviceHosts(services: string[]): Record<string, string> {
  return services.length > 1 ? Object.fromEntries(services.map(s => [serviceHostKey(s), s])) : {}
}

export interface Interpolation {
  declared: Set<string>
  values:   Map<string, { value: string, isSecret: boolean }>
  builtins: Record<string, string>
  /** Built-ins left as their template in the value, for a release to fill. */
  deferred?: string[]
}

/** The two built-ins only a release can answer: they name where the App is
 *  served, and a Domain added later changes the answer. */
export const DEFERRED_BUILTINS = ['BLUEPRINT_HOST', 'BLUEPRINT_URL']

const DEFERRED = /\$\{(BLUEPRINT_HOST|BLUEPRINT_URL)(?::-([^}]*))?\}/g

/** Whether a stored value still carries a template `fillDeferred` answers. */
export const hasDeferred = (value: string) => new RegExp(DEFERRED.source).test(value)

/** A stored value with its deferred templates answered. A name with no answer
 *  takes its `:-fallback`, and with none of those is refused by `where`:
 *  a container started with the literal `${BLUEPRINT_HOST}` fails somewhere
 *  far from the missing Domain. */
export function fillDeferred(value: string, answers: { BLUEPRINT_HOST: string, BLUEPRINT_URL: string } | null, where: string): string {
  return value.replace(DEFERRED, (_whole, name: 'BLUEPRINT_HOST' | 'BLUEPRINT_URL', fallback?: string) => {
    const answer = answers?.[name]
    if (answer) return answer
    if (fallback != null) return fallback
    throw new BadRequest(`${where} names \${${name}}, and this App has no primary Domain and its workspace has no ingress zone to answer it`)
  })
}
