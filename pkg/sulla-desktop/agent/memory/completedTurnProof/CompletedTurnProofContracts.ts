// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Server-owned identity for exactly one completed execution attempt. */
export interface CompletedTurnProofIdentity {
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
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
export interface CompletedTurnProofReceipt {
  readonly receiptId: string;
  readonly outcome: 'completed_success';
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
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

/**
 * Read-only access to the canonical receipt store. Implementations must query
 * by the full identity and return every exact match; they must not synthesize
 * receipts from graph events, logs, renderer state, or arbitrary JSON. A
 * receipt is authoritative only when this port is backed by a server-owned
 * durable issuer/store with the atomic commit invariant above.
 */
export interface CompletedTurnProofReceiptReadPort {
  readForTurn(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<readonly unknown[]>;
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
  | 'receipt_invalid';

export type CompletedTurnProofResolution =
  | { readonly ok: true; readonly proof: VerifiedCompletedTurnProof }
  | { readonly ok: false; readonly code: CompletedTurnProofFailureCode };

export interface CompletedTurnProofRepositoryPort {
  resolve(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<CompletedTurnProofResolution>;
}
