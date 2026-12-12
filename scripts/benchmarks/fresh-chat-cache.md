# Fresh-chat cache measurement

This offline runner generates synthetic trials and analyzes numeric observations. It does not call a provider, launch Desktop, read logs, or infer a cache hit from a resume.

```sh
node scripts/benchmarks/fresh-chat-cache.mjs plan unique-synthetic-seed 12 "$CANDIDATE_SHA" > plan.json
node scripts/benchmarks/fresh-chat-cache.mjs analyze plan.json observations.jsonl
```

Set `CANDIDATE_SHA` to the exact 40-hex candidate commit. Choose a new synthetic seed for each study; reusing a seed can warm the supposed cold requests. Do not edit the generated plan. Use the exact candidate revision in a separately authorized, isolated Desktop instance with an existing provider subscription. The documented profile is `SULLA_INSTANCE=firstrun-test` with `--sulla-test-instance`; the profile alone (including cloud-fake automation) proves neither candidate identity nor provider authorization. Do not use the live profile, copy transcripts, create accounts or charges, or fork.

For each replicate, run the four rows in order, one turn per independently created Sulla chat and provider session. Put the generated synthetic prefix in the same controllable early instruction position, hold the rest of the bootstrap/settings and the user message fixed, and keep inter-call timing consistent. Verify the actual provider-visible prefix and tool order. A1 and A2 must match, while B2 makes one early same-shape change relative to B1. The generated prefix digest verifies the local plan, not what reached the provider. If the exact wire prefix cannot be verified in isolation, leave the trial ineligible. Use repeated blocks for noisy latency; one replicate is only a pilot.

Create one JSONL row per call, with these fields:

- Plan fields: `studyId`, `candidateSha`, `replicate`, `order`, `arm`, `version`, `prefixDigest`.
- A unique synthetic `runLabel` and a random `sessionLabel` reused only if the same provider session is seen again. Do not hash or export actual IDs; keep the in-profile equality mapping private; `freshChat` and `distinctChatAndProviderSession` true only if separately verified; `sessionMode` exactly `new`.
- `provider` (`codex` or `claude-code`), `model`, synthetic `authCohort`, `toolSchemaDigest`, and `timingSource` (exactly `codex-runphase-total-to-text` or `claude-run-timing-ttft` for that provider). Use one consistent route/model/tool set and timing definition per replicate.
- `wirePrefixVerified` true only if verified; `wirePrefixDigest` is a locally computed SHA-256 of the actual ordered provider prefix with synthetic content. Neither it nor a tool digest should include credentials or session tokens.
- `controlOnlyMutationVerified` true only if the operator confirmed the intended early change, token balance, and identical remaining provider-visible settings in the same run. `successfulTerminalSample` true only for a single successful terminal provider observation; do not sum interim or cumulative snapshots.
- Provider observations: `inputTokens`, `cacheReadTokens`, `cacheCreationTokens`, `firstTextMs`. Use null for an unavailable value. Do not include real conversation/session IDs, account details, prompt/response text, or raw logs.

Use per-turn counters from `UsageRecorder.ts`: Codex uncached = input minus provider cached input; Claude uncached = provider input with cache creation tracked separately. The runner reports raw `providerInputTokens` with provider-specific meaning (Codex inclusive input; Claude excludes cache reads/creation). Codex cache creation is unknown for this source even if a zero appears in the raw log. Use Codex `[RunPhase] totalToTextMs` or Claude `[RunTiming] ttftMs`, never combine their timing definitions. Missing values are unknown, not cache misses. Exclude resume/reseed. Retain source logs only in the isolated profile, not as shareable artifacts.

The primary result is matched A2 minus B2, per metric; A2 minus A1 and B2 minus B1 are secondary. Eligible-pair counts and missing values are tracked separately. Report p95 alongside the sample count; do not interpret this protocol as evidence for fork or a production cache improvement without an eligible run.
