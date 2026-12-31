// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '@pkg/agent/database/PostgresClient';

export type MacLinkChatDispatchItem = {
  threadId: string;
  sendId: string;
  peerDeviceId: string;
  content: string;
  providerId: string;
  modelId: string;
  agentId?: string;
};

type DispatchRow = {
  thread_id: string;
  send_id: string;
  message: string;
  metadata: Record<string, unknown> | string;
};
type Database = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

/** Reads durable paired-chat dispatch items until the agent runtime claims each one. */
export class MacLinkChatDispatchRepository {
  constructor(private readonly database: Database = postgresClient) {}

  async pending(hostDeviceId: string, threadId?: string): Promise<MacLinkChatDispatchItem[]> {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(hostDeviceId)) return [];
    const rows = await this.database.withStatementTimeout(2_500, () => this.database.query<DispatchRow>(`
      SELECT thread_id, send_id, message, metadata
      FROM pending_chat_turns
      WHERE channel_id = 'mobile-relay' AND metadata->>'macLinkHostDeviceId' = $1
        AND metadata->>'macLinkPeerId' IS NOT NULL
        AND (status = 'requeued' OR (status = 'pending' AND claim_owner = $2))
        AND ($3::text IS NULL OR thread_id = $3)
      ORDER BY accept_seq ASC LIMIT 64
    `, [hostDeviceId, `mac-link-host:${ hostDeviceId }`, threadId ?? null]));
    return rows.flatMap(row => this.mapRow(row));
  }

  async cancelPending(hostDeviceId: string, threadId: string, sendId: string): Promise<boolean> {
    const rows = await this.database.withStatementTimeout(2_500, () => this.database.query<{ send_id: string }>(`
      UPDATE pending_chat_turns SET status = 'cancelled', completed_at = now(), last_error = 'cancelled by paired peer'
      WHERE channel_id = 'mobile-relay' AND thread_id = $1 AND send_id = $2
        AND metadata->>'macLinkHostDeviceId' = $3 AND status IN ('pending', 'requeued')
      RETURNING send_id
    `, [threadId, sendId, hostDeviceId]));
    return rows.length > 0;
  }

  async markCompleted(hostDeviceId: string, threadId: string, sendId: string): Promise<void> {
    if (!/^[A-Za-z0-9_.:-]{1,200}$/.test(hostDeviceId) || !/^[A-Za-z0-9_.:-]{1,200}$/.test(threadId)
        || !/^[A-Za-z0-9_.:-]{1,128}$/.test(sendId)) return;
    await this.database.withStatementTimeout(2_500, () => this.database.query(`
      UPDATE pending_chat_turns SET status = 'completed', completed_at = now(), last_error = NULL
      WHERE channel_id = 'mobile-relay' AND thread_id = $1 AND send_id = $2
        AND metadata->>'macLinkHostDeviceId' = $3 AND status IN ('pending', 'requeued')
    `, [threadId, sendId, hostDeviceId]));
  }

  private mapRow(row: DispatchRow): MacLinkChatDispatchItem[] {
    let metadata: Record<string, unknown>;
    try { metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata }
    catch { return [] }
    if (!metadata || typeof metadata !== 'object' || typeof metadata.macLinkPeerId !== 'string'
        || typeof metadata.macLinkHostDeviceId !== 'string'
        || typeof metadata.providerId !== 'string' || typeof metadata.modelId !== 'string'
        || !/^[A-Za-z0-9_.:-]{1,200}$/.test(row.thread_id) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(row.send_id)
        || typeof row.message !== 'string' || !row.message.trim()) return [];
    return [{ threadId: row.thread_id, sendId: row.send_id, peerDeviceId: metadata.macLinkPeerId,
      content: row.message, providerId: metadata.providerId, modelId: metadata.modelId,
      ...(typeof metadata.agentId === 'string' ? { agentId: metadata.agentId } : {}) }];
  }
}
