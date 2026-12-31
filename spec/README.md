# Specifications

What any implementation answers. FrontierJS is one implementation.

Each entry is a folder. `README.md` states the rules of one contract and
`vectors.json` holds its cases. **The cases are the origin**: the prose states
the rules the cases pin and does not restate them, and a rule no case pins says
so. A case an implementation answers otherwise is fixed in the implementation or
argued in the entry, and never loosened in a reader.

**An entry is a draft until a second implementation passes its vectors.** Each
one ends by naming the cheapest.

| Entry | States |
| --- | --- |
| [envelope](envelope/README.md) | what a method's answer becomes: a single or a list, and a list's window |
| [errors](errors/README.md) | the body of a refusal, and the fault kind it names |
| [directives](directives/README.md) | what one bag of parameters means: filters, directives, and what is refused |

## Reading an entry

- **A rule is a sentence that carries an id**, written `r[entry.group.name]`
  ahead of it. Every such sentence is a requirement, and a sentence with no id
  explains. The first segment is the entry's folder and each segment is
  camelCase.
- **A rule is cited by its id** and never by a section number, which moves with
  every edit: `envelope.window.total` in another entry, in a test, and under
  `rule` in a case. `envelope.window` cites every rule beneath it.
- **Every case names the rules it pins** under `rule`, one id or a list of
  them, never a group, and a case may name a rule of another entry. A rule no case names is
  listed under `unpinned` in its own entry's `vectors.json`.
- **An id is issued once.** A rule that changes keeps its id, and a rule that is
  withdrawn takes its id with it.
- **Three kinds of product conform.** A **host** answers requests. A **client**
  sends one and reads the answer. A **page** is a client reading parameters off
  its own URL. Each entry opens by saying which of its rules bind which.

A number given as *entry 6* is that entry's place in the spine of every entry
not written yet, `IDEAS/specifications.md` § The spine.

Where FrontierJS stands against an entry, which of its tests read the vectors,
and what the entry still owes is an assessment, kept beside the catalog as
`IDEAS/spec-<entry>.md`.
