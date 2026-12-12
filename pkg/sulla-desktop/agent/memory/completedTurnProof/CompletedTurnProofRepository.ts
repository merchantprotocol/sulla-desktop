// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  CompletedTurnProofFailureCode,
  CompletedTurnProofIdentity,
  CompletedTurnProofReceipt,
  CompletedTurnProofReceiptReadPort,
  CompletedTurnProofRepositoryPort,
  CompletedTurnProofResolution,
  CompletedTurnProofSnapshot,
  VerifiedCompletedTurnProof,
} from './CompletedTurnProofContracts';

const proofIssuer = Symbol('CompletedTurnProofRepository');

/** A process-local immutable projection of one canonical persisted receipt. */
export class CompletedTurnProof implements VerifiedCompletedTurnProof {
  readonly identity: CompletedTurnProofIdentity;
  readonly receipt: CompletedTurnProofReceipt;

  constructor(
    issuer: typeof proofIssuer,
    identity: CompletedTurnProofIdentity,
    receipt: CompletedTurnProofReceipt,
  ) {
    if (issuer !== proofIssuer) throw new Error('Completed turn proofs can only be issued by their repository');
    this.identity = Object.freeze({ ...identity });
    this.receipt = Object.freeze({ ...receipt });
    Object.freeze(this);
  }
}

/**
 * Verifies receipt bindings in one committed view. This is not a permission
 * check for a subsequent write: the writer must still fence its own commit.
 * Until a canonical server adapter exists, only the inert port is safe.
 */
export class CompletedTurnProofRepository implements CompletedTurnProofRepositoryPort {
  constructor(private readonly receipts: CompletedTurnProofReceiptReadPort) {}

  async resolve(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<CompletedTurnProofResolution> {
    try {
      if (!this.isIdentity(identity)) return this.failure('invalid_identity');
      if (signal?.aborted) return this.failure('aborted');

      const lookup = Object.freeze({
        threadId: identity.threadId,
        turnId: identity.turnId,
        runId: identity.runId,
        attempt: identity.attempt,
        streamId: identity.streamId,
      });
      const snapshot = await this.receipts.readSnapshotForAttempt(lookup, signal);
      const rows = snapshot?.receipts;
      if (signal?.aborted) return this.failure('aborted');
      if (!Array.isArray(rows)) return this.failure('receipt_invalid');
      if (rows.length === 0) return this.failure('receipt_missing');
      if (rows.length !== 1) return this.failure('receipt_ambiguous');

      const receipt = this.readReceipt(rows[0], lookup);
      if (!receipt) return this.failure('receipt_invalid');
      if (!this.matchesPersistedBinding(snapshot, receipt)) return this.failure('binding_unverified');

      return Object.freeze({
        ok: true,
        proof: new CompletedTurnProof(proofIssuer, lookup, receipt),
      });
    } catch {
      return this.failure(signal?.aborted ? 'aborted' : 'receipt_unavailable');
    }
  }

  private failure(code: CompletedTurnProofFailureCode): CompletedTurnProofResolution {
    return Object.freeze({ ok: false, code });
  }

  private isIdentity(value: unknown): value is CompletedTurnProofIdentity {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const identity = value as Record<string, unknown>;
    return this.isIdentifier(identity.threadId)
      && this.isIdentifier(identity.turnId)
      && this.isIdentifier(identity.runId)
      && typeof identity.attempt === 'number'
      && Number.isSafeInteger(identity.attempt)
      && identity.attempt >= 0
      && this.isIdentifier(identity.streamId);
  }

  private readReceipt(
    value: unknown,
    identity: CompletedTurnProofIdentity,
  ): CompletedTurnProofReceipt | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const receipt = value as Record<string, unknown>;
    if (receipt.outcome !== 'completed_success' || !this.matchesAttempt(receipt, identity)) return null;

    const identifiers = [
      receipt.receiptId,
      receipt.replyMessageId,
      receipt.replyRevision,
      receipt.sourceId,
      receipt.sourceRevision,
      receipt.authorityRef,
    ];
    if (!identifiers.every(field => this.isIdentifier(field))) return null;
    if (!this.isSha256(receipt.replySha256)
      || !this.isSha256(receipt.sourceManifestSha256)
      || !this.isSha256(receipt.evidenceManifestSha256)) return null;
    if (!this.isGrantVersion(receipt.grantVersion) || !this.isCanonicalUtc(receipt.committedAt)) return null;

    return Object.freeze({
      receiptId: receipt.receiptId as string,
      outcome: 'completed_success',
      ...identity,
      replyMessageId: receipt.replyMessageId as string,
      replyRevision: receipt.replyRevision as string,
      replySha256: receipt.replySha256 as string,
      sourceId: receipt.sourceId as string,
      sourceRevision: receipt.sourceRevision as string,
      sourceManifestSha256: receipt.sourceManifestSha256 as string,
      evidenceManifestSha256: receipt.evidenceManifestSha256 as string,
      authorityRef: receipt.authorityRef as string,
      grantVersion: receipt.grantVersion as string,
      committedAt: receipt.committedAt as string,
    });
  }

  private matchesAttempt(value: unknown, identity: CompletedTurnProofIdentity): boolean {
    return this.isIdentity(value)
      && value.threadId === identity.threadId
      && value.turnId === identity.turnId
      && value.runId === identity.runId
      && value.attempt === identity.attempt
      && value.streamId === identity.streamId;
  }

  private matchesPersistedBinding(snapshot: CompletedTurnProofSnapshot, receipt: CompletedTurnProofReceipt): boolean {
    const reply = this.only(snapshot.finalReplies);
    const source = this.only(snapshot.sources);
    const authorization = this.only(snapshot.authorizations);
    return !!reply && this.matchesAttempt(reply, receipt)
      && reply.messageId === receipt.replyMessageId
      && reply.revision === receipt.replyRevision
      && reply.sha256 === receipt.replySha256
      && !!source && this.matchesAttempt(source, receipt)
      && source.sourceId === receipt.sourceId
      && source.revision === receipt.sourceRevision
      && source.manifestSha256 === receipt.sourceManifestSha256
      && source.evidenceManifestSha256 === receipt.evidenceManifestSha256
      && !!authorization && authorization.authorityRef === receipt.authorityRef
      && authorization.grantVersion === receipt.grantVersion;
  }

  private only<T>(rows: readonly T[]): T | undefined {
    return Array.isArray(rows) && rows.length === 1 ? rows[0] : undefined;
  }

  private isIdentifier(value: unknown): value is string {
    return typeof value === 'string'
      && value.length > 0
      && value.length <= 512
      && value === value.trim()
      && !/[\u0000-\u001f\u007f]/.test(value);
  }

  private isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  }

  private isGrantVersion(value: unknown): value is string {
    return typeof value === 'string' && /^(0|[1-9][0-9]{0,127})$/.test(value);
  }

  private isCanonicalUtc(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
  }
}
