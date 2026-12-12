// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import type { MultiDomainObservationCommittedSource } from '../MultiDomainObservationContracts';
import { MultiDomainObservationValidator } from '../MultiDomainObservationValidator';
import type {
  CompletedTurnProofIdentity,
  CompletedTurnProofReceipt,
  CompletedTurnProofReceiptReadPort,
  CompletedTurnProofRepositoryPort,
  CompletedTurnProofSourceReadPort,
  VerifiedCompletedTurnProof,
} from './CompletedTurnProofContracts';

const proofIssuer = Symbol('CompletedTurnProofRepository');

/** A process-local proof value; only this repository can issue one. */
export class CompletedTurnProof implements VerifiedCompletedTurnProof {
  readonly identity: CompletedTurnProofIdentity;
  readonly receipt: CompletedTurnProofReceipt;
  readonly source: MultiDomainObservationCommittedSource;

  constructor(
    issuer: symbol,
    identity: CompletedTurnProofIdentity,
    receipt: CompletedTurnProofReceipt,
    source: MultiDomainObservationCommittedSource,
  ) {
    if (issuer !== proofIssuer) throw new Error('Completed turn proofs can only be issued by their repository');
    this.identity = Object.freeze({ ...identity });
    this.receipt = Object.freeze({ ...receipt });
    this.source = this.freezeSource(source);
    Object.freeze(this);
  }

  private freezeSource(source: MultiDomainObservationCommittedSource): MultiDomainObservationCommittedSource {
    return Object.freeze({
      ...source,
      actor: Object.freeze({ ...source.actor }),
      scopes: Object.freeze(source.scopes.map(scope => Object.freeze({ ...scope }))),
      evidence: Object.freeze(source.evidence.map(item => Object.freeze({ ...item }))),
      eligibility: Object.freeze({ ...source.eligibility }),
    });
  }
}

/**
 * Resolves proof only from an authoritative persisted receipt and the matching
 * trusted committed-source adapter. This class has no write or receipt-issue
 * operation; until a canonical producer/reader is wired, use the inert port.
 */
export class CompletedTurnProofRepository implements CompletedTurnProofRepositoryPort {
  constructor(
    private readonly receipts: CompletedTurnProofReceiptReadPort,
    private readonly sources: CompletedTurnProofSourceReadPort,
    private readonly validator: MultiDomainObservationValidator = new MultiDomainObservationValidator(),
  ) {}

  async resolve(identity: CompletedTurnProofIdentity, signal?: AbortSignal): Promise<CompletedTurnProof | null> {
    if (!this.isIdentity(identity) || signal?.aborted) return null;
    const lookup = Object.freeze({ threadId: identity.threadId, turnId: identity.turnId, runId: identity.runId });

    try {
      const rows = await this.receipts.readForTurn(lookup, signal);
      // Multiple rows for one identity are ambiguous, even if the rows appear equal.
      if (signal?.aborted || !Array.isArray(rows) || rows.length !== 1) return null;
      const receipt = this.readReceipt(rows[0], lookup);
      if (!receipt) return null;

      const source = await this.sources.resolveCommittedSuccessfulSource(receipt.sourceId, signal);
      if (signal?.aborted || !source) return null;
      this.validator.validateSource(receipt.sourceId, source);
      const proof = new CompletedTurnProof(proofIssuer, lookup, receipt, source);
      if (proof.source.threadId !== lookup.threadId || proof.source.turnId !== lookup.turnId) return null;
      if (this.sourceManifestSha256(proof.source) !== receipt.sourceManifestSha256) return null;

      const revocation = await this.sources.resolveCommittedRevocation(receipt.sourceId, signal);
      if (signal?.aborted || revocation) return null;
      return proof;
    } catch {
      // A lookup, source read, validation, or revocation check that fails cannot prove success.
      return null;
    }
  }

  private isIdentity(value: unknown): value is CompletedTurnProofIdentity {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const identity = value as Record<string, unknown>;
    return this.isIdentifier(identity.threadId) && this.isIdentifier(identity.turnId) && this.isIdentifier(identity.runId);
  }

  private readReceipt(value: unknown, identity: CompletedTurnProofIdentity): CompletedTurnProofReceipt | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const receipt = value as Record<string, unknown>;
    if (receipt.outcome !== 'completed_success'
      || receipt.threadId !== identity.threadId
      || receipt.turnId !== identity.turnId
      || receipt.runId !== identity.runId) return null;

    const fields = [
      receipt.receiptId, receipt.replyMessageId, receipt.replyRevision, receipt.sourceId,
    ];
    if (!fields.every(field => this.isIdentifier(field))) return null;
    if (!this.isSha256(receipt.replySha256) || !this.isSha256(receipt.sourceManifestSha256)) return null;
    if (!this.isCanonicalUtc(receipt.committedAt)) return null;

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
      sourceManifestSha256: receipt.sourceManifestSha256 as string,
      committedAt: receipt.committedAt as string,
    });
  }

  /** Mirrors the writer's persisted source manifest: evidence content is never hashed or copied into the receipt. */
  private sourceManifestSha256(source: MultiDomainObservationCommittedSource): string {
    const scopes = source.scopes.map(scope => ({
      subjectId: scope.subjectId,
      agentId: scope.agentId,
      workspaceId: scope.workspaceId ?? null,
      authEpoch: scope.authEpoch,
      authorityRef: scope.authorityRef,
    })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    const evidence = source.evidence.map(item => ({
      id: item.id,
      sourceId: item.sourceId,
      reference: item.reference,
      sha256: item.sha256.toLowerCase(),
      originRole: item.originRole,
      verified: item.verified,
    })).sort((left, right) => left.id.localeCompare(right.id));
    const manifest = {
      sourceId: source.sourceId,
      sourceKind: source.sourceKind,
      threadId: source.threadId,
      turnId: source.turnId,
      actor: { id: source.actor.id, label: source.actor.label },
      committedAt: source.committedAt,
      eligibility: {
        committed: source.eligibility.committed,
        successful: source.eligibility.successful,
        finalUserTurn: source.eligibility.finalUserTurn,
        analyzableUserInput: source.eligibility.analyzableUserInput,
        includeObservations: source.eligibility.includeObservations,
        workflowExcluded: source.eligibility.workflowExcluded,
        supportSessionExcluded: source.eligibility.supportSessionExcluded,
        intermediateTurn: source.eligibility.intermediateTurn,
        toolOnly: source.eligibility.toolOnly,
        retryOnly: source.eligibility.retryOnly,
        aborted: source.eligibility.aborted,
        compactionOnly: source.eligibility.compactionOnly,
      },
      scopes,
      evidence,
    };
    return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  }

  private isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
  }

  private isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  }

  private isCanonicalUtc(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) && new Date(parsed).toISOString() === value;
  }
}
