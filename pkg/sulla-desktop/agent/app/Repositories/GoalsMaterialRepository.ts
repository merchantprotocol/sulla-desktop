// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface GoalsMaterialDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

export interface GoalsMaterialMessage {
  readonly conversationId: string;
  readonly seq: string;
  readonly createdAt: Date | string;
  readonly text: string;
}

/** Read-only source for human-authored text in real chat tabs; no transcript or agent turns. */
export class GoalsMaterialRepository {
  static readonly MAX_BATCH_SIZE = 100;
  static readonly MAX_SEED_MESSAGES = 400;

  constructor(private readonly database: GoalsMaterialDatabase) {}

  async messagesAfter(conversationId: string, afterSeq: string, limit: number): Promise<GoalsMaterialMessage[]> {
    const rows = await this.database.query<{
      conversation_id: string;
      seq: string;
      created_at: Date | string;
      content: string;
    }>(`
      SELECT m.conversation_id, m.seq::text AS seq, m.created_at, m.content
        FROM conversation_messages m
        JOIN conversation_history h ON h.id = m.conversation_id
       WHERE m.conversation_id = $1
         AND m.seq > $2::bigint
         AND m.deleted_at IS NULL
         AND ${ GoalsMaterialRepository.HUMAN_CHAT_MESSAGE_PREDICATE }
       ORDER BY m.seq ASC
       LIMIT $3::int`, [conversationId, afterSeq, this.batchLimit(limit)]);

    return rows.map(row => this.map(row));
  }

  /** Recent, human-authored conversation rows for the one-time seed; newest first. */
  async recentHumanMessages(maxAgeMs: number, limit = GoalsMaterialRepository.MAX_SEED_MESSAGES): Promise<GoalsMaterialMessage[]> {
    const rows = await this.database.query<{
      conversation_id: string;
      seq: string;
      created_at: Date | string;
      content: string;
    }>(`
      SELECT m.conversation_id, m.seq::text AS seq, m.created_at, m.content
        FROM conversation_messages m
        JOIN conversation_history h ON h.id = m.conversation_id
       WHERE m.created_at >= now() - ($1::bigint * interval '1 millisecond')
         AND m.deleted_at IS NULL
         AND ${ GoalsMaterialRepository.HUMAN_CHAT_MESSAGE_PREDICATE }
       ORDER BY m.created_at DESC, m.seq DESC
       LIMIT $2::int`, [this.recencyLimit(maxAgeMs), Math.min(GoalsMaterialRepository.MAX_SEED_MESSAGES, this.batchLimit(limit))]);

    return rows.map(row => this.map(row));
  }

  private map(row: { conversation_id: string; seq: string; created_at: Date | string; content: string }): GoalsMaterialMessage {
    return {
      conversationId: String(row.conversation_id),
      seq: String(row.seq),
      createdAt: row.created_at,
      text: String(row.content),
    };
  }

  private batchLimit(value: number): number {
    return Number.isFinite(value) ? Math.max(1, Math.min(GoalsMaterialRepository.MAX_BATCH_SIZE, Math.floor(value))) : GoalsMaterialRepository.MAX_BATCH_SIZE;
  }

  private recencyLimit(value: number): number {
    return Number.isFinite(value) ? Math.max(1, Math.min(365 * 24 * 60 * 60_000, Math.floor(value))) : 180 * 24 * 60 * 60_000;
  }

  private static readonly HUMAN_CHAT_MESSAGE_PREDICATE = `
         h.type = 'chat'
         AND h.deleted_at IS NULL
         AND h.channel_id IS NULL
         -- Reuse the job-header classification from the shared writers: task placeholders and graph-run headers are not user tabs.
         AND (to_jsonb(h)->>'source') IS DISTINCT FROM 'thread-placeholder'
         AND (to_jsonb(h)->>'type') IS DISTINCT FROM 'graph'
         AND COALESCE(h.source, 'desktop') IN ('desktop', 'mobile', 'mobile-relay')
         AND m.role = 'user'
         AND m.kind = 'user'
         AND m.content IS NOT NULL
         AND btrim(m.content) <> ''
         AND NOT (
           lower(COALESCE(m.source, '')) LIKE ANY (ARRAY['heartbeat%', 'a2a%', '%a2a%', 'agent%', 'system%', 'workflow%', 'subconscious%', 'channel%'])
           OR lower(COALESCE(m.meta->>'source', '')) LIKE ANY (ARRAY['heartbeat%', 'a2a%', '%a2a%', 'agent%', 'system%', 'workflow%', 'subconscious%', 'channel%', 'slack%'])
           OR lower(COALESCE(m.payload->'metadata'->>'source', '')) LIKE ANY (ARRAY['heartbeat%', 'a2a%', '%a2a%', 'agent%', 'system%', 'workflow%', 'subconscious%', 'channel%', 'slack%'])
           OR lower(COALESCE(m.payload->'metadata'->>'inputSource', '')) = 'system'
           OR COALESCE(m.payload->'metadata' ? 'remoteA2a', FALSE)
           OR COALESCE(m.payload->'metadata' ? 'remoteA2aStop', FALSE)
           OR COALESCE(m.payload->'metadata' ? 'remoteA2aSkip', FALSE)
           OR COALESCE(m.payload->'metadata' ? 'channelId', FALSE)
           OR COALESCE(m.payload->'metadata' ? 'workspaceId', FALSE)
         )
         AND lower(COALESCE(h.thread_id, '')) NOT LIKE ANY (ARRAY[
           'workflow:%', 'workflow-%', 'subconscious_%', 'memory-writer:%', 'goals-writer:%',
           'transcript:%', 'agent-job-%', 'spawn-agent-%', 'job:%', 'heartbeat-run:%', 'heartbeat-run-%'
         ])
         AND lower(COALESCE(h.id, '')) NOT LIKE ANY (ARRAY[
           'workflow:%', 'workflow-%', 'subconscious_%', 'memory-writer:%', 'goals-writer:%',
           'transcript:%', 'agent-job-%', 'spawn-agent-%', 'job:%', 'heartbeat-run:%', 'heartbeat-run-%'
         ])
         AND left(lower(COALESCE(h.thread_id, '')), 10) <> 'heartbeat_'
         AND left(lower(COALESCE(h.id, '')), 10) <> 'heartbeat_'`;
}
