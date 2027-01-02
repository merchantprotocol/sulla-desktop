// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Derived counts for Desktop > Profile sync status (DESIGN-V6 D3: pure move).
// Pending edits are derived from item revisions vs the verified ledger, never stored.

import type { Queryable } from '../../../db.js';
import { SyncItemEligibilityPolicy } from '../SyncItemEligibilityPolicy.js';
import { PostgresPersonalItemRepository, type DirtyLiveCandidateRow } from './PostgresPersonalItemRepository.js';

export class PendingEditView {
  /** Records held for the owner's review (policy widening). */
  async policyReviewCount(q: Queryable, userId: string): Promise<string | undefined> {
    const review = await q.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM cloud_vault_sync_records WHERE owner_user_id=$1 AND policy_review_pending`, [userId],
    );
    return review.rows[0]?.n;
  }

  /** Local edits Cloud doesn't have yet: main debounces a push when this is non-zero. */
  async pendingChangeCount(
    q: Queryable, userId: string, excludedSlugs: readonly string[] = SyncItemEligibilityPolicy.defaultSyncExcludedSlugs(),
  ): Promise<string | undefined> {
    const pending = await q.query<{ n: string }>(
      `SELECT COUNT(*) AS n FROM items i
           LEFT JOIN cloud_vault_sync_records r ON r.owner_user_id=i.owner_user_id AND r.scope='personal' AND r.record_id=i.id
          WHERE i.owner_user_id=$1 AND i.collection_id IS NULL AND r.policy_review_pending IS NOT TRUE
            ${ PostgresPersonalItemRepository.syncExclusionPredicate() }
            AND ((i.deleted_at IS NULL AND (r.record_id IS NULL OR r.deleted OR r.local_revision IS DISTINCT FROM i.revision))
              OR (i.deleted_at IS NOT NULL AND r.record_id IS NOT NULL AND NOT r.deleted))`, [userId, excludedSlugs],
    );
    return pending.rows[0]?.n;
  }

  /** Dirty live rows for status-only backup-binding checks; callers query only after count is non-zero. */
  async listDirtyLiveCandidates(
    q: Queryable, userId: string, excludedSlugs: readonly string[] = SyncItemEligibilityPolicy.defaultSyncExcludedSlugs(),
  ): Promise<DirtyLiveCandidateRow[]> {
    return (await q.query<DirtyLiveCandidateRow>(
      `SELECT i.id,i.revision,i.ciphertext,i.encrypted_item_key,i.item_type,i.integration_ref FROM items i
         LEFT JOIN cloud_vault_sync_records r ON r.owner_user_id=i.owner_user_id AND r.scope='personal' AND r.record_id=i.id
        WHERE i.owner_user_id=$1 AND i.collection_id IS NULL AND i.deleted_at IS NULL AND r.policy_review_pending IS NOT TRUE
          AND (r.record_id IS NULL OR r.deleted OR r.local_revision IS DISTINCT FROM i.revision)
          ${ PostgresPersonalItemRepository.syncExclusionPredicate() }
        ORDER BY i.id`, [userId, excludedSlugs],
    )).rows;
  }
}
