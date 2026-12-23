// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// ConversationHistoryModel.ts
// Centralized conversation history persistence in PostgreSQL.
// Replaces fragmented storage across localStorage, Redis TTL, and disk logs.

import { postgresClient } from '../PostgresClient';
import { ConversationThreadStore } from './ConversationThreadStore';
import { HeartbeatLineage } from '../../services/HeartbeatLineage';

export type ConversationHistoryType = 'chat' | 'browser' | 'workflow' | 'graph';
export type ConversationHistoryStatus = 'active' | 'closed' | 'archived' | 'deleted';

export interface ConversationHistoryRecord {
  id:             string;
  thread_id?:     string;
  session_id?:    string;
  type:           ConversationHistoryType;
  title?:         string;
  summary?:       string;
  url?:           string;
  favicon?:       string;
  channel_id?:    string;
  agent_id?:      string;
  tab_id?:        string;
  status:         ConversationHistoryStatus;
  message_count:  number;
  created_at:     string;
  last_active_at: string;
  closed_at?:     string;
  log_file?:      string;
  last_summary?:  string;
  pinned:         boolean;
  pinned_at?:     string;
  archived:       boolean;
  archived_at?:   string;
  unread_count:   number;
  updated_at:     string;
  deleted_at?:    string;
  hidden:         boolean;
  tags:           string[];
}

export interface GraphHistoryOrigin { delegated:boolean; builtin?:boolean }

export interface RecordConversationInput {
  graphOrigin?: GraphHistoryOrigin;
  id:            string;
  type:          ConversationHistoryType;
  thread_id?:    string;
  session_id?:   string;
  title?:        string;
  summary?:      string;
  url?:          string;
  favicon?:      string;
  channel_id?:   string;
  agent_id?:     string;
  tab_id?:       string;
  status?:       ConversationHistoryStatus;
  log_file?:     string;
  last_summary?: string;
  pinned?:       boolean;
  /** Explicit override. Omit to let recordConversation() derive it from channel_id (see isHiddenChannel). */
  hidden?:       boolean;
  /** Graph provenance only; HeartbeatLineage derives the stored tags from it. */
  lineageMetadata?: unknown;
}

/**
 * Internal machinery channels that must never surface in user-facing
 * history: the `subconscious:<agent>` namespace (memory-recall, observation
 * writer/recall, summarizer, dreaming loops) plus the named worker/dispatch
 * channels agents are spawned on. Mirrors migration 0058's backfill
 * predicate — keep the two in sync if this set changes.
 */
const HIDDEN_WORKER_CHANNELS = new Set(['codex-test', 'thinker-worker', 'opus-worker', 'fable-planner']);

function isHiddenChannel(channelId?: string | null): boolean {
  if (!channelId) return false;
  return channelId.startsWith('subconscious') || HIDDEN_WORKER_CHANNELS.has(channelId);
}

export class ConversationHistoryModel {
  private static readonly TABLE = 'conversation_history';

