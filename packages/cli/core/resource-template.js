// What a GENERATED Resource file IS, for every command that writes one.
//
// Four commands write one — `fli make:resource`, `fli make:scaffold`,
// `fli make:model --resource` and `fli admin:generate` — and a copy in each
// drifts until they emit a different FILE (Invariant 4: one owner per
// translation). The last two kept copies with no markup half, so every admin
// page over a Resource they wrote drew no field and dropped its Save button.
//
// A Resource is the model's whole client-side surface (`FJS-D114`): the data
// half in `<script module>`, which runs once at import and is what every other
// module imports, and the markup half — the model's default form (`FJS-D112`).
//
// Nothing here names a field, a type or an enum member. That is the test for
// whether a generator is generating or transcribing: everything a form needs is
// read back off the schema at runtime as `fields`, `relations` and `gate`, so a
// column added to `schema.lite` appears with no edit to the generated file.

import { readdirSync, readFileSync } from 'node:fs'
import { join }         from 'node:path'
import { pluralize }    from '@frontierjs/toolbelt/inflect'

/**
 * The whole file.
 *
 * @param {string} model    PascalCase, singular — the model name AND the filename
 * @param {string} service  the service the resource calls, usually the plural
 * @param {string} [exportName]  the binding, where the service name is not a
 *                               legal identifier — `shipping-methods` is a
 *                               filename, `shippingMethods` the export
 */
export function resourceFile(model, service, exportName = service) {
  return `<script module>
// src/resources/${model}.mesa — the Resource layer.
//
// The data half lives in <script module>, which runs once at import and whose
// named exports any other module can import. The markup below it is this
// model's default form, which is why a create page can be <${model} /> and
// nothing else.
//
// Read this next to db/schema.lite. Nothing here restates anything there: no
// field list, no types, no enum values, no required list, no relations. A
// resource names a service and a model; everything a form needs is read back
// off it at runtime as \`fields\`, \`relations\` and \`gate\`.

import { createResource } from '@frontierjs/sierra/resource'

export const ${exportName} = createResource('${service}', {
  // Stated rather than inferred, so an irregular plural cannot quietly resolve
  // to nothing.
  model: '${model}',

  // The payload pipeline — coerce, blankToNull, validate — is on. Each is off
  // with an explicit \`false\`, which is worth stating on the resource where it
  // is wrong: \`validate: false\` where a column the form cannot see is required.

  // What this model's lists leave out: the columns every model has, which say
  // little about one row. Delete a name to show it. A page that passes its own
  // \`only\` or \`except\` replaces this.
  columns: { except: ['id', 'createdAt', 'updatedAt'] },

  // The reads this model answers for its own callers, declared once here rather
  // than at every call site. Both take { query, directives }.
  //
  //   detailQuery:  { directives: { populate: ['customer'] } },   // get(id)
  //   optionsQuery: { directives: { orderBy: 'name', limit: 100 } },  // a picker
  //
  // 100 is a service's default \`paginate.max\`, and a limit above the max is a
  // 400; a longer list raises it in the service first.
})

// The form below reads the resource under this name. The instance half
// declares props of its own, and one sharing the service's name shadows it
// there: \`Action\` is \`actions\`, the button-row prop, so <Form> was handed
// the snippet as its resource and drew no field.
const resource = ${exportName}
</script>

<script>
  // The instance half — this model's default form, and the reason a create page
  // and an edit page can be one tag with a different \`method\`.
  //
  // It names no field. <Form> reads the writable columns off the schema in
  // declaration order and gives each the control its type implies, so a column
  // added to schema.lite appears here with no edit to this file. Saving goes
  // through the resource's own save(), which creates when the record has no id
  // and patches when it has one — addressed by the model's OWN id field.
  //
  // The button row is here rather than on the pages because a form with no
  // submit is not a form. What a PAGE knows is the wording and where Cancel
  // goes, so those are props; a page needing an entirely different row — an
  // edit page with a Delete beside Save — passes an \`actions\` snippet, which
  // <Form> takes over its own slot.
  import Form   from '@frontierjs/ui/components/forms/Form.mesa'
  import Button from '@frontierjs/ui/components/forms/Button.mesa'

  export let record      = undefined   // absent → a create form seeded from the schema
  export let method      = undefined   // <Form>'s auto | create | patch
  export let submitLabel = 'Save'
  export let cancelHref  = null        // Cancel navigates…
  export let oncancel    = null        // …or calls back, for a drawer
  export let submitId    = undefined   // when something has to find the button
  export let actions     = null        // snippet — replaces the whole button row

  // Everything else — style, ondone, onerror, showError — rides $attributes
  // onto <Form>, which is where those props are declared. \`class\` is not in
  // $attributes, so it is handed on by name: without {class}, a page's
  // \`class="card"\` on this tag drew a bare form.
</script>

<Form {resource} bind:record={record} {method} {actions} {class} {...$attributes}>
  <Button slot="actions" type="submit" id={submitId}>{submitLabel}</Button>
  <Button slot="actions" treatment="ghost" href={cancelHref} onclick={oncancel}>Cancel</Button>
</Form>
`
}

