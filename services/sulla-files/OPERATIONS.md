# Explorer operation contract

## Chunk metadata integrity and repair

Migration `066_chunk_metadata_integrity.sql` installs transaction-scoped per-chunk guards. Every insert or manifest/collection reassignment of a `file_versions` row must find metadata for every chunk in its manifest; chunk-row deletion is rejected while any live or restorable version references the chunk. These guards cover web/FUSE writes, local and cloud sync, copy, restore, import and trash-recovery version paths, including paths that currently increment refcounts with `UPDATE chunks` but do not check affected-row counts. The prior gap was that chunk/file publication is separate from metadata and a successful `Store.has()` only proves the disk blob exists: it does not prove that the metadata row needed by reads exists. `drainPendingChunkGc` recounts references and locks version writes, but there was no durable DB-level delete guard. The triggering historical transaction cannot be distinguished from the surviving manifests/chunk files alone; the 2026-11-15 pool starvation incident explains 138 additional orphan rows, but predates evidence also includes four older lost metadata rows. The new database invariant prevents the missing-row state regardless of which writer produced it.

`ChunkMetadataReconciler` defaults to a dry-run. It reports missing metadata only when it can infer the plaintext size from each manifest, read the encrypted file, and authenticate/decrypt it with that collection's current keys. Apply mode inserts metadata with stored size/location and a fresh refcount computed from all restorable versions. It never changes chunk files. `.tmp-*` files are reported only. The local maintenance endpoint also invokes apply-mode reconciliation after pending chunk GC.

One-shot commands (run inside the Files service container, after unlock):

```sh
sulla docker/exec '{"container":"sulla_files","command":"node scripts/reconcile-chunk-metadata.mjs"}'
sulla docker/exec '{"container":"sulla_files","command":"node scripts/reconcile-chunk-metadata.mjs --apply"}'
```

The first command is read-only; inspect its report before running the second. Apply repairs metadata only and skips a chunk if another writer already inserted its row. Neither command deletes temporary or orphan chunk files.

## Native custody and folder extension (028)

## Explorer tree mapping (029)

`collections.explorer_path` is an additive presentation mapping for the one
File Manager/FUSE namespace. The default collection uses the empty prefix;
pre-existing secondary collections receive a stable `<name>--<id-prefix>`
path. Existing content stays in its original collection and remains readable.
FUSE rename requests are executed through the receipt-backed database/folder
operation coordinator, including native custody and cross-collection checks.

Apply `028_native_operation_journal.sql` after 027. Endpoint names and batch
identity/control semantics remain unchanged. This is service source, not evidence
that an installed deployment has applied the migration or passed runtime checks.

`DatabaseBatchItem` accepts `kind?: 'file' | 'folder'`. Omitted kind keeps the
existing file/create-folder behavior. Folder move/copy/rename/trash uses
`kind: 'folder', folderPath: string, expectedFolder?: {folderId,path,revision}`;
do not supply fileId/expectedVersionId. The optional explicit-folder snapshot is
CAS checked. An implicit folder is snapshotted and each descendant is authorized
at execution. Descendant files, explicit folders, and native empty directories
form a stable plan. Folder collision policies are `replace`, `keep-both`, and
`skip`. Replace requires the exact displayed destination
`{folderId,path,revision,subtreeSignature}`; the signature covers every descendant
identity/revision, grant/link and native inode/hash snapshot. The complete target
tree moves to a receipt-owned recovery sibling before the source is published;
it is never silently merged. Unknown native files, symlinks, protected paths,
source-side nested folder/public-link grants, and mixed live/trashed trees block an item.

GET `/v1/folders?collectionId=UUID` remains `string[]`. Add `details=true` for
`{folderId:string,path:string,revision:string}[]`, excluding trashed explicit rows.
Folder receipt before/after are `{folderId,path,revision}|null`; before is null
for an implicit folder. File snapshots additionally include `collectionId`.

