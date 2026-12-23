// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PostgresClient } from '../PostgresClient';
import { postgresClient } from '../PostgresClient';

export interface PendingChatTurn {
  channelId: string;
  threadId: string;
  messageId: string;
  triggerType: string;
  message: string;
  scopedWorkflowId?: string;
  overrideAgentId?: string;
  inputSource?: string;
  metadata: Record<string, unknown>;
}

export interface PendingChatTurnRecord extends PendingChatTurn {
  status: 'pending' | 'completed' | 'failed' | 'cancelled';
}

type PendingChatTurnDatabaseClient = Pick<PostgresClient, 'query' | 'transaction'>
  & Partial<Pick<PostgresClient, 'withStatementTimeout' | 'withOperationTimeout'>>;

interface PendingChatTurnRow {
  channel_id: string;
  thread_id: string;
  message_id: string;
  trigger_type: string;
  message: string;
  scoped_workflow_id: string | null;
  override_agent_id: string | null;
  input_source: string | null;
  metadata: Record<string, unknown> | string | null;
  status: PendingChatTurnRecord['status'];
  created_at: Date | string;
}

/** Stores accepted human inputs until their turn has committed or was explicitly stopped. */
export class PendingChatTurnRepository {
  private static readonly STATEMENT_TIMEOUT_MS = 2_000;
  private static readonly OPERATION_TIMEOUT_MS = 2_500;

  constructor(private readonly client: PendingChatTurnDatabaseClient = postgresClient) {}

  private withStatementTimeout<T>(operation: () => Promise<T>): Promise<T> {
    const withStatementTimeout = this.client.withStatementTimeout;
    const runWithStatementTimeout = () => withStatementTimeout
      ? withStatementTimeout.call(this.client, PendingChatTurnRepository.STATEMENT_TIMEOUT_MS, operation)
      : operation();
    const withOperationTimeout = this.client.withOperationTimeout;
    return withOperationTimeout
      ? withOperationTimeout.call(this.client, PendingChatTurnRepository.OPERATION_TIMEOUT_MS, runWithStatementTimeout)
      : runWithStatementTimeout();
  }

  /** Inserts a stable message id once and atomically claims it for this runtime. */
  async accept(turn: PendingChatTurn, ownerId: string): Promise<boolean> {
    return this.withStatementTimeout(() => this.client.transaction(async transaction => {
      await transaction.query(`
        INSERT INTO pending_chat_turns (
          channel_id, thread_id, message_id, trigger_type, message,
          scoped_workflow_id, override_agent_id, input_source, metadata
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        ON CONFLICT (channel_id, thread_id, message_id) DO NOTHING
      `, [
        turn.channelId, turn.threadId, turn.messageId, turn.triggerType, turn.message,
        turn.scopedWorkflowId ?? null, turn.overrideAgentId ?? null, turn.inputSource ?? null,
        JSON.stringify(turn.metadata),
      ]);
      const claim = await transaction.query(`
        UPDATE pending_chat_turns
        SET claim_owner = $4
        WHERE channel_id = $1 AND thread_id = $2 AND message_id = $3
          AND status = 'pending' AND claim_owner IS DISTINCT FROM $4
        RETURNING message_id
      `, [turn.channelId, turn.threadId, turn.messageId, ownerId]);
      if ((claim.rowCount ?? claim.rows.length) > 0) return true;

      const humanSend = turn.metadata.humanSend as { route?: unknown } | undefined;
      if (humanSend?.route !== 'new_turn') return false;
      const reopened = await transaction.query(`
        UPDATE pending_chat_turns
        SET trigger_type = $4, message = $5, scoped_workflow_id = $6,
            override_agent_id = $7, input_source = $8, metadata = $9::jsonb,
            status = 'pending', completed_at = NULL, claim_owner = $10
        WHERE channel_id = $1 AND thread_id = $2 AND message_id = $3
          AND status IN ('failed', 'cancelled')
        RETURNING message_id
      `, [
        turn.channelId, turn.threadId, turn.messageId, turn.triggerType, turn.message,
        turn.scopedWorkflowId ?? null, turn.overrideAgentId ?? null, turn.inputSource ?? null,
        JSON.stringify(turn.metadata), ownerId,
      ]);
      return (reopened.rowCount ?? reopened.rows.length) > 0;
    }));
  }

  /** Reclaims unheld pending markers in original acceptance order, including this runtime's failed releases. */
  async claimPending(ownerId: string, heldMessageIds: readonly string[] = []): Promise<PendingChatTurnRecord[]> {
    return this.withStatementTimeout(() => this.client.transaction(async transaction => {
      const result = await transaction.query<PendingChatTurnRow>(`
        WITH claimable AS (
          SELECT channel_id, thread_id, message_id
          FROM pending_chat_turns
          WHERE status = 'pending' AND NOT (message_id = ANY($2::text[]))
          ORDER BY created_at, channel_id, thread_id, message_id
          FOR UPDATE SKIP LOCKED
        )
        UPDATE pending_chat_turns pending
        SET claim_owner = $1
        FROM claimable
        WHERE pending.channel_id = claimable.channel_id
          AND pending.thread_id = claimable.thread_id
          AND pending.message_id = claimable.message_id
        RETURNING pending.channel_id, pending.thread_id, pending.message_id, pending.trigger_type,
                  pending.message, pending.scoped_workflow_id, pending.override_agent_id,
                  pending.input_source, pending.metadata, pending.status, pending.created_at
      `, [ownerId, [...new Set(heldMessageIds)]]);
      return this.sortByCreatedAt(result.rows).map(row => this.toRecord(row));
    }));
  }

