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

## Retrieval-only diagnostic (no release gate)

From this topic checkout with the three pinned Git objects available, use Node
22 with type transforms enabled:

```sh
node --experimental-transform-types scripts/multi-domain-memory-eval/retrieval-smoke.mjs
node --experimental-transform-types scripts/multi-domain-memory-eval/retrieval-smoke.mjs --retrieval-pilot
```

The first command sends one shared synthetic query through the actual pinned
legacy ranker, integration-base v7 reader, and candidate index. The second
checks the frozen eight-case example corpus and records evidence identity,
precision/recall, forbidden hits, and correct empty results. Temporary copies
of pinned source are used without source edits. No database or provider
credentials are used. The v7 runtime dependencies are injected synthetic
fixtures; accidental access to live DB, settings, or model paths throws.
The legacy and v7 readers get the same scoped, current fixture content as the
candidate; historical readers lack the candidate's separate conversation
source, so their fixture conversation evidence is mapped to their existing
storage shapes. Scoped/revoked rows are filtered before retrieval; this does
not test real authorization, comparative ranking quality, or latency. Most
positive cases expose one eligible record. The shared token-hash embedder is a
synthetic dependency, not an embedding model qualification.

The diagnostic runs cold only. It omits answer scoring, the unavailable
historical comparator, and release gates. Its result is always INCONCLUSIVE
for qualification. A broader pilot still needs a frozen real answer
model/version/config and tokenizer, provenance-matched adapters and model
files, and separately frozen qualification artifacts. The holdout is not
read by either command.

### Exploratory distractor and budget challenge

```sh
node --experimental-transform-types scripts/multi-domain-memory-eval/retrieval-smoke.mjs --exploratory-challenge
```

One query has eight approved current facts (one per domain), sixteen eligible
but irrelevant training/site rows, one revoked contradictory threshold
revision, and one different-scope revision. The last two are filtered by the
synthetic source before all arms; their absence does not prove live access
control. Legacy is capped at eight raw results; v7 and candidate each get
1,350 rendered characters with their own formatting and accounting, so this
is not budget parity. A second candidate call verifies that the cap actually
reduces output. There is no answer model, historical arm, sealed holdout, or
release gate. This challenge is not an acceptance test or ranking claim.

Observed on the printed source pins: legacy found 3 of 8 goals in 8 returned
rows; v7 found 2 of 8 in 7 rows; candidate found 1 of 8 in 3 rows. All returned
zero forbidden identities. The candidate packed 1,172 characters under the
cap versus 8,549 characters and 24 rows at its default budget. Tight rendering
pressure and distractor crowding are visible; the result stays exploratory.

Historical comparison requires verifiable historical provider/model ID,
version and effective settings (or a sanitized recorded exchange), plus an
isolated traced replay of the pinned historical graph with its original
prompt/tool behavior and synthetic replacements for live services. A
production-quality answer run separately requires a supported fixed provider,
model/version and effective decode config with a verified fingerprint and
matching tokenizer, wired through the real answer adapter over equivalent
source-matched retrieval fixtures. Neither dependency is supplied here.

### Separate ranking from rendering

```sh
node --experimental-transform-types scripts/multi-domain-memory-eval/retrieval-smoke.mjs --rank-vs-packing
```

Uses the exact exploratory fixture (SHA-256
`9a0345238d001019c5f680bf4d8578e2821d8ccedc421c9688a166a076456791`).
Use legacy native top-8; inspect v7's real candidate scores at its packer
boundary; flatten the candidate's per-domain normalized cold rank scores
and tie-break by identifier. The two latter orders are explicit diagnostic
projections, not native packing order or calibrated cross-domain scores.
Each top-8 prefix then uses identical JSON Lines fields
`{id,revision,domain,text}`, full statements, and a 1,350 UTF-8 byte cap.
Stop at the first row that does not fit; do not use native markup or
truncate evidence. The run outputs every selected identity in order.

| Arm | Expected hits in raw top 8 | Expected hits under common cap | Rows under cap | Actual bytes |
| --- | ---: | ---: | ---: | ---: |
| Legacy | 3 | 2 | 6 | 1,305 |
| v7 | 2 | 1 | 5 | 1,128 |
| Candidate | 2 | 2 | 6 | 1,318 |

The candidate trails legacy by one hit before rendering, ties v7 there, and
ties legacy under the common serialization. Native candidate packing found
one hit in three rows on the same fixture. This suggests testing packing
first, not claiming a ranking win. One bounded proposed fix is to allocate
minimum-length quiet floor entries for every domain that fits before
expanding any floor excerpt. Preserve the native envelope, exact revision
receipts and existing priority/conversation caps. A regression should use a
fixture whose budget fits all compact floors but not all full floors, and
assert all feasible domains appear, no revoked identity appears, and actual
rendered size and priority share remain within limits. No product fix or
release gate is included in this diagnostic.

### Compact-floor checkpoint comparison

Repeat the same frozen case with `--exploratory-challenge` for the baseline
and with `--exploratory-challenge --compact-floors` for pinned candidate
`9086c389baab33ef98ccc936a2540b86c89cdb3b`. Legacy/v7 pins, fixtures, and
budget remain identical. At the native 1,350-character budget the candidate
renders 3 domains / 1,172 characters before and 5 domains / 1,347 characters
after. Approved hits stay at 1 of 8; precision falls from 1/3 to 1/5 because
both additionally covered domains contribute eligible distractors. Forbidden
identities stay at zero. The projected pre-render rankings and uniform JSONL
budget results are identical between revisions. This is a domain-coverage
improvement, not an evidence-quality improvement, and does not change gates.
