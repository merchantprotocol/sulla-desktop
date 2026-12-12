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
