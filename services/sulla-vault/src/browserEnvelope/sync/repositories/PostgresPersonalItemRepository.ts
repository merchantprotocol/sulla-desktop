// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Personal `items` (collection_id IS NULL) as the frozen v3 sync runner reads and
// writes them (DESIGN-V6 D3: pure move). Ciphertext is stored exactly as given.

import type { AgentPolicy } from '@sulla/vault-crypto';

import type { Queryable } from '../../../db.js';
import { SyncItemEligibilityPolicy } from '../SyncItemEligibilityPolicy.js';

export interface LockedPersonalItem {
  revision: string; deleted_at: string | null; agent_policy: AgentPolicy; integration_ref: string | null;
  ciphertext: unknown; encrypted_item_key: unknown; item_type: string;
}
export interface UploadItemRow {
  id: string; revision: string; ciphertext: unknown; encrypted_item_key: unknown; item_type: string; integration_ref: string | null;
}
export interface CommitItemRow extends UploadItemRow { deleted_at: string | null }
export interface DirtyLiveCandidateRow extends UploadItemRow {}
export interface LiveIntegrationRefOwner { id: string; owner_user_id: string; collection_id: string | null; item_type: string; integration_ref: string | null }

export class PostgresPersonalItemRepository {
  static syncExclusionPredicate(): string {
    return `AND LOWER(TRIM(COALESCE(i.item_type, ''))) <> ALL($2::text[])
            AND LOWER(TRIM(SPLIT_PART(COALESCE(i.integration_ref, ''), '/', 1))) <> ALL($2::text[])
            AND POSITION('%' IN SPLIT_PART(COALESCE(i.integration_ref, ''), '/', 1)) = 0`;
  }

  async lockForApply(q: Queryable, userId: string, itemId: string): Promise<LockedPersonalItem | undefined> {
    return (await q.query<LockedPersonalItem>(
      `SELECT revision,deleted_at,agent_policy,integration_ref,ciphertext,encrypted_item_key,item_type
         FROM items WHERE id=$1 AND owner_user_id=$2 AND collection_id IS NULL FOR UPDATE`, [itemId, userId],
    )).rows[0];
  }

  /** Returns the new revision. */
  async softDelete(q: Queryable, userId: string, itemId: string): Promise<string | undefined> {
    const res = await q.query<{ revision: string }>(
      `UPDATE items SET deleted_at=now(),revision=revision+1,updated_at=now() WHERE id=$1 AND owner_user_id=$2 RETURNING revision`, [itemId, userId],
    );
    return res.rows[0]?.revision;
  }

  async insertConflictCopy(q: Queryable, userId: string, copyId: string, itemType: string, ciphertext: unknown, encryptedItemKey: unknown, policy: AgentPolicy): Promise<void> {
    await q.query(
      `INSERT INTO items(id,owner_user_id,item_type,ciphertext,encrypted_item_key,agent_policy,integration_ref) VALUES ($1,$2,$3,$4,$5,$6,NULL)`,
      [copyId, userId, itemType, ciphertext, encryptedItemKey, policy],
    );
  }

  async findLiveIntegrationRefOwner(q: Queryable, integrationRef: string, excludeItemId: string): Promise<LiveIntegrationRefOwner | undefined> {
    return (await q.query<LiveIntegrationRefOwner>(
      `SELECT id,owner_user_id,collection_id,item_type,integration_ref FROM items
        WHERE integration_ref=$1 AND deleted_at IS NULL AND id<>$2 FOR UPDATE`, [integrationRef, excludeItemId],
    )).rows[0];
  }

  async replaceFromCloud(
    q: Queryable, userId: string, itemId: string, itemType: string, ciphertext: unknown, encryptedItemKey: unknown,
    policy: AgentPolicy, integrationRef: string | null,
  ): Promise<{ revision: string; integrationRefPersisted: boolean }> {
    return this.writeIntegrationRefSafely(q, integrationRef, async ref => {
      const res = await q.query<{ revision: string }>(
        `UPDATE items SET item_type=$3,ciphertext=$4,encrypted_item_key=$5,agent_policy=$6,integration_ref=$7,
          deleted_at=NULL,revision=revision+1,updated_at=now() WHERE id=$1 AND owner_user_id=$2 RETURNING revision`,
        [itemId, userId, itemType, ciphertext, encryptedItemKey, policy, ref],
      );
      return this.requireRevision(res.rows[0]?.revision);
    });
  }

