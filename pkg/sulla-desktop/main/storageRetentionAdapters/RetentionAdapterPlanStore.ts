// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { RetentionAdapterCategory, RetentionAdapterOperation, RetentionAdapterPlan } from './StorageRetentionAdapterPort';

interface StoredPlan<T> {
  plan: RetentionAdapterPlan;
  candidate: T;
}

/** Keeps sensitive owner candidates in memory behind opaque, path-free plans. */
export class RetentionAdapterPlanStore<T> {
  private readonly plans = new Map<string, StoredPlan<T>>();

  constructor(
    private readonly adapterId: string,
    private readonly category: RetentionAdapterCategory,
    private readonly operation: RetentionAdapterOperation,
    private readonly now: () => number = Date.now,
    private readonly newPlanId: () => string = () => crypto.randomUUID(),
    private readonly lifetimeMs = 5 * 60_000,
  ) {}

  create(candidate: T, estimatedReclaimableBytes: number): RetentionAdapterPlan {
    const created = this.now();
    const plan: RetentionAdapterPlan = {
      adapterId: this.adapterId,
      category: this.category,
      operation: this.operation,
      planId: this.newPlanId(),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + this.lifetimeMs).toISOString(),
      candidateCount: 1,
      estimatedReclaimableBytes,
    };
    this.plans.set(plan.planId, { plan, candidate });
    return { ...plan };
  }

  resolve(plan: RetentionAdapterPlan): { candidate: T; expired: boolean } | undefined {
    const stored = this.plans.get(plan.planId);
    if (!stored || stored.plan.adapterId !== plan.adapterId || stored.plan.category !== plan.category
      || stored.plan.operation !== plan.operation || stored.plan.createdAt !== plan.createdAt
      || stored.plan.expiresAt !== plan.expiresAt || stored.plan.candidateCount !== plan.candidateCount
      || stored.plan.estimatedReclaimableBytes !== plan.estimatedReclaimableBytes) return undefined;
    return { candidate: stored.candidate, expired: this.now() >= Date.parse(stored.plan.expiresAt) };
  }

  delete(planId: string): void { this.plans.delete(planId) }
}
