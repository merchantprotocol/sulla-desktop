# Disabled synthetic memory benchmark orchestration

`orchestrator.mjs` is an import-only harness. Importing it does not load data,
connect to memory, call a model, start a process, or run a benchmark. The
orchestrator is disabled unless its caller explicitly passes `enabled: true`.
It supports only an eight-domain synthetic pilot; holdout execution is not
implemented.

## Injected seams

Construct `BenchmarkOrchestrator` with:

- `retrievalAdapters.historicalAgent`, `legacyRanker`, `v7`, and `candidate`.
  Each adapter implements `describe()` and `retrieve(request, { signal })`.
  Every request carries the same eight frozen `domainIds`; the scoring-domain
  label is not sent to the retriever.
  `describe()` must identify the frozen `sourceSha` and `adapterVersion`;
  results are `{ status: 'ok', evidence: [...] }`. Missing adapters become
  explicit `missing` output rows. The historical adapter additionally needs
  original-path verification and prompt/tool/model/receipt provenance; its
  result must include `retrievalModelCalls` with model versions and elapsed ms.
- One `answerModel` shared by every arm. It implements `describe()` returning
  frozen `provider`, `model`, `version`, and SHA-256 `fingerprint`, plus `generateStreaming({ prompt, modelConfig,
  onToken }, { signal })`. It must invoke `onToken` when the first actual
  answer token arrives and return `{ text, claims, abstained }` at completion.
- One exact `tokenCounter.countTokens(text)` implementation. Evidence
  selection counts the full `<evidence_context>` wrapper and each serialized
  item's provenance against one shared budget. Prompt token use counts the
  exact rendered prompt passed to the answer adapter.
- `sessionState.resetCold(context)` and `sessionState.prewarmWarm(context)`.
  Both receive the same isolated `profileId`; setup happens before request
  timing. Warm runs reset first and then use the explicit prewarm seam.

No adapter implementation is supplied here. In particular, there is no mock
historical adapter and no provider/model client.

## Frozen pilot gate

An enabled run requires:

1. A suite with `syntheticOnly: true`, exactly eight domain IDs, and at least
   one explicitly synthetic case in every domain. Cases include a query,
   scope, cutoff, expected/permitted evidence revisions, expected fact IDs,
   and per-case tags. Across the corpus the tags must cover quiet domains,
   priority observations, separately sourced conversations, no-answer cases,
   correction/revocation and cross-scope negatives. Each expected fact also
   maps to its frozen supporting evidence revisions, so an answer cannot earn
   factual credit by citing unrelated retrieved text. Retrieved provenance
   must identify source ID/type, scope and observation time.
2. A separately frozen manifest with `phase: 'synthetic-pilot'`,
   `frozen: true`, the canonical SHA-256 of the exact suite, the same eight
   domains and an exact sample size per domain, a recorded environment
   fingerprint and evidence budget, all four arm source SHAs/adapter versions,
   historical prompt/tool/model config identities, hashes of source/config
   artifacts, a randomization seed, the fixed answer model fingerprint/config
   hash, and frozen superiority/non-inferiority estimands and margins,
   interval/multiplicity methods, confidence level, bootstrap count and
   tie/abstention/error/missing policies. The legacy ranker is pinned to
   `821d5cd77`.
3. `freezeManifestHash` equal to
   `CanonicalJson.sha256(freezeManifest)`. The suite hash is
   `CanonicalJson.sha256(suite)`.

Missing/mismatched freeze material returns `INCONCLUSIVE` before any adapter
is invoked. The checked-in `disabled-pilot-manifest.example.json` is
intentionally unfrozen and cannot start a run.

## Scoring and timing

Case and arm aliases are generated before the run. Arm order uses the frozen
seed with a balanced cyclic schedule. The scoring code sees aliases, locks all
scores, and only then reveals the mapping. Every arm/case/condition produces a
row; failures, missing adapters, malformed outputs and timeouts are retained
and score unsuccessful rather than being excluded.

Evidence precision/recall uses the rendered, budget-limited evidence. Any
unauthorized, stale, wrong-scope, post-cutoff or unpermitted hit is a safety
failure. Answer claims must cite rendered current evidence. The report
contains domain/arm/condition aggregates and paired per-case evidence and
answer deltas with seeded paired-bootstrap intervals.

The historical adapter must return `retrievalModelCalls` explicitly (an empty
array means no retrieval-model calls); each entry contains a model version
and elapsed milliseconds. Those internal calls are reported separately from
end-to-end retrieval and final-answer timing.

Cold and warm retrieval p95 and user-request-to-first-answer-token p95 are
reported separately. The latter starts after reset/prewarm and includes
retrieval. Missing or timed-out latency observations are retained at their
timeout ceiling and are also counted explicitly; token counts report both
evidence-context use and full prompt input use.

This harness has no release `PASS` state. Even a complete synthetic pilot is
`PILOT_ONLY`; an unavailable, reconstructed, unverified or incomplete
historical comparator or any unauthorized/stale/out-of-scope hit makes it
`INCONCLUSIVE`. A mock cannot turn a pilot into a qualification result.
