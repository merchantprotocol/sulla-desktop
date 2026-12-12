// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Server-owned identity for exactly one completed execution attempt. */
export interface CompletedTurnProofIdentity {
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly attempt: number;
  readonly streamId: string;
}

/**
 * A persisted success receipt, not a renderer offer or a caller-created proof.
 * The authoritative producer must commit this receipt atomically with the final
 * reply and the exact durable source/evidence revisions it names.
 *
 * Fields intentionally contain identifiers and digests only. authorityRef
 * and grantVersion are opaque references to an already-existing server
 * authorization; they are not permissions, scope, or an auth epoch.
 */
export interface CompletedTurnProofReceipt extends CompletedTurnProofIdentity {
  readonly receiptId: string;
  readonly outcome: 'completed_success';
  readonly replyMessageId: string;
  readonly replyRevision: string;
  readonly replySha256: string;
  readonly sourceId: string;
  readonly sourceRevision: string;
  /** Digest of the exact persisted source revision/manifest. */
  readonly sourceManifestSha256: string;
  /** Digest of the exact durable evidence identifiers, revisions, and hashes. */
  readonly evidenceManifestSha256: string;
  /** Opaque identifier from the existing authoritative grant store. */
  readonly authorityRef: string;
  /** Canonical non-negative decimal version; live grant fencing belongs to the writer. */
  readonly grantVersion: string;
  readonly committedAt: string;
}

export interface PersistedFinalReply extends CompletedTurnProofIdentity {
  readonly messageId: string;
  readonly revision: string;
  /** Digest derived from independently read persisted reply bytes. */
  readonly sha256: string;
}

export interface PersistedCompletionSource extends CompletedTurnProofIdentity {
  readonly sourceId: string;
  readonly revision: string;
  readonly manifestSha256: string;
  /** Derived from the durable evidence revisions and hashes, not the receipt. */
  readonly evidenceManifestSha256: string;
}

export interface CurrentCompletionAuthorization {
  readonly authorityRef: string;
  readonly grantVersion: string;
}

export interface CompletedTurnProofSnapshot {
  readonly receipts: readonly unknown[];
  readonly finalReplies: readonly PersistedFinalReply[];
  readonly sources: readonly PersistedCompletionSource[];
  readonly authorizations: readonly CurrentCompletionAuthorization[];
}

/**
 * Server-only port. Read one consistent committed view keyed by the entire
 * attempt. Derive projections independently of the receipt: the current
 * durable final reply and non-revoked source/evidence; and a current grant
 * independently resolved for this attempt's server-owned scope. Return all
 * matches, never arbitrarily choose one. Missing/changed/revoked records must
 * not be masked by looking up historical revisions named by the receipt.
 *
 * A compatible producer must lock/revalidate that same grant and commit the
 * reply, source, evidence and receipt in one transaction or persist no receipt.
 * No production implementation exists here. Never back this port with graph
 * checkpoints, renderer deltas or with possession of an authority reference.
 */
export interface CompletedTurnProofReceiptReadPort {
  readSnapshotForAttempt(
    identity: CompletedTurnProofIdentity, signal?: AbortSignal,
  ): Promise<CompletedTurnProofSnapshot>;
}

export interface VerifiedCompletedTurnProof {
  readonly identity: CompletedTurnProofIdentity;
  readonly receipt: CompletedTurnProofReceipt;
}

export type CompletedTurnProofFailureCode =
  | 'invalid_identity'
  | 'aborted'
  | 'not_configured'
  | 'receipt_unavailable'
  | 'receipt_missing'
  | 'receipt_ambiguous'
  | 'receipt_invalid'
  | 'binding_unverified';

export type CompletedTurnProofResolution =
  | { readonly ok: true; readonly proof: VerifiedCompletedTurnProof }
  | { readonly ok: false; readonly code: CompletedTurnProofFailureCode };

export interface CompletedTurnProofRepositoryPort {
  resolve(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<CompletedTurnProofResolution>;
}
