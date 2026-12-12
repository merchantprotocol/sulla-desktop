# Benchmark protocol — pilot only; holdout closed

This preregisters the measurement method, not the numerical qualification gates.
Freeze the numerical gates, sample size, randomization seed and input artifact
hashes after the synthetic pilot and before release of any holdout material.
No baseline can be qualified by substituting another retrieval implementation.

## Arms and parity

Run the historical recall agent, the legacy mechanical ranker pinned to
821d5cd77, the integration-base v7 reader, and the candidate. Record exact
source SHAs, adapter versions, historical agent prompt/tool/model configuration,
fixture hashes and answer model version. Prove the historical agent ran its
original decision path using synthetic evidence. A reconstructed or
unavailable agent is not a qualifying comparator; record the missing inputs.
Expose equivalent synthetic evidence under the same scope and time cutoff.
Use the same final answer model, instructions, decode settings and evidence
token budget; account for provenance tokens and report actual consumed tokens.
Record historical retrieval model calls and their latency separately; do not
count them as final answer generation.

## Blinding and scoring

Separate pilot from independently held synthetic holdout by case family.
Freeze case IDs, expected stable evidence IDs/current revisions and reference
facts before evaluation. Balance eight domains, include low-volume domains,
priority observations, separate conversation cases, no-answer cases,
corrections/revocation and cross-scope negatives. Randomize arm order and blind
scorers to arm identity; keep the mapping sealed until scoring is locked.
Report paired per-case evidence recall/precision, factual answer correctness and
unsupported claims; aggregate by case and by domain. Score timed-out or
missing outputs as unsuccessful, never silently exclude them.

Report paired effect sizes and confidence intervals. Mechanical recall must
beat the historical agent on evidence and factual answers, with no material
weak-domain regression; predefine margins and interval method after the pilot,
before holdout. The locked manifest must state the superiority and weak-domain
non-inferiority estimands and margins, confidence level, multiplicity method,
and how ties, abstentions, errors and missing arms are scored. Count any
unauthorized or stale hit as a safety failure even if the answer ignores it.
Any unauthorized or stale fact fails qualification. Missing or
inconclusive historical evidence is not a pass. Report all three comparisons.

## Timing

Measure monotonic retrieval wall time and request-to-first-answer-token time
separately, including timeout counts. Use explicitly reset index/session state
for cold and controlled prewarming for warm. Run arms in balanced order on the
same isolated profile, record environment and sample size, and report warm and
cold p95 for retrieval and first token, plus input token use. Record index
build duration separately, keep cold misses and timeouts in the denominator,
and identify the actual provider/model and confirmation boundary used to
measure first answer token. No private data,
live DB, or activation.

## Historical agent provenance

Source audit: `8977009a4` uses episodic recall alone on ordinary user turns;
`c0b13d472` contains the later integrated Environment Brief and Episodic
Recall dispatch for actionable user turns. Select and record the intended
revision and both applicable lanes before any qualifying replay. Neither
`821d5cd77` nor the v7 reader is the historical agent.

**Reproducible from the available evidence: no.** Historical graph source is
present, but no exact non-secret runtime provider/model/version or recorded
exchange is available in the audited source. The graph uses singleton live
tool/storage handlers, so qualifying replay also needs isolated synthetic
equivalents for the allowed tools and a traced successful model-in-loop run.
The existing episodic graph-spread golden is not that run.

### Nonqualifying pilot

Run synthetic legacy, v7 and candidate arms while historical provenance is
unavailable. An optional pinned-source reconstruction preserves the selected
historical graph's prompts, allowed tool contracts, and iteration/context
limits, but swaps all storage and tool effects for synthetic equivalents.
Use the recorded supported historical model/config only if independently
verified; otherwise pin one supported proxy model and settings consistently
and label the arm **historical source reconstruction — proxy, nonqualifying**.
A proxy can expose pipeline and budget defects, not historical performance or
superiority. Do not use it to release the holdout or activate replacement.

### Controlled reconstruction run order

1. Pin `c0b13d4721e5729f45094139368bed8318737025` and isolate both
   actionable-turn lanes from the application, replacing the historical
   singleton registry/storage with synthetic-only boundaries. Preserve each
   lane's prompt, tool contract, context and iteration limits; deny unknown
   tools. Do not mount user files or connect live vault, Redis, or history.
2. Bring up the independent synthetic legacy/current-v7/candidate pilot.
   Record historical as unavailable with a reason; do not assign it invented
   prompt/tool/model provenance or score the proxy as that historical arm.
3. For the optional reconstruction, record the exact supported test model
   ID/version, decode settings, runner/source revision, tool-manifest hash,
   and corpus hash before execution. Use one fixed final answer model/config
   for all measured arms. Separately record retrieval model time/calls for
   the reconstructed lanes and the request-to-first-answer-token time.
4. Verify one synthetic case through both reconstructed lanes before
   running the bounded development corpus. Record misses, errors and
   unsupported paths rather than swapping in hand-computed decisions.
   Publish only pilot evidence; do not open holdout, mark acceptance, or
   activate. Exact historical qualification remains a distinct blocked gate.