The request `collectionId` is the source collection. A file or folder move/copy
places sibling `targetCollectionId` on that item; source CAS requirements are
unchanged. Cross-collection folders additionally require the displayed
`sourceSubtreeSignature` (the same value may be supplied as
`expectedFolder.subtreeSignature`). Replace snapshots include their displayed
`collectionId`. The service requires the current actor to own both non-scratch
collections, matching collection kind and effective source/destination audience,
and owner-recoverable immutable version key contexts. File identities/history,
direct grants and lifecycle survive moves. Copies preserve immutable chunk/key
contexts, grants, retention and publication policy. Record-locked sources remain
non-editable. Active folder public links block transfer rather than being silently
reissued in another collection.

Stored/native, native/stored, native/native and stored/stored file and folder
move/copy use the same receipt API and collision policies. A version-3 path plan
records both collection/root identities, stages verified bytes on the destination
root (never by cross-root rename), retains exact source/displaced artifacts, and
commits both watched sets with metadata. Its guarded inverse and startup recovery
verify both roots, including partial undo publication, before accepting a state.

Capabilities adds `folderReceipts:boolean`, `nativeFolderReceipts:boolean`,
`folderCollisionPolicies:['replace','keep-both','skip']`, and
`crossCollectionOperations:'all-authorized'|'stored-authorized'|'unavailable'`.
`all-authorized` means the native helper is available for authorized mixed/native
destinations; `stored-authorized` keeps stored-only transfers available when no
native helper is present; `unavailable` applies to a native source without the
helper.
Root availability, authorization, collision and CAS are checked on execution.

Native execution uses only `files_path_operations` and
`LocalFilesManager.recoverPathOperations`. Its primary key is the service item
receipt UUID; the version-2 plan links the public batch operationId and itemId,
indexed together. The batch's immutable item key resolves the receipt before
execution; a completed receipt is never rerun. Retry reconciles pending native
journals before changing retry policy. A rolled-back attempt has no committed
receipt and a new receipt UUID gives its retry a distinct retained-artifact path.

Relative artifacts live below
`.sulla-trash/.operations/<batchOperationId>/<itemId>/<receiptId>/`.
Plans are durable before publication; metadata, watched rows, public item receipt
and db-committed phase commit together. Recovery verifies committed metadata,
versions/revisions, watched rows, target fingerprints/hashes and retained stages
before accepting success. Lost COMMIT acknowledgement is resolved by that phase.
Source and displaced artifacts remain retained for undo; Replace also keeps the
displaced identity at its authorized recovery sibling with its history/grants.
Native Trash removes the original to quarantine before committing its tombstone
and removes its watched row. All configured mutation coordinators remain held
through the transaction and reconciliation.

Undo reauthorizes and CAS-checks metadata, then writes undo-planned and
undo-publishing phases in the same journal. Its metadata/receipt changes and
undo-db-committed phase are atomic; verified recovery marks undone. Directories
are created top-down, files published next, and emptied source directories
quarantined bottom-up. Empty-directory removal retains the exact inode and never
recursively deletes. Restoration atomically renames the retained inode back with
no replacement; retries recognize that same inode. New directories are staged
privately and their identity saved before publication. Unknown children or a
substituted identity block inversion. Deterministic rollback
artifact suffixes remain reachable from the plan.

Cancellation signals publication between leaves and rolls back the current item
before the durable cancelled flag is committed. If rollback cannot prove safety,
the item reports `recovery-required`; committed items remain committed. Private
stages left before their identity is saved are preserved, never guessed as owned.
Recovery artifacts have no automatic
purge/retention job in this change.

### Deployment dependency and legacy callers

Native mutations require Linux and executable
`/usr/local/bin/sulla-files-rename-noreplace`, built from
`scripts/rename-noreplace.c` by the service Dockerfile. The helper receives pinned
parent descriptors, uses renameat2(RENAME_NOREPLACE), and fsyncs both parents.
This source change requires rebuilding the service image; no helper compilation,
build, migration or runtime validation was performed by this worker.
Missing helper disables native batch capabilities (`native-helper-unavailable`)
and rejects native submissions with HTTP503. Legacy path move/copy and residency
evict/hydrate preflight before journal/residency writes. Coordinator publication,
staging and rollback preflight before filesystem changes. Existing link-based
eviction recovery and verified finalization do not require the helper; recovery
that needs rename preserves its journal/artifacts and reports failure until the
helper is restored. Helper disappearance or unsupported renameat2 after preflight
still requires recovery; availability is not a runtime durability certification.

