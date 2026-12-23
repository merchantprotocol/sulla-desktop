// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PostgresClient } from '../PostgresClient';
import { postgresClient } from '../PostgresClient';
import { RuntimeLeaseRepository } from './RuntimeLeaseRepository';

export type PendingChatTurnStatus = 'pending' | 'requeued' | 'handed_off' | 'completed' | 'failed' | 'cancelled';

export interface PendingChatTurnInput {
  channelId: string;
  threadId: string;
  sendId: string;
  triggerType: string;
  message: string;
  scopedWorkflowId?: string;
  overrideAgentId?: string;
  inputSource?: string;
  metadata: Record<string, unknown>;
  allowRetry?: boolean;
  explicitSendNow?: boolean;
}

export interface PendingChatTurnRecord extends Omit<PendingChatTurnInput, 'allowRetry'> {
  status: PendingChatTurnStatus;
  claimOwner: string | null;
  acceptSeq: number;
  resumeAttempts: number;
  createdAt: string;
  stale: boolean;
  lastError?: string;
}

export interface PendingChatTurnAcceptance {
  accepted: boolean;
  dispatch: boolean;
  durable: boolean;
  status: PendingChatTurnStatus;
  deferred?: boolean;
}

interface PendingChatTurnRow {
  channel_id: string;
  thread_id: string;
  send_id: string;
  trigger_type: string;
  message: string;
  scoped_workflow_id: string | null;
  override_agent_id: string | null;
  input_source: string | null;
  metadata: Record<string, unknown> | string | null;
  status: PendingChatTurnStatus;
  claim_owner: string | null;
  accept_seq: string | number;
  resume_attempts: number;
  created_at: Date | string;
  stale?: boolean;
  last_error?: string | null;
}

type PendingChatTurnDatabaseClient = Pick<PostgresClient, 'query' | 'transaction'>
  & Pick<PostgresClient, 'withStatementTimeout'>;

/** Durable acceptance, retry and ordering ledger for renderer-owned chat turns. */
export class PendingChatTurnRepository {
  static readonly OPERATION_TIMEOUT_MS = 2_500;
  static readonly STALE_CUTOFF_MS = 30 * 60_000;

  constructor(
    private readonly client: PendingChatTurnDatabaseClient = postgresClient,
    private readonly leases: Pick<RuntimeLeaseRepository, 'isLive'> = new RuntimeLeaseRepository(client),
    private readonly now: () => number = Date.now,
  ) {}

