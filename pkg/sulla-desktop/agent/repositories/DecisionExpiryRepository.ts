// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from '@pkg/shared/decisions';

export type DecisionExpiryScope = { ids: readonly string[] } | { conversationId: string };

interface ExpiryQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export class DecisionExpiryRepository {
  constructor(private readonly client: ExpiryQueryClient) {}

  /** Persist expiry transitions and return the authoritative records to every subscribed consumer.
   * Scoped reads supply ranked IDs or a conversation whose ancestry has just been preserved.
   * The independent sweep omits the scope to recover all durable rows.
   */
  async expireOpenDecisions(sessionId: string, now: number, scope?: DecisionExpiryScope): Promise<DecisionRecord[]> {
    if (scope && 'ids' in scope && scope.ids.length === 0) return [];
    const params: unknown[] = [sessionId, now];
    let scoped = '';
    if (scope && 'ids' in scope) {
      scoped = 'AND id = ANY($3::text[])';
      params.push(scope.ids);
    } else if (scope) {
      scoped = "AND (record->>'conversationId'=$3 OR COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $3)";
      params.push(scope.conversationId);
    }
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status = 'expired',
      record = jsonb_set(CASE WHEN record->>'kind'='question' AND NOT record ? 'attention' THEN record || '{"attention":"active"}'::jsonb ELSE record END, '{status}', '"expired"'), updated_at = NOW()
      WHERE status IN ('pending', 'deferred') ${ scoped } AND NOT (record->>'kind'='question' AND COALESCE(record#>>'{payload,answerRoute}','')='inbox')
        AND ((record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL) AND (record->>'expiresAt')::bigint <= $2)
          OR (NOT (record->>'kind'='approval' AND (NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL OR record#>'{payload,publishBatch}' IS NOT NULL))
            AND (session_id <> $1 OR (record->>'expiresAt')::bigint <= $2)))
      RETURNING record`, params);
    return rows.map(row => row.record);
  }
}
