# Memory seed evaluation data

Cue and use-case data for grading the shipped memory seed pack
(`resources/memory-seed`):

- `use-cases.json` — the jobs Sulla agents get asked to do, graded against the
  pack (see `resources/memory-seed/COVERAGE.md`).
- `cues.json` and `pack-cues.json` — recall cues for the core seed and the
  Everyday work pack.
- `fixtures/` — a tiny smoke pack.

The scripts that scored these cues ran against the v7 subject-memory reader,
which has been removed; memory recall now runs only on the eight-domain store.
There is no runner in this folder.
