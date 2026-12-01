// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

import { refreshHeader, type Queryable } from './ConversationThreadStore';

export interface ChatPaneReferenceTransactions {
  transaction<T>(work: (db: Queryable) => Promise<T>): Promise<T>;
}

export type ChatPaneReferenceAppendResult = 'appended' | 'exists' | 'no-conversation';

/** Writes "Showing in pane" chips straight into a saved chat's transcript. */
export interface ChatPaneReferenceStore {
  appendToChat(record: ChatPaneReferenceRecord): Promise<ChatPaneReferenceAppendResult>;
}

const FIND_CHAT_SQL = `
  SELECT id, thread_state->'thread'->>'id' AS ui_thread_id
  FROM conversation_history
  WHERE deleted_at IS NULL AND type = 'chat' AND thread_state IS NOT NULL
    AND thread_state->'thread'->>'backendThreadId' = $1
  ORDER BY last_active_at DESC NULLS LAST
  LIMIT 1
`;

const APPEND_SQL = `
  INSERT INTO conversation_messages (id, conversation_id, role, content, kind, position, payload, created_at, updated_at)
  SELECT $1, $2, 'system', '', 'pane_reference',
         (SELECT COALESCE(MAX(m.position), -1) + 1 FROM conversation_messages m WHERE m.conversation_id = $2),
         $3::jsonb, to_timestamp($4::double precision / 1000.0), now()
  WHERE NOT EXISTS (SELECT 1 FROM conversation_messages WHERE id = $1)
  ON CONFLICT (id) DO NOTHING
`;

/**
 * Appends a chip row to the saved conversation of a backend chat thread, for
 * chats that are not open anywhere. Rows use exactly the id and payload shape
 * the renderer's own thread save uses (`<ui thread id>:<message id>`, the UI
 * message verbatim), so a later renderer save of the same chip updates this row
 * instead of duplicating it, and the next load hydrates it as a transcript
 * message. Writes are idempotent per (thread, tool call), and the history
 * header's message_count / last_active_at are refreshed in the same transaction
 * with the thread store's own rules (a system chip never becomes the preview).
 */
export class ChatPaneReferenceRepository implements ChatPaneReferenceStore {
  constructor(private readonly db: ChatPaneReferenceTransactions) {}

  appendToChat(record: ChatPaneReferenceRecord): Promise<ChatPaneReferenceAppendResult> {
    return this.db.transaction(async(client) => {
      const found = await client.query(FIND_CHAT_SQL, [record.threadId]);
      const headerId = found.rows[0]?.id as string | undefined;
      const uiThreadId = found.rows[0]?.ui_thread_id as string | undefined;
      if (!headerId || !uiThreadId) return 'no-conversation';
      // Same per-thread lock as the renderer's thread save, so positions never collide.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('conv-thread:' || $1))`, [uiThreadId]);
      const inserted = await client.query(APPEND_SQL, [`${ uiThreadId }:${ record.id }`, headerId, JSON.stringify(record), record.createdAt]);
      if ((inserted.rowCount ?? 0) === 0) return 'exists';
      // Keep the history header (count, last activity) in step, exactly as a renderer save would.
      await refreshHeader(client, headerId);
      return 'appended';
    });
  }
}
