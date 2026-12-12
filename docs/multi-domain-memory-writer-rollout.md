# Multi-domain memory: writer and v7 retirement

This stage targets the dedicated memory integration branch only. It does not
change the active memory path, discard v7 data, or authorize a live migration.

## Compatibility boundary

The recall stage owns middleware and index invalidation. The writer must expose
the currently active revisions per authorized scope without requiring recall to
wait for extraction or migration. No scope should be inferred from a v7 row with
ambiguous provenance.

## Rehearsal and release order

1. Capture a consistent, read-only v7 export in an isolated synthetic profile.
2. Replay twice, reconciling distinct imported records, source evidence,
   correction chains and ambiguous records with the original export.
3. Rehearse undo: remove migrated rows from eligibility without deleting the
   source history or losing independent writer observations made after replay.
4. Keep live v7 reads, writes and jobs unchanged until the recall quality gate
   and integrated verification both pass. Retirement and installation are
   coordinated separately; this document does not mark either complete.

## Stage C: disabled server completion boundary

No compatible issuer and commit transaction were found in this checkout:

| Existing path | What it proves, and what it does not |
| --- | --- |
| `pkg/sulla-desktop/agent/services/BackendGraphWebSocketService.ts`, after `executeGraph` | The runtime knows the run lifecycle and checks decision ownership. Its loop guard, consumed-input bookkeeping and emitted events do not prove a durable successful final reply. The abort/error path can also mark `cycleComplete`. |
| `agent/nodes/ThreadStateStore.ts` and `agent/app/Providers/ThreadStateServiceProvider.ts` | Graph checkpoints use Redis/file/memory/recovery repositories, not a reply/source/receipt transaction. `SilentTurnLedger` records input disposition in graph metadata, not a final-reply receipt. |
| `main/chatMessagesIpc.ts` and `agent/database/models/ConversationThreadStore.ts` | `chat-messages:save` validates delta shape then calls `saveThreadDelta`. The PostgreSQL transaction is a transcript write; producer and disposition fields on incoming messages are not server authorization or independently verified success. Producer upserts reconcile retries, so historical or replaced rows cannot be treated as the current final reply. |
| `main/cloud/orgPermissions/DesktopOrgPermissionSnapshotService.ts` and `services/sulla-accounts/src/auth.ts` | Signed Desktop snapshots provide cached org permissions and prechecks; the service explicitly leaves writes to Cloud. Accounts verifies owner/service identity. Neither currently supplies an attempt-scoped, live observation grant that can be fenced in the transcript transaction. |
| Writer checkpoint `6b490a78`: `MultiDomainObservationScopeGrantRepository.lockCurrentGrant` | The isolated writer can share-lock a current grant against revocation. This ledger is not an authority issuer. Do not establish a grant from transcript metadata, a cached snapshot or a receipt reference. |

The disabled `completedTurnProof` seam requires one consistent committed view
of the exact thread/turn/run/attempt/stream. The adapter must derive current
reply and source revisions and evidence digests independently of the receipt,
and resolve the current grant for the attempt's server-owned scope, not by
treating the receipt's reference as permission. Absent, duplicate, stale,
changed or mismatched bindings yield no proof. A verified proof is a read
result, not a permission or a lock for a later write.

Before composition, the existing authorization owner must expose the
current scoped authorization and version to a server-owned finalization
boundary. That boundary must lock or equivalently fence the authorization
against revoke, and commit the canonical final reply, persisted source and
evidence revisions, and success receipt together, or commit no receipt. The
downstream writer must separately fence its observation commit. If the current
authority and persistence owners cannot supply that guarantee, keep the inert
adapter. This stage registers no adapter, producer, writer, migration or v7
retirement. Its synthetic CI checks reader policy, not real atomicity.
