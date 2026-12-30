/**
 * What a block has on screen now, for the hosts with no comment nodes to walk
 * between (terminal, native). A row's node list is taken when the row is built,
 * so an `{#if}` that opened since is missing from it and one that closed is
 * still in it: moving the row by that list left the new nodes behind and put
 * the closed ones back.
 */

const holds = new WeakMap()   // block marker → () => the nodes it holds now
const heldBy = new WeakMap()  // node → the marker of the block that placed it

export function hold(marker, nodes) {
  holds.set(marker, nodes)
  for (const n of nodes()) if (!heldBy.has(n)) heldBy.set(n, marker)
}

export function letGo(marker) { holds.delete(marker) }

/** `nodes` as they stand now: each marker in it brings what its block holds. */
export function liveNodes(nodes, holder, out = []) {
  for (const n of nodes) {
    const by = heldBy.get(n)
    if (by && by !== holder) continue
    const inner = holds.get(n)
    if (inner) liveNodes(inner(), n, out)
    out.push(n)
  }
  return out
}
