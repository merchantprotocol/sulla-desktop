// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { postgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationBookmark,
  MultiDomainObservationBookmarkAdvance,
  MultiDomainObservationBookmarkAdvanceResult,
  MultiDomainObservationDomain,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationValidator } from '../../memory/MultiDomainObservationValidator';

export interface MultiDomainObservationBookmarkDatabase {
  query<T = any>(text: string, params?: any[]): Promise<T[]>;
}

interface BookmarkRow {
  domain: MultiDomainObservationDomain;
  conversation_id: string;
  last_reviewed_seq: string;
  updated_at: Date | string;
}

/**
 * Per-domain writer bookmarks: (domain, conversation_id) -> highest conversation_messages.seq reviewed.
 * A writer reads the bookmark, reviews messages after it, commits its memory writes, and only then calls advance().
 */
export class MultiDomainObservationBookmarkRepository {
  constructor(
    private readonly database: MultiDomainObservationBookmarkDatabase = postgresClient,
    private readonly validator = new MultiDomainObservationValidator(),
  ) {}

  /** '0' when the domain has never reviewed this conversation. */
  async lastReviewedSeq(domain: MultiDomainObservationDomain, conversationId: string): Promise<string> {
    const rows = await this.database.query<{ last_reviewed_seq: string }>(`
      SELECT last_reviewed_seq::text AS last_reviewed_seq FROM multi_domain_observation_bookmarks
       WHERE domain = $1 AND conversation_id = $2`, [this.validator.domain(domain, 'domain'), conversationId]);
    return rows[0]?.last_reviewed_seq ?? '0';
  }

  async listForConversations(domain: MultiDomainObservationDomain, conversationIds: readonly string[]): Promise<MultiDomainObservationBookmark[]> {
    if (!conversationIds.length) return [];
    const rows = await this.database.query<BookmarkRow>(`
      SELECT domain, conversation_id, last_reviewed_seq::text AS last_reviewed_seq, updated_at
        FROM multi_domain_observation_bookmarks
       WHERE domain = $1 AND conversation_id = ANY($2::text[])`,
    [this.validator.domain(domain, 'domain'), [...conversationIds]]);
    return rows.map(row => ({
      domain:          row.domain,
      conversationId:  row.conversation_id,
      lastReviewedSeq: String(row.last_reviewed_seq),
      updatedAt:       new Date(row.updated_at).toISOString(),
    }));
  }

  /**
   * Atomic forward-only compare-and-set. Moves the bookmark from expectedSeq to toSeq only when the stored
   * value still equals expectedSeq (a missing row counts as '0'). Never moves backwards.
   */
  async advance(request: MultiDomainObservationBookmarkAdvance): Promise<MultiDomainObservationBookmarkAdvanceResult> {
    const input = this.validator.validateBookmarkAdvance(request);
    const rows = input.expectedSeq === '0'
      ? await this.database.query<{ last_reviewed_seq: string }>(`
          INSERT INTO multi_domain_observation_bookmarks AS b (domain, conversation_id, last_reviewed_seq)
          VALUES ($1, $2, $3::bigint)
          ON CONFLICT (domain, conversation_id) DO UPDATE
             SET last_reviewed_seq = EXCLUDED.last_reviewed_seq, updated_at = now()
           WHERE b.last_reviewed_seq = 0 AND b.last_reviewed_seq < EXCLUDED.last_reviewed_seq
          RETURNING last_reviewed_seq::text AS last_reviewed_seq`, [input.domain, input.conversationId, input.toSeq])
      : await this.database.query<{ last_reviewed_seq: string }>(`
          UPDATE multi_domain_observation_bookmarks
             SET last_reviewed_seq = $4::bigint, updated_at = now()
           WHERE domain = $1 AND conversation_id = $2
             AND last_reviewed_seq = $3::bigint AND last_reviewed_seq < $4::bigint
          RETURNING last_reviewed_seq::text AS last_reviewed_seq`,
      [input.domain, input.conversationId, input.expectedSeq, input.toSeq]);
    if (rows[0]) return { advanced: true, lastReviewedSeq: String(rows[0].last_reviewed_seq) };
    return { advanced: false, lastReviewedSeq: await this.lastReviewedSeq(input.domain, input.conversationId) };
  }
}