  async insertFromCloud(
    q: Queryable, userId: string, itemId: string, itemType: string, ciphertext: unknown, encryptedItemKey: unknown,
    policy: AgentPolicy, integrationRef: string | null,
  ): Promise<{ revision: string; integrationRefPersisted: boolean }> {
    return this.writeIntegrationRefSafely(q, integrationRef, async ref => {
      const res = await q.query<{ revision: string }>(
        `INSERT INTO items(id,owner_user_id,item_type,ciphertext,encrypted_item_key,agent_policy,integration_ref)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING revision`,
        [itemId, userId, itemType, ciphertext, encryptedItemKey, policy, ref],
      );
      return this.requireRevision(res.rows[0]?.revision);
    });
  }

  async updateLegacyHeldInPlace(
    q: Queryable, userId: string, itemId: string, itemType: string, policy: AgentPolicy, integrationRef: string | null,
  ): Promise<{ revision: string; integrationRefPersisted: boolean }> {
    return this.writeIntegrationRefSafely(q, integrationRef, async ref => {
      const res = await q.query<{ revision: string }>(
        `UPDATE items SET item_type=$3,agent_policy=$4,integration_ref=$5,deleted_at=NULL,
          revision=revision+1,updated_at=now() WHERE id=$1 AND owner_user_id=$2 RETURNING revision`,
        [itemId, userId, itemType, policy, ref],
      );
      return this.requireRevision(res.rows[0]?.revision);
    });
  }

  /** Live personal items for an enable/replace upload, in id order. */
  async listLive(
    q: Queryable, userId: string, excludedSlugs: readonly string[] = SyncItemEligibilityPolicy.defaultSyncExcludedSlugs(),
  ): Promise<UploadItemRow[]> {
    return (await q.query<UploadItemRow>(
      `SELECT i.id,i.revision,i.ciphertext,i.encrypted_item_key,i.item_type,i.integration_ref FROM items i
        WHERE i.owner_user_id=$1 AND i.collection_id IS NULL AND i.deleted_at IS NULL
          ${ PostgresPersonalItemRepository.syncExclusionPredicate() } ORDER BY i.id`, [userId, excludedSlugs],
    )).rows;
  }

  /** Every personal item, deleted ones included, in id order (commit candidates). */
  async listForCommit(
    q: Queryable, userId: string, excludedSlugs: readonly string[] = SyncItemEligibilityPolicy.defaultSyncExcludedSlugs(),
  ): Promise<CommitItemRow[]> {
    return (await q.query<CommitItemRow>(
      `SELECT i.id,i.revision,i.deleted_at,i.ciphertext,i.encrypted_item_key,i.item_type,i.integration_ref FROM items i
        WHERE i.owner_user_id=$1 AND i.collection_id IS NULL
          ${ PostgresPersonalItemRepository.syncExclusionPredicate() } ORDER BY i.id`, [userId, excludedSlugs],
    )).rows;
  }

  private async writeIntegrationRefSafely(
    q: Queryable, integrationRef: string | null, write: (value: string | null) => Promise<string>,
  ): Promise<{ revision: string; integrationRefPersisted: boolean }> {
    if (integrationRef === null) return { revision: await write(null), integrationRefPersisted: false };
    await q.query('SAVEPOINT cloud_sync_item_write');
    try {
      const revision = await write(integrationRef);
      await q.query('RELEASE SAVEPOINT cloud_sync_item_write');
      return { revision, integrationRefPersisted: true };
    } catch (error) {
      if (this.isActiveIntegrationRefConflict(error)) {
        await q.query('ROLLBACK TO SAVEPOINT cloud_sync_item_write');
        await q.query('RELEASE SAVEPOINT cloud_sync_item_write');
        return { revision: await write(null), integrationRefPersisted: false };
      }
      await this.rollbackSavepointBestEffort(q);
      throw error;
    }
  }

  private isActiveIntegrationRefConflict(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const dbError = error as { code?: unknown; constraint?: unknown };
    return dbError.code === '23505' && dbError.constraint === 'items_integration_ref_active_idx';
  }

  private async rollbackSavepointBestEffort(q: Queryable): Promise<void> {
    try {
      await q.query('ROLLBACK TO SAVEPOINT cloud_sync_item_write');
    } catch {
      // Preserve the original write error; the outer transaction owns rollback.
    }
    try {
      await q.query('RELEASE SAVEPOINT cloud_sync_item_write');
    } catch {
      // Preserve the original write error; the outer transaction owns rollback.
    }
  }

  private requireRevision(revision: string | undefined): string {
    if (revision === undefined) throw new Error('Cloud sync item write did not return a revision');
    return revision;
  }
}
