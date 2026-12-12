// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { MemoryRecallDeliveryLedger } from './MemoryRecallDeliveryLedger';
import type {
  MemoryRecallAcknowledgementResult,
  MemoryRecallDeliveryMode,
  MemoryRecallDeliveryModeInput,
  MemoryRecallDeliveryPlan,
  MemoryRecallDeliveryReceipt,
  MemoryRecallDeliveryScope,
  MemoryRecallDynamicMemoryOptions,
  MemoryRecallEvidenceCandidate,
  MemoryRecallProviderAttemptOptions,
  MemoryRecallProviderSupport,
  MemoryRecallRevisionIdentity,
} from './MemoryRecallDeliveryTypes';

export interface MemoryRecallDeliveryPlanIdFactory {
  next(): string;
}

export class RandomMemoryRecallDeliveryPlanIdFactory implements MemoryRecallDeliveryPlanIdFactory {
  next(): string {
    return randomUUID();
  }
}

export interface MemoryRecallDeliveryPlannerOptions {
  /** Remains false until an explicit integration opts in. */
  readonly enabled?: boolean;
  readonly planIdFactory?: MemoryRecallDeliveryPlanIdFactory;
}

/** Builds ephemeral payloads and records only receipt metadata after eligible delivery. */
export class MemoryRecallDeliveryPlanner {
  private readonly enabled: boolean;
  private readonly planIdFactory: MemoryRecallDeliveryPlanIdFactory;

  constructor(
    private readonly ledger: MemoryRecallDeliveryLedger,
    options: MemoryRecallDeliveryPlannerOptions = {},
  ) {
    this.enabled = options.enabled ?? false;
    this.planIdFactory = options.planIdFactory ?? new RandomMemoryRecallDeliveryPlanIdFactory();
  }

  prepare(
    scope: MemoryRecallDeliveryScope,
    candidates: readonly MemoryRecallEvidenceCandidate[],
    mode: MemoryRecallDeliveryModeInput,
    providerSupport: MemoryRecallProviderSupport,
  ): MemoryRecallDeliveryPlan {
    const attemptId = this.planIdFactory.next();
    const planScope = this.copyScope(scope);
    if (!this.enabled) return this.createPlan(attemptId, planScope, 'fresh-only', 'disabled', null, false, true, []);

    const resumeRequested = mode === 'fresh-and-resume' || mode === 'retained-context';
    const resumeVerification = typeof providerSupport === 'object'
      && providerSupport.type === 'fresh-and-resume-verified'
      ? providerSupport
      : undefined;
    const verificationScopeValid = resumeVerification !== undefined && this.isValidScope(resumeVerification.scope);
    const providerCanDeliver = providerSupport === 'eligible' || verificationScopeValid;
    const resumeVerified = resumeRequested && resumeVerification !== undefined && verificationScopeValid
      && this.sameScope(resumeVerification.scope, planScope);
    const effectiveMode = resumeVerified ? 'fresh-and-resume' : 'fresh-only';

    const snapshot = this.ledger.snapshot(planScope);
    const resetRequired = snapshot.resetPending;
    if (!providerCanDeliver) {
      // Never let an unsupported provider resume an invalidated or reconstructed retained context.
      return this.createPlan(
        attemptId, planScope, effectiveMode, 'unsupported', snapshot, resetRequired, !resetRequired, [],
      );
    }

    const uniqueCandidates = this.uniqueCandidates(candidates);
    const acknowledged = new Set(snapshot.acknowledgedRevisions.map(revision => this.revisionKey(revision)));
    // Fresh-only always rehydrates the current authorized candidates; past receipts do not suppress them.
    const deliverable = effectiveMode === 'fresh-only'
      ? uniqueCandidates
      : uniqueCandidates.filter(candidate => !acknowledged.has(this.revisionKey(candidate)));
    const items = deliverable.map(candidate => Object.freeze({
      curationStatus: 'final' as const,
      id: candidate.id,
      revision: candidate.revision,
      content: candidate.content,
    }));
    const status = items.length > 0 ? 'ready' : 'no-evidence';
    return this.createPlan(attemptId, planScope, effectiveMode, status, snapshot, resetRequired, true, items);
  }

