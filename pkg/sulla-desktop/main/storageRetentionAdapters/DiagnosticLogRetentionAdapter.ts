// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS } from '@pkg/utils/DiagnosticLogFileWriter';
import {
  RetentionAdapterPolicyGate,
  type RetentionAdapterContext,
  type RetentionAdapterPlan,
  type RetentionAdapterReceipt,
  type RetentionAdapterUsage,
  type DiagnosticLogRetentionCategory,
  type DiagnosticRetentionAdapterPort,
} from './DiagnosticRetentionAdapterPort';
import {
  type DiagnosticLogSegmentIdentity,
  type DiagnosticLogSegmentOwner,
} from './DiagnosticLogSegmentOwnerService';

interface StoredDiagnosticLogPlan {
  category: DiagnosticLogRetentionCategory;
  planId: string;
  createdAtMs: number;
  maxAgeDays: number | null;
  maxBytes: number | null;
  automatic: boolean;
  hardCapOnly: boolean;
  cutoffMs: number | null;
  expiresAtMs: number;
  candidates: DiagnosticLogSegmentIdentity[];
  backupOverflowCandidates: DiagnosticLogSegmentIdentity[];
  estimatedBytes: number;
  sizePressure: boolean;
}

/** One instance is registered per engine category; all deletion stays behind the writer owner API. */
export class DiagnosticLogRetentionAdapter implements DiagnosticRetentionAdapterPort {
  readonly adapterId: string;
  readonly operation = 'diagnostic-log-writer' as const;
  private readonly plans = new Map<string, StoredDiagnosticLogPlan>();
  private readonly policyGate: RetentionAdapterPolicyGate;

  constructor(
    readonly category: DiagnosticLogRetentionCategory,
    private readonly owner: DiagnosticLogSegmentOwner,
    policyGate: RetentionAdapterPolicyGate | undefined = undefined,
    private readonly now: () => number = Date.now,
    private readonly createPlanId: () => string = randomUUID,
    private readonly planLifetimeMs = 60_000,
  ) {
    this.policyGate = policyGate ?? new RetentionAdapterPolicyGate(now);
    this.adapterId = category === 'conversation-logs' ? 'conversation-diagnostic-log-retention' : 'application-diagnostic-log-retention';
  }

  async inspect(context: RetentionAdapterContext): Promise<RetentionAdapterUsage> {
    const stop = this.policyGate.executionState(context);
    if (stop) return this.policyGate.usage({
      status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: [stop],
    });
    try {
      const inventory = await this.owner.inspect(this.category);
      const afterInspectionStop = this.policyGate.executionState(context);
      if (afterInspectionStop) return this.policyGate.usage({
        status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null, blockers: [afterInspectionStop],
      });
      const policyValid = this.validPolicy(context);
      const sizePressure = policyValid && context.policy.maxBytes !== null && inventory.usedBytes > context.policy.maxBytes;
      const backupOverflowCandidates = inventory.backupOverflowCandidates ?? [];
      const candidates = policyValid
        ? inventory.candidates.filter(candidate => backupOverflowCandidates.some(item => this.sameIdentity(item, candidate))
          || sizePressure
          || (context.policy.maxAgeDays !== null && this.policyGate.oldEnough(candidate.modifiedAtMs, context.policy.maxAgeDays)))
        : inventory.candidates.filter(candidate => backupOverflowCandidates.some(item => this.sameIdentity(item, candidate)));
      const reclaimableBytes = this.sumBytes(candidates);
      return this.policyGate.usage({
        status: inventory.complete ? 'measured' : 'partial',
        usedBytes: inventory.usedBytes,
        safelyReclaimableBytes: reclaimableBytes,
        protectedBytes: Math.max(0, inventory.usedBytes - reclaimableBytes),
        blockers: inventory.blockers,
      });
    } catch {
      return this.policyGate.usage({
        status: 'unknown', usedBytes: null, safelyReclaimableBytes: null, protectedBytes: null,
        blockers: ['diagnostic-log-owner-unavailable'],
      });
    }
  }

