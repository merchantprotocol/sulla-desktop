// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresConnection } from '@sulla/foundation/postgres';
import Logging from '@pkg/utils/logging';
import type { AgentInboxClaim, AgentInboxClaimOptions, AgentInboxEntry, AgentInboxRepository, AgentInboxTarget, AgentMessageKind } from '../../services/AgentInbox';
import { ConsumedInputRegistry } from '../../services/ConsumedInputRegistry';
import { InputAcknowledgementDiagnostics } from '../../services/InputAcknowledgementDiagnostics';
import { PostgresConsumedInputStore } from './PostgresConsumedInputStore';

const LEASE_SECONDS = 120;

export class PostgresAgentInboxRepository implements AgentInboxRepository {
  readonly consumedInputRegistry: ConsumedInputRegistry;
  constructor(
    private readonly connection: PostgresConnection,
    consumedInputRegistry?: ConsumedInputRegistry,
    private readonly acknowledgementDiagnostics = new InputAcknowledgementDiagnostics(Logging.perf),
  ) {
    this.consumedInputRegistry = consumedInputRegistry ?? new ConsumedInputRegistry(new PostgresConsumedInputStore(connection));
  }
  async enqueue(entry: AgentInboxEntry): Promise<boolean> {
    const rows = await this.connection.select<{ message_id: string }>(`INSERT INTO agent_inbox_messages
      (message_id,receiver_channel,receiver_thread_id,receiver_agent_id,sender,kind,body,ids,host_seq)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) ON CONFLICT(message_id) DO NOTHING RETURNING message_id`,
    [entry.envelope.ids.messageId, entry.target.channel, entry.target.threadId ?? null, entry.target.agentId ?? null, entry.envelope.from, entry.envelope.kind, entry.envelope.body, JSON.stringify(entry.envelope.ids), entry.envelope.kind === 'org' ? entry.envelope.ids.hostSeq ?? null : null]);
    return Boolean(rows?.length);
  }
  async claim(target: AgentInboxTarget, owner: string, options?: AgentInboxClaimOptions): Promise<AgentInboxClaim> {
    const excludeMessageIds = [...new Set((options?.excludeMessageIds ?? []).filter(Boolean))];
    const lifecycleOnly = options?.lifecycleOnly === true;
    const excludeKinds = [...new Set((options?.excludeKinds ?? []).filter(Boolean))];
    const rows = await this.connection.select<any>(`WITH candidates AS (
      SELECT message_id FROM agent_inbox_messages WHERE receiver_channel=$1 AND delivered_at IS NULL
        AND ($2::text IS NULL OR receiver_thread_id=$2 OR receiver_thread_id IS NULL)
        AND (kind <> 'human' OR (receiver_thread_id IS NOT NULL AND receiver_thread_id=$2::text))
        AND (lease_expires_at IS NULL OR lease_expires_at<now())
        AND (cardinality($5::text[]) = 0 OR NOT (message_id = ANY($5::text[])))
        AND (NOT $6::boolean OR ids->>'parentLifecycleNotice' = 'true')
        AND (cardinality($7::text[]) = 0 OR NOT (kind = ANY($7::text[])))
        AND (kind='human') = (SELECT (first.kind='human') FROM agent_inbox_messages first
          WHERE first.receiver_channel=$1 AND first.delivered_at IS NULL
            AND ($2::text IS NULL OR first.receiver_thread_id=$2 OR first.receiver_thread_id IS NULL)
            AND (first.kind<>'human' OR (first.receiver_thread_id IS NOT NULL AND first.receiver_thread_id=$2::text))
            AND (first.lease_expires_at IS NULL OR first.lease_expires_at<now())
            AND (cardinality($5::text[]) = 0 OR NOT (first.message_id = ANY($5::text[])))
            AND (NOT $6::boolean OR first.ids->>'parentLifecycleNotice' = 'true')
            AND (cardinality($7::text[]) = 0 OR NOT (first.kind = ANY($7::text[])))
          ORDER BY CASE WHEN first.kind='org' THEN first.host_seq END NULLS LAST,first.created_at,first.message_id LIMIT 1)
        ORDER BY CASE WHEN kind='org' THEN host_seq END NULLS LAST,created_at,message_id FOR UPDATE SKIP LOCKED),
      updated AS (
        UPDATE agent_inbox_messages inbox SET lease_owner=$3,lease_expires_at=now()+($4*interval '1 second')
        FROM candidates WHERE inbox.message_id=candidates.message_id RETURNING inbox.*
      )
      SELECT * FROM updated ORDER BY CASE WHEN kind='org' THEN host_seq END NULLS LAST,created_at,message_id`,
    [target.channel, target.threadId ?? null, owner, LEASE_SECONDS, excludeMessageIds as unknown as string, lifecycleOnly, excludeKinds as unknown as string]);
    return { owner, target, entries: rows.map(row => this.map(row, target)) };
  }
  async hasPending(target: AgentInboxTarget, options?: AgentInboxClaimOptions): Promise<boolean> {
    const excludeMessageIds = [...new Set((options?.excludeMessageIds ?? []).filter(Boolean))];
    const lifecycleOnly = options?.lifecycleOnly === true;
    const excludeKinds = [...new Set((options?.excludeKinds ?? []).filter(Boolean))];
    const rows = await this.connection.select<{ present: number }>(`SELECT 1 AS present FROM agent_inbox_messages
      WHERE receiver_channel=$1 AND delivered_at IS NULL
        AND ($2::text IS NULL OR receiver_thread_id=$2 OR receiver_thread_id IS NULL)
        AND (kind <> 'human' OR (receiver_thread_id IS NOT NULL AND receiver_thread_id=$2::text))
        AND (lease_expires_at IS NULL OR lease_expires_at<now())
        AND (cardinality($3::text[]) = 0 OR NOT (message_id = ANY($3::text[])))
        AND (NOT $4::boolean OR ids->>'parentLifecycleNotice' = 'true')
        AND (cardinality($5::text[]) = 0 OR NOT (kind = ANY($5::text[])))
      LIMIT 1`,
    [target.channel, target.threadId ?? null, excludeMessageIds as unknown as string, lifecycleOnly, excludeKinds as unknown as string]);
    return rows.length > 0;
  }
  /** Non-claiming snapshot for Heartbeat's leased owner; include rows held by a short-lived flush lease. */
  async peekPending(target: AgentInboxTarget, limit: number): Promise<AgentInboxEntry[]> {
    const rows = await this.connection.select<any>(`SELECT * FROM agent_inbox_messages
      WHERE receiver_channel=$1 AND delivered_at IS NULL
      ORDER BY CASE WHEN kind='org' THEN host_seq END NULLS LAST,created_at,message_id
      LIMIT $2`, [target.channel, Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : Number.MAX_SAFE_INTEGER]);
    return rows.map(row => this.map(row, target));
  }
  async acknowledge(claim: AgentInboxClaim): Promise<void> {
    const messageIds = claim.entries.map(entry => entry.envelope.ids.messageId);
    this.consumedInputRegistry.recordConsumed(messageIds);
    await this.consumedInputRegistry.persistConsumed(messageIds);
    const rows = await this.connection.select<{ message_id: string }>(`UPDATE agent_inbox_messages SET delivered_at=now(),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id=ANY($1::text[]) AND delivered_at IS NULL RETURNING message_id`, [messageIds as unknown as string]);
    this.acknowledgementDiagnostics.reportUnmatched(messageIds, (rows ?? []).map(row => row.message_id), 'agent_inbox');
    await this.consumedInputRegistry.recordAcknowledged(messageIds).catch(() => undefined);
  }
  async acknowledgeIds(target: AgentInboxTarget, messageIds: string[]): Promise<void> {
    if (!messageIds.length) return;
    this.consumedInputRegistry.recordConsumed(messageIds);
    await this.consumedInputRegistry.persistConsumed(messageIds);
    // A running graph may consume an inbox steer while its original flush is
    // still releasing a lease. Ack only the exact input IDs, independent of
    // that lease, so the consumed message cannot be replayed after the turn.
    // IDs are globally stable and this path runs only after provider consumption.
    // Matching only those IDs makes the ack durable even if a concurrent retarget
    // or lease renewal raced the original receiver metadata.
    void target;
    const rows = await this.connection.select<{ message_id: string }>(`UPDATE agent_inbox_messages SET delivered_at=now(),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id=ANY($1::text[]) AND delivered_at IS NULL RETURNING message_id`, [messageIds as unknown as string]);
    this.acknowledgementDiagnostics.reportUnmatched(messageIds, (rows ?? []).map(row => row.message_id), 'agent_inbox');
    await this.consumedInputRegistry.recordAcknowledged(messageIds).catch(() => undefined);
  }
  /** Fallback for a restored parent-input wait that no longer has its callback's receiver object. */
  async acknowledgeInputIdsForThread(threadId: string, messageIds: string[]): Promise<void> {
    const uniqueIds = [...new Set(messageIds.map(String).filter(Boolean))];
    if (!uniqueIds.length) return;
    this.consumedInputRegistry.recordConsumed(uniqueIds);
    await this.consumedInputRegistry.persistConsumed(uniqueIds);
    const rows = await this.connection.select<{ message_id: string }>(`UPDATE agent_inbox_messages
      SET receiver_thread_id=COALESCE(receiver_thread_id,$2),delivered_at=now(),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id=ANY($1::text[]) AND (receiver_thread_id=$2 OR receiver_thread_id IS NULL) AND delivered_at IS NULL
      RETURNING message_id`, [uniqueIds as unknown as string, threadId]);
    this.acknowledgementDiagnostics.reportUnmatched(uniqueIds, (rows ?? []).map(row => row.message_id), 'agent_inbox');
    // Clear only IDs now known delivered for this receiver; wrong-thread/missing rows stay suppressed for replay repair.
    const delivered = await this.connection.select<{ message_id: string }>(`SELECT message_id FROM agent_inbox_messages
      WHERE message_id=ANY($1::text[]) AND receiver_thread_id=$2 AND delivered_at IS NOT NULL`, [uniqueIds as unknown as string, threadId]);
    await this.consumedInputRegistry.recordAcknowledged((delivered ?? []).map(row => row.message_id)).catch(() => undefined);
  }
  async retargetClaimEntries(claim: AgentInboxClaim, entries: AgentInboxEntry[]): Promise<void> {
    for (const entry of entries) {
      const rows = await this.connection.select<{ message_id: string }>(`UPDATE agent_inbox_messages
        SET receiver_channel=$3,receiver_thread_id=$4,receiver_agent_id=$5
        WHERE message_id=$1 AND lease_owner=$2 AND delivered_at IS NULL
        RETURNING message_id`, [entry.envelope.ids.messageId, claim.owner, entry.target.channel, entry.target.threadId ?? null, entry.target.agentId ?? null]);
      if (!rows?.length) throw new Error('Could not retarget a claimed remote A2A inbox entry');
    }
  }
  async renew(claim: AgentInboxClaim): Promise<void> {
    await this.connection.run(`UPDATE agent_inbox_messages SET lease_expires_at=now()+($3*interval '1 second')
      WHERE message_id=ANY($1::text[]) AND lease_owner=$2 AND delivered_at IS NULL`, [claim.entries.map(e => e.envelope.ids.messageId) as unknown as string, claim.owner, LEASE_SECONDS]);
  }
  async release(claim: AgentInboxClaim): Promise<void> {
    await this.connection.run(`UPDATE agent_inbox_messages SET lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id=ANY($1::text[]) AND lease_owner=$2 AND delivered_at IS NULL`, [claim.entries.map(e => e.envelope.ids.messageId) as unknown as string, claim.owner]);
  }
  async pendingTargets(): Promise<AgentInboxTarget[]> {
    const rows = await this.connection.select<any>(`SELECT DISTINCT receiver_channel,receiver_thread_id,receiver_agent_id FROM agent_inbox_messages
      WHERE delivered_at IS NULL AND (lease_expires_at IS NULL OR lease_expires_at<now())`);
    return rows.map(row => ({ channel: row.receiver_channel, threadId: row.receiver_thread_id ?? undefined, agentId: row.receiver_agent_id ?? undefined }));
  }
  async pendingLifecycleTargets(): Promise<AgentInboxTarget[]> {
    const rows = await this.connection.select<any>(`SELECT DISTINCT receiver_channel,receiver_thread_id,receiver_agent_id FROM agent_inbox_messages
      WHERE delivered_at IS NULL AND ids->>'parentLifecycleNotice'='true'
        AND (lease_expires_at IS NULL OR lease_expires_at<now())`);
    return rows.map(row => ({ channel: row.receiver_channel, threadId: row.receiver_thread_id ?? undefined, agentId: row.receiver_agent_id ?? undefined }));
  }
  private map(row: any, fallback: AgentInboxTarget): AgentInboxEntry {
    const createdAt = row.created_at instanceof Date ? row.created_at.getTime() : Date.parse(String(row.created_at ?? ''));
    return { target: { channel: row.receiver_channel, threadId: row.receiver_thread_id ?? fallback.threadId, agentId: row.receiver_agent_id ?? (row.kind === 'human' ? undefined : fallback.agentId) },
      envelope: { from: row.sender, kind: row.kind as AgentMessageKind, body: row.body, ids: row.ids },
      ...(Number.isFinite(createdAt) ? { queuedAtMs: createdAt } : {}) };
  }
}
