// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionActor, DecisionRecord, DecisionRoute, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';

export type DecisionTransitionActor = DecisionActor | { kind: 'system'; threadId: string };
export type DecisionRoutePatch = Partial<Omit<DecisionRoute, 'history'>>;
export type DecisionSettlementStatus = 'approved' | 'denied' | 'answered' | 'deferred' | 'expired';

export interface DecisionSqlQuery { sql: string; params: unknown[] }

/** Generates the single-statement compare-and-set writes shared by both decision repositories. */
export class DecisionRouteTransitionSqlBuilder {
  claimHolder(recordKind: DecisionRecord['kind'], id: string, expectedHolderIndex: number, actor: DecisionTransitionActor,
    routePatch: DecisionRoutePatch): DecisionSqlQuery {
    return {
      sql: `UPDATE human_decisions SET record = record || jsonb_build_object('route', COALESCE(record->'route','{}'::jsonb) || $6::jsonb), updated_at=NOW()
        WHERE id=$1 AND record->>'kind'=$2 AND ${this.openPredicate(recordKind)} AND ${this.transitionActorPredicate()}
          AND record#>>'{route,deliveredAt}' IS NULL
        RETURNING id`,
      params: [id, recordKind, actor.kind, expectedHolderIndex, actor.kind === 'human' ? '' : actor.threadId ?? '', JSON.stringify(routePatch)],
    };
  }

  advanceHolder(recordKind: DecisionRecord['kind'], id: string, expectedHolderIndex: number, actor: DecisionTransitionActor,
    routePatch: DecisionRoutePatch, history: DecisionRouteHistoryEntry, _deadlineNow?: number): DecisionSqlQuery {
    return {
      sql: `UPDATE human_decisions SET record = record || jsonb_build_object('route',
          (COALESCE(record->'route','{}'::jsonb) || $6::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $7::jsonb)), updated_at=NOW()
        WHERE id=$1 AND record->>'kind'=$2 AND ${this.openPredicate(recordKind)} AND ${this.transitionActorPredicate()}
        RETURNING id`,
      params: [id, recordKind, actor.kind, expectedHolderIndex, actor.kind === 'human' ? '' : actor.threadId ?? '', JSON.stringify(routePatch), JSON.stringify([history])],
    };
  }

  settleAs(recordKind: DecisionRecord['kind'], id: string, expectedHolderIndex: number, actor: DecisionTransitionActor,
    status: DecisionSettlementStatus, patch: Partial<Omit<DecisionRecord, 'route'>>, history: DecisionRouteHistoryEntry[] = []): DecisionSqlQuery {
    return {
      sql: `UPDATE human_decisions SET status=$5, record = record || $6::jsonb || jsonb_build_object('route',
          COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $7::jsonb)), updated_at=NOW()
        WHERE id=$1 AND record->>'kind'=$2 AND ${this.openPredicate(recordKind)} AND ${this.answerActorPredicate('$4')}
          AND ${this.settlementPredicate(recordKind, '$5')}
        RETURNING id`,
      params: [id, recordKind, actor.kind, actor.kind === 'human' ? '' : actor.threadId ?? '', status, JSON.stringify(patch), JSON.stringify(history)],
    };
  }

  private openPredicate(recordKind: DecisionRecord['kind']): string {
    return recordKind === 'approval'
      ? "status IN ('pending','deferred')"
      : "COALESCE(record->>'attention','active') NOT IN ('answered','dismissed') AND COALESCE(record->>'expiredReason','') <> 'asker_ended'";
  }

  private transitionActorPredicate(): string {
    return `($3='human' OR (COALESCE((record#>>'{route,holderIndex}')::integer,-1)=$4
      AND ($3='system' OR ($3='agent' AND $5::text<>record->>'conversationId' AND (
        EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(record#>'{route,chain}','[]'::jsonb)) ancestor
          WHERE ancestor->>'kind'='agent' AND ancestor->>'threadId'=$5))))))`;
  }

  private answerActorPredicate(threadParameter: string): string {
    return `($3 IN ('human','system') OR ($3='agent' AND ${threadParameter}::text<>record->>'conversationId' AND (
      EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(record#>'{route,chain}','[]'::jsonb)) ancestor
        WHERE ancestor->>'kind'='agent' AND ancestor->>'threadId'=${threadParameter}))))`;
  }

  private settlementPredicate(recordKind: DecisionRecord['kind'], statusParameter: string): string {
    if (recordKind === 'approval') return `($3='human' OR ($3='system' AND ${statusParameter}='expired') OR ($3='agent' AND ${statusParameter} IN ('approved','denied')))`;
    return `($3='human' OR ($3='system' AND ${statusParameter}='expired') OR ($3='agent' AND ${statusParameter}='answered'))`;
  }
}
