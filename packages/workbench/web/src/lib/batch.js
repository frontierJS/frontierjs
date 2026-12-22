// web/src/lib/batch.js
// What a batch of rows will cost and how long it will take, before it runs.
// Pure: the Batch tab hands it the ticked rows and the log's mean row.

/**
 * `{ rows, cost, minutes, chain }` for `rows` over `lanes`, or null with no
 * mean to go by. Two rows naming one package never run at once, so more lanes
 * cannot beat the longest package's own queue; `chain` names that package when
 * it is what sets the time.
 */
export function estimate(rows, lanes, per) {
  if (!per) return null
  const inPkg = new Map()
  for (const r of rows) for (const p of r.pkg) inPkg.set(p, (inPkg.get(p) ?? 0) + 1)
  const [pkg, longest] = [...inPkg].sort((a, b) => b[1] - a[1])[0] ?? [null, 0]
  const shared = Math.ceil(rows.length / lanes)
  return {
    rows: rows.length,
    cost: rows.length * per.cost,
    minutes: Math.max(shared, longest) * per.minutes,
    chain: longest > shared ? { pkg, rows: longest } : null,
  }
}

/** `2 h 15 min`, to five minutes: the mean it comes from is no finer. */
export function roughly(minutes) {
  const m = Math.max(5, Math.round(minutes / 5) * 5)
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`
}
