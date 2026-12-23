// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface GoalsWriterBookmarkDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

export interface GoalsWriterBookmarkAdvanceResult {
  readonly advanced: boolean;
  readonly lastReviewedSeq: string;
}

/** Own goals-lane bookmark storage with optimistic compare-and-set advancement. */
export class GoalsWriterBookmarkRepository {
  constructor(private readonly database: GoalsWriterBookmarkDatabase) {}

  async lastReviewedSeq(conversationId: string): Promise<string> {
    const rows = await this.database.query<{ last_reviewed_seq: string }>(`
      SELECT last_reviewed_seq::text AS last_reviewed_seq
        FROM goals_writer_bookmarks
       WHERE conversation_id = $1`, [conversationId]);
    return rows.length ? String(rows[0].last_reviewed_seq) : '0';
  }

  async advance(conversationId: string, expectedSeq: string, toSeq: string): Promise<GoalsWriterBookmarkAdvanceResult> {
    const rows = await this.database.query<{ last_reviewed_seq: string }>(`
      INSERT INTO goals_writer_bookmarks (conversation_id, last_reviewed_seq)
      VALUES ($1, $3::bigint)
      ON CONFLICT (conversation_id) DO UPDATE SET
        last_reviewed_seq = EXCLUDED.last_reviewed_seq,
        updated_at = now()
      WHERE goals_writer_bookmarks.last_reviewed_seq = $2::bigint
        AND EXCLUDED.last_reviewed_seq > goals_writer_bookmarks.last_reviewed_seq
      RETURNING last_reviewed_seq::text AS last_reviewed_seq`, [conversationId, expectedSeq, toSeq]);
    if (rows.length) return { advanced: true, lastReviewedSeq: String(rows[0].last_reviewed_seq) };
    return { advanced: false, lastReviewedSeq: await this.lastReviewedSeq(conversationId) };
  }
}