### Trash Restore and receipt disposal continuation

`GET /v1/trash?collectionId=UUID` returns typed file and explicit-folder
tombstones. Every row has `kind`, its real database `id`, canonical `path`, the
decimal `operation_revision` as `revision`, and `currentTombstone`. A file
tombstone identifies the exact current deleted version and, when applicable, its
receipt/batch. A folder tombstone identifies the exact folder Trash receipt; an
empty folder never receives a fake file identity. `currentTombstone.undo` is
`available`, `invalidated`, `recovery-required`, or `unavailable`, and includes
the configured expiry when the collection has `retention_policy.trashDays`.

`POST /v1/trash/:id/restore` accepts the displayed `kind`, `expectedRevision`,
and `currentTombstone`. Native files require the displayed receipt. Folders
always require it. Restore locks and reauthorizes the exact current tombstone,
receipt, full folder subtree, watched rows, permissions, versions and revisions.
It applies only that receipt's inverse through `files_path_operations`; it never
invokes batch Undo or changes sibling batch items. Empty folders use the same
guarded inverse with zero file children. Metadata, history pointer, watched state,
receipt state and `undo-db-committed` phase commit together. A crash before that
commit rolls the inverse publication back; a lost commit acknowledgement is
resolved by `LocalFilesManager.recoverPathOperations` against the recorded inode,
hash, metadata and watched snapshots.

Trash receipts store an expiry derived only from configured `trashDays`; no
fallback duration is invented. Local maintenance invalidates expired receipt
Undo only when no affected file has active retention/record lock. Invalidation is
durable in the receipt and native path plan before artifact GC starts. GC unlinks
only exact recorded file fingerprints after hash verification and removes only
exact recorded empty-directory inodes. Unknown replacements, non-empty folders,
unavailable roots and active/recovery journals are preserved and reported.

`DELETE /v1/trash/:id/purge` accepts `kind`, the displayed `expectedRevision`
and `currentTombstone`, plus `invalidateUndo:true` when a current receipt remains
available. For `kind:'folder'`, `:id` is the real `file_folders.id` and
`currentTombstone` is the exact receipt returned by the listing. The service
locks and compares every receipt-recorded file/folder identity, path, revision
and current file tombstone, including the zero-file case; it invalidates only
that folder receipt and its child Trash receipts. Active retention, record
locks, links, unknown subtree changes, or path-journal recovery block metadata
disposal. Explicit invalidation and exact subtree metadata purge commit together;
exact retained-artifact and chunk GC follow. Full completion returns
`status:'purged'`, `kind`, the disposed `id`/`path`/`revision`,
`currentTombstone:null`, and the receipt state. Incomplete cleanup returns HTTP
202 `status:'recovery-required'`, `metadataPurged:true`, and truthful
`chunks`/`retainedArtifacts` states; it never claims preserved bytes were purged.
Remote purge uses `files_path_operations` as its sole recovery authority. It
durably records the exact collection/file/version/revision, watched hash,
fingerprint, source and private stage before moving bytes. The metadata deletion
transaction changes that same intent to `db-committed`; startup restores the
verified stage for any earlier state and permits GC only after the committed
state is corroborated by the exact purge tombstone and absence of live file/path
metadata. The final directory entry is identity-checked again while the verified
file remains pinned. A crash at any boundary therefore leaves either a guarded
rollback or a committed, discoverable GC stage; raw recursive deletion and a
parallel audit cleanup queue are not used.

## Main-only original reveal

Both POST `/v1/original-reveal/attest` and `/v1/original-reveal/redeem` require
desktop mode, the native `x-sulla-files-token` secret, and an owner/device
capability without agent/job/thread identity. The local secret alone is not
authorization. Responses are no-store. Neither tokens nor targets may be sent to
the renderer.