  /** Maps the plan to the independent BaseNode carrier fields without mutating graph state. */
  providerAttemptOptions(plan: MemoryRecallDeliveryPlan): MemoryRecallProviderAttemptOptions {
    if (!plan.continuationAllowed) {
      throw new Error('Memory recall reset is pending for an unsupported provider; provider continuation is blocked.');
    }
    const shouldExposeCarrier = plan.status === 'ready'
      || (plan.status === 'no-evidence' && plan.resetDynamicMemorySession);
    const dynamicMemory = shouldExposeCarrier ? this.dynamicMemoryOptions(plan) : undefined;
    return Object.freeze({
      ...(dynamicMemory ? { dynamicMemory } : {}),
      resetDynamicMemorySession: plan.resetDynamicMemorySession,
    });
  }

  acknowledge(
    plan: MemoryRecallDeliveryPlan,
    receipt: MemoryRecallDeliveryReceipt,
  ): MemoryRecallAcknowledgementResult {
    if (!receipt || typeof receipt !== 'object') return 'invalid-receipt';
    if (receipt.outcome === 'request-started' || receipt.outcome === 'no-op'
      || receipt.outcome === 'failed' || receipt.outcome === 'ambiguous' || receipt.outcome === 'unsupported') {
      return 'not-confirmed';
    }
    if (!this.enabled || plan.status === 'disabled' || plan.status === 'unsupported'
      || plan.ledgerEpoch === null || plan.generation === null || plan.ledgerVersion === null) return 'no-delivery';
    if (receipt.attemptId !== plan.attemptId || !this.sameScope(receipt.scope, plan.scope)) return 'invalid-receipt';

    if (receipt.outcome === 'fresh-session-confirmed') {
      if (!plan.resetDynamicMemorySession) return 'invalid-receipt';
      const accepted = this.ledger.recordFreshSessionConfirmation(
        plan.scope, plan.ledgerEpoch, plan.generation, plan.ledgerVersion,
      );
      return accepted ? 'reset-confirmed' : 'stale-plan';
    }

    if (!Array.isArray(receipt.revisions)) return 'invalid-receipt';
    if (plan.status !== 'ready' || plan.items.length === 0 || receipt.revisions.length === 0) return 'no-delivery';
    if (plan.resetDynamicMemorySession && receipt.freshSessionResponse?.outcome !== 'confirmed') return 'not-confirmed';
    if (!plan.resetDynamicMemorySession && receipt.freshSessionResponse) return 'invalid-receipt';

    const planRevisionKeys = new Set(plan.items.map(item => this.revisionKey(item)));
    const receiptRevisionKeys = new Set<string>();
    const acceptedRevisions: MemoryRecallRevisionIdentity[] = [];
    for (const revision of receipt.revisions) {
      if (!this.ledger.isValidRevision(revision)) return 'invalid-receipt';
      const revisionKey = this.revisionKey(revision);
      if (!planRevisionKeys.has(revisionKey) || receiptRevisionKeys.has(revisionKey)) return 'invalid-receipt';
      receiptRevisionKeys.add(revisionKey);
      acceptedRevisions.push(Object.freeze({ id: revision.id, revision: revision.revision }));
    }

    const accepted = this.ledger.recordAcknowledgements(
      plan.scope,
      plan.ledgerEpoch,
      plan.generation,
      plan.ledgerVersion,
      plan.mode === 'fresh-and-resume' ? acceptedRevisions : [],
      Boolean(receipt.freshSessionResponse),
    );
    if (!accepted) return 'stale-plan';
    return plan.mode === 'fresh-and-resume' ? 'acknowledged' : 'confirmed-fresh-only';
  }

