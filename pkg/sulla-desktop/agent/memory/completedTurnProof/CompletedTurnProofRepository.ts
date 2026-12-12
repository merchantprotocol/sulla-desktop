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
 * Reads and structurally validates persisted success receipts. This repository
 * cannot create receipts, inspect renderer offers, resolve source content, or
 * recheck a live grant. Its receipt port must be an authoritative server-side
 * read adapter; the inert repository is the only safe default until that
 * canonical issuer and store exist. The downstream writer separately locks
 * and verifies the current grant/version before applying observations.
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
      });
      const rows = await this.receipts.readForTurn(lookup, signal);
      if (signal?.aborted) return this.failure('aborted');
      if (!Array.isArray(rows)) return this.failure('receipt_invalid');
      if (rows.length === 0) return this.failure('receipt_missing');
      if (rows.length !== 1) return this.failure('receipt_ambiguous');

      const receipt = this.readReceipt(rows[0], lookup);
      if (!receipt) return this.failure('receipt_invalid');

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
      && this.isIdentifier(identity.runId);
  }

  private readReceipt(
    value: unknown,
    identity: CompletedTurnProofIdentity,
  ): CompletedTurnProofReceipt | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const receipt = value as Record<string, unknown>;
    if (receipt.outcome !== 'completed_success'
      || receipt.threadId !== identity.threadId
      || receipt.turnId !== identity.turnId
      || receipt.runId !== identity.runId) return null;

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
      threadId: identity.threadId,
      turnId: identity.turnId,
      runId: identity.runId,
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
