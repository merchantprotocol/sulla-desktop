// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DecisionRecord } from '@pkg/shared/decisions';
import type { DecisionChatCard } from '../../services/DecisionChatCard';
import { DecisionRouteTransitionSqlBuilder, type DecisionRoutePatch, type DecisionSettlementStatus, type DecisionTransitionActor } from '../../repositories/DecisionRouteTransitionSqlBuilder';

export type PublishOutcomeWrite =
  | { state: 'published'; publishOutcome: { state: 'published'; at: number } }
  | { state: 'failed'; error: string; publishOutcome: { state: 'failed'; at: number; error: string; retryable: boolean } };

export interface HumanDecisionQueryClient {
  query<T = any>(sql: string, params?: any[]): Promise<T[]>;
}

/** Persistence for the durable human-decision inbox (`human_decisions`). */
export class HumanDecisionRepository {
  constructor(private readonly client: HumanDecisionQueryClient, private readonly transitions = new DecisionRouteTransitionSqlBuilder()) {}

  /**
   * Save a decision and its chat card in one statement: a Decide row never
   * exists without the outbox entry that puts its card in the chat thread.
   * Only DecisionService calls this.
   */
  async insert(record: DecisionRecord, sessionId: string, card: DecisionChatCard): Promise<void> {
    if (!card || card.decisionId !== record.id) throw new Error('A decision is saved only with its own chat card.');
    await this.client.query(`WITH decision AS (
        INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb) RETURNING id
      ) INSERT INTO decision_chat_cards (decision_id, channel, thread_id, kind, card)
        SELECT id, $5, $6, $7, $8::jsonb FROM decision`,
    [record.id, sessionId, record.status, JSON.stringify(record), card.channel, card.threadId, card.kind, JSON.stringify(card.card)]);
  }

  /** Decide-only approval: a deterministic primary key arbitrates requests across windows/processes. */
  async insertPublishBatch(record: DecisionRecord, sessionId: string): Promise<boolean> {
    const rows = await this.client.query(`INSERT INTO human_decisions (id, session_id, status, record)
      VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [record.id, sessionId, record.status, JSON.stringify(record)]);
    return rows.length > 0;
  }

  /** Atomically close an overdue Teams approval without replacing any other decision state. */
  async expirePublishBatch(id: string, now: number): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions
      SET status = 'expired', record = jsonb_set(record, '{status}', '"expired"'), updated_at = NOW()
      WHERE id = $1 AND status IN ('pending', 'deferred') AND record->>'kind' = 'approval'
        AND record#>'{payload,publishBatch}' IS NOT NULL AND (record->>'expiresAt')::bigint <= $2
      RETURNING record`, [id, now]);
    return rows[0]?.record;
  }