  private dynamicMemoryOptions(plan: MemoryRecallDeliveryPlan): MemoryRecallDynamicMemoryOptions {
    const revisions = Object.freeze(plan.items.map(item => Object.freeze({ id: item.id, revision: item.revision })));
    return Object.freeze({
      attemptId: plan.attemptId,
      renderedEvidence: plan.items.map(item => item.content).join('\n\n'),
      revisions,
      onDelivered: (receipt: MemoryRecallDeliveryReceipt) => this.acknowledge(plan, receipt),
    });
  }

  private uniqueCandidates(candidates: readonly MemoryRecallEvidenceCandidate[]): MemoryRecallEvidenceCandidate[] {
    const byRevision = new Map<string, MemoryRecallEvidenceCandidate>();
    const conflictingRevisions = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || candidate.curationStatus !== 'final' || !this.ledger.isValidRevision(candidate)
        || typeof candidate.content !== 'string' || !candidate.content.trim()) continue;
      const key = this.revisionKey(candidate);
      if (conflictingRevisions.has(key)) continue;
      const previous = byRevision.get(key);
      if (!previous) {
        byRevision.set(key, {
          curationStatus: 'final', id: candidate.id, revision: candidate.revision, content: candidate.content,
        });
      } else if (previous.content !== candidate.content) {
        byRevision.delete(key);
        conflictingRevisions.add(key);
      }
    }
    return [...byRevision.values()];
  }

  private createPlan(
    attemptId: string,
    scope: MemoryRecallDeliveryScope,
    mode: MemoryRecallDeliveryMode,
    status: MemoryRecallDeliveryPlan['status'],
    snapshot: ReturnType<MemoryRecallDeliveryLedger['snapshot']> | null,
    resetDynamicMemorySession: boolean,
    continuationAllowed: boolean,
    items: readonly MemoryRecallEvidenceCandidate[],
  ): MemoryRecallDeliveryPlan {
    if (!this.ledger.isValidMetadataIdentifier(attemptId)) {
      throw new Error('Memory recall delivery requires a short opaque attempt identifier.');
    }
    return Object.freeze({
      attemptId,
      scope,
      mode,
      status,
      ledgerEpoch: snapshot?.ledgerEpoch ?? null,
      generation: snapshot?.generation ?? null,
      ledgerVersion: snapshot?.version ?? null,
      resetDynamicMemorySession,
      continuationAllowed,
      items: Object.freeze([...items]),
    });
  }

  private copyScope(scope: MemoryRecallDeliveryScope): MemoryRecallDeliveryScope {
    if (!this.isValidScope(scope)) {
      throw new Error('Memory recall delivery scope fields must be short, non-secret identifiers, including provider session epoch.');
    }
    return Object.freeze({
      branchId: scope.branchId,
      sessionId: scope.sessionId,
      providerSessionEpochId: scope.providerSessionEpochId,
      authorizationScopeId: scope.authorizationScopeId,
      providerId: scope.providerId,
    });
  }

  private isValidScope(scope: MemoryRecallDeliveryScope | null | undefined): boolean {
    return scope !== null && scope !== undefined && typeof scope === 'object'
      && this.ledger.isValidMetadataIdentifier(scope.branchId)
      && this.ledger.isValidMetadataIdentifier(scope.sessionId)
      && this.ledger.isValidMetadataIdentifier(scope.providerSessionEpochId)
      && this.ledger.isValidMetadataIdentifier(scope.authorizationScopeId)
      && this.ledger.isValidMetadataIdentifier(scope.providerId);
  }

  private sameScope(left: MemoryRecallDeliveryScope, right: MemoryRecallDeliveryScope): boolean {
    return Boolean(left) && typeof left === 'object'
      && left.branchId === right.branchId
      && left.sessionId === right.sessionId
      && left.providerSessionEpochId === right.providerSessionEpochId
      && left.authorizationScopeId === right.authorizationScopeId
      && left.providerId === right.providerId;
  }

  private revisionKey(revision: MemoryRecallRevisionIdentity): string {
    return JSON.stringify([revision.id, revision.revision]);
  }

}