  async plan(context: RetentionAdapterContext, usage: RetentionAdapterUsage): Promise<RetentionAdapterPlan | undefined> {
    const hardCapCategory = this.category === 'application-logs';
    if (!this.policyGate.mayPlan(context, usage, true, hardCapCategory)) return undefined;
    try {
      const inventory = await this.owner.inspect(this.category);
      if (!inventory.complete) return undefined;
      const backupOverflowCandidates = inventory.backupOverflowCandidates ?? [];
      const hardCapOnly = !context.policy.automatic;
      if (hardCapOnly && backupOverflowCandidates.length === 0) return undefined;
      if (!this.validPolicy(context) && backupOverflowCandidates.length === 0) return undefined;
      const sizePressure = !hardCapOnly && context.policy.maxBytes !== null && inventory.usedBytes > context.policy.maxBytes;
      const cutoffMs = hardCapOnly || context.policy.maxAgeDays === null
        ? null
        : this.now() - context.policy.maxAgeDays * 86_400_000;
      if ((cutoffMs !== null && !Number.isFinite(cutoffMs)) || this.policyGate.executionState(context)) return undefined;
      const eligible = inventory.candidates
        .filter(candidate => candidate.sizeBytes > 0 && (backupOverflowCandidates.some(item => this.sameIdentity(item, candidate))
          || (!hardCapOnly && (sizePressure || (cutoffMs !== null && candidate.modifiedAtMs <= cutoffMs)))))
        .sort((a, b) => {
          const aOverflow = backupOverflowCandidates.some(item => this.sameIdentity(item, a));
          const bOverflow = backupOverflowCandidates.some(item => this.sameIdentity(item, b));
          if (aOverflow && bOverflow) return a.segmentId.localeCompare(b.segmentId);
          return a.modifiedAtMs - b.modifiedAtMs || a.basename.localeCompare(b.basename) || a.segmentId.localeCompare(b.segmentId);
        });
      if (!eligible.length) return undefined;

      const candidates: DiagnosticLogSegmentIdentity[] = [];
      let estimatedBytes = 0;
      const bytesNeeded = sizePressure ? inventory.usedBytes - context.policy.maxBytes! : Number.POSITIVE_INFINITY;
      for (const candidate of eligible) {
        if (candidates.length >= context.maxCandidates) break;
        const next = estimatedBytes + candidate.sizeBytes;
        if (!Number.isSafeInteger(next)) return undefined;
        candidates.push(candidate);
        estimatedBytes = next;
        if (estimatedBytes >= bytesNeeded) break;
      }
      if (!candidates.length || estimatedBytes <= 0) return undefined;

      const createdAtMs = this.now();
      const expiresAtMs = createdAtMs + this.planLifetimeMs;
      const planId = this.createPlanId();
      for (const [existingId, existing] of this.plans) if (existing.expiresAtMs <= createdAtMs) this.plans.delete(existingId);
      if (!Number.isFinite(expiresAtMs) || this.planLifetimeMs <= 0 || this.plans.size >= 16
        || !/^[A-Za-z0-9-]{8,80}$/.test(planId) || this.plans.has(planId)) return undefined;
      const stored: StoredDiagnosticLogPlan = {
        category: this.category,
        planId,
        createdAtMs,
        maxAgeDays: context.policy.maxAgeDays!,
        maxBytes: context.policy.maxBytes!,
        automatic: context.policy.automatic,
        hardCapOnly,
        cutoffMs: sizePressure ? null : cutoffMs,
        expiresAtMs,
        candidates,
        backupOverflowCandidates: candidates.filter(candidate => backupOverflowCandidates.some(item => this.sameIdentity(item, candidate))),
        estimatedBytes,
        sizePressure,
      };
      this.plans.set(planId, stored);
      return {
        adapterId: this.adapterId,
        category: this.category,
        operation: this.operation,
        planId,
        createdAt: new Date(createdAtMs).toISOString(),
        expiresAt: new Date(expiresAtMs).toISOString(),
        candidateCount: candidates.length,
        estimatedReclaimableBytes: estimatedBytes,
      };
    } catch {
      return undefined;
    }
  }

