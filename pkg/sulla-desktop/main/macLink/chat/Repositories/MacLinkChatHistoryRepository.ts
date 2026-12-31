// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '@pkg/agent/database/PostgresClient';

import { MacLinkChatEgressGuard } from '../MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from '../MacLinkChatHistoryRedactor';

export type MacLinkChatHistoryRow = {
  id: string;
  content: string;
  role: 'user' | 'assistant' | 'tool';
  status?: string;
  created_at: string;
  updated_at: string;
  contentTruncated?: boolean;
  contentLength?: number;
};

export type MacLinkChatHistoryPage = {
  messages: MacLinkChatHistoryRow[];
  removedMessageIds?: string[];
  nextCursor: string;
  hasMore: boolean;
};

type Cursor = { createdAt: string; id: string };
type PageRow = { id: string; content: string | null; role: string; status: string; created_at: Date | string; updated_at: Date | string };
type ReconcileRow = PageRow & { deleted_at: Date | string | null };
type Database = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;
type HistoryScope = { accountId: string; workspaceId: string; hostDeviceId: string; conversationId: string };

const PAGE_SIZE = 100;
const MAX_PAGE_BYTES = 400 * 1024;
const MAX_ROW_CONTENT_CHARS = 16 * 1024;
const MAX_CONTENT_PART_CHARS = 16 * 1024;
const MESSAGE_ID = /^[A-Za-z0-9_.:%-]{1,200}$/;

/** Reads a paired thread only from this Mac's local Postgres mirror. */
export class MacLinkChatHistoryRepository {
  constructor(
    private readonly database: Database = postgresClient,
    private readonly guard: MacLinkChatEgressGuard = new MacLinkChatEgressGuard(),
    private readonly redactor: MacLinkChatHistoryRedactor = new MacLinkChatHistoryRedactor(guard),
  ) {}

  async page(scope: HistoryScope, cursor: string, knownIds: readonly string[], reconcileOnly: boolean): Promise<MacLinkChatHistoryPage | undefined> {
    if (!this.isValidScope(scope)) return undefined;
    if (!await this.ownsThread(scope)) return undefined;
    if (reconcileOnly) return this.reconcile(scope, cursor, knownIds);
    const parsed = cursor === 'start' ? undefined : this.decodeCursor(cursor);
    if (cursor !== 'start' && !parsed) return undefined;
    const rows = await this.database.withStatementTimeout(8_000, () => this.database.query<PageRow>(`
      SELECT m.id, m.content, m.role, m.status, m.created_at, m.updated_at
      FROM claude_messages m
      JOIN claude_conversations c ON c.id = m.conversation_id AND c.contractor_id = m.contractor_id
      WHERE c.id = $1 AND c.contractor_id = $2 AND c.relay_workspace_id = $3 AND c.relay_host_device_id = $4
        AND c.deleted_at IS NULL AND m.deleted_at IS NULL
        AND m.role IN ('user', 'assistant', 'tool')
        AND ($5::timestamptz IS NULL OR (m.created_at, m.id) > ($5::timestamptz, $6::text))
      ORDER BY m.created_at ASC, m.id ASC LIMIT $7
    `, [scope.conversationId, scope.accountId, scope.workspaceId, scope.hostDeviceId,
      parsed?.createdAt ?? null, parsed?.id ?? null, PAGE_SIZE + 1]));
    const hasMore = rows.length > PAGE_SIZE;
    const selected = rows.slice(0, PAGE_SIZE);
    const mapped: MacLinkChatHistoryRow[] = [];
    let byteCount = 0;
    let lastVisited: PageRow | undefined;
    let overflow = false;
    for (const row of selected) {
      const safe = this.mapRow(row);
      if (!safe) { lastVisited = row; continue }
      const bytes = Buffer.byteLength(JSON.stringify(safe), 'utf8');
      if (byteCount + bytes > MAX_PAGE_BYTES) {
        if (!mapped.length) return undefined;
        overflow = true;
        break;
      }
      mapped.push(safe);
      byteCount += bytes;
      lastVisited = row;
    }
    const nextCursor = lastVisited ? this.encodeCursor({ createdAt: this.iso(lastVisited.created_at), id: lastVisited.id }) : cursor;
    return { messages: mapped, nextCursor, hasMore: hasMore || overflow };
  }

  async listThreads(scope: Omit<HistoryScope, 'conversationId'>): Promise<{ id: string; updatedAt: number }[]> {
    if (!scope.accountId || !scope.workspaceId || !scope.hostDeviceId) return [];
    const rows = await this.database.withStatementTimeout(8_000, () => this.database.query<{ id: string; updated_at: Date | string }>(`
      SELECT c.id, c.updated_at
      FROM claude_conversations c
      WHERE c.contractor_id = $1 AND c.relay_workspace_id = $2 AND c.relay_host_device_id = $3
        AND c.deleted_at IS NULL AND left(c.id, 7) = 'remote_'
        AND EXISTS (SELECT 1 FROM claude_messages m WHERE m.conversation_id = c.id AND m.contractor_id = c.contractor_id
          AND m.role = 'user' AND m.status = 'sent' AND m.routed_to = 'desktop' AND m.deleted_at IS NULL)
      ORDER BY c.updated_at DESC, c.id ASC LIMIT 32
    `, [scope.accountId, scope.workspaceId, scope.hostDeviceId]));
    return rows.map(row => ({ id: row.id, updatedAt: new Date(row.updated_at).getTime() })).filter(row => Number.isFinite(row.updatedAt));
  }

