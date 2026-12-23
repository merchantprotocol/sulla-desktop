// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../database/PostgresClient';

export interface HeartbeatLineageMarker {
  rootThreadId: string;
  runStartedAt: string;
}

interface ConversationTagsRow {
  id: string;
  thread_id: string | null;
  tags: string[] | null;
}

type HeartbeatLineageDatabase = Pick<PostgresClient, 'query'>;

/** One source of truth for main-run detection and inherited Heartbeat tags. */
export class HeartbeatLineage {
  static readonly tag = 'heartbeat';

  private readonly activeThreadTags = new Map<string, readonly string[]>();

  constructor(private readonly database: HeartbeatLineageDatabase = postgresClient) {}

  isHeartbeatLineage(metadata: unknown): boolean {
    const values = this.record(metadata);
    if (!values) return false;
    if (this.marker(values.heartbeatLineage)) return true;
    return this.record(values.heartbeatRun) !== null;
  }

  tagsForMetadata(metadata: unknown): string[] {
    return this.isHeartbeatLineage(metadata) ? [HeartbeatLineage.tag] : [];
  }

  inheritedMarker(metadata: unknown): HeartbeatLineageMarker | undefined {
    const values = this.record(metadata);
    if (!values) return undefined;
    const inherited = this.marker(values.heartbeatLineage);
    if (inherited) return inherited;
    const run = this.record(values.heartbeatRun);
    if (!run) return undefined;
    const rootThreadId = this.text(values.threadId) ?? this.text(values.conversationId);
    if (!rootThreadId) return undefined;
    return {
      rootThreadId,
      runStartedAt: this.text(run.startedAt) ?? new Date().toISOString(),
    };
  }

  registerThread(threadId: string, metadata: unknown): string[] {
    const tags = this.tagsForMetadata(metadata);
    if (threadId && tags.length) this.activeThreadTags.set(threadId, tags);
    else this.activeThreadTags.delete(threadId);
    return tags;
  }

  activeTags(threadId: string): string[] {
    return [...(this.activeThreadTags.get(threadId) ?? [])];
  }

  forgetThread(threadId: string): void {
    this.activeThreadTags.delete(threadId);
  }

  async tagsForConversations(ids: readonly string[]): Promise<Map<string, string[]>> {
    const requested = [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))];
    const result = new Map<string, string[]>();
    if (requested.length === 0) return result;
    const rows = await this.database.query<ConversationTagsRow>(`
      SELECT id, thread_id, tags
      FROM conversation_history
      WHERE id = ANY($1::text[]) OR thread_id = ANY($1::text[])
    `, [requested]);
    for (const row of rows) {
      const tags = [...new Set((row.tags ?? []).filter(tag => typeof tag === 'string' && tag.length > 0))];
      result.set(row.id, tags);
      if (row.thread_id) result.set(row.thread_id, tags);
    }
    return result;
  }

  async tagsForThread(threadId: string): Promise<string[]> {
    if (!threadId) return [];
    const tags = this.activeTags(threadId);
    if (tags.length) return tags;
    return (await this.tagsForConversations([threadId])).get(threadId) ?? [];
  }

  private record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  }

  private marker(value: unknown): HeartbeatLineageMarker | undefined {
    const record = this.record(value);
    const rootThreadId = this.text(record?.rootThreadId);
    const runStartedAt = this.text(record?.runStartedAt);
    return rootThreadId && runStartedAt ? { rootThreadId, runStartedAt } : undefined;
  }

  private text(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  }
}