/**
 * Model → service name, and so the route directory a scaffold writes. Toolbelt's
 * `pluralize`, the rule litestone names the table by and sierra's
 * `serviceNameFor` reads — a copy here missing the irregulars wrote `childs`
 * where sierra's palette links `/children/` (`FJS-2841`). A word the rules cannot
 * reach takes `--service`.
 */
export function servicePlural(model) {
  return pluralize(model.charAt(0).toLowerCase() + model.slice(1))
}

/**
 * The file in a services directory that already answers to `serviceName`, in
 * whatever spelling it is written. Junction names a service from its filename
 * with kebab and snake folded to camelCase, so `workspace-members.service.ts`
 * and `workspaceMembers.service.ts` are one name and boot refuses the pair
 * (`FJS-1826`). A generator asks this rather than whether its own spelling
 * exists. Null where no file claims the name.
 */
export function existingServiceFile(servicesDir, serviceName) {
  let names
  try { names = readdirSync(servicesDir) } catch { return null }
  const found = names.sort().find(file => {
    const stem = file.match(/^(.+)\.service\.(ts|js|mts|mjs)$/)?.[1]
    return stem && stem.replace(/[-_]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase()) === serviceName
  })
  return found ? join(servicesDir, found) : null
}

/**
 * What a Resource written over `serviceName` will call: the file that answers
 * to that name, or — where none does — the services that state `model` under
 * another name, so a hand-named `groups.service.ts` over `MatchGroup` is
 * offered as `--service groups` instead of a 404 at the first screen load
 * (`FJS-3919`). The channel, not the file, is the name the Resource calls, and
 * `existingServiceFile` folds the file's spelling onto it.
 */
export function resourceService(servicesDir, serviceName, model) {
  const file = existingServiceFile(servicesDir, serviceName)
  if (file) return { file, others: [] }
  let names = []
  try { names = readdirSync(servicesDir).sort() } catch { /* no services directory yet */ }
  const others = []
  for (const name of names) {
    const stem = name.match(/^(.+)\.service\.(ts|js|mts|mjs)$/)?.[1]
    if (!stem) continue
    let src = ''
    try { src = readFileSync(join(servicesDir, name), 'utf8') } catch { continue }
    if (new RegExp(`model\\s*:\\s*['"]${model}['"]`).test(src)) {
      const channel = src.match(/channel\s*:\s*['"]([^'"]+)['"]/)?.[1]
      others.push({ file: name, name: channel ?? stem.replace(/[-_]+([a-zA-Z0-9])/g, (_, c) => c.toUpperCase()) })
    }
  }
  return { file: null, others }
}
