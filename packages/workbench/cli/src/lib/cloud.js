// cli/src/lib/cloud.js -- the Cloud tab as text: how main stands, and the runs.

const when = at => new Date(at).toLocaleString('sv-SE').slice(0, 16)

const partsText = paths => paths.length > 3 ? `${paths.length} parts of it` : paths.join(', ')

/** What one run is: a hunt or a fix names its package and any folders, a stranger run its brief. */
export const runName = r => [r.kind, r.pkg ?? r.brief, r.paths?.length && `(${partsText(r.paths)})`].filter(Boolean).join(' ')

const bugsText = b => `${b.high} high, ${b.medium} medium, ${b.low} low, ${b.leads} unproved`

export function mainText(main) {
  const { ci } = main
  if (!ci) return [`main        CI unknown: ${main.why}`]
  const last = ci.last ? `${ci.green ? 'green' : 'RED'} at ${ci.last.sha}, ${when(ci.last.at)}  ${ci.last.url}` : `no finished run in the last ${ci.looked}`
  return [
    `main        CI is ${last}`,
    ci.running && `            running now at ${ci.running.sha}  ${ci.running.url}`,
    !ci.green && ci.last && `            last green: ${ci.lastGreen ? `${ci.lastGreen.sha}, ${when(ci.lastGreen.at)}` : `none of the last ${ci.looked}`}`,
    `            last full run: ${ci.full.last ? `${ci.full.green ? 'green' : 'RED'} at ${ci.full.last.sha}, ${when(ci.full.last.at)}  ${ci.full.last.url}` : 'none yet'}`,
    ci.failures.map(f => `            - ${f}`),
    ci.reading && '            its failures are still being read; ask again in a minute',
    ci.logError && `            its log could not be read: ${ci.logError}`,
  ]
}

/** A cloud session clones GitHub, so what is only here is not in its run. */
export const unpushedText = ({ ahead, uncommitted }) => (ahead || uncommitted)
  ? `Not in a cloud run: ${ahead ?? 0} unpushed commit${ahead === 1 ? '' : 's'}, ${uncommitted ?? 0} uncommitted file${uncommitted === 1 ? '' : 's'}`
  : null

export const runText = r => [
  `${when(r.at)}  ${r.result?.outcome ?? r.state}  ${runName(r)}  ${r.id}`,
  `    session  ${r.session}`,
  r.why && `    problem  ${r.why}`,
  r.result && [
    `    says     ${r.result.summary}`,
    r.result.bugs && `    ${r.kind === 'fix' ? 'fixed' : 'bugs '}    ${bugsText(r.result.bugs)}`,
    r.result.patch && `    patch    ${r.result.patch}`,
    r.result.pr && `    pull     ${r.result.pr}`,
    `    report   ${r.result.report}`,
  ],
]