  /** Batched lookup by id: one round trip instead of one getById per task. Missing ids are absent from the map. */
  static async getByIds(ids: string[]): Promise<Map<string, ConversationHistoryRecord>> {
    const unique = [...new Set(ids.filter(Boolean))];
    const found = new Map<string, ConversationHistoryRecord>();
    if (unique.length === 0) return found;
    try {
      const rows = await postgresClient.queryAll<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE id = ANY($1::text[])
      `, [unique]);
      for (const row of rows) found.set(row.id, row);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get by ids:', err);
    }
    return found;
  }

  // ──────────────────────────────────────────────
  // Table setup
  // ──────────────────────────────────────────────

  static async ensureTable(): Promise<void> {
    try {
      await postgresClient.query(`
        CREATE TABLE IF NOT EXISTS ${ ConversationHistoryModel.TABLE } (
          id              TEXT PRIMARY KEY,
          thread_id       TEXT,
          session_id      TEXT,
          type            TEXT NOT NULL,
          title           TEXT,
          summary         TEXT,
          url             TEXT,
          favicon         TEXT,
          channel_id      TEXT,
          agent_id        TEXT,
          tab_id          TEXT,
          status          TEXT DEFAULT 'active',
          message_count   INTEGER DEFAULT 0,
          created_at      TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          last_active_at  TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          closed_at       TIMESTAMP WITH TIME ZONE,
          log_file        TEXT,
          training_file   TEXT,  -- unused; kept so existing tables need no migration
          last_summary    TEXT,
          pinned          BOOLEAN DEFAULT FALSE,
          archived        BOOLEAN NOT NULL DEFAULT FALSE,
          pinned_at       TIMESTAMP WITH TIME ZONE,
          archived_at     TIMESTAMP WITH TIME ZONE,
          unread_count    INTEGER NOT NULL DEFAULT 0,
          updated_at      TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP,
          deleted_at      TIMESTAMP WITH TIME ZONE,
          hidden          BOOLEAN NOT NULL DEFAULT FALSE
          ,tags           TEXT[] NOT NULL DEFAULT '{}'
        )
      `);

      // Create indexes
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_thread_id   ON ${ ConversationHistoryModel.TABLE }(thread_id)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_session_id  ON ${ ConversationHistoryModel.TABLE }(session_id)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_status      ON ${ ConversationHistoryModel.TABLE }(status)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_type        ON ${ ConversationHistoryModel.TABLE }(type)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_last_active ON ${ ConversationHistoryModel.TABLE }(last_active_at DESC)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_created_at  ON ${ ConversationHistoryModel.TABLE }(created_at DESC)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_channel_id  ON ${ ConversationHistoryModel.TABLE }(channel_id)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_agent_id    ON ${ ConversationHistoryModel.TABLE }(agent_id)`);
      await postgresClient.query(`CREATE INDEX IF NOT EXISTS idx_conv_history_tags ON ${ ConversationHistoryModel.TABLE } USING GIN(tags)`);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to ensure table:', err);
    }
  }

  // ──────────────────────────────────────────────
  // Core CRUD
  // ──────────────────────────────────────────────

  private static async hiddenAtStart(meta: RecordConversationInput): Promise<boolean> {
    if (meta.hidden !== undefined) return meta.hidden;
    const slug = meta.channel_id;
    if (meta.type !== 'graph' || (slug !== 'advisor' && slug !== 'opus-worker')) return isHiddenChannel(slug);
    if (slug === 'advisor' && !meta.graphOrigin?.delegated) return false;
    // Prefer the definition captured by this graph. Old checkpoints predate that metadata:
    // consult the exact row, never an alias that might now point at a custom agent.
    const builtin = meta.graphOrigin?.builtin ?? (await postgresClient.queryOne<{ is_builtin:boolean }>(
      'SELECT is_builtin FROM agent_definitions WHERE slug=$1', [slug]))?.is_builtin;
    return builtin ?? (slug === 'opus-worker');
  }

  /**
   * Insert or upsert a conversation record. Best effort: a failed write is logged, never thrown.
   */
  static async recordConversation(meta: RecordConversationInput): Promise<void> {
    try {
      await this.recordConversationStrict(meta);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to record conversation:', err);
    }
  }

  /** Same upsert, but rejects when the row was not stored, for callers that must retry a failed write. */
  static async recordConversationStrict(meta: RecordConversationInput): Promise<void> {
    const hidden = await this.hiddenAtStart(meta);
    const tags = new HeartbeatLineage().tagsForMetadata(meta.lineageMetadata);
    const stored = await postgresClient.query<{ id: string }>(`
      INSERT INTO ${ ConversationHistoryModel.TABLE }
        (id, thread_id, session_id, type, title, summary, url, favicon,
         channel_id, agent_id, tab_id, status, log_file,
         last_summary, pinned, hidden, tags, created_at, last_active_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::text[], NOW(), NOW())
      ON CONFLICT (id) DO UPDATE SET
        thread_id      = COALESCE(EXCLUDED.thread_id, ${ ConversationHistoryModel.TABLE }.thread_id),
        session_id     = COALESCE(EXCLUDED.session_id, ${ ConversationHistoryModel.TABLE }.session_id),
        type           = EXCLUDED.type,
        title          = COALESCE(EXCLUDED.title, ${ ConversationHistoryModel.TABLE }.title),
        summary        = COALESCE(EXCLUDED.summary, ${ ConversationHistoryModel.TABLE }.summary),
        url            = COALESCE(EXCLUDED.url, ${ ConversationHistoryModel.TABLE }.url),
        favicon        = COALESCE(EXCLUDED.favicon, ${ ConversationHistoryModel.TABLE }.favicon),
        channel_id     = COALESCE(EXCLUDED.channel_id, ${ ConversationHistoryModel.TABLE }.channel_id),
        agent_id       = COALESCE(EXCLUDED.agent_id, ${ ConversationHistoryModel.TABLE }.agent_id),
        tab_id         = COALESCE(EXCLUDED.tab_id, ${ ConversationHistoryModel.TABLE }.tab_id),
        status         = COALESCE(EXCLUDED.status, ${ ConversationHistoryModel.TABLE }.status),
        log_file       = COALESCE(EXCLUDED.log_file, ${ ConversationHistoryModel.TABLE }.log_file),
        last_summary   = COALESCE(EXCLUDED.last_summary, ${ ConversationHistoryModel.TABLE }.last_summary),
        pinned         = COALESCE(EXCLUDED.pinned, ${ ConversationHistoryModel.TABLE }.pinned),
        hidden         = EXCLUDED.hidden OR ${ ConversationHistoryModel.TABLE }.hidden,
        tags           = ARRAY(SELECT DISTINCT tag FROM unnest(${ ConversationHistoryModel.TABLE }.tags || EXCLUDED.tags) AS tag),
        last_active_at = NOW()
      RETURNING id
    `, [
      meta.id,
      meta.thread_id ?? null,
      meta.session_id ?? null,
      meta.type,
      meta.title ?? null,
      meta.summary ?? null,
      meta.url ?? null,
      meta.favicon ?? null,
      meta.channel_id ?? null,
      meta.agent_id ?? null,
      meta.tab_id ?? null,
      meta.status ?? 'active',
      meta.log_file ?? null,
      meta.last_summary ?? null,
      meta.pinned ?? false,
      hidden,
      tags,
    ]);
    // RETURNING proves the row was written; a shutting-down client resolves with no rows.
    if (!stored.length) throw new Error('Conversation history row was not stored');
  }

  /**
   * Bump last_active_at and optionally update message_count.
   */
  static async updateActivity(id: string, messageCount?: number): Promise<void> {
    try {
      if (messageCount !== undefined) {
        await postgresClient.query(`
          UPDATE ${ ConversationHistoryModel.TABLE }
          SET last_active_at = NOW(), message_count = $2
          WHERE id = $1
        `, [id, messageCount]);
      } else {
        await postgresClient.query(`
          UPDATE ${ ConversationHistoryModel.TABLE }
          SET last_active_at = NOW(), message_count = message_count + 1
          WHERE id = $1
        `, [id]);
      }
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to update activity:', err);
    }
  }

  /**
   * Close a conversation (set status='closed', closed_at=now).
   */
  static async closeConversation(id: string): Promise<void> {
    try {
      await postgresClient.query(`
        UPDATE ${ ConversationHistoryModel.TABLE }
        SET status = 'closed', closed_at = NOW(), last_active_at = NOW()
        WHERE id = $1
      `, [id]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to close conversation:', err);
    }
  }

  /**
   * Update the title of a conversation.
   */
  static async updateTitle(id: string, title: string): Promise<void> {
    try {
      await postgresClient.query(`
        UPDATE ${ ConversationHistoryModel.TABLE }
        SET title = $2, last_active_at = NOW()
        WHERE id = $1
      `, [id, title]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to update title:', err);
    }
  }

  /**
   * Update summary and optionally last_summary (cached observations JSON).
   */
  static async updateSummary(id: string, summary: string, lastSummary?: string): Promise<void> {
    try {
      if (lastSummary !== undefined) {
        await postgresClient.query(`
          UPDATE ${ ConversationHistoryModel.TABLE }
          SET summary = $2, last_summary = $3, last_active_at = NOW()
          WHERE id = $1
        `, [id, summary, lastSummary]);
      } else {
        await postgresClient.query(`
          UPDATE ${ ConversationHistoryModel.TABLE }
          SET summary = $2, last_active_at = NOW()
          WHERE id = $1
        `, [id, summary]);
      }
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to update summary:', err);
    }
  }

  // ──────────────────────────────────────────────
  // Queries
  // ──────────────────────────────────────────────

  /**
   * Get recent conversations ordered by last_active_at, optionally filtered by type.
   */
  static async getRecent(limit = 50, type?: ConversationHistoryType): Promise<ConversationHistoryRecord[]> {
    try {
      if (type) {
        return await postgresClient.query<ConversationHistoryRecord>(`
          SELECT * FROM ${ ConversationHistoryModel.TABLE }
          WHERE type = $1 AND deleted_at IS NULL AND archived = FALSE
            AND hidden = FALSE
          ORDER BY pinned DESC, pinned_at DESC NULLS LAST, last_active_at DESC
          LIMIT $2
        `, [type, limit]);
      }
      return await postgresClient.query<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE deleted_at IS NULL AND archived = FALSE
          AND hidden = FALSE
        ORDER BY pinned DESC, pinned_at DESC NULLS LAST, last_active_at DESC
        LIMIT $1
      `, [limit]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get recent:', err);
      return [];
    }
  }

  /**
   * Conversations run on one agent channel, newest first. Includes hidden
   * rows — the Agents tab asks for a specific agent, subconscious ones too.
   */
  static async getByChannel(channelId: string, limit = 50, offset = 0): Promise<ConversationHistoryRecord[]> {
    try {
      return await postgresClient.query<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE channel_id = $1 AND deleted_at IS NULL
        ORDER BY last_active_at DESC
        LIMIT $2 OFFSET $3
      `, [channelId, limit, offset]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get by channel:', err);
      return [];
    }
  }

  /**
   * Escape SQL LIKE/ILIKE wildcard characters (\, %, _) so user input matches literally.
   */
  private static escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, ch => `\\${ ch }`);
  }

  /**
   * Search conversations by title and summary using ILIKE.
   */
  static async search(query: string, limit = 100): Promise<ConversationHistoryRecord[]> {
    try {
      const safeLimit = Math.max(1, Math.min(Math.floor(Number(limit) || 100), 100));
      const pattern = `%${ ConversationHistoryModel.escapeLike(query) }%`;
      return await postgresClient.query<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE (title ILIKE $1 ESCAPE '\\' OR summary ILIKE $1 ESCAPE '\\') AND deleted_at IS NULL AND archived = FALSE
          AND hidden = FALSE
        ORDER BY pinned DESC, pinned_at DESC NULLS LAST, last_active_at DESC
        LIMIT $2
      `, [pattern, safeLimit]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to search:', err);
      return [];
    }
  }

  /**
   * Get conversations within a date range.
   */
  static async getByDateRange(from: Date, to: Date): Promise<ConversationHistoryRecord[]> {
    try {
      return await postgresClient.query<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE created_at >= $1 AND created_at <= $2 AND deleted_at IS NULL AND archived = FALSE
          AND hidden = FALSE
        ORDER BY last_active_at DESC
      `, [from.toISOString(), to.toISOString()]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get by date range:', err);
      return [];
    }
  }

  /**
   * Point existing history rows at the chat thread they display. Chat rows are
   * keyed by tab id, but the renderer saves the transcript under its thread
   * id — without this link, reopening from History can only find the
   * transcript through a renderer localStorage pointer. Messages saved before
   * the link (on a hidden 'thread-placeholder' header) are adopted onto the
   * tab row (ConversationThreadStore.adoptThreadMessages). UPDATE-only
   * (never resurrects a cleared row) and leaves last_active_at alone so a
   * backfill doesn't reorder History.
   */
  static async linkThreads(links: { id: string; threadId: string }[]): Promise<void> {
    const valid = links.filter(l => l?.id && l?.threadId);
    if (valid.length === 0) return;
    try {
      await postgresClient.query(`
        UPDATE ${ ConversationHistoryModel.TABLE } AS h
        SET thread_id = l.thread_id
        FROM unnest($1::text[], $2::text[]) AS l(id, thread_id)
        WHERE h.id = l.id AND h.thread_id IS DISTINCT FROM l.thread_id
      `, [valid.map(l => l.id), valid.map(l => l.threadId)]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to link threads:', err);
      return;
    }
    // Fold any transcript saved under a hidden thread placeholder into the tab row.
    for (const l of valid) {
      try {
        await ConversationThreadStore.adoptThreadMessages(l.id, l.threadId);
      } catch (err) {
        console.error(`[ConversationHistoryModel] Failed to adopt thread ${ l.threadId } into ${ l.id }:`, err);
      }
    }
  }

  /**
   * Lookup by thread_id.
   */
  /** Every live row for one chat thread (a thread reopened in another tab gets its own row). */
  static async listByThread(threadId: string): Promise<ConversationHistoryRecord[]> {
    return postgresClient.queryAll<ConversationHistoryRecord>(`
      SELECT * FROM ${ ConversationHistoryModel.TABLE }
      WHERE thread_id = $1 AND deleted_at IS NULL
    `, [threadId]);
  }

  static async getByThread(threadId: string): Promise<ConversationHistoryRecord | null> {
    try {
      return await postgresClient.queryOne<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE thread_id = $1
        ORDER BY last_active_at DESC
        LIMIT 1
      `, [threadId]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get by thread:', err);
      return null;
    }
  }

  /**
   * Lookup by id.
   */
  static async getById(id: string): Promise<ConversationHistoryRecord | null> {
    try {
      return await postgresClient.queryOne<ConversationHistoryRecord>(`
        SELECT * FROM ${ ConversationHistoryModel.TABLE }
        WHERE id = $1
      `, [id]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get by id:', err);
      return null;
    }
  }

  // ──────────────────────────────────────────────
  // Deletion & archival
  // ──────────────────────────────────────────────

  /** Recoverable delete. Transcript rows and thread state remain intact. */
  static async deleteConversation(id: string): Promise<void> {
    await ConversationHistoryModel.update(id, { deleted: true });
  }

  static async update(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean; unread_count?: number; deleted?: boolean }): Promise<ConversationHistoryRecord | null> {
    const title = patch.title === undefined ? null : patch.title.trim();
    if (patch.title !== undefined && !title) throw new Error('Conversation title cannot be empty');
    return await postgresClient.queryOne<ConversationHistoryRecord>(`
      UPDATE ${ ConversationHistoryModel.TABLE }
      SET title = CASE WHEN $2::boolean THEN $3 ELSE title END,
          pinned = CASE WHEN $5::boolean IS TRUE THEN FALSE ELSE COALESCE($4, pinned) END,
          pinned_at = CASE
            WHEN $5::boolean IS TRUE OR $4::boolean IS FALSE THEN NULL
            WHEN $4::boolean IS TRUE AND pinned IS FALSE THEN NOW()
            ELSE pinned_at
          END,
          archived = COALESCE($5, archived),
          archived_at = CASE WHEN $5::boolean IS NULL THEN archived_at WHEN $5 THEN NOW() ELSE NULL END,
          unread_count = COALESCE($6, unread_count),
          deleted_at = CASE WHEN $7::boolean IS NULL THEN deleted_at WHEN $7 THEN NOW() ELSE NULL END,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `, [id, patch.title !== undefined, title, patch.pinned ?? null, patch.archived ?? null, patch.unread_count ?? null, patch.deleted ?? null]);
  }

  static async list(view: 'active' | 'archived' | 'deleted' = 'active', limit = 200, type?: ConversationHistoryType): Promise<ConversationHistoryRecord[]> {
    const visibility = view === 'deleted'
      ? 'deleted_at IS NOT NULL'
      : `deleted_at IS NULL AND archived = ${ view === 'archived' ? 'TRUE' : 'FALSE' }`;
    return await postgresClient.query<ConversationHistoryRecord>(`
      SELECT * FROM ${ ConversationHistoryModel.TABLE }
      WHERE ${ visibility } AND hidden = FALSE AND ($1::text IS NULL OR type = $1)
      ORDER BY pinned DESC, pinned_at DESC NULLS LAST, last_active_at DESC
      LIMIT $2
    `, [type ?? null, limit]);
  }

  static async searchView(query: string, view: 'active' | 'archived' | 'deleted' = 'active', type?: ConversationHistoryType): Promise<ConversationHistoryRecord[]> {
    // Searching History includes archived conversations, matching the approved
    // UX. The dedicated Archived and Recently deleted views remain scoped.
    const visibility = view === 'deleted'
      ? 'deleted_at IS NOT NULL'
      : view === 'archived' ? 'deleted_at IS NULL AND archived = TRUE' : 'deleted_at IS NULL';
    const pattern = `%${ ConversationHistoryModel.escapeLike(query) }%`;
    return await postgresClient.query<ConversationHistoryRecord>(`
      SELECT * FROM ${ ConversationHistoryModel.TABLE }
      WHERE ${ visibility } AND hidden = FALSE AND ($2::text IS NULL OR type = $2)
        AND (title ILIKE $1 ESCAPE '\\' OR summary ILIKE $1 ESCAPE '\\' OR last_message_preview ILIKE $1 ESCAPE '\\')
      ORDER BY pinned DESC, pinned_at DESC NULLS LAST, last_active_at DESC LIMIT 100
    `, [pattern, type ?? null]);
  }

  /**
   * Bulk delete with optional date filter. Returns deleted entries so caller can clean up files.
   */
  static async clearHistory(olderThan?: Date): Promise<ConversationHistoryRecord[]> {
    try {
      if (olderThan) {
        const deleted = await postgresClient.query<ConversationHistoryRecord>(`
          DELETE FROM ${ ConversationHistoryModel.TABLE }
          WHERE created_at >= $1
          RETURNING *
        `, [olderThan.toISOString()]);
        return deleted;
      }
      const deleted = await postgresClient.query<ConversationHistoryRecord>(`
        DELETE FROM ${ ConversationHistoryModel.TABLE }
        RETURNING *
      `);
      return deleted;
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to clear history:', err);
      return [];
    }
  }

  /**
   * Set status='archived'.
   */
  static async archiveConversation(id: string): Promise<void> {
    try {
      await postgresClient.query(`
        UPDATE ${ ConversationHistoryModel.TABLE }
        SET archived = TRUE
        WHERE id = $1
      `, [id]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to archive conversation:', err);
    }
  }

  /**
   * Toggle pinned state.
   */
  static async pin(id: string, pinned: boolean): Promise<void> {
    try {
      await postgresClient.query(`
        UPDATE ${ ConversationHistoryModel.TABLE }
        SET pinned = $2
        WHERE id = $1
      `, [id, pinned]);
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to update pin:', err);
    }
  }

  /**
   * Return the log_file path for cleanup.
   */
  static async getFileAssociations(id: string): Promise<{ log_file: string | null }> {
    try {
      const row = await postgresClient.queryOne<{ log_file: string | null }>(`
        SELECT log_file FROM ${ ConversationHistoryModel.TABLE }
        WHERE id = $1
      `, [id]);
      return row ?? { log_file: null };
    } catch (err) {
      console.error('[ConversationHistoryModel] Failed to get file associations:', err);
      throw err;
    }
  }
}