  /** Inserts once, or atomically reclaims a requeued/dead-owned row for exactly one dispatcher. */
  async accept(turn: PendingChatTurnInput, runtimeId: string): Promise<PendingChatTurnAcceptance> {
    return this.withOperationTimeout(() => this.client.transaction(async transaction => {
      // Lease creation and row acceptance share a transaction. A peer sweep
      // must never observe a newly accepted row before its owner lease exists.
      await transaction.query(`
        INSERT INTO pending_chat_runtime_leases (runtime_id, heartbeat_at)
        VALUES ($1, now())
        ON CONFLICT (runtime_id) DO UPDATE SET heartbeat_at = EXCLUDED.heartbeat_at
      `, [runtimeId]);
      const inserted = await transaction.query<{ send_id: string }>(`
        INSERT INTO pending_chat_turns (
          channel_id, thread_id, send_id, trigger_type, message, scoped_workflow_id,
          override_agent_id, input_source, metadata, claim_owner
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
        ON CONFLICT (channel_id, thread_id, send_id) DO NOTHING
        RETURNING send_id
      `, [
        turn.channelId, turn.threadId, turn.sendId, turn.triggerType, turn.message,
        turn.scopedWorkflowId ?? null, turn.overrideAgentId ?? null, turn.inputSource ?? null,
        JSON.stringify(turn.metadata), runtimeId,
      ]);
      if (inserted.rows.length) return { accepted: true, dispatch: true, durable: true, status: 'pending' };

      const result = await transaction.query<PendingChatTurnRow & { owner_live: boolean }>(`
        SELECT pending.*, EXISTS (
          SELECT 1 FROM pending_chat_runtime_leases lease
          WHERE lease.runtime_id = pending.claim_owner
            AND lease.heartbeat_at > now() - interval '30 seconds'
        ) AS owner_live,
        (pending.created_at <= now() - interval '30 minutes') AS stale
        FROM pending_chat_turns pending
        WHERE channel_id = $1 AND thread_id = $2 AND send_id = $3
        FOR UPDATE
      `, [turn.channelId, turn.threadId, turn.sendId]);
      const prior = result.rows[0];
      if (!prior) return { accepted: false, dispatch: false, durable: true, status: 'failed' };
      if (prior.status === 'completed' || prior.status === 'handed_off') {
        return { accepted: true, dispatch: false, durable: true, status: prior.status };
      }
      if (prior.status === 'pending' && prior.claim_owner === runtimeId) {
        return { accepted: true, dispatch: false, durable: true, status: 'pending' };
      }
      if (prior.status === 'pending' && prior.owner_live) {
        // Another live runtime owns this durable receipt. Do not acknowledge
        // or cache it locally; its owner may die and the row must be retried
        // once the lease expires.
        return { accepted: false, dispatch: false, durable: true, status: 'pending', deferred: true };
      }
      if (prior.stale && !turn.explicitSendNow) {
        return { accepted: false, dispatch: false, durable: true, status: prior.status, deferred: true };
      }
      if (prior.status === 'failed' || prior.status === 'cancelled') {
        if (!turn.allowRetry) return { accepted: false, dispatch: false, durable: true, status: prior.status };
        const retried = await transaction.query<{ send_id: string }>(`
          UPDATE pending_chat_turns
          SET trigger_type = $4, message = $5, scoped_workflow_id = $6,
              override_agent_id = $7, input_source = $8, metadata = $9::jsonb,
              status = 'pending', claim_owner = $10, resume_attempts = 0,
              completed_at = NULL, last_error = NULL
          WHERE channel_id = $1 AND thread_id = $2 AND send_id = $3
            AND status IN ('failed', 'cancelled')
          RETURNING send_id
        `, [
          turn.channelId, turn.threadId, turn.sendId, turn.triggerType, turn.message,
          turn.scopedWorkflowId ?? null, turn.overrideAgentId ?? null, turn.inputSource ?? null,
          JSON.stringify(turn.metadata), runtimeId,
        ]);
        return { accepted: retried.rows.length > 0, dispatch: retried.rows.length > 0, durable: true, status: 'pending' };
      }

      const reclaimed = await transaction.query<{ send_id: string }>(`
        UPDATE pending_chat_turns
        SET status = 'pending', claim_owner = $4, completed_at = NULL, last_error = NULL
        WHERE channel_id = $1 AND thread_id = $2 AND send_id = $3
          AND (status = 'requeued' OR (status = 'pending' AND claim_owner IS DISTINCT FROM $4 AND NOT EXISTS (
            SELECT 1 FROM pending_chat_runtime_leases lease
            WHERE lease.runtime_id = pending_chat_turns.claim_owner
              AND lease.heartbeat_at > now() - interval '30 seconds'
          )))
        RETURNING send_id
      `, [turn.channelId, turn.threadId, turn.sendId, runtimeId]);
      return reclaimed.rows.length
        ? { accepted: true, dispatch: true, durable: true, status: 'pending' }
        : { accepted: false, dispatch: false, durable: true, status: prior.status, deferred: true };
    }));
  }

  async resumeSnapshot(channelId: string, threadId: string): Promise<PendingChatTurnRecord[]> {
    const rows = await this.withOperationTimeout(() => this.client.query<PendingChatTurnRow>(`
      SELECT channel_id, thread_id, send_id, trigger_type, message, scoped_workflow_id,
        override_agent_id, input_source, metadata, status, claim_owner, accept_seq,
        resume_attempts, created_at, last_error,
        (created_at <= now() - interval '30 minutes') AS stale
      FROM pending_chat_turns
      WHERE channel_id = $1 AND thread_id = $2 AND status = 'requeued'
      ORDER BY accept_seq ASC
    `, [channelId, threadId]));
    return rows.map(row => this.toRecord(row));
  }

  /** Terminal send failures remain visible for explicit user retry or discard. */
  async failedResumeAttempts(channelId: string, threadId: string): Promise<PendingChatTurnRecord[]> {
    const rows = await this.withOperationTimeout(() => this.client.query<PendingChatTurnRow>(`
      SELECT channel_id, thread_id, send_id, trigger_type, message, scoped_workflow_id,
        override_agent_id, input_source, metadata, status, claim_owner, accept_seq,
        resume_attempts, created_at, last_error,
        (created_at <= now() - interval '30 minutes') AS stale
      FROM pending_chat_turns
      WHERE channel_id = $1 AND thread_id = $2
        AND status = 'failed'
      ORDER BY accept_seq ASC
    `, [channelId, threadId]));
    return rows.map(row => this.toRecord(row));
  }

