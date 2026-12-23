// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GoalsPolicy } from '../../goals/GoalsPolicy';
import { GoalsRecordUnavailableError, GoalsWriteConflictError } from '../../goals/GoalsRecordRepository';
import type { GoalsPolicyContext, ValidatedGoalsExtractionItem } from '../../goals/GoalsPolicyTypes';
import type {
  GoalsExtractionApplier,
  GoalsExtractionApplyContext,
  GoalsExtractionApplyResult,
  GoalsWriterGoalContext,
} from './GoalsExtractionApplier';

/** The writer's only mutation route for human goals. */
export class PolicyGoalsExtractionApplier implements GoalsExtractionApplier {
  readonly active = true;

  constructor(
    private readonly policy: GoalsPolicy,
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  async activeGoals(context: GoalsExtractionApplyContext): Promise<GoalsWriterGoalContext> {
    const result = await this.policy.read(this.policyContext(context));
    if (result.status === 'unavailable') {
      throw new GoalsRecordUnavailableError(`Goals record unavailable: ${ result.reason }`);
    }
    return {
      humanGoals: result.record.humanGoals.filter(goal => goal.status === 'active').map(goal => ({ id: goal.id, text: goal.text })),
      heartbeatGoals: result.record.heartbeatGoals.filter(goal => goal.status === 'active').map(goal => ({ id: goal.id, text: goal.text })),
    };
  }

  async apply(
    items: readonly ValidatedGoalsExtractionItem[],
    context: GoalsExtractionApplyContext,
  ): Promise<GoalsExtractionApplyResult> {
    try {
      const result = await this.policy.applyHumanGoalUpsert(items, this.policyContext(context));
      return {
        ok: true,
        appliedIds: result.appliedIds,
        rejected: this.policyRejections(result, items.length),
      };
    } catch (error) {
      const reason = this.failureCode(error);
      this.logger.warn(`[GoalsWriter] ${ JSON.stringify({
        event: 'policy_apply_failed',
        conversationId: context.conversationId,
        fromSeq: context.fromSeq,
        toSeq: context.toSeq,
        itemCount: items.length,
        reason,
      }) }`);
      return { ok: false, appliedIds: [], rejected: [{ itemIndex: -1, reason }] };
    }
  }

  private policyRejections(
    result: { appliedIds: readonly string[]; rejectedCount: number; ambiguousCount: number },
    itemCount: number,
  ): GoalsExtractionApplyResult['rejected'] {
    const noOpCount = Math.max(0, itemCount - result.appliedIds.length - result.rejectedCount - result.ambiguousCount);
    return [
      ...(result.rejectedCount > 0 ? [{ itemIndex: -1, reason: `policy_rejected_count:${ result.rejectedCount }` }] : []),
      ...(result.ambiguousCount > 0 ? [{ itemIndex: -1, reason: `policy_ambiguous_count:${ result.ambiguousCount }` }] : []),
      ...(noOpCount > 0 ? [{ itemIndex: -1, reason: `policy_noop_count:${ noOpCount }` }] : []),
    ];
  }

  private policyContext(context: GoalsExtractionApplyContext): GoalsPolicyContext {
    return { writerThreadId: context.writerThreadId, conversationId: context.conversationId };
  }

  private failureCode(error: unknown): string {
    if (error instanceof GoalsRecordUnavailableError) return 'goals_record_unavailable';
    if (error instanceof GoalsWriteConflictError) return 'goals_write_conflict';
    return 'policy_apply_failed';
  }
}
