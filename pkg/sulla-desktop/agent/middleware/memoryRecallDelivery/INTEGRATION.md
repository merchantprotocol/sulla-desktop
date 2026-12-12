# Draft integration note — disabled recall delivery lifecycle

This directory is a standalone, unwired seam. `MemoryRecallDeliveryPlanner` defaults to `enabled: false`; no provider adapter, `AgentNode`, `BaseNode`, or `SubconsciousMiddleware` is changed here. Nothing in this draft activates injection.

## Data and scope contract

- Pass only evidence that survived the final recall curation and shared-budget pass (`curationStatus: 'final'`). Each memory is identified by the exact `{ id, revision }` pair; neither field is assumed globally unique.
- Keep evidence text only in the in-memory request plan and the provider-call overlay. Never put plan items in graph state, metadata, a checkpoint, a summary, logs, or the ledger. The ledger accepts only short opaque scope/revision identifiers and stores acknowledgement metadata only.
- Use the four-part scope for every attempt: graph branch, provider-owned session, non-secret authorization-scope identity/epoch, and exact provider id. Do not pass an API key, OAuth token, vault credential, or session secret as an identifier. A different provider, branch, session, or auth epoch is a different ledger scope.
- `retained-context` may omit only an exactly acknowledged `{ id, revision }` pair while that provider context is still retained. `stateless` always carries current final-curated candidates, even if retrieval is unchanged and the ledger contains acknowledgements. Rehydrate from retrieval for every new stateless request; reuse the same ephemeral candidates only for retries within that in-flight request.
- The carrier mirrors the BaseNode attempt shape: `dynamicMemory` contains `attemptId`, `renderedEvidence`, exact `revisions`, and `onDelivered`; `resetDynamicMemorySession` remains a separate option. A no-evidence plan with a pending reset still emits a reset-only carrier (empty evidence and revisions) so only an explicit fresh-session response can discharge it.
- Failed, no-op, request-started, unsupported, or ambiguous outcomes produce no acknowledgement and do not clear reset state. A positive `fresh-session-confirmed` receipt is independent of evidence; for an evidence receipt to clear a requested reset, it must carry a separate positive `freshSessionResponse` value. Do not infer reset completion from request start or from evidence being present.
- Compaction, exact scope reset, branch/session reset, and authorization revocation clear pair acknowledgements and re-mark the provider scope as reset-pending. `snapshot` creates missing scopes as reset-pending, including when there was no prior acknowledgement to invalidate.
- This ledger deliberately has no durable store binding. A newly constructed ledger has a random epoch, an empty state, and treats every scope as reset-pending; old plans/receipts cannot cross that epoch. This is the conservative fresh-only fallback after reconstruction. An integration that wants to retain acknowledgement/reset state across process restarts must add an injected durable metadata-only repository with CAS; do not persist evidence text or reuse an old in-memory ledger epoch.
- Unsupported providers receive no recall carrier. If a reset is outstanding, `continuationAllowed` is false: the caller must stop that attempt rather than continue with a potentially stale provider session. A fallback candidate must recompute support and scope, and starts reset-pending until its own explicit fresh response.

## Actual provider, Vault replay, and fallback boundary

The existing path resolves a service in `BaseNode.resolveLoopProvider` (through `TurnProviderResolver` for the ordinary route), then calls that resolved service. `BaseNode.normalizedChat` has two materially different recoveries:

1. A `VaultUnreachable` error replays the same primary service once through `VaultUnreachableRecovery`. If that replay fails, the code does not advance to another provider. A future integration must prepare/confirm against that same actual provider on each replay attempt; it must not infer that a request started or that the vault recovered merely because replay was scheduled.
2. Other eligible provider failures use `ModelRecoveryPolicy` and construct a service for each actual fallback candidate. Each candidate and retry needs a fresh support decision, provider/auth/session scope, and attempt id. A primary plan/receipt must never be carried over as an acknowledgement for a fallback provider.

The insertion point belongs around each concrete provider attempt, after that attempt's service and credentials are resolved and before its request payload is built. Materialize recall as a transient provider-call overlay, not by mutating durable `state.messages` or checkpoint snapshots. Treat `onModelRequestStart` as telemetry only: it is not a delivery or fresh-session receipt.

Support is opt-in per adapter and actual request/replay path. Unknown providers are unsupported. In particular, an unsupported fallback does not receive candidate DTOs, a ready plan, or memory-bearing retry messages. If it also has an outstanding reset obligation, do not continue that provider attempt. Codex, Claude Code, and Antigravity each have custom CLI/session serializers, so generic “CLI managed” status is not proof of support. For example, `CodexService` uses a first-turn transcript then `exec resume`; `ClaudeCodeService` extracts/resends the current turn and manages its own session; neither path should be assumed to preserve an overlay without adapter-specific confirmation.

This step does not opt any provider into support. Until an explicit integration supplies a positive support gate and post-response receipts, the planner remains disabled and the support gate must return `unsupported`.

## Synthetic proof cases for the separate test owner

| Scenario | Expected result |
|---|---|
| Same exact `{ id, revision }`, retained provider context, prior confirmed receipt | Next retained-context plan omits only that pair. |
| Same retrieval and pair, stateless provider | Next stateless plan includes the pair again. |
| Same id with changed revision, or same revision under another id | New pair is delivered; old pair acknowledgement does not suppress it. |
| Request-started, no-op, failed, ambiguous, or unsupported outcome | No acknowledgement; any reset obligation remains pending. |
| Invalidation before a scope has an entry, or a no-evidence plan after invalidation | Plan still carries reset requirement; evidence presence is not required to express reset. |
| Retry or ledger re-instantiation before positive fresh-session response | Reset remains required; a response from a prior ledger epoch is stale. |
| Fresh response without evidence | Exact reset receipt clears only the reset obligation. |
| Evidence receipt after reset request without positive fresh response | No acknowledgement and reset remains pending. |
| Compaction, scope reset, or auth revoke between plan and receipt | Generation changes; late receipt is rejected. |
| Unsupported provider with pending reset | No memory carrier and `continuationAllowed: false`; do not continue with stale context. |
| Fallback selects another provider | Scope and support are recalculated; new provider is fresh-only and gets no primary receipt. |

No automated tests are added or run in this worker task; the separate test specialist owns those synthetic proofs.