Attest accepts `{fileId,versionId?}`. After view/version authorization it returns
`{status:'attested',token,expiresAt,target}` or
`{status:'unavailable',code:'no-current-original'}` for a historical/deleted/stored
or otherwise unwatched original. Target is exactly
`{rootId,collectionId,relativePath,fileId,versionId,revision,hash,size,mtimeMs}`;
hash is SHA-256, size/mtimeMs are integer numbers, revision is a decimal string,
and expiresAt is epoch milliseconds. The signed opaque handle expires in 15s,
is principal/device-bound, and is consumed once; restart invalidates handles.

Main validates the active native root, canonical relative path, regular-file
identity, size, integer mtime and full hash. It then redeems `{token}` immediately
before reveal. Redemption reauthorizes current visibility and returns
`{status:'redeemed',target}` only for exact target equality, otherwise HTTP409.
Main compares the targets and revalidates its pinned filesystem identity before
calling showItemInFolder. No absolute host path is provided by Files.

Errors: HTTP401 unauthorized; HTTP403 original-forbidden; HTTP404
original-not-found; HTTP409 original-changed, original-unavailable, or
original-attestation-invalid; HTTP429 original-reveal-busy. Auth errors are fatal
and must not trigger a cache fallback. Only the explicit unavailable result permits
the separately authorized downloaded-copy path. Main/renderer integration belongs
to the parent and is not changed by this service PR.

The older foundation notes below describe the pre-028 implementation. Their native
and folder limitations are superseded by the explicit extension contract above;
their transaction, authorization and file-copy rules still apply.

Canonical exported types: `src/databaseOperationBatches.ts`, with file snapshots
from `src/databaseOperations.ts`. This extends the existing endpoint; it does not
add a duplicate mutation API. Apply 025_database_operation_receipts and
027_database_operation_batches through normal service migration before enabling.

## HTTP routes

- GET /v1/database-file-operations/capabilities?collectionId=UUID:
  returns the capability fields above. Missing route on an older service means
  unsupported. Discovery requires current edit access.
- GET /v1/database-file-operations/folder-state?collectionId=UUID&path=canonical:
  returns `{collectionId,path,folderId?,revision?,subtreeSignature}` after
  authorizing and snapshotting the exact stored/native subtree. Renderer code
  acquires this immediately before submitting a cross-collection folder item or
  folder Replace CAS.
- POST /v1/database-file-operations: DatabaseBatchRequest; HTTP 202 durable batch,
  returned before background processing starts. Legacy single-item input is
  accepted but now also returns a batch.
- GET /v1/database-file-operations/:operationId: HTTP 200 DatabaseBatchReceipt.
- POST /v1/database-file-operations/:operationId/cancel: same receipt shape.
- POST /v1/database-file-operations/:operationId/retry: DatabaseRetryRequest,
  same receipt shape before resumed processing starts.
- POST /v1/database-file-operations/:operationId/undo: same receipt shape after
  reverse-order inverse attempts. Individual failures remain visible.
- GET /v1/folders?collectionId=UUID: string[] of authorized explicit folder paths,
  matching PR1230. No placeholder files.

## Exact adapter types

```ts
type DatabaseCollisionPolicy = 'replace' | 'keep-both' | 'skip';
type DatabaseBatchState = 'pending' | 'completed' | 'partial' |
  'failed' | 'cancelled' | 'undone';
type DatabaseItemState = 'pending' | 'completed' | 'skipped' |
  'failed' | 'cancelled' | 'undone';
interface DatabaseOperationState {
  collectionId?: string; fileId: string; path: string; versionId: string;
  revision: string; deleted: boolean;
}
interface DatabaseFolderState {
  collectionId?: string; folderId?: string; path: string; revision?: string;
  subtreeSignature?: string;
}
interface DatabaseBatchItem {
  itemId: string;
  action: 'move' | 'copy' | 'rename' | 'trash' | 'create-folder';
  fileId?: string; expectedVersionId?: string; expectedRevision?: string;
  targetPath?: string; targetCollectionId?: string;
  sourceSubtreeSignature?: string;
  collisionPolicy?: DatabaseCollisionPolicy;
  expectedDestination?: DatabaseOperationState | DatabaseFolderState;
}
interface DatabaseBatchRequest {
  idempotencyKey: string; collectionId: string;
  items: DatabaseBatchItem[];
}
interface DatabaseRetryRequest {
  items?: {
    itemId: string; collisionPolicy?: DatabaseCollisionPolicy;
    expectedDestination?: DatabaseOperationState;
  }[];
}
interface DatabaseItemError {
  status: number; code: string; message: string;
  destination?: DatabaseOperationState;
}
interface DatabaseBatchItemReceipt {
  itemId: string; action: DatabaseBatchItem['action'];
  state: DatabaseItemState; receiptId: string | null;
  before: DatabaseOperationState | null;
  after: DatabaseOperationState | DatabaseFolderState | null;
  displacedBefore?: DatabaseOperationState;
  displacedAfter?: DatabaseOperationState;
  error: DatabaseItemError | null;
  undoSupported: boolean; retryable: boolean;
}
interface DatabaseBatchReceipt {
  operationId: string; collectionId: string; state: DatabaseBatchState;
  cancelRequested: boolean; undoSupported: boolean; retryable: boolean;
  createdAt: string; updatedAt: string;
  items: DatabaseBatchItemReceipt[];
}
```

