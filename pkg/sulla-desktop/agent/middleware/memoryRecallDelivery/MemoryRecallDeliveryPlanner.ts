// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { MemoryRecallDeliveryLedger } from './MemoryRecallDeliveryLedger';
import type {
  MemoryRecallAcknowledgementResult,
  MemoryRecallDeliveryMode,
  MemoryRecallDeliveryPlan,
  MemoryRecallDeliveryReceipt,
  MemoryRecallDeliveryScope,
  MemoryRecallEvidenceCandidate,
  MemoryRecallProviderSupport,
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

/** Builds ephemeral payloads and records only metadata after eligible delivery. */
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
    mode: MemoryRecallDeliveryMode,
    providerSupport: MemoryRecallProviderSupport,
  ): MemoryRecallDeliveryPlan {
    const planId = this.planIdFactory.next();
    const planScope = this.copyScope(scope);
    if (!this.enabled) return this.createPlan(planId, planScope, mode, 'disabled', null, null, []);
    if (providerSupport !== 'eligible') return this.createPlan(planId, planScope, mode, 'unsupported', null, null, []);

    const uniqueCandidates = this.uniqueCandidates(candidates);
    if (uniqueCandidates.length === 0) return this.createPlan(planId, planScope, mode, 'no-evidence', null, null, []);

    const snapshot = this.ledger.snapshot(planScope);
    const acknowledged = new Set(snapshot.acknowledgedRevisionIds);
    const deliverable = mode === 'stateless'
      ? uniqueCandidates
      : uniqueCandidates.filter(candidate => !acknowledged.has(candidate.revisionId));
    const items = deliverable.map(candidate => Object.freeze({
      curationStatus: 'final' as const,
      revisionId: candidate.revisionId,
      content: candidate.content,
    }));
    const status = items.length > 0 ? 'ready' : 'no-evidence';
    return this.createPlan(planId, planScope, mode, status, snapshot.generation, snapshot.version, items);
  }

  acknowledge(
    plan: MemoryRecallDeliveryPlan,
    receipt: MemoryRecallDeliveryReceipt,
  ): MemoryRecallAcknowledgementResult {
    if (receipt.outcome !== 'confirmed-eligible') return 'not-confirmed';
    if (!this.enabled || plan.status !== 'ready' || plan.items.length === 0 || plan.generation === null || plan.ledgerVersion === null) {
      return 'no-delivery';
    }
    if (receipt.planId !== plan.planId || !this.sameScope(receipt.scope, plan.scope) || receipt.revisionIds.length === 0) {
      return 'invalid-receipt';
    }

    const planRevisionIds = new Set(plan.items.map(item => item.revisionId));
    const acknowledgedIds = new Set<string>();
    for (const revisionId of receipt.revisionIds) {
      if (!this.ledger.isValidRevisionId(revisionId) || !planRevisionIds.has(revisionId) || acknowledgedIds.has(revisionId)) {
        return 'invalid-receipt';
      }
      acknowledgedIds.add(revisionId);
    }

    const accepted = this.ledger.recordAcknowledgements(
      plan.scope,
      plan.generation,
      plan.ledgerVersion,
      [...acknowledgedIds],
    );
    return accepted ? 'acknowledged' : 'stale-plan';
  }

  private uniqueCandidates(candidates: readonly MemoryRecallEvidenceCandidate[]): MemoryRecallEvidenceCandidate[] {
    const byRevisionId = new Map<string, MemoryRecallEvidenceCandidate>();
    const conflictingRevisionIds = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || candidate.curationStatus !== 'final' || !this.ledger.isValidRevisionId(candidate.revisionId)
        || typeof candidate.content !== 'string' || !candidate.content.trim()) continue;
      if (conflictingRevisionIds.has(candidate.revisionId)) continue;
      const previous = byRevisionId.get(candidate.revisionId);
      if (!previous) {
        byRevisionId.set(candidate.revisionId, { curationStatus: 'final', revisionId: candidate.revisionId, content: candidate.content });
      } else if (previous.content !== candidate.content) {
        byRevisionId.delete(candidate.revisionId);
        conflictingRevisionIds.add(candidate.revisionId);
      }
    }
    return [...byRevisionId.values()];
  }

  private createPlan(
    planId: string,
    scope: MemoryRecallDeliveryScope,
    mode: MemoryRecallDeliveryMode,
    status: MemoryRecallDeliveryPlan['status'],
    generation: number | null,
    ledgerVersion: number | null,
    items: readonly MemoryRecallEvidenceCandidate[],
  ): MemoryRecallDeliveryPlan {
    if (!this.ledger.isValidMetadataIdentifier(planId)) throw new Error('Memory recall delivery requires a short opaque plan identifier.');
    return Object.freeze({
      planId,
      scope,
      mode,
      status,
      generation,
      ledgerVersion,
      items: Object.freeze([...items]),
    });
  }

  private copyScope(scope: MemoryRecallDeliveryScope): MemoryRecallDeliveryScope {
    if (!this.ledger.isValidMetadataIdentifier(scope.branchId)
      || !this.ledger.isValidMetadataIdentifier(scope.sessionId)
      || !this.ledger.isValidMetadataIdentifier(scope.authorizationScopeId)
      || !this.ledger.isValidMetadataIdentifier(scope.providerId)) {
      throw new Error('Memory recall delivery scope fields must be short, non-secret identifiers.');
    }
    return Object.freeze({
      branchId: scope.branchId,
      sessionId: scope.sessionId,
      authorizationScopeId: scope.authorizationScopeId,
      providerId: scope.providerId,
    });
  }

  private sameScope(left: MemoryRecallDeliveryScope, right: MemoryRecallDeliveryScope): boolean {
    return left.branchId === right.branchId
      && left.sessionId === right.sessionId
      && left.authorizationScopeId === right.authorizationScopeId
      && left.providerId === right.providerId;
  }
}
