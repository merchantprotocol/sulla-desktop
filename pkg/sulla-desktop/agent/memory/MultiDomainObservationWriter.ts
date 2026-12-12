// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash, randomUUID } from 'node:crypto';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationCommittedSourcePort,
  MultiDomainObservationEnqueueResult,
  MultiDomainObservationProcessResult,
  MultiDomainObservationProposal,
  MultiDomainObservationExtractor,
} from './MultiDomainObservationContracts';
import {
  MultiDomainObservationValidationError,
  MultiDomainObservationValidator,
} from './MultiDomainObservationValidator';
import {
  MultiDomainObservationRepository,
  MultiDomainObservationRepositoryError,
  type MultiDomainObservationLease,
  type MultiDomainObservationStoredProposal,
} from '../database/repositories/MultiDomainObservationRepository';

/** Durable enqueue and background worker coordinator. It is intentionally not registered in the live runtime. */
export class MultiDomainObservationWriter {
  static readonly LEASE_MS = 5 * 60_000;

  constructor(
    private readonly repository: MultiDomainObservationRepository,
    private readonly sourcePort: MultiDomainObservationCommittedSourcePort,
    private readonly extractor: MultiDomainObservationExtractor,
    private readonly validator: MultiDomainObservationValidator = new MultiDomainObservationValidator(),
    private readonly now: () => Date = () => new Date(),
    private readonly createId: () => string = randomUUID,
  ) {}

  /** Enqueue is storage-only: it verifies a committed final user turn and never invokes the model extractor. */
  async enqueueCommittedSource(
    sourceId: string,
    ingestKey: string,
    signal?: AbortSignal,
  ): Promise<MultiDomainObservationEnqueueResult> {
    this.assertNotAborted(signal);
    const source = await this.sourcePort.resolveCommittedSuccessfulSource(sourceId, signal);
    if (!source) throw new MultiDomainObservationValidationError('source_not_found', 'No committed successful final user turn exists for this source id');
    this.validator.validateSource(sourceId, source);
    const sourceHash = this.sourceHash(source);
    return this.repository.enqueue(source, sourceHash, ingestKey);
  }

  /** Worker entrypoint. Call only from a background worker, never from a user-response path. */
  async processNext(workerId: string, signal?: AbortSignal): Promise<MultiDomainObservationProcessResult> {
    const lease = await this.repository.claimNext(workerId, MultiDomainObservationWriter.LEASE_MS);
    if (!lease) return { status: 'idle' };
    try {
      return await this.processLease(lease, signal);
    } catch (error) {
      const retryable = this.isRetryable(error);
      const code = this.errorCode(error);
      const delayMs = Math.min(60 * 60_000, 30_000 * (2 ** Math.max(0, lease.attemptCount - 1)));
      const retryAt = new Date(this.now().getTime() + delayMs);
      const status = await this.repository.fail(lease, { retryable, code, retryAt });
      return { status, jobId: lease.jobId };
    }
  }

