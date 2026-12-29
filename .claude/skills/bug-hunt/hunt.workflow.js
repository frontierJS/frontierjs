export const meta = {
  name: 'bug-hunt',
  description: 'Read a package twice for bugs, then prove or reject each claim with a failing test',
  phases: [
    { title: 'Read', detail: 'two independent passes over every line' },
    { title: 'Prove', detail: 'fresh agents given only the claims' },
  ],
}

const PLACES_PER_PROVER = 12
const SAME_PLACE = 5
const WEIGHT = { high: 3, medium: 2, low: 1 }

const LENSES = [
  'Inputs. Take each function in turn and try the values its author did not have in mind: empty, null, zero, negative, duplicate, very long, unicode, wrong case, a name from Object.prototype, a boundary off by one. Follow each to the wrong result.',
  'Promises. Take each comment, doc line and public name as a promise and look for the case that breaks it: two overlapping calls, a throw halfway, a second call, a different order, cleanup that never runs, one door that skips a check its sibling makes.',
]

const FINDINGS = {
  type: 'object',
  required: ['findings', 'unread'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['file', 'line', 'symbol', 'claim', 'input', 'expected', 'actual', 'severity', 'sure'],
        properties: {
          file: { type: 'string', description: 'relative to the package' },
          line: { type: 'integer' },
          symbol: { type: 'string' },
          claim: { type: 'string', description: 'the defect in one sentence' },
          input: { type: 'string', description: 'the concrete call, source or request' },
          expected: { type: 'string' },
          actual: { type: 'string' },
          severity: { enum: ['high', 'medium', 'low'] },
          sure: { type: 'integer', minimum: 1, maximum: 5 },
        },
      },
    },
    unread: { type: 'array', items: { type: 'string' }, description: 'file:from-to you did not read; empty when you read it all' },
  },
}

const VERDICTS = {
  type: 'object',
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'verdict', 'evidence'],
        properties: {
          id: { type: 'string' },
          verdict: { enum: ['confirmed', 'refuted', 'intended', 'duplicate', 'unproven'] },
          evidence: { type: 'string', description: 'the failing assertion, the line that refutes it, the document that intends it, or the id it repeats' },
          test: { type: 'string', description: 'path of the failing test, relative to the package' },
          command: { type: 'string', description: 'what runs that test from the package' },
          severity: { enum: ['high', 'medium', 'low'] },
          fix: { type: 'string', description: 'the likely fix in a sentence or two' },
        },
      },
    },
  },
}

const { pkg, worktree, planPath, shards, cap } = args
const home = `${worktree}/packages/${pkg}`
const readers = shards * LENSES.length
if (!(cap > readers)) throw new Error(`the cap of ${cap} agents leaves no prover after ${readers} readers`)

phase('Read')
const jobs = []
for (let pass = 0; pass < LENSES.length; pass++) {
  for (let shard = 0; shard < shards; shard++) jobs.push({ pass, shard })
}
const reads = await parallel(jobs.map((job) => () => agent(readPrompt(job), {
  label: `read:${job.pass + 1}.${job.shard + 1}`, phase: 'Read', model: 'opus', schema: FINDINGS,
})))

const claims = []
const unread = []
for (const [i, read] of reads.entries()) {
  const { pass, shard } = jobs[i]
  if (!read) {
    unread.push(`pass ${pass + 1}, shard ${shard + 1} of plan.json: the reader died`)
    continue
  }
  for (const span of read.unread) unread.push(`pass ${pass + 1}: ${span}`)
  for (const finding of read.findings) claims.push({ ...finding, pass, id: `c${String(claims.length + 1).padStart(3, '0')}` })
}

// Both passes tend to find the same bug, so claims about one place share a slot.
const places = groupByPlace(claims).sort((a, b) => rank(b) - rank(a))
const provers = Math.min(cap - readers, Math.ceil(places.length / PLACES_PER_PROVER))
const taken = places.slice(0, provers * PLACES_PER_PROVER)
const leads = places.slice(taken.length).flat()
log(`${claims.length} claims in ${places.length} places: ${taken.length} places go to ${provers} provers, ${leads.length} claims stay leads`)

phase('Prove')
const batches = batchByFile(taken, provers)
const proofs = await parallel(batches.map((batch, i) => () => agent(provePrompt(batch), {
  label: `prove:${i + 1}`, phase: 'Prove', model: 'opus', schema: VERDICTS,
})))

const confirmed = []
const rejected = []
const duplicates = []
for (const [i, batch] of batches.entries()) {
  const verdicts = new Map((proofs[i]?.verdicts ?? []).map((verdict) => [verdict.id, verdict]))
  for (const claim of batch) sortClaim(claim, verdicts.get(claim.id))
}
log(`${confirmed.length} confirmed, ${duplicates.length} duplicates, ${rejected.length} rejected, ${leads.length} leads`)
return { pkg, agents: readers + batches.length, confirmed, duplicates, rejected, leads, unread }