  /** Persist each result separately; a confirmed publish always wins over a concurrent failure. */
  async updatePublishBatchItem(id: string, fileId: string, result: import('@pkg/shared/publishBatch').PublishBatchResult): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions
      SET record = jsonb_set(record, ARRAY['payload','publishBatch','results',$2], $3::jsonb), updated_at = NOW()
      WHERE id = $1 AND status = 'approved' AND record#>>'{answeredBy,kind}' = 'human'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(record#>'{payload,publishBatch,items}') item WHERE item->>'fileId' = $2)
        AND (record#>>ARRAY['payload','publishBatch','results',$2,'state']) IS DISTINCT FROM 'published'
      RETURNING record`, [id, fileId, JSON.stringify(result)]);
    return rows[0]?.record;
  }

  /** Rows from another process session, or past their deadline, are expired as evidence. */
  async expireForeignOrOverdue(sessionId: string, now: number): Promise<void> {
    await this.client.query(`UPDATE human_decisions SET status = 'expired',
      record = jsonb_set(CASE WHEN record->>'kind'='question' AND NOT record ? 'attention' THEN record || '{"attention":"active"}'::jsonb ELSE record END, '{status}', '"expired"'), updated_at = NOW()
      WHERE status IN ('pending', 'deferred') AND NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')
        AND (session_id <> $1 OR (record->>'expiresAt')::bigint <= $2)`, [sessionId, now]);
  }

  async listRecent(): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(
      "SELECT record FROM human_decisions ORDER BY (status IN ('pending', 'deferred')) DESC, updated_at DESC LIMIT 500");
    return rows.map(row => row.record);
  }

  /** Settle a pending/deferred decision owned by this session. True when a row changed. */
  async settle(id: string, status: string, next: DecisionRecord, sessionId: string): Promise<boolean> {
    const rows = await this.client.query(`UPDATE human_decisions SET status = $2, record = $3::jsonb, updated_at = NOW()
        WHERE id = $1 AND status IN ('pending', 'deferred') AND session_id = $4 RETURNING id`,
    [id, status, JSON.stringify(next), sessionId]);
    return rows.length > 0;
  }

  async claimHolder(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, routePatch: DecisionRoutePatch): Promise<boolean> {
    const query = this.transitions.claimHolder('approval', id, expectedHolderIndex, actor, routePatch);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  async advanceHolder(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, routePatch: DecisionRoutePatch,
    history: NonNullable<DecisionRecord['route']>['history'][number], deadlineNow?: number): Promise<boolean> {
    const query = this.transitions.advanceHolder('approval', id, expectedHolderIndex, actor, routePatch, history, deadlineNow);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  async settleAs(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, status: DecisionSettlementStatus,
    patch: Partial<Omit<DecisionRecord, 'route'>>, history: NonNullable<DecisionRecord['route']>['history'] = []): Promise<boolean> {
    const query = this.transitions.settleAs('approval', id, expectedHolderIndex, actor, status, { ...patch, status }, history);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  /**
   * Settle a Files publish approval with no session owner, so it stays decidable after a restart.
   * Only an unexpired publish approval in its own conversation qualifies. True when a row changed.
   */
  async settleDurablePublish(id: string, status: string, next: DecisionRecord, now: number): Promise<boolean> {
    const rows = await this.client.query(`UPDATE human_decisions SET status = $2, record = $3::jsonb, updated_at = NOW()
        WHERE id = $1 AND status IN ('pending', 'deferred') AND record->>'kind' = 'approval'
          AND (NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL)
          AND (record->>'expiresAt')::bigint > $4 AND record->>'conversationId' = $5 RETURNING id`,
    [id, status, JSON.stringify(next), now, next.conversationId]);
    return rows.length > 0;
  }

  /**
   * Records the Files result of an approved publish decision by setting only its outcome keys,
   * so a concurrent attention or dismiss write is never overwritten. A confirmed publish is final.
   */
  async updatePublishOutcome(id: string, outcome: PublishOutcomeWrite): Promise<DecisionRecord | undefined> {
    const failed = outcome.state === 'failed';
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET record = jsonb_set(jsonb_set(jsonb_set(
          CASE WHEN $2::text = 'failed' THEN jsonb_set(record, '{payload,error}', to_jsonb($4::text)) ELSE record #- '{payload,error}' END,
          '{payload,publishApprovalStatus}', to_jsonb($2::text)),
          '{payload,publishOutcome}', $3::jsonb),
          '{error}', CASE WHEN $2::text = 'failed' THEN to_jsonb($4::text) ELSE 'null'::jsonb END),
        updated_at = NOW()
        WHERE id = $1 AND status = 'approved' AND record->>'kind' = 'approval'
          AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
          AND COALESCE(record#>>'{payload,publishOutcome,state}', 'failed') = 'failed'
          AND COALESCE(record#>>'{payload,publishApprovalStatus}', 'pending') IN ('pending', 'failed')
        RETURNING record`,
    [id, outcome.state, JSON.stringify(outcome.publishOutcome), failed ? outcome.error : null]);
    return rows[0]?.record;
  }

  /**
   * Turn an approved publish that never reached Files into a superseded one: a newer draft
   * was requested or published since, so applying it would overwrite newer work.
   */
  async supersedeApprovedPublish(id: string, supersededBy: { decisionId: string; versionId: string; versionLabel: string }, now: number): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status = 'denied',
        record = jsonb_set(jsonb_set(jsonb_set(jsonb_set(jsonb_set(record #- '{payload,error}',
          '{status}', '"denied"'), '{payload,publishApprovalStatus}', '"superseded"'),
          '{payload,supersededBy}', $2::jsonb), '{payload,supersededAt}', to_jsonb($3::bigint)), '{error}', 'null'::jsonb),
        updated_at = NOW()
        WHERE id = $1 AND status = 'approved' AND record->>'kind' = 'approval'
          AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
          AND COALESCE(record#>>'{payload,publishOutcome,state}', 'failed') = 'failed'
          AND record#>>'{payload,publishApprovalStatus}' IN ('pending', 'failed')
        RETURNING record`,
    [id, JSON.stringify(supersededBy), now]);
    return rows[0]?.record;
  }

  /** Remember which outcome the requesting agent was told, so a restart never repeats it. */
  async markPublishOutcomeDelivered(id: string, state: string, at: number): Promise<boolean> {
    const rows = await this.client.query(`UPDATE human_decisions
        SET record = jsonb_set(record, '{payload,outcomeDelivered}', jsonb_build_object('state', $2::text, 'at', $3::bigint)), updated_at = NOW()
        WHERE id = $1 AND record->>'kind' = 'approval' AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
        RETURNING id`, [id, state, at]);
    return rows.length > 0;
  }

  /** Remember that Files acknowledged rejecting this declined, superseded or expired request. */
  async markPublishRejectedInFiles(id: string, at: number): Promise<boolean> {
    const rows = await this.client.query(`UPDATE human_decisions
        SET record = jsonb_set(record, '{payload,filesRejectedAt}', to_jsonb($2::bigint)), updated_at = NOW()
        WHERE id = $1 AND status IN ('denied', 'expired') AND record->>'kind' = 'approval'
          AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
        RETURNING id`, [id, at]);
    return rows.length > 0;
  }

  async expirePending(id: string): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status = 'expired', record = jsonb_set(CASE WHEN record->>'kind'='question' AND NOT record ? 'attention' THEN record || '{"attention":"active"}'::jsonb ELSE record END, '{status}', '"expired"'), updated_at = NOW()
        WHERE id = $1 AND status IN ('pending', 'deferred') RETURNING record`, [id]);
    return rows[0]?.record;
  }

  /** Expire transcript-visible generic approvals without a live waiter; Files publish approvals remain durable. */
  async expireUnavailableApprovals(sessionId: string, ids: string[], waiterIds: string[]): Promise<DecisionRecord[]> {
    if (ids.length === 0) return [];
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status = 'expired',
      record = jsonb_set(record, '{status}', '"expired"'), updated_at = NOW()
      WHERE id = ANY($1::text[]) AND status IN ('pending', 'deferred') AND record->>'kind'='approval'
        AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NULL
        AND (session_id <> $2 OR NOT (id = ANY($3::text[])))
      RETURNING record`, [ids, sessionId, waiterIds]);
    return rows.map(row => row.record);
  }
}