  async execute(plan: RetentionAdapterPlan, context: RetentionAdapterContext): Promise<RetentionAdapterReceipt> {
    const stop = this.policyGate.executionState(context);
    if (stop) return this.policyGate.receipt(stop, [stop]);
    const stored = this.plans.get(plan.planId);
    if (!stored || !this.ownsPlan(plan, stored)) return this.policyGate.receipt('blocked', ['diagnostic-log-plan-not-owned']);
    this.plans.delete(plan.planId);
    if (this.now() >= stored.expiresAtMs) return this.policyGate.receipt('expired', ['diagnostic-log-plan-expired']);
    if ((!this.validPolicy(context) && stored.backupOverflowCandidates.length === 0)
      || context.policy.automatic !== stored.automatic || (!context.policy.automatic && !stored.hardCapOnly)
      || context.policy.maxAgeDays !== stored.maxAgeDays
      || context.policy.maxBytes !== stored.maxBytes || stored.candidates.length > context.maxCandidates) return this.policyGate.receipt('blocked', ['diagnostic-log-policy-changed']);

    let removedBytes = 0;
    let skippedCount = 0;
    const blockerCodes = new Set<string>();
    for (const candidate of stored.candidates) {
      const executionStop = this.policyGate.executionState(context);
      if (executionStop) return this.policyGate.receipt(executionStop, [executionStop], { removedBytes, skippedCount });
      try {
        const current = await this.owner.inspect(this.category);
        const inventoryStop = this.policyGate.executionState(context);
        if (inventoryStop) return this.policyGate.receipt(inventoryStop, [inventoryStop], { removedBytes, skippedCount });
        if (!current.complete) {
          skippedCount += 1;
          blockerCodes.add('diagnostic-log-inventory-incomplete');
          continue;
        }
        const stillOverflow = stored.backupOverflowCandidates.some(item => this.sameIdentity(item, candidate))
          && (current.backupOverflowCandidates ?? []).some(item => this.sameIdentity(item, candidate));
        const policyEligible = !stored.hardCapOnly && (stored.sizePressure
          || (stored.cutoffMs !== null && candidate.modifiedAtMs <= stored.cutoffMs));
        if (stored.sizePressure && stored.maxBytes !== null && current.usedBytes <= stored.maxBytes && !stillOverflow) break;
        const unchanged = current.candidates.find(item => this.sameIdentity(item, candidate));
        if (!unchanged || (!policyEligible && !stillOverflow)) {
          skippedCount += 1;
          blockerCodes.add('diagnostic-log-candidate-changed');
          continue;
        }
        const result = await this.owner.expireClosedDiagnosticSegment(
          this.category,
          candidate,
          policyEligible ? stored.cutoffMs : null,
          () => this.policyGate.executionState(context) === undefined,
          stillOverflow && !policyEligible ? APPLICATION_DIAGNOSTIC_LOG_MAX_BACKUPS : undefined,
        );
        if (result.removed && Number.isSafeInteger(result.removedBytes) && result.removedBytes === candidate.sizeBytes) {
          removedBytes += result.removedBytes;
          if (!Number.isSafeInteger(removedBytes)) return this.policyGate.receipt('partial', ['diagnostic-log-size-overflow'], { removedBytes: 0, skippedCount });
        } else {
          skippedCount += 1;
          blockerCodes.add(result.blockerCode ?? 'diagnostic-log-expiry-skipped');
        }
        const stoppedDuringExpiry = this.policyGate.executionState(context);
        if (stoppedDuringExpiry) return this.policyGate.receipt(stoppedDuringExpiry, [stoppedDuringExpiry], { removedBytes, skippedCount });
      } catch {
        skippedCount += 1;
        blockerCodes.add('diagnostic-log-expiry-failed');
      }
    }
    const status = skippedCount > 0 ? (removedBytes > 0 ? 'partial' : 'blocked') : 'completed';
    return this.policyGate.receipt(status, [...blockerCodes], { removedBytes, skippedCount });
  }

  private validPolicy(context: RetentionAdapterContext): boolean {
    const age = context.policy.maxAgeDays;
    const bytes = context.policy.maxBytes;
    return (age !== null || bytes !== null)
      && (age === null || (Number.isFinite(age) && age >= 0))
      && (bytes === null || (Number.isSafeInteger(bytes) && bytes >= 0));
  }

  private sumBytes(candidates: readonly DiagnosticLogSegmentIdentity[]): number {
    let total = 0;
    for (const candidate of candidates) {
      total += candidate.sizeBytes;
      if (!Number.isSafeInteger(total)) return 0;
    }
    return total;
  }

  private sameIdentity(left: DiagnosticLogSegmentIdentity, right: DiagnosticLogSegmentIdentity): boolean {
    return left.basename === right.basename && left.segmentId === right.segmentId && left.device === right.device
      && left.inode === right.inode && left.sizeBytes === right.sizeBytes && left.modifiedAtMs === right.modifiedAtMs;
  }

  private ownsPlan(plan: RetentionAdapterPlan, stored: StoredDiagnosticLogPlan): boolean {
    return stored.category === this.category && plan.adapterId === this.adapterId && plan.category === this.category && plan.operation === this.operation
      && plan.planId === stored.planId && plan.candidateCount === stored.candidates.length
      && plan.estimatedReclaimableBytes === stored.estimatedBytes
      && Date.parse(plan.createdAt) === stored.createdAtMs && Date.parse(plan.expiresAt) === stored.expiresAtMs;
  }
}