  /** Durable source revocation emits ordered tombstones for every claim that ever depended on the source. */
  async revokeCommittedSource(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<{ revoked: boolean; tombstones: number }> {
    this.assertNotAborted(signal);
    const revocation = await this.sourcePort.resolveCommittedRevocation(sourceId, signal);
    if (!revocation) return { revoked: false, tombstones: 0 };
    this.validator.validateRevocation(sourceId, revocation);
    const result = await this.repository.revokeSource(revocation);
    return { revoked: !result.duplicate, tombstones: result.tombstones };
  }

  private async processLease(lease: MultiDomainObservationLease, signal?: AbortSignal): Promise<MultiDomainObservationProcessResult> {
    this.assertNotAborted(signal);
    const source = await this.sourcePort.resolveCommittedSuccessfulSource(lease.sourceId, signal);
    if (!source) throw new MultiDomainObservationValidationError('source_not_found', 'Committed source proof is no longer available');
    this.validator.validateSource(lease.sourceId, source);
    if (this.sourceHash(source) !== lease.sourceHash) {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Committed source manifest changed after enqueue', false);
    }

    let checkpoint = lease.checkpoint;
    if (checkpoint.phase === 'pending') {
      this.assertNotAborted(signal);
      const extracted = await this.extractor.extract(source, signal);
      const proposals = this.validator.validateProposals(source, extracted);
      const plan = await this.buildPlan(proposals);
      if (!await this.repository.renewLease(lease, MultiDomainObservationWriter.LEASE_MS)) {
        return { status: 'lease-lost', jobId: lease.jobId };
      }
      checkpoint = await this.repository.saveExtractionPlan(lease, this.extractor.version, plan);
    }

    const persisted = checkpoint.proposals ?? [];
    for (let index = checkpoint.nextIndex; index < persisted.length; index++) {
      this.assertNotAborted(signal);
      if (!await this.repository.renewLease(lease, MultiDomainObservationWriter.LEASE_MS)) {
        return { status: 'lease-lost', jobId: lease.jobId };
      }
      await this.repository.applyAndAdvance(lease, index, persisted[index]);
    }
    const completed = await this.repository.complete(lease);
    return { status: completed.status, jobId: lease.jobId, applied: completed.applied, ignored: completed.ignored };
  }

  private async buildPlan(proposals: readonly MultiDomainObservationProposal[]): Promise<readonly MultiDomainObservationStoredProposal[]> {
    const plan: MultiDomainObservationStoredProposal[] = [];
    for (const proposal of this.coalesceEquivalentAssertions(proposals)) {
      const claimIdentity = this.claimIdentity(proposal);
      const expectedHeadRevision = await this.repository.headRevision(proposal.scope, proposal.domain, claimIdentity);
      if (proposal.operation === 'remove' && expectedHeadRevision === null) {
        throw new MultiDomainObservationValidationError('retirement_target_missing', 'A retirement must name an existing current claim');
      }
      plan.push({ proposal, claimIdentity, claimId: this.createId(), revisionId: this.createId(), expectedHeadRevision });
    }
    return plan;
  }

  /** Fold only persisted-field-equivalent upserts; differing assertions keep their independent CAS plans. */
  private coalesceEquivalentAssertions(
    proposals: readonly MultiDomainObservationProposal[],
  ): readonly MultiDomainObservationProposal[] {
    const result: MultiDomainObservationProposal[] = [];
    const indexByAssertion = new Map<string, number>();
    for (const proposal of proposals) {
      if (proposal.operation !== 'upsert') {
        result.push(proposal);
        continue;
      }
      const key = this.assertionKey(proposal);
      const existingIndex = indexByAssertion.get(key);
      if (existingIndex === undefined) {
        indexByAssertion.set(key, result.length);
        result.push({ ...proposal, evidenceIds: [...proposal.evidenceIds] });
        continue;
      }
      const existing = result[existingIndex];
      if (!existing) throw new Error('Equivalent observation assertion index is out of bounds');
      result[existingIndex] = {
        ...existing,
        evidenceIds: [...new Set([...existing.evidenceIds, ...proposal.evidenceIds])],
      };
    }
    return result;
  }

  /** Provenance and every persisted assertion field participate; only evidence IDs are unioned. */
  private assertionKey(proposal: MultiDomainObservationProposal): string {
    return JSON.stringify([
      proposal.scope.subjectId,
      proposal.scope.agentId,
      proposal.scope.workspaceId ?? null,
      proposal.scope.authEpoch,
      proposal.scope.authorityRef,
      proposal.domain,
      proposal.claimSubject.trim(),
      proposal.claimPredicate.trim(),
      proposal.statement,
      proposal.priority,
      proposal.context.trim(),
      proposal.assertion,
      proposal.provenance.trim(),
    ]);
  }

  private sourceHash(source: MultiDomainObservationCommittedSource): string {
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

  private claimIdentity(proposal: MultiDomainObservationProposal): string {
    const identity = [
      proposal.scope.subjectId,
      proposal.scope.agentId,
      proposal.scope.workspaceId ?? '',
      proposal.scope.authEpoch,
      proposal.domain,
      proposal.claimSubject.normalize('NFKC').trim().toLowerCase(),
      proposal.claimPredicate.normalize('NFKC').trim().toLowerCase(),
    ];
    return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  }

  private isRetryable(error: unknown): boolean {
    if (error instanceof MultiDomainObservationValidationError) return false;
    if (error instanceof MultiDomainObservationRepositoryError) return error.retryable;
    return true;
  }

  private errorCode(error: unknown): string {
    if (error instanceof MultiDomainObservationValidationError || error instanceof MultiDomainObservationRepositoryError) return error.code;
    return 'writer_or_source_unavailable';
  }

  private assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw signal.reason ?? new Error('Multi-domain observation processing aborted');
  }
}
