# Draft integration note — disabled recall delivery lifecycle

This directory is a standalone, unwired seam. `MemoryRecallDeliveryPlanner` defaults to `enabled: false`; no provider adapter, `AgentNode`, `BaseNode`, or `SubconsciousMiddleware` is changed here. Nothing in this draft activates injection.

## Data and scope contract

- Pass only evidence that survived the final recall curation and shared-budget pass (`curationStatus: 'final'`). The structural DTO intentionally has no dependency on an index, ranking library, or storage model.
- Keep evidence text only in the in-memory request plan and the provider-call overlay. Never put plan items into graph state, metadata, a checkpoint, a summary, logs, or the ledger. The ledger accepts only short opaque scope/revision identifiers and stores only acknowledgement metadata.
- Use the four-part scope for every attempt: graph branch, provider-owned session, a non-secret authorization-scope identity/epoch, and the exact provider id. Do not pass an API key, OAuth token, vault credential, or session secret as an identifier. A different provider, branch, session, or auth epoch is a different ledger scope.
- `retained-context` may omit an exact acknowledged revision only while that provider context is still retained. `stateless` always carries the current final-curated candidates, even if retrieval is unchanged and the ledger contains acknowledgements. Rehydrate from retrieval for every new stateless request; reuse the same ephemeral candidates only for retries within that in-flight request.
- A new revision id is a new delivery even when its parent/fact id is unchanged. Failed, no-op, request-started, unsupported, or ambiguous outcomes produce no acknowledgement. Only a successful adapter receipt for the exact plan and exact delivered revision ids can call `acknowledge`.
- Compaction, branch/session reset, and authorization revocation must invalidate the matching generation before later plans are made. Compare-and-set rejects late acknowledgements from plans made against an earlier generation or ledger version.

## Actual provider, Vault replay, and fallback boundary

The existing path resolves a service in `BaseNode.resolveLoopProvider` (through `TurnProviderResolver` for the ordinary route), then calls that resolved service. `BaseNode.normalizedChat` has two materially different recoveries:

1. A `VaultUnreachable` error replays the same primary service once through `VaultUnreachableRecovery`. If that replay fails, the code does not advance to another provider. A future integration must prepare/confirm against that same actual provider on each replay attempt; it must not infer that a request started or that the vault recovered merely because replay was scheduled.
2. Other eligible provider failures use `ModelRecoveryPolicy` and construct a service for each actual fallback candidate. Each candidate and retry needs a fresh support decision, provider/auth/session scope, and plan id. A primary plan/receipt must never be carried over as an acknowledgement for a fallback provider.

The insertion point belongs around each concrete provider attempt, after that attempt's service and credentials are resolved and before its request payload is built. Materialize recall as a transient provider-call overlay, not by mutating the durable `state.messages` or checkpoint snapshot. Treat `onModelRequestStart` as telemetry only: it is not a delivery receipt.

Support is opt-in per adapter and actual request/replay path. Unknown providers are unsupported. In particular, a fallback CLI does not receive the candidate DTO, a ready plan, or memory-bearing retry messages unless its adapter explicitly proves that its serializer and resume/replay path deliver those exact revisions and can return the exact eligible receipt. Build the unsupported call from the original non-recall request inputs; do not attach a candidate field that the CLI might serialize accidentally. Codex, Claude Code, and Antigravity each have custom CLI/session serializers, so generic “CLI managed” status is not proof of support. For example, `CodexService` uses a first-turn transcript then `exec resume`; `ClaudeCodeService` extracts/resends the current turn and manages its own session; neither path should be assumed to preserve an overlay without adapter-specific confirmation.

This step does not opt any provider into support. Until an explicit integration supplies a positive support gate and post-delivery receipt, the planner remains disabled and the support gate must return `unsupported`.

## Synthetic proof cases for the separate test owner

| Scenario | Expected result |
|---|---|
| Same final revision, retained provider context, prior confirmed receipt | Next retained-context plan omits that exact revision. |
| Same retrieval and revision, stateless provider | Next stateless plan includes the revision again. |
| Same fact with a changed revision id | New revision is included; the old revision acknowledgement does not suppress it. |
| Retry after request-started, no-op, failed, or ambiguous outcome | No acknowledgement is recorded; the exact surviving revision can be prepared again. |
| Compaction, scope reset, or auth revoke between prepare and receipt | Generation changes; the late receipt is rejected and cannot acknowledge. |
| Fallback selects another provider, including unsupported CLI | Provider scope is recalculated; unsupported plan has no items, so no recall candidate leaks into that request. |

No automated tests are added or run in this worker task; the separate test specialist owns those synthetic proofs.