All IDs are UUIDs. Supply 1–250 ordered items with unique itemId values.
File actions require fileId, expectedVersionId and expectedRevision. Listing/detail
already return operation_revision as a decimal string; adapters map it to
operationRevision without converting bigint to number. Move/copy/rename require
a canonical relative targetPath. Trash forbids destination/collision fields.
Create-folder requires targetPath and optionally keep-both/skip; no Replace.

Submission keys are scoped to authenticated user/device/agent/job/thread identity.
Identical replay returns the existing batch; a changed payload returns HTTP409
idempotency-conflict. After an ambiguous HTTP result, replay the original key and
payload. Internal per-item keys and receipt IDs are service-generated. The initial
request remains immutable; retry policies are stored separately.

Omit retry items to resume pending/failed/cancelled items unchanged. An explicit
array selects only those items. Completed/skipped/undone items cannot be rerun or
overridden. Apply All expands to explicit item overrides; Replace needs a separately
acknowledged destination snapshot for EACH item. Source CAS never silently refreshes:
a changed source requires a new operation.

Destination collisions return failed items with error.status=409 and
error.code='destination-conflict'. Exact destination snapshots are included only
after edit authorization. Folder/prefix collisions can lack a destination snapshot;
do not offer Replace then. Other CAS/race errors use state-conflict. Request errors
use HTTP status plus { error: string, code: string }. Native-root submission returns
HTTP422 native-custody-required. Never silently fall back after an ambiguous request.

## Atomicity, cancellation and recovery

The batch header is durable before work starts. Each successful/skipped item receipt,
mutation, journal/audit and batch timestamp commit together. Failure bookkeeping
follows rollback and checks for a committed receipt first, including after an
ambiguous COMMIT response. A crash before error bookkeeping leaves a pending item
safe to resume. No startup worker retains old authorization: explicit retry obtains
fresh membership and resumes uncommitted items. Pending does not promise a running
process. Polling does not acquire batch row write locks. Cancel waits only for the
current metadata transaction and stops subsequent items; committed work remains.

Undo first stops forward execution, then attempts completed items in reverse order.
It is not whole-batch rollback. Successful inverses remain committed if another
fails. Failed inverses retain their completed state with error information.

External identity membership queries run before transactions and refresh for each
attempted item. Local ACL/protected-file/native-root/CAS decisions are rechecked
inside SERIALIZABLE transactions. Namespace triggers make legacy path writers
participate in the per-collection advisory-lock protocol. No service-wide files
table lock spans network/content operations; new item transactions only manipulate
database metadata. Lock/serialization/deadlock conflicts fail without automatic
retry. External membership revocation is not atomically coupled to Files; the
prepared membership is the authorization snapshot for that item.

## Copy, Replace and guarded inverses

Copy references immutable manifests/chunks and increments refcounts, including
remote key-context records. It preserves current/published visibility, lifecycle
policy and direct grants. Original history is unchanged; historical versions and
public-link bearer tokens are not duplicated into the new identity. Moves/copies
across inherited folder/public-link audience boundaries are rejected.

