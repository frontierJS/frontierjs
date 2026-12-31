# junction docs

- [internals.md](internals.md) — why the code is shaped this way, by path
- [layout.md](layout.md) — the file-by-file map of the package
- [hazards.md](hazards.md) — every hazard and every rule a change must keep, the full `What bites here`
- [differential.md](differential.md) — the differential run through HTTP and live frames: what is sent, what each socket is owed, what the translation rests on, the rules a change to it must keep
- [spec/envelope](../../../spec/envelope/README.md), [spec/errors](../../../spec/errors/README.md) and [spec/directives](../../../spec/directives/README.md) — what any implementation answers for a result, a refusal and a `$` parameter; junction's tests read each entry's `vectors.json`
