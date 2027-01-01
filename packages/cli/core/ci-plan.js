// core/ci-plan.js -- which suites one CI run takes, when it does not take all
// of them: the ones a change touched (`--changed`), or one machine's share of
// the whole (`--shard 2/4`). Pure; `scripts/ci.mjs` asks git and runs them.

/** The workspace members holding any of `paths`, and the paths no member holds. */
export function membersTouched(paths, members) {
  const touched = new Set()
  const outside = []
  for (const path of paths) {
    // The longest match: a member may sit below another's folder.
    const holders = members.filter(dir => path.startsWith(`${dir}/`)).sort((a, b) => b.length - a.length)
    if (holders.length) touched.add(holders[0])
    else outside.push(path)
  }
  return { dirs: members.filter(dir => touched.has(dir)), outside }
}

/** `2/4` as { index: 2, count: 4 }, or null when it is not one. */
export function parseShard(text) {
  const m = /^(\d+)\/(\d+)$/.exec(text ?? '')
  const index = Number(m?.[1]), count = Number(m?.[2])
  return m && index >= 1 && index <= count ? { index, count } : null
}

// Seconds on GitHub's runner, 2027-01-01. Out of date they only balance worse:
// a suite this does not name still lands in exactly one share.
const SECONDS = {
  auth: 400, junction: 270, mesa: 250, ui: 190, cli: 160, litestone: 160, haven: 140, 'site-kit': 130,
  basecamp: 125, caravan: 120, conduit: 60, website: 45, sierra: 40, 'print-kit': 35, workbench: 25, outpost: 25,
}
const UNKNOWN_SECONDS = 10

/** One share of `dirs`: the slowest first, each to whichever share has least so far. */
export function shardOf(dirs, { index, count }) {
  const cost   = dir => SECONDS[dir.split('/').at(-1)] ?? UNKNOWN_SECONDS
  const shares = Array.from({ length: count }, () => ({ total: 0, dirs: [] }))
  const sorted = [...dirs].sort((a, b) => cost(b) - cost(a) || a.localeCompare(b))
  for (const dir of sorted) {
    const least = shares.reduce((a, b) => b.total < a.total ? b : a)
    least.total += cost(dir)
    least.dirs.push(dir)
  }
  const mine = new Set(shares[index - 1].dirs)
  return dirs.filter(dir => mine.has(dir))
}