  async isPendingOwned(turn: Pick<PendingChatTurn, 'channelId' | 'threadId' | 'messageId'>, ownerId: string): Promise<boolean> {
    const rows = await this.withStatementTimeout(() => this.client.query<{ pending: boolean }>(`
      SELECT status = 'pending' AND claim_owner = $4 AS pending
      FROM pending_chat_turns
      WHERE channel_id = $1 AND thread_id = $2 AND message_id = $3
    `, [turn.channelId, turn.threadId, turn.messageId, ownerId]));
    return rows[0]?.pending === true;
  }

  async hasPending(channelId: string, threadId: string): Promise<boolean> {
    const rows = await this.withStatementTimeout(() => this.client.query<{ pending: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pending_chat_turns
        WHERE channel_id = $1 AND thread_id = $2 AND status = 'pending'
      ) AS pending
    `, [channelId, threadId]));
    return rows[0]?.pending === true;
  }

  async completeConsumed(
    channelId: string,
    threadId: string,
    messageIds: readonly string[],
    ownerId: string,
    status: 'completed' | 'failed' = 'completed',
  ): Promise<void> {
    if (!messageIds.length) return;
    await this.withStatementTimeout(() => this.client.query(`
      UPDATE pending_chat_turns
      SET status = $5, completed_at = now(), claim_owner = NULL,
          trigger_type = '', message = '', scoped_workflow_id = NULL,
          override_agent_id = NULL, input_source = NULL, metadata = '{}'::jsonb
      WHERE channel_id = $1 AND thread_id = $2 AND message_id = ANY($3::text[])
        AND claim_owner = $4 AND status = 'pending'
    `, [channelId, threadId, [...new Set(messageIds)], ownerId, status]));
  }

  async release(turn: Pick<PendingChatTurn, 'channelId' | 'threadId' | 'messageId'>, ownerId: string): Promise<void> {
    await this.withStatementTimeout(() => this.client.query(`
      UPDATE pending_chat_turns SET claim_owner = NULL
      WHERE channel_id = $1 AND thread_id = $2 AND message_id = $3
        AND claim_owner = $4 AND status = 'pending'
    `, [turn.channelId, turn.threadId, turn.messageId, ownerId]));
  }

  /** Cancels only the accepted sends the renderer removed, never newer turns in the same thread. */
  async cancel(channelId: string, threadId: string, messageIds: readonly string[]): Promise<void> {
    const uniqueMessageIds = [...new Set(messageIds)];
    if (!uniqueMessageIds.length) return;
    const sendIds = uniqueMessageIds.map(messageId => messageId.startsWith('user_') ? messageId.slice('user_'.length) : messageId);
    await this.withStatementTimeout(() => this.client.query(`
      UPDATE pending_chat_turns
      SET status = 'cancelled', completed_at = now(), claim_owner = NULL,
          trigger_type = '', message = '', scoped_workflow_id = NULL,
          override_agent_id = NULL, input_source = NULL, metadata = '{}'::jsonb
      WHERE channel_id = $1 AND thread_id = $2 AND status = 'pending'
        AND (message_id = ANY($3::text[])
          OR COALESCE(metadata->'humanSend'->'coalescedSendIds', '[]'::jsonb) ?| $4::text[])
    `, [channelId, threadId, uniqueMessageIds, sendIds]));
  }

  private sortByCreatedAt(rows: PendingChatTurnRow[]): PendingChatTurnRow[] {
    return [...rows].sort((left, right) => {
      const leftTime = left.created_at instanceof Date ? left.created_at.getTime() : Date.parse(left.created_at);
      const rightTime = right.created_at instanceof Date ? right.created_at.getTime() : Date.parse(right.created_at);
      return leftTime - rightTime
        || left.channel_id.localeCompare(right.channel_id)
        || left.thread_id.localeCompare(right.thread_id)
        || left.message_id.localeCompare(right.message_id);
    });
  }

  private toRecord(row: PendingChatTurnRow): PendingChatTurnRecord {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* Malformed optional metadata must not prevent the message from being recovered. */ }
    return {
      channelId: row.channel_id,
      threadId: row.thread_id,
      messageId: row.message_id,
      triggerType: row.trigger_type,
      message: row.message,
      ...(row.scoped_workflow_id ? { scopedWorkflowId: row.scoped_workflow_id } : {}),
      ...(row.override_agent_id ? { overrideAgentId: row.override_agent_id } : {}),
      ...(row.input_source ? { inputSource: row.input_source } : {}),
      metadata,
      status: row.status,
    };
  }
}