  /** Selects only unsettled receipts so thread-state proof metadata can be compacted safely. */
  async findPendingSendIds(channelId: string, threadId: string, sendIds: readonly string[], runtimeId?: string): Promise<string[]> {
    const ids = this.uniqueIds(sendIds);
    if (!ids.length) return [];
    const rows = await this.withOperationTimeout(() => this.client.query<{ send_id: string }>(`
      SELECT send_id
      FROM pending_chat_turns
      WHERE channel_id = $1 AND thread_id = $2
        AND send_id = ANY($3::text[])
        AND status IN ('pending', 'requeued')
        AND ($4::text IS NULL OR claim_owner = $4)
    `, [channelId, threadId, ids, runtimeId ?? null]));
    return rows.map(row => row.send_id);
  }

  async findDeadOwned(runtimeId: string): Promise<PendingChatTurnRecord[]> {
    const rows = await this.withOperationTimeout(() => this.client.query<PendingChatTurnRow>(`
      SELECT pending.channel_id, pending.thread_id, pending.send_id, pending.trigger_type,
        pending.message, pending.scoped_workflow_id, pending.override_agent_id,
        pending.input_source, pending.metadata, pending.status, pending.claim_owner,
        pending.accept_seq, pending.resume_attempts, pending.created_at, pending.last_error,
        (pending.created_at <= now() - interval '30 minutes') AS stale
      FROM pending_chat_turns pending
      WHERE pending.status IN ('pending', 'requeued')
        -- A requeued row with no owner is already durably pullable; only
        -- revisit it if it was reclaimed and its new owner later died.
        AND (pending.status = 'pending' OR pending.claim_owner IS NOT NULL)
        AND pending.claim_owner IS DISTINCT FROM $1
        AND NOT EXISTS (
          SELECT 1 FROM pending_chat_runtime_leases lease
          WHERE lease.runtime_id = pending.claim_owner
            AND lease.heartbeat_at > now() - interval '30 seconds'
        )
      ORDER BY pending.accept_seq ASC
    `, [runtimeId]));
    return rows.map(row => this.toRecord(row));
  }

