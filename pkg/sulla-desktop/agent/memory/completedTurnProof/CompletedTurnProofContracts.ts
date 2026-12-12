// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationCommittedSourcePort,
} from '../MultiDomainObservationContracts';

/** Server-owned identity for one execution attempt, never renderer-supplied evidence. */
export interface CompletedTurnProofIdentity {
  readonly threadId: string;
  readonly turnId: string;
  readonly runId: string;
}

/**
 * A durable receipt row. Its existence means the transaction that stored the
 * final reply, committed source manifest and current grant also committed.
 * There is intentionally no caller-provided `success` boolean or JSON offer.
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
  /** Hash of the exact persisted source, evidence locators/hashes, and grant manifest. */
  readonly sourceManifestSha256: string;
  readonly committedAt: string;
}

/**
 * Read-only access to committed receipt rows. Implementations must query the
 * authoritative store by exact identity and return every match; they must not
 * synthesize receipts from graph events, logs, renderer state, or caller JSON.
 * The row is written only in the transaction that commits final reply,
 * committed source/evidence, and its current authority grant. An empty or
 * ambiguous result fails closed.
 */
export interface CompletedTurnProofReceiptReadPort {
  readForTurn(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<readonly unknown[]>;
}

/** Reuse the existing trusted memory-source port without widening its authority. */
export type CompletedTurnProofSourceReadPort = MultiDomainObservationCommittedSourcePort;

/** Opaque result issued only after receipt and committed-source cross-checks. */
export interface VerifiedCompletedTurnProof {
  readonly identity: CompletedTurnProofIdentity;
  readonly receipt: CompletedTurnProofReceipt;
  /** Evidence content is loaded transiently from the trusted source reader; it is not part of the receipt. */
  readonly source: MultiDomainObservationCommittedSource;
}

export interface CompletedTurnProofRepositoryPort {
  resolve(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<VerifiedCompletedTurnProof | null>;
}