  /** Returns a bounded, already-redacted slice for history rows too large for one link envelope. */
  async contentPart(scope: HistoryScope, messageId: string, offset: number, length = MAX_CONTENT_PART_CHARS): Promise<{ messageId: string; offset: number; nextOffset: number; content: string; contentLength: number } | undefined> {
    if (!this.isValidScope(scope) || !MESSAGE_ID.test(messageId) || !Number.isSafeInteger(offset) || offset < 0
        || !Number.isSafeInteger(length) || length < 1 || length > MAX_CONTENT_PART_CHARS || !await this.ownsThread(scope)) return undefined;
    const rows = await this.database.withStatementTimeout(8_000, () => this.database.query<{ content: string | null; role: string }>(`
      SELECT m.content, m.role
      FROM claude_messages m
      JOIN claude_conversations c ON c.id = m.conversation_id AND c.contractor_id = m.contractor_id
      WHERE c.id = $1 AND c.contractor_id = $2 AND c.relay_workspace_id = $3 AND c.relay_host_device_id = $4
        AND c.deleted_at IS NULL AND m.deleted_at IS NULL AND m.id = $5
        AND m.role IN ('user', 'assistant', 'tool')
      LIMIT 1
    `, [scope.conversationId, scope.accountId, scope.workspaceId, scope.hostDeviceId, messageId]));
    const row = rows[0];
    const content = row ? this.safeContent(row.role, row.content) : undefined;
    if (!content || offset >= content.length) return undefined;
    const part = content.slice(offset, offset + length);
    return { messageId, offset, nextOffset: offset + part.length, content: part, contentLength: content.length };
  }

  private async ownsThread(scope: HistoryScope): Promise<boolean> {
    const rows = await this.database.withStatementTimeout(8_000, () => this.database.query<{ id: string }>(`
      SELECT id FROM claude_conversations
      WHERE id = $1 AND contractor_id = $2 AND relay_workspace_id = $3 AND relay_host_device_id = $4 AND deleted_at IS NULL
      LIMIT 1
    `, [scope.conversationId, scope.accountId, scope.workspaceId, scope.hostDeviceId]));
    return rows.length === 1;
  }

  private async reconcile(scope: HistoryScope, cursor: string, knownIds: readonly string[]): Promise<MacLinkChatHistoryPage | undefined> {
    if (cursor.length > 2048 || knownIds.length > 96 || !knownIds.every(id => MESSAGE_ID.test(id))) return undefined;
    if (!knownIds.length) return { messages: [], nextCursor: cursor || 'start', hasMore: false };
    const rows = await this.database.withStatementTimeout(8_000, () => this.database.query<ReconcileRow>(`
      SELECT m.id, m.content, m.role, m.status, m.created_at, m.updated_at, m.deleted_at
      FROM claude_messages m
      JOIN claude_conversations c ON c.id = m.conversation_id AND c.contractor_id = m.contractor_id
      WHERE c.id = $1 AND c.contractor_id = $2 AND c.relay_workspace_id = $3 AND c.relay_host_device_id = $4
        AND c.deleted_at IS NULL AND m.id = ANY($5::text[])
      ORDER BY m.created_at ASC, m.id ASC
    `, [scope.conversationId, scope.accountId, scope.workspaceId, scope.hostDeviceId, [...knownIds]]));
    const found = new Set(rows.map(row => row.id));
    const messages = rows.flatMap(row => {
      const mapped = row.deleted_at ? undefined : this.mapRow(row);
      return mapped ? [mapped] : [];
    });
    const removedMessageIds = [...new Set(knownIds.filter(id => !found.has(id) || rows.some(row => row.id === id && row.deleted_at)))];
    return { messages, removedMessageIds, nextCursor: cursor || 'start', hasMore: false };
  }

  private mapRow(row: PageRow): MacLinkChatHistoryRow | undefined {
    if (!MESSAGE_ID.test(row.id) || typeof row.content !== 'string') return undefined;
    const createdAt = this.iso(row.created_at);
    const updatedAt = this.iso(row.updated_at);
    const content = this.safeContent(row.role, row.content);
    if (content === undefined) return undefined;
    const contentTruncated = content.length > MAX_ROW_CONTENT_CHARS;
    return { id: row.id, content: contentTruncated ? content.slice(0, MAX_ROW_CONTENT_CHARS) : content,
      role: row.role as MacLinkChatHistoryRow['role'], status: row.status, created_at: createdAt, updated_at: updatedAt,
      ...(contentTruncated ? { contentTruncated: true, contentLength: content.length } : {}) };
  }

  private safeContent(role: string, content: string | null): string | undefined {
    if (typeof content !== 'string') return undefined;
    if (role === 'tool') return this.redactor.toolCardContent(content);
    return role === 'user' || role === 'assistant' ? this.guard.sanitizeText(content) : undefined;
  }

  private isValidScope(scope: HistoryScope): boolean {
    return !!scope.accountId && !!scope.hostDeviceId && /^mac-link:[A-Za-z0-9_.:-]{1,200}$/.test(scope.workspaceId)
      && /^remote_[A-Za-z0-9_-]{12,180}$/.test(scope.conversationId);
  }

  private encodeCursor(cursor: Cursor): string { return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url') }

  private decodeCursor(value: string): Cursor | undefined {
    if (!value || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
    try {
      const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (!parsed || typeof parsed !== 'object') return undefined;
      const candidate = parsed as Record<string, unknown>;
      return typeof candidate.createdAt === 'string' && Number.isFinite(Date.parse(candidate.createdAt))
        && typeof candidate.id === 'string' && MESSAGE_ID.test(candidate.id)
        ? { createdAt: candidate.createdAt, id: candidate.id } : undefined;
    } catch { return undefined }
  }

  private iso(value: Date | string): string {
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
  }
}
