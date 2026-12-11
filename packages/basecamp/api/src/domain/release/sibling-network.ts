/**
 * How a grouped App's siblings reach it, as the release hands it to Outpost
 * (`FJS-D2530`, `FJS-D2531`): a sibling is always addressed by its compose
 * service name, and this is the one place that decides how that name
 * resolves. Today every sibling shares one machine, so the answer is the
 * group's Docker network joined under the service name. A sibling on another
 * machine would add `hosts: [{ name, ip }]` beside it, read by an Outpost that
 * knows the key; one that does not refuses it by name.
 */

export interface SiblingNetwork {
  /** The group's bridge network, one per group on a machine. */
  name:  string
  /** The App's compose service name, which its siblings dial. */
  alias: string
}

/** The network an App in a group joins, or null for one in no group, which
 *  stays on the default bridge. A grouped App missing its service name is a
 *  row nothing can address, so it is refused rather than released unreachable. */
export function siblingNetworkOf(app: { groupId?: string | null, composeService?: string | null, name?: string | null }): SiblingNetwork | null {
  if (!app.groupId) return null
  if (!app.composeService) throw new Error(`${app.name ?? 'This app'} is in a group but has no service name, so its siblings could not reach it`)
  return { name: `fjs-g-${app.groupId.replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 12)}`, alias: app.composeService }
}
