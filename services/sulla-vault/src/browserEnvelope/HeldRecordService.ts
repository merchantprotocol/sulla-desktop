// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Held policy widening (VAULT-E2E-DESIGN §4): a pulled record that would give
// agents more access than the local item does is NOT applied. The local item
// is left exactly as it is, the verified remote record waits in
// cloud_vault_sync_records.held_record, and the owner approves or rejects it.
//
//   approve → the held record is applied (a normal pull-apply of that record)
//   reject  → the held record is dropped; the local version is kept and is
//             pushed again on the next commit (local_revision is cleared)
//
// Rows held by older builds have no held_record: their ciphertext already holds
// the widened policy while the policy column holds the old one ("legacy").
//   approve → the column takes the ciphertext policy
//   reject  → the item is re-encrypted with the column policy and pushed

import { decryptItemText, encryptItem, type AgentPolicy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import { CloudSyncError } from './CloudSyncError.js';
import type { DomainVaultSyncCodec } from './DomainVaultSyncCodec.js';
import type { SyncRecord } from './envelope.js';
import { RemoteItemParser } from './RemoteItemParser.js';
import { PostgresHeldRecordRepository, type HeldLocalItem, type HeldRow } from '../repositories/PostgresHeldRecordRepository.js';
import type { PostgresPersonalItemRepository } from './sync/repositories/PostgresPersonalItemRepository.js';
import { SyncItemEligibilityPolicy, type RemoteIntegrationClassification } from './sync/SyncItemEligibilityPolicy.js';
import type { PostgresIntegrationStateRepository } from '../repositories/PostgresVaultAuthorityRepositories.js';

import type { Queryable } from '../db.js';

export interface HeldContext {
  userId:   string;
  userKey:  Uint8Array;
  vaultId:  string;
}

export interface HeldSummary {
  id:             string;
  /** True for rows held by a build that stored the widened ciphertext locally. */
  legacy:         boolean;
  currentPolicy:  AgentPolicy | null;
  proposedPolicy: AgentPolicy | null;
}

type Repo = PostgresHeldRecordRepository<SyncRecord>;
interface SyncWarningLogger { warn(...data: unknown[]): void }

export class HeldRecordService {
  constructor(
    private readonly envelope: DomainVaultSyncCodec,
    private readonly parser: RemoteItemParser = new RemoteItemParser(),
    private readonly repository: (client: Queryable) => Repo = client => new PostgresHeldRecordRepository<SyncRecord>(client),
    private readonly items?: PostgresPersonalItemRepository,
    private readonly integrationState?: PostgresIntegrationStateRepository,
    private readonly eligibility: SyncItemEligibilityPolicy = new SyncItemEligibilityPolicy(),
    private readonly logger: SyncWarningLogger = console,
  ) {}

  async list(client: Queryable, ctx: HeldContext): Promise<HeldSummary[]> {
    const repo = this.repository(client);
    const out: HeldSummary[] = [];
    for (const row of await repo.listHeld(ctx.userId)) {
      const local = await repo.findItem(ctx.userId, row.record_id, false);
      const proposed = await this.safeProposedPolicy(row.held_record, row.held_record ? null : (local ?? null), ctx, row.record_id);
      out.push({ id: row.record_id, legacy: !row.held_record, currentPolicy: local && !local.deleted_at ? local.agent_policy : null, proposedPolicy: proposed });
    }
    return out;
  }

  async approve(client: Queryable, ctx: HeldContext, recordId: string): Promise<void> {
    const items = this.requireItems();
    const repo = this.repository(client);
    const row = await this.heldRow(repo, ctx, recordId);
    const local = await repo.findItem(ctx.userId, recordId, true);
    if (local && this.eligibility.isLocalRowExcluded(local)) {
      await repo.release(ctx.userId, recordId, null);
      return;
    }
    let revision: number | null = local ? Number(local.revision) : null;
    if (row.held_record) {
      const record = row.held_record;
      const eligible = this.eligibleHeld(record, ctx, recordId);
      if (!eligible || eligible.classification.excluded) {
        await repo.release(ctx.userId, recordId, null);
        return;
      }
      const targetIntegrationRef = await this.collisionSafeRef(client, recordId, eligible.classification.integration?.integrationRef ?? null);
      const write = local
        ? await items.replaceFromCloud(
          client, ctx.userId, recordId, eligible.plaintext.type, record.item!.ciphertext, record.item!.encryptedItemKey,
          eligible.plaintext.agentPolicy, targetIntegrationRef,
        )
        : await items.insertFromCloud(
          client, ctx.userId, recordId, eligible.plaintext.type, record.item!.ciphertext, record.item!.encryptedItemKey,
          eligible.plaintext.agentPolicy, targetIntegrationRef,
        );
      revision = Number(write.revision);
      if (eligible.classification.integration && write.integrationRefPersisted) {
        await this.integrationState?.upsertIfUnset(
          ctx.userId, eligible.classification.integration.integrationId, eligible.classification.integration.accountId, client,
        );
      }
    } else if (local && !local.deleted_at) {
      const text = await this.plaintextText(local, ctx, recordId);
      const raw = this.parseRawObject(text);
      if (raw && this.eligibility.isSealedItemType(raw.type)) {
        await repo.release(ctx.userId, recordId, null);
        return;
      }
      const plaintext = this.parser.parse(text);
      const classification = this.eligibility.classifyRemotePlaintext(plaintext);
      if (classification.excluded) {
        await repo.release(ctx.userId, recordId, null);
        return;
      }
      const targetIntegrationRef = await this.collisionSafeRef(client, recordId, classification.integration?.integrationRef ?? null);
      const write = await items.updateLegacyHeldInPlace(
        client, ctx.userId, recordId, plaintext.type, plaintext.agentPolicy, targetIntegrationRef,
      );
      revision = Number(write.revision);
      if (classification.integration && write.integrationRefPersisted) {
        await this.integrationState?.upsertIfUnset(ctx.userId, classification.integration.integrationId, classification.integration.accountId, client);
      }
    }
    // Cloud already holds exactly what is now local, so nothing is pushed.
    await repo.release(ctx.userId, recordId, revision);
    await repo.audit(ctx.userId, 'cloud_sync_policy_approved', recordId);
  }

  async reject(client: Queryable, ctx: HeldContext, recordId: string): Promise<void> {
    const repo = this.repository(client);
    const row = await this.heldRow(repo, ctx, recordId);
    const local = await repo.findItem(ctx.userId, recordId, true);
    if (!row.held_record && local && !local.deleted_at) {
      // Legacy: put the column policy back into the ciphertext the item will push.
      const plaintext = await this.plaintext(local, ctx, recordId);
      const sealed = await encryptItem(JSON.stringify({ ...plaintext, agentPolicy: local.agent_policy }), ctx.userKey, { itemId: recordId, ownerId: ctx.userId });
      await repo.resealItem(ctx.userId, recordId, sealed.ciphertext, sealed.encryptedItemKey);
    }
    // A null local revision makes the local version (or its delete) pending again.
    await repo.release(ctx.userId, recordId, null);
    await repo.audit(ctx.userId, 'cloud_sync_policy_rejected', recordId);
  }

  private async heldRow(repo: Repo, ctx: HeldContext, recordId: string): Promise<HeldRow<SyncRecord>> {
    const row = await repo.lockHeld(ctx.userId, recordId);
    if (!row) throw new CloudSyncError('not_held', 404, 'That item has no change waiting for review');
    return row;
  }

  private eligibleHeld(
    record: SyncRecord, ctx: HeldContext, expectedItemId: string,
  ): { plaintext: VaultItemPlaintext; classification: RemoteIntegrationClassification } | null {
    this.envelope.verifyRecord(record, ctx.userKey, { vaultId: ctx.vaultId, scope: 'personal', id: expectedItemId });
    if (record.deleted || !record.item) throw new CloudSyncError('held_record_invalid', 409, 'The held Cloud record has no item body');
    const text = this.envelope.decryptItem(record.item, ctx.userKey, ctx.userId, expectedItemId);
    const raw = this.parseRawObject(text);
    if (raw && this.eligibility.isSealedItemType(raw.type)) return null;
    const plaintext = this.parser.parse(text);
    return { plaintext, classification: this.eligibility.classifyRemotePlaintext(plaintext) };
  }

  private async collisionSafeRef(client: Queryable, itemId: string, integrationRef: string | null): Promise<string | null> {
    const items = this.requireItems();
    if (integrationRef === null || !await items.findLiveIntegrationRefOwner(client, integrationRef, itemId)) return integrationRef;
    this.logger.warn('Held Cloud approval left a duplicate integration reference unset', { itemId, integrationRef });
    return null;
  }

  private requireItems(): PostgresPersonalItemRepository {
    if (!this.items) throw new Error('HeldRecordService requires an injected PostgresPersonalItemRepository');
    return this.items;
  }

  private async safeProposedPolicy(
    record: SyncRecord | null,
    local: HeldLocalItem | null,
    ctx: HeldContext,
    recordId: string,
  ): Promise<AgentPolicy | null> {
    try {
      let text: string;
      if (record) {
        this.envelope.verifyRecord(record, ctx.userKey, { vaultId: ctx.vaultId, scope: 'personal', id: recordId });
        if (record.deleted || !record.item) {
          throw new CloudSyncError('held_record_invalid', 409, 'The held Cloud record has no item body');
        }
        text = this.envelope.decryptItem(record.item, ctx.userKey, ctx.userId, recordId);
      } else if (local) {
        text = await this.plaintextText(local, ctx, recordId);
      } else {
        return null;
      }
      const raw = this.parseRawObject(text);
      if (raw && this.eligibility.isSealedItemType(raw.type)) {
        this.logger.warn('Cloud sync omitted a sealed proposed held policy', { itemId: recordId });
        return null;
      }
      return this.parser.parse(text).agentPolicy;
    } catch (error) {
      this.logger.warn('Cloud sync omitted an invalid proposed held policy', { itemId: recordId, error });
      return null;
    }
  }

  private parseRawObject(text: string): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  private plaintextText(local: HeldLocalItem, ctx: HeldContext, recordId: string): Promise<string> {
    return decryptItemText(
      { version: 1, ciphertext: local.ciphertext as never, encryptedItemKey: local.encrypted_item_key as never }, ctx.userKey,
      { itemId: recordId, ownerId: ctx.userId },
    );
  }

  private async plaintext(local: HeldLocalItem, ctx: HeldContext, recordId: string): Promise<VaultItemPlaintext> {
    return JSON.parse(await this.plaintextText(local, ctx, recordId)) as VaultItemPlaintext;
  }
}
