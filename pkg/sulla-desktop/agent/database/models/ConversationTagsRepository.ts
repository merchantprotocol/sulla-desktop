// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';

export interface ConversationTagsRow {
  id: string;
  thread_id: string | null;
  tags: string[] | null;
}

export type ConversationTagsDatabase = Pick<PostgresClient, 'query'>;

/** Reads the history tags stored on conversation_history rows. */
export class ConversationTagsRepository {
  constructor(private readonly database: ConversationTagsDatabase = postgresClient) {}

  async findByConversationOrThreadIds(ids: readonly string[]): Promise<ConversationTagsRow[]> {
    if (ids.length === 0) return [];
    return this.database.query<ConversationTagsRow>(`
      SELECT id, thread_id, tags
      FROM conversation_history
      WHERE id = ANY($1::text[]) OR thread_id = ANY($1::text[])
    `, [ids]);
  }
}
