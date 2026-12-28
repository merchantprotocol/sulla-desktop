// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import type { PostgresClient } from '../../database/PostgresClient';
import type { ChatHeartbeatJobTarget } from '../../services/ChatHeartbeatScheduler';

export interface ChatHeartbeatRecord extends ChatHeartbeatStatus {
  revision: number;
  actor: NonNullable<ChatHeartbeatStatus['actor']>;
  changedAt: number;
  channel: string;
  target?: ChatHeartbeatJobTarget;
  /** Display label of the owning agent task or chat, captured when it was set. */
  label?: string | null;
  agentId?: string | null;
}

export interface ChatHeartbeatRecordStore {
  all(): Promise<ChatHeartbeatRecord[]>;
  save(state: ChatHeartbeatRecord): Promise<void>;
}

/** Keeps OFF rows: absence, unlike an OFF tombstone, permits legacy import. */
export class ChatHeartbeatRepository implements ChatHeartbeatRecordStore {
  constructor(private readonly database: Pick<PostgresClient, 'query'>) {}

  async all(): Promise<ChatHeartbeatRecord[]> {
    const rows = await this.database.query<{ state: ChatHeartbeatRecord }>('SELECT state FROM chat_heartbeats');
    return rows.map(row => row.state);
  }

  async save(state: ChatHeartbeatRecord): Promise<void> {
    const rows = await this.database.query(`INSERT INTO chat_heartbeats (thread_id, revision, state)
      VALUES ($1, $2, $3::jsonb)
      ON CONFLICT (thread_id) DO UPDATE SET revision = EXCLUDED.revision, state = EXCLUDED.state
      WHERE chat_heartbeats.revision = EXCLUDED.revision - 1
      RETURNING revision`, [state.threadId, state.revision, JSON.stringify(state)]);
    if (!rows.length) throw new Error('Heartbeat changed in another scheduler');
  }
}
