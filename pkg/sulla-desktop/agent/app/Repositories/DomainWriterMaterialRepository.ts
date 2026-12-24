// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TranscriptMaterialKey } from '../../memory/writers/TranscriptMaterialKey';
import { TranscriptWriterMaterialRepository } from './TranscriptWriterMaterialRepository';

export interface DomainWriterMaterialDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

/**
 * One material source of a finished thread: a live conversation header
 * (tab threads), or the thread's transcript (job threads) keyed
 * transcript:<threadId>. conversationId is the bookmark key and the
 * source_conversation_id of every write.
 */
export interface WriterConversationRef {
  conversationId: string;
  agentId: string | null;
  /** Where the material is read from; absent means conversation. */
  source?: 'conversation' | 'transcript';
}

/** One persisted conversation_messages row (or mapped transcript event), as reviewable material. */
export interface WriterMaterialMessage {
  seq: string;
  role: string;
  kind: string | null;
  content: string | null;
  toolName: string | null;
  source: string | null;
}

/**
 * Read-only access to the material the domain memory writers review: the
 * sources a finished thread wrote to, and the persisted messages after a
 * writer's bookmark. Tab threads are read from conversation_messages exactly
 * as before. A job thread (sub-agent, manager, worker) has no tab header (at
 * most a placeholder with no conversation_messages); its work lives in
 * agent_transcript_messages, so it is read from its transcript instead.
 * Never writes.
 */
export class DomainWriterMaterialRepository {
  constructor(
    private readonly database: DomainWriterMaterialDatabase,
    private readonly transcripts: TranscriptWriterMaterialRepository = new TranscriptWriterMaterialRepository(database),
  ) {}

  /**
   * Live chat headers linked to a thread id: the header itself, a header whose
   * thread_id is the thread, or a tab linked to it as its backend thread.
   *
   * The transcript is read only for a job thread: one with no tab header
   * (no header at all, as for spawn-agent-* or container thread ids, or only
   * thread-placeholder or graph run headers holding no conversation_messages).
   * Every agent run gets a graph run header from SullaLogger, so treating it as
   * a tab would leave every job thread unread and postponed forever. A tab
   * thread is always read from its headers, even before its messages are
   * persisted (it then has no material yet and is postponed), so it is never
   * reviewed under two bookmark keys.
   */
  async conversationsForThread(threadId: string): Promise<WriterConversationRef[]> {
    const rows = await this.database.query<{ id: string; agent_id: string | null; has_messages: boolean; is_tab: boolean }>(`
      SELECT h.id, NULLIF(BTRIM(h.thread_state->'thread'->>'agentId'), '') AS agent_id,
             EXISTS (SELECT 1 FROM conversation_messages cm WHERE cm.conversation_id = h.id AND cm.deleted_at IS NULL) AS has_messages,
             -- A job thread gets a placeholder (resolveOrCreateHeader) or a graph run header (SullaLogger.logGraphStarted:
             -- type 'graph', no source, never any conversation_messages). Any other live header is a tab.
             -- Read through to_jsonb so a schema without the source or type column reads as a tab.
             ((to_jsonb(h)->>'source') IS DISTINCT FROM 'thread-placeholder'
               AND (to_jsonb(h)->>'type') IS DISTINCT FROM 'graph') AS is_tab
        FROM conversation_history h
       WHERE h.deleted_at IS NULL
         AND (h.id = $1 OR h.thread_id = $1 OR h.thread_state->'thread'->>'backendThreadId' = $1)
       ORDER BY h.id`, [threadId]);

    const headers: WriterConversationRef[] = rows.map(row => ({ conversationId: String(row.id), agentId: row.agent_id ?? null, source: 'conversation' }));
    if (rows.some(row => row.has_messages === true || row.is_tab === true)) return headers;

    const transcript = await this.transcripts.sourceForThread(threadId);
    if (!transcript) return headers;

    return [{ conversationId: transcript.key, agentId: transcript.agentId ?? headers.find(header => header.agentId)?.agentId ?? null, source: 'transcript' }];
  }

  /** Messages with seq > afterSeq, oldest first, at most limit rows, from the source the key names. */
  async messagesAfter(conversationId: string, afterSeq: string, limit: number): Promise<WriterMaterialMessage[]> {
    if (TranscriptMaterialKey.isTranscript(conversationId)) return this.transcripts.messagesAfter(conversationId, afterSeq, limit);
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