Replace CAS-checks the displayed destination identity/version/revision. The displaced
file moves to a unique .replaced-<receipt UUID>-<name> sibling, preserving its ID,
history, publication and direct grants. It remains a real visible recovery file.
The incoming identity occupies the requested path. Undo guards both identities;
changing the recovery file invalidates it. Copy undo moves the copy into Trash at
a unique .undone-<receipt UUID> path, preserving history/chunks. No inverse purges.

Semantic revisions and permission/public-link signatures guard undo. Indexing-only
fields do not advance revision; file/lifecycle/path/expiry and version-publication
changes do. Empty-folder undo requires its same ID/revision and no children/grants.
It deletes only the created metadata row.

Folder schema reconciles 026_stored_folders from feat/files-fuse-proof:
file_folders(collection_id,path,created_by_type,created_by_id,created_at,updated_at).
027 adds folder identity/revision. When integrating PR1230, keep its unchanged 026
before 027; do not create a competing folder table.

## Native boundary and outstanding acceptance

Folder move/copy/trash remain legacy completion-only operations. Do not invent file
IDs for folders or advertise receipt/undo/cancel/retry for those paths. This database
slice does not complete all 14 Explorer features or native custody undo.

Legacy native Trash/restore retain their old metadata-only semantics, now with locked
current tombstone ancestry. They do not issue native receipts or promise local
filesystem publication/inversion. New receipts reject tracked-root collections and
watched identities even if temporarily detached.

Native follow-up must extend files_path_operations and FilesMutationCoordinator:
persist root identities/fingerprints/displaced artifacts/inverse plans; validate
permission and CAS under custody; commit user receipts with metadata; recover
ambiguous publication/commit before retry; run inverse publication/quarantine
through that coordinator. Metadata-only inversion or direct unlink is insufficient.

Validation: source/SQL/caller review and git diff --check only. No production builds,
lint, typechecks, tests, installs, migrations, service changes, host commands or
private-data reads. Runtime PostgreSQL and integrated adapter/browser acceptance
remain parent verification work.

## Version-checked content writes

An ordinary replacement needs the version that the replacement was based on,
not the version visible when the request is sent. Send `baseVersionId` with
`PUT /v1/files/upload` and `expectedVersionId` with `POST /v1/agent-files`.
Omit the field for a new path. If an existing-file write has no base, it is
refused (428); an obsolete base is a conflict (409). Reopen or reread the new
version and reapply the intended change. Do not resend the old bytes with a
fresh token. Use the File Manager's explicit Replace or Restore for those
operations; they are not ordinary uploads.

For appending notes, use `sulla files/append '{"path":"Projects/example/NOTES.md","text":"New note\n"}'`.
It adds exactly the supplied text, including any newline, to the current UTF-8
content under the same CAS. It rereads and reapplies the suffix on conflicts.
A lost response after an ambiguous network error is not a receipt: check the
file before issuing another append. If the server loses its commit response, it returns `APPEND_OUTCOME_UNKNOWN`; the tool explicitly warns against a blind retry. The append API does not yet offer request deduplication. Do not use a read-plus-full-write or shell
redirection for shared-file appends.

The mount pins the base for each open handle. Configure editors that save via
temporary file + rename-over to save in place on the mount, or use the Files
editor (open the document in Files and use its version-aware Save or live editor): a POSIX rename does not provide the destination edit base, so the
mount refuses it and leaves the temporary file intact. Changes that depend on
a prior read must keep their original editing session or use a version-checked
API; a separate new open alone cannot carry that intent.

Release both Files API and FUSE revisions together. Verify the API SHA and FUSE
SHA independently in `packaging/bundled-images.yaml` and in the running image
identities after integration. Do not infer deployed behavior from a Desktop
commit alone. The new mount checks for `strictContentCas` before writable opens and commits
only to CAS-specific URLs an old service does not accept. An old mount against
the corrected API can receive 428 on replace, truncate or metadata updates.
Old mount + old API remain unprotected: roll out the server first, then the mount.
Virtual folder metadata YAML is read-only until aggregate edits can commit as one
revision-checked transaction. Single xattr changes still use per-row CAS.