  /** Keep the startup watcher alive while a peer can still accept work. */
  async hasLiveOwned(runtimeId: string): Promise<boolean> {
    const rows = await this.withOperationTimeout(() => this.client.query<{ present: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pending_chat_runtime_leases lease
        WHERE lease.runtime_id IS DISTINCT FROM $1
          AND lease.heartbeat_at > now() - interval '30 seconds'
      ) AS present
    `, [runtimeId]));
    return rows[0]?.present === true;
  }

  /** CAS-settles a startup candidate; a second runtime cannot count/requeue the same attempt twice. */
  async settleDeadOwned(record: PendingChatTurnRecord, runtimeId: string, result: 'requeued' | 'completed' | 'handed_off' | 'failed'): Promise<boolean> {
    const incrementsAttempt = result === 'requeued';
    const rows = await this.withOperationTimeout(() => this.client.query<{ send_id: string }>(`
      UPDATE pending_chat_turns
      SET status = $6,
          claim_owner = NULL,
          resume_attempts = resume_attempts + $7,
          completed_at = CASE WHEN $6 IN ('completed', 'handed_off', 'failed') THEN now() ELSE NULL END,
          last_error = CASE WHEN $6 = 'failed' THEN 'resume_attempt_limit' ELSE NULL END
      WHERE channel_id = $1 AND thread_id = $2 AND send_id = $3
        AND status = $4 AND resume_attempts = $5
        AND claim_owner IS NOT DISTINCT FROM $8
        AND claim_owner IS DISTINCT FROM $9
        AND status IN ('pending', 'requeued')
        AND NOT EXISTS (
          SELECT 1 FROM pending_chat_runtime_leases lease
          WHERE lease.runtime_id = pending_chat_turns.claim_owner
            AND lease.heartbeat_at > now() - interval '30 seconds'
        )
      RETURNING send_id
    `, [record.channelId, record.threadId, record.sendId, record.status, record.resumeAttempts, result,
      incrementsAttempt ? 1 : 0, record.claimOwner, runtimeId]));
    return rows.length > 0;
  }

  async markCompleted(channelId: string, threadId: string, sendIds: readonly string[], runtimeId?: string): Promise<void> {
    await this.settleOwned(channelId, threadId, sendIds, 'completed', runtimeId);
  }

  async markHandedOff(channelId: string, threadId: string, sendIds: readonly string[], runtimeId?: string): Promise<void> {
    await this.settleOwned(channelId, threadId, sendIds, 'handed_off', runtimeId);
  }

  async markFailed(channelId: string, threadId: string, sendIds: readonly string[], runtimeId: string, reason = 'dispatch_failed'): Promise<void> {
    const ids = this.uniqueIds(sendIds);
    if (!ids.length) return;
    await this.withOperationTimeout(() => this.client.query(`
      UPDATE pending_chat_turns SET status = 'failed', completed_at = now(), last_error = $5
      WHERE channel_id = $1 AND thread_id = $2 AND send_id = ANY($3::text[])
        AND status = 'pending' AND claim_owner = $4
    `, [channelId, threadId, ids, runtimeId, reason]));
  }

  async cancel(channelId: string, threadId: string, sendIds: readonly string[]): Promise<void> {
    const ids = this.uniqueIds(sendIds);
    if (!ids.length) return;
    await this.withOperationTimeout(() => this.client.query(`
      UPDATE pending_chat_turns
      SET status = 'cancelled', completed_at = now(), last_error = 'cancelled_by_user'
      WHERE channel_id = $1 AND thread_id = $2 AND status IN ('pending', 'requeued', 'failed')
        AND (send_id = ANY($3::text[]) OR COALESCE(metadata #> '{humanSend,coalescedSendIds}', '[]'::jsonb) ?| $3::text[])
    `, [channelId, threadId, ids]), 1_500);
  }

  /** Stop settles every unfinished row owned by this runtime for the thread. */
  async cancelOwned(channelId: string, threadId: string, runtimeId: string): Promise<void> {
    await this.withOperationTimeout(() => this.client.query(`
      UPDATE pending_chat_turns
      SET status = 'cancelled', completed_at = now(), last_error = 'cancelled_by_user'
      WHERE channel_id = $1 AND thread_id = $2 AND status = 'pending' AND claim_owner = $3
    `, [channelId, threadId, runtimeId]), 1_500);
  }

  private async settleOwned(channelId: string, threadId: string, sendIds: readonly string[], status: 'completed' | 'handed_off', runtimeId?: string): Promise<void> {
    const ids = this.uniqueIds(sendIds);
    if (!ids.length) return;
    await this.withOperationTimeout(() => this.client.query(`
      UPDATE pending_chat_turns
      SET status = $4, completed_at = now(), last_error = NULL
      WHERE channel_id = $1 AND thread_id = $2 AND send_id = ANY($3::text[])
        AND status IN ('pending', 'requeued')
        AND ($5::text IS NULL OR claim_owner = $5)
    `, [channelId, threadId, ids, status, runtimeId ?? null]));
  }

  private uniqueIds(sendIds: readonly string[]): string[] {
    return [...new Set(sendIds.filter(id => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id)))];
  }

  private withOperationTimeout<T>(operation: () => Promise<T>, timeoutMs = PendingChatTurnRepository.OPERATION_TIMEOUT_MS): Promise<T> {
    return this.client.withStatementTimeout(timeoutMs, operation, AbortSignal.timeout(timeoutMs));
  }

  private toRecord(row: PendingChatTurnRow): PendingChatTurnRecord {
    let metadata: Record<string, unknown> = {};
    try {
      const parsed = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed as Record<string, unknown>;
    } catch { /* Invalid optional metadata must not suppress a durable turn. */ }
    const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;
    return {
      channelId: row.channel_id,
      threadId: row.thread_id,
      sendId: row.send_id,
      triggerType: row.trigger_type,
      message: row.message,
      ...(row.scoped_workflow_id ? { scopedWorkflowId: row.scoped_workflow_id } : {}),
      ...(row.override_agent_id ? { overrideAgentId: row.override_agent_id } : {}),
      ...(row.input_source ? { inputSource: row.input_source } : {}),
      metadata,
      status: row.status,
      claimOwner: row.claim_owner,
      acceptSeq: Number(row.accept_seq),
      resumeAttempts: Number(row.resume_attempts) || 0,
      createdAt,
      ...(row.last_error ? { lastError: row.last_error } : {}),
      stale: typeof row.stale === 'boolean'
        ? row.stale
        : this.now() - Date.parse(createdAt) >= PendingChatTurnRepository.STALE_CUTOFF_MS,
    };
  }
}
