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
      if (!(name in scope.builtins)) throw new BadRequest(`${where} names '${name}', which is not a BLUEPRINT_ built-in this deploy can answer`)
      return scope.builtins[name] || (fallback ?? '')
    }
    if (!scope.declared.has(name)) throw new BadRequest(`${where} names '\${${name}}', which is not one of this blueprint's params`)
    const p = scope.values.get(name)
    if (p?.value && p.isSecret) isSecret = true
    return p?.value || (fallback ?? '')
  })
  return { value, isSecret }
}

export interface Interpolation {
  declared: Set<string>
  values:   Map<string, { value: string, isSecret: boolean }>
  builtins: Record<string, string>
}