// ─── deciding ───────────────────────────────────────────────

// A claim with no verdict, or confirmed with no test, is a lead: nobody ruled it out.
function sortClaim(claim, verdict) {
  if (!verdict || verdict.verdict === 'unproven') return leads.push({ ...claim, evidence: verdict?.evidence })
  if (verdict.verdict === 'duplicate') return duplicates.push({ ...claim, ...verdict })
  if (verdict.verdict !== 'confirmed') return rejected.push({ ...claim, ...verdict })
  if (!verdict.test) return leads.push({ ...claim, evidence: verdict.evidence })
  confirmed.push({ ...claim, ...verdict })
}

// The surest claim speaks for its place, and a place both passes reached counts for more.
function rank(place) {
  const best = Math.max(...place.map(({ sure, severity }) => sure + WEIGHT[severity]))
  return best + (new Set(place.map(({ pass }) => pass)).size > 1 ? 2 : 0)
}

function groupByPlace(claims) {
  const places = []
  for (const claim of [...claims].sort(byLine)) {
    const place = places.at(-1)
    const near = place && place[0].file === claim.file && claim.line - place[0].line <= SAME_PLACE
    if (near) place.push(claim)
    else places.push([claim])
  }
  return places
}

// In file order, so a prover reads one part of the package.
function batchByFile(places, count) {
  const sorted = [...places].sort((a, b) => byLine(a[0], b[0]))
  const size = Math.ceil(sorted.length / count)
  const batches = []
  for (let at = 0; at < sorted.length; at += size) batches.push(sorted.slice(at, at + size).flat())
  return batches
}

function byLine(a, b) {
  return a.file.localeCompare(b.file) || a.line - b.line
}

// ─── asking ─────────────────────────────────────────────────

function readPrompt({ pass, shard }) {
  return `Hunt for bugs in ${home}. Your part is \`passes[${pass}][${shard}]\` in ${planPath}: a list of { file, from, to }, relative to the package.

Read every line of it, in order, and the package's CLAUDE.md first. Open other files whenever a line depends on them, but report only on your part. Work from the worktree above; the main checkout may differ.

Your lens: ${LENSES[pass]}
Report any bug you meet, inside the lens or not.

A finding is an input a real caller could send, the result it should give, and the different result this code gives. Name all three concretely. Try it with a one-off script when that is quick. Leave out style, missing features and "could be fragile". Where a comment, a doc or a test says the behavior is meant, it is not a finding.

\`sure\` is 5 when you ran it, 4 when you traced every step, 3 when one step is assumed, lower for a hunch. Report hunches too: another agent checks everything.
high = ordinary input gives a wrong result silently, loses data, crosses an access boundary or never finishes. medium = a crash on ordinary input, or a wrong result on unusual input. low = the rest.

Change no file in the worktree; put scripts in your scratchpad. Do not spawn agents. List in \`unread\` any span you did not read.`
}

function provePrompt(batch) {
  const list = batch.map(({ id, file, line, symbol, claim, input, expected, actual }) => ({ id, file, line, symbol, claim, input, expected, actual }))
  return `Someone claims these are bugs in ${home}. Try to show each claim is wrong; one that survives is confirmed by a failing test. Return one verdict for every id.

${JSON.stringify(list, null, 2)}

For each claim:
1. Read the code it names. If the code does not do that, it is \`refuted\`, with the line that shows it.
2. Look for a comment, a doc, an existing test or a ruling that asks for this behavior (\`fli find '<identifier>'\` searches the registers). If one does, it is \`intended\`: cite it. One already open in ISSUES.md is \`duplicate\`, with its id, and so is one that repeats another claim here.
3. Otherwise write test/hunt-<id>.test.<ext> in the package, in the style and runner of the tests beside it. Assert the right behavior through a public entry point where there is one. Add a control: a nearby input that already works, in its own test case.
4. Run that one file. It is \`confirmed\` when the claim's assertion fails on the claimed wrong result and the control passes. An import error, a timeout or a wrong setup proves nothing: fix the test, or answer \`unproven\`.

Grade severity again yourself. high = ordinary input gives a wrong result silently, loses data, crosses an access boundary or never finishes. medium = a crash on ordinary input, or a wrong result on unusual input. low = the rest. Between two, take the lower.

Other agents share this worktree, so your own hunt-<id> files are the only ones you write in it, and a server listens on port 0. Leave the source unchanged and describe the fix instead. Do not commit and do not spawn agents.`
}
