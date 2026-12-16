// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';

/** One stored chat message from conversation_messages (chat tabs and relay chats). */
export interface ConversationMessageRecord {
  id:             string;
  conversationId: string;
  /** conversation_history.thread_id of the owning conversation, when it has one. */
  threadId:       string | null;
  role:           string;
  content:        string | null;
  toolName:       string | null;
  toolCallId:     string | null;
  toolResult:     unknown;
  createdAt:      string | null;
}

/** A chat message whose content matched a search, with a snippet around the first hit. */
export interface ConversationMessageHit {
  id:             string;
  conversationId: string;
  threadId:       string | null;
  role:           string;
  createdAt:      string | null;
  matchedTerms:   string[];
  snippet:        string;
}

export interface ConversationMessageQueryLimits {
  statementTimeoutMs: number;
  maxRows:            number;
  maxTerms:           number;
}

export const DEFAULT_CONVERSATION_MESSAGE_QUERY_LIMITS: ConversationMessageQueryLimits = Object.freeze({
  statementTimeoutMs: 8_000,
  maxRows:            5_000,
  maxTerms:           8,
});

interface MessageRow {
  id:              string;
  conversation_id: string;
  thread_id:       string | null;
  role:            string;
  content:         string | null;
  tool_name:       string | null;
  tool_call_id:    string | null;
  tool_result:     unknown;
  created_at:      Date | string | null;
}

type MessageDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/**
 * Read side of the durable chat store (conversation_messages). Chat tabs keep
 * their messages here for as long as the conversation exists, so history
 * readers merge these rows with the agent transcript instead of depending on
 * transcript-row retention. Every query is time-limited and row-capped.
 */
export class ConversationMessageQueryRepository {
  constructor(
    private readonly database: MessageDatabase = postgresClient,
    private readonly limits: ConversationMessageQueryLimits = DEFAULT_CONVERSATION_MESSAGE_QUERY_LIMITS,
  ) {}

  /**
   * Live messages of the conversations identified by `ids` (each may be a
   * conversation_history id or a thread id), in stored order. `fromEnd` keeps
   * the newest `limit` rows (still returned oldest-first).
   */
  async listByConversation(ids: readonly string[], options: { limit?: number; fromEnd?: boolean } = {}): Promise<ConversationMessageRecord[]> {
    const wanted = this.idSet(ids);
    if (wanted.length === 0) return [];
    const order = options.fromEnd ? 'DESC' : 'ASC';
    const rows = await this.read<MessageRow>(`
      WITH conversations AS (
        SELECT ch.id, ch.thread_id
        FROM conversation_history ch
        WHERE ch.id = ANY($1::text[]) OR ch.thread_id = ANY($1::text[])
      )
      SELECT m.id, m.conversation_id, c.thread_id, m.role, m.content, m.tool_name, m.tool_call_id,
             m.tool_result, m.created_at
      FROM conversation_messages m
      JOIN conversations c ON c.id = m.conversation_id
      WHERE m.deleted_at IS NULL
      ORDER BY m.created_at ${ order }, m.seq ${ order }
      LIMIT $2
    `, [wanted, this.rowCap(options.limit)]);
    const records = rows.map(row => this.toRecord(row));
    return options.fromEnd ? records.reverse() : records;
  }

  /**
   * Every id that names the same conversation as `id`: the id itself, the
   * conversation_history ids whose id or thread_id is `id`, and their thread
   * ids. Transcript rows are keyed by thread id, chat rows by history id.
   */
  async relatedIds(id: string): Promise<string[]> {
    if (!id) return [];
    const rows = await this.read<{ id: string; thread_id: string | null }>(`
      SELECT id, thread_id
      FROM conversation_history
      WHERE id = $1 OR thread_id = $1
      LIMIT 20
    `, [id]);
    const ids = new Set<string>([id]);
    for (const row of rows) {
      ids.add(row.id);
      if (row.thread_id) ids.add(row.thread_id);
    }
    return [...ids];
  }

  /** Live messages containing any of the terms (case-insensitive), newest first. */
  async searchContent(options: { terms: readonly string[]; limit?: number; snippetRadius?: number }): Promise<ConversationMessageHit[]> {
    const terms = [...new Set(options.terms.map(term => term.trim().toLowerCase()).filter(Boolean))].slice(0, this.limits.maxTerms);
    if (terms.length === 0) return [];
    const params: unknown[] = [terms];
    const termFilters = terms.map((term) => {
      params.push(`%${ this.escapeLike(term) }%`);
      return `m.content ILIKE $${ params.length }`;
    });
    params.push(Math.max(20, Math.min(options.snippetRadius ?? 160, 2_000)));
    const radiusParam = params.length;
    params.push(this.rowCap(options.limit));
    const rows = await this.read<{
      id: string; conversation_id: string; thread_id: string | null; role: string;
      created_at: Date | string | null; matched_terms: string[] | null; snippet: string | null;
    }>(`
      WITH hits AS (
        SELECT m.id, m.conversation_id, m.role, m.created_at, m.seq, m.content
        FROM conversation_messages m
        WHERE m.deleted_at IS NULL AND (${ termFilters.join(' OR ') })
        ORDER BY m.created_at DESC, m.seq DESC
        LIMIT $${ params.length }
      )
      SELECT hits.id, hits.conversation_id, ch.thread_id, hits.role, hits.created_at,
             matched.terms AS matched_terms,
             substr(hits.content, GREATEST(1, matched.first_pos - $${ radiusParam }::int), $${ radiusParam }::int * 2) AS snippet
      FROM hits
      LEFT JOIN conversation_history ch ON ch.id = hits.conversation_id
      CROSS JOIN LATERAL (
        SELECT array_agg(term) FILTER (WHERE pos > 0) AS terms,
               min(pos) FILTER (WHERE pos > 0) AS first_pos
        FROM (
          SELECT term, strpos(lower(hits.content), term) AS pos
          FROM unnest($1::text[]) AS term
        ) positions
      ) matched
      ORDER BY hits.created_at DESC, hits.seq DESC
    `, params);
    return rows.map(row => ({
      id:             row.id,
      conversationId: row.conversation_id,
      threadId:       row.thread_id,
      role:           row.role,
      createdAt:      this.iso(row.created_at),
      matchedTerms:   row.matched_terms ?? [],
      snippet:        row.snippet ?? '',
    }));
  }

  private read<T>(text: string, params: unknown[]): Promise<T[]> {
    return this.database.withStatementTimeout(this.limits.statementTimeoutMs, () => this.database.query<T>(text, params));
  }

  private rowCap(requested: number | undefined): number {
    const value = Number(requested);
    if (!Number.isFinite(value) || value <= 0) return this.limits.maxRows;
    return Math.max(1, Math.min(Math.floor(value), this.limits.maxRows));
  }

  private idSet(ids: readonly string[]): string[] {
    return [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))].slice(0, 50);
  }

  private escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, character => `\\${ character }`);
  }

  private iso(value: Date | string | null): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    return String(value);
  }

  private toRecord(row: MessageRow): ConversationMessageRecord {
    return {
      id:             row.id,
      conversationId: row.conversation_id,
      threadId:       row.thread_id,
      role:           row.role,
      content:        row.content,
      toolName:       row.tool_name,
      toolCallId:     row.tool_call_id,
      toolResult:     row.tool_result,
      createdAt:      this.iso(row.created_at),
    };
  }
}
