// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { TranscriptMaterialEventMapper } from '../../memory/writers/TranscriptMaterialEventMapper';
import { TranscriptMaterialKey } from '../../memory/writers/TranscriptMaterialKey';
import { TurnFinishedMemoryNotifier } from '../../memory/writerInbox/TurnFinishedMemoryNotifier';
import type { DomainWriterMaterialDatabase, WriterMaterialMessage } from './DomainWriterMaterialRepository';

/** A job thread's transcript as one material source. */
export interface TranscriptMaterialRef {
  /** transcript:<threadId>: the bookmark key and source_conversation_id of every write. */
  key: string;
  agentId: string | null;
}

/**
 * Read-only access to a job thread's transcript (agent_transcript_messages)
 * as writer material. Seqs are the table's BIGSERIAL id: monotonic per
 * insert and stable, so a bookmark on it is resumable. Only event types that
 * can hold material are read; each row read becomes one material message
 * (empty when it holds nothing worth review), so a range always covers every
 * id it read. Memory-writer threads are never read. Never writes.
 */
export class TranscriptWriterMaterialRepository {
  /** Event filter shared by the existence check and the page read: user/assistant messages, Sulla tool calls, CLI turns. */
  private static readonly MATERIAL_EVENTS = `(
        m.event_type IN ('message', 'tool_call')
        OR (m.event_type = 'cli_event' AND m.raw_event->'event'->>'type' IN ('assistant', 'user', 'item.completed'))
      )`;

  constructor(
    private readonly database: DomainWriterMaterialDatabase,
    private readonly mapper: TranscriptMaterialEventMapper = new TranscriptMaterialEventMapper(),
  ) {}

  /** The thread's transcript source, or null when it has no material rows (or is a memory-writer thread). */
  async sourceForThread(threadId: string): Promise<TranscriptMaterialRef | null> {
    if (this.excluded(threadId)) return null;
    const rows = await this.database.query<{ agent_id: string | null }>(`
      SELECT NULLIF(BTRIM(m.agent_id), '') AS agent_id
        FROM agent_transcript_messages m
       WHERE m.thread_id = $1 AND m.raw_event IS NOT NULL
         AND ${ TranscriptWriterMaterialRepository.MATERIAL_EVENTS }
       ORDER BY m.id DESC
       LIMIT 1`, [threadId]);
    if (!rows.length) return null;

    return { key: TranscriptMaterialKey.forThread(threadId), agentId: rows[0].agent_id ?? null };
  }

  /** Material rows with id > afterSeq, oldest first, at most limit rows, wallet-sealed and mapped. */
  async messagesAfter(key: string, afterSeq: string, limit: number): Promise<WriterMaterialMessage[]> {
    const threadId = TranscriptMaterialKey.threadIdOf(key);
    if (!threadId || this.excluded(threadId)) return [];
    const rows = await this.database.query<{ id: string; event_type: string | null; role: string | null; raw_event: unknown }>(`
      SELECT m.id::text AS id, m.event_type, m.role, m.raw_event
        FROM agent_transcript_messages m
       WHERE m.thread_id = $1 AND m.id > $2::bigint AND m.raw_event IS NOT NULL
         AND ${ TranscriptWriterMaterialRepository.MATERIAL_EVENTS }
       ORDER BY m.id
       LIMIT $3::int`, [threadId, afterSeq, Math.max(1, Math.floor(limit))]);
    if (!rows.length) return [];

    const entries = this.mapper.map(
      threadId,
      rows.map(row => ({ id: String(row.id), eventType: row.event_type ?? null, role: row.role ?? null, rawEvent: this.parse(row.raw_event) })),
      await this.walletCallIds(threadId),
      await this.priorWalletToolUseIds(threadId, afterSeq),
    );

    return rows.map((row, index) => ({
      seq:      String(row.id),
      role:     entries[index].role,
      kind:     entries[index].kind,
      content:  entries[index].content || null,
      // The mapper already labels tool calls and results; a toolName would make the formatter label them twice.
      toolName: null,
      source:   'transcript',
    }));
  }

  /** Wallet call ids the transcript writer saved for the thread; the seal re-applies them on read. */
  private async walletCallIds(threadId: string): Promise<string[]> {
    const rows = await this.database.query<{ wallet_call_ids: string[] | null }>(`
      SELECT wallet_call_ids FROM agent_transcript_cursors WHERE thread_id = $1`, [threadId]);

    return (rows[0]?.wallet_call_ids ?? []).map(String);
  }

  /**
   * Ids of wallet/crypto Claude Code tool calls on earlier pages (id <=
   * afterSeq), so a tool_result whose call was on a previous page is still
   * dropped. Reads only the tool_use id and name, never arguments or results.
   */
  private async priorWalletToolUseIds(threadId: string, afterSeq: string): Promise<string[]> {
    if (afterSeq === '0') return [];
    const rows = await this.database.query<{ id: string }>(`
      SELECT DISTINCT block->>'id' AS id
        FROM agent_transcript_messages m
       CROSS JOIN LATERAL jsonb_array_elements(
             CASE WHEN jsonb_typeof(m.raw_event->'event'->'message'->'content') = 'array'
                  THEN m.raw_event->'event'->'message'->'content' ELSE '[]'::jsonb END) AS block
       WHERE m.thread_id = $1 AND m.id <= $2::bigint
         AND m.event_type = 'cli_event' AND m.raw_event->'event'->>'type' = 'assistant'
         AND block->>'type' = 'tool_use' AND NULLIF(block->>'id', '') IS NOT NULL
         AND block->>'name' ~* '(wallet|crypto)'`, [threadId, afterSeq]);

    return rows.map(row => String(row.id));
  }

  private excluded(threadId: string): boolean {
    return !String(threadId || '').trim() || TurnFinishedMemoryNotifier.isMemoryWriterThread(threadId);
  }

  /** pg returns jsonb parsed; tolerate a driver that hands back text. */
  private parse(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
}
