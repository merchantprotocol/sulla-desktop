// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface DomainWriterMaterialDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

/** One live conversation header that holds messages for a finished thread. */
export interface WriterConversationRef {
  conversationId: string;
  agentId: string | null;
}

/** One persisted conversation_messages row, as reviewable material. */
export interface WriterMaterialMessage {
  seq: string;
  role: string;
  kind: string | null;
  content: string | null;
  toolName: string | null;
  source: string | null;
}

/**
 * Read-only access to the conversation material the domain memory writers
 * review: which conversation headers a finished thread wrote to, and the
 * persisted messages after a writer's bookmark. Never writes.
 */
export class DomainWriterMaterialRepository {
  constructor(private readonly database: DomainWriterMaterialDatabase) {}

  /**
   * Live chat headers linked to a thread id: the header itself, a header whose
   * thread_id is the thread, or a tab linked to it as its backend thread.
   */
  async conversationsForThread(threadId: string): Promise<WriterConversationRef[]> {
    const rows = await this.database.query<{ id: string; agent_id: string | null }>(`
      SELECT h.id, NULLIF(BTRIM(h.thread_state->'thread'->>'agentId'), '') AS agent_id
        FROM conversation_history h
       WHERE h.deleted_at IS NULL
         AND (h.id = $1 OR h.thread_id = $1 OR h.thread_state->'thread'->>'backendThreadId' = $1)
       ORDER BY h.id`, [threadId]);

    return rows.map(row => ({ conversationId: String(row.id), agentId: row.agent_id ?? null }));
  }

  /** Live messages with seq > afterSeq, oldest first, at most limit rows. */
  async messagesAfter(conversationId: string, afterSeq: string, limit: number): Promise<WriterMaterialMessage[]> {
    const rows = await this.database.query<{
      seq: string; role: string; kind: string | null; content: string | null; tool_name: string | null; source: string | null;
    }>(`
      SELECT seq::text AS seq, role, kind, content, tool_name, meta->>'source' AS source
        FROM conversation_messages
       WHERE conversation_id = $1 AND deleted_at IS NULL AND seq > $2::bigint
       ORDER BY seq
       LIMIT $3::int`, [conversationId, afterSeq, Math.max(1, Math.floor(limit))]);

    return rows.map(row => ({
      seq:      String(row.seq),
      role:     String(row.role),
      kind:     row.kind ?? null,
      content:  row.content ?? null,
      toolName: row.tool_name ?? null,
      source:   row.source ?? null,
    }));
  }
}
