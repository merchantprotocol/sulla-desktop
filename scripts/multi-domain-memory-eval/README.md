# Disabled synthetic memory benchmark orchestration

`orchestrator.mjs` is an import-only harness. Importing it does not load data,
connect to memory, call a model, start a process, or run a benchmark. The
orchestrator is disabled unless its caller explicitly passes `enabled: true`.
It supports only an eight-domain synthetic pilot; holdout execution is not
implemented.

`synthetic-pilot-corpus.example.json` is a deterministic, fictional eight-domain
fixture for plumbing. It is not a frozen manifest, holdout, or arm result. Use
`SeededIdentifierFactory` as the orchestrator's `aliasFactory` for repeatable
nonqualifying plumbing; retrieval/answer outputs and timing still depend on
the injected implementations. Do not reuse deterministic aliases for separate
qualification runs. No fake legacy, v7, candidate, or historical adapter is
supplied. Load the JSON corpus as `suite` and pass it to the existing
`BenchmarkOrchestrator`; the real adapters and frozen manifest remain caller
injections.

## Injected seams

Construct `BenchmarkOrchestrator` with:

- `retrievalAdapters.legacyRanker`, `v7`, and `candidate`. These must be real,
  source-matched adapters; adapter stubs/mocks (including adapters explicitly
  marked `syntheticFixture` or `kind: 'synthetic-fixture'`) are rejected for
  benchmark runs. Each adapter implements `describe()` and
  `retrieve(request, { signal })`.
  `retrievalAdapters.historicalAgent` is only needed when the frozen manifest
  declares the historical arm `available`.
  Every request carries the same eight frozen `domainIds`; the scoring-domain
  label is not sent to the retriever.
  `describe()` must identify the frozen `sourceSha` and `adapterVersion`;
  results are `{ status: 'ok', evidence: [...] }`. The available historical
  adapter additionally needs original-path verification and
  prompt/tool/model/receipt provenance; its result must include
  `retrievalModelCalls` with model versions and elapsed ms.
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
historical adapter and no provider/model client. An unavailable historical arm
is not replaced with a proxy or reconstruction in this runner.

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
   fingerprint and evidence budget, real source SHAs and adapter versions for
   the legacy ranker, v7, and candidate, and either full original-path
   source/prompt/tool/model identities for the historical agent or an explicit
   `{ "status": "unavailable", "reason": "..." }` entry. The unavailable
   entry must not contain fabricated source, adapter-version, prompt/tool hash,
   or model-version fields; its status and reason are covered by the canonical
   frozen-manifest hash. The legacy ranker is pinned to `821d5cd77`. The
   manifest also hashes source/config artifacts, a randomization seed, the
   fixed answer model fingerprint/config hash, and frozen
   superiority/non-inferiority estimands and margins,
   interval/multiplicity methods, confidence level, bootstrap count and
   tie/abstention/error/missing policies.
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

With `historicalAgent.status: 'unavailable'`, the orchestrator does not call a
historical adapter and records a missing historical retrieval/answer row for
every case and cold/warm condition (`historical-agent-explicitly-unavailable`).
It still requires the real legacy, v7, and candidate adapters and reports their
row completeness separately. The run is `INCONCLUSIVE` and nonqualifying; an
unavailable historical arm can never yield a pass. The checked-in manifest
example leaves the other three source identities blank and remains disabled.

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
historical comparator, an incomplete real legacy/v7/candidate arm, or any
unauthorized/stale/out-of-scope hit makes it `INCONCLUSIVE`. The main runner
never accepts a controlled reconstruction as the historical arm. If a
controlled reconstruction is added later, keep it in a separate diagnostic
whose outputs are excluded from historical arm rows, paired comparisons, and
qualification. A mock cannot turn a pilot into a qualification result.

## Retrieval-only pilot on the multi-domain observation rows

`retrieval-benchmark.ts` compares three real retrievers on
`synthetic-observation-corpus.json` and never touches a database:

- **candidate**: `MultiDomainRecallEngine` reading through
  `MultiDomainObservationRecallSource`, which serves the eight domains as
  separate partitions of current revisions of active observations (the same
  rows `MultiDomainObservationReadRepository.list` returns) through
  `MultiDomainObservationRecall`: one partition read per request, per-domain
  watermarks and incremental per-domain change pages. It runs twice,
  lexical-only (default) and dense after an explicit foreground prewarm. The
  separate conversation lookup is a synthetic in-memory
  `AuthorizedConversationSource`.
- **v7**: the live reader `recallV7SubjectMemory`. v7 has no observation rows,
  so each current observation becomes a global v7 conclusion item and each
  conversation excerpt a v7 episode.
- **legacy ranker**: `RankedRecallIndex.searchPerDomain` (`rankedRecall.ts`
  and `ranker_v1.json` are byte-identical to `821d5cd77`), hits merged by score.
  It has no conversation lane.

All arms are rendered and scored with this folder's `EvidenceContextRenderer`
and `EvidenceMetricScorer` at the same evidence token budget (2,000 and 10,000;
tokens counted as characters / 4). No answer model is called, so there are no
factual-answer scores. This is a nonqualifying pilot, not the frozen
orchestrator run, and the historical recall agent is not included.

```sh
POTION_MODEL_DIR=<dir with model.int8.bin + tokenizer.json> \
  yarn tsx scripts/multi-domain-memory-eval/retrieval-benchmark.ts --json /tmp/recall-pilot.json
```

The corpus is fictional and deterministic (seed 20261214). It has 405 stored
revisions (401 current and active), skewed across domains (projects 144, human 74,
agent 64, environment 54, world 33, business 24, skills 5, observation 3), plus
superseded and archived revisions and 16 conversation excerpts. Its 35 cases are
direct, paraphrase, quiet-domain-under-noise, multi-domain, correction, no-answer
and conversation-only. No row is marked priority, because storage 0191 has no
priority signal. **The priority lane is not exercised.**
