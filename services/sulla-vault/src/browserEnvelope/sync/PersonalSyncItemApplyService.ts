// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { DEFAULT_AGENT_POLICY, decryptItemText, encryptItem, type AgentPolicy, type VaultItemPlaintext } from '@sulla/vault-crypto';

import type { DomainVaultSyncCodec } from '../DomainVaultSyncCodec.js';
import type { SyncRecord } from '../envelope.js';
import { PolicyWideningDecision } from '../PolicyWideningDecision.js';
import { RemoteItemParser } from '../RemoteItemParser.js';
import { SyncItemEligibilityPolicy } from './SyncItemEligibilityPolicy.js';
import { PostgresPersonalItemRepository } from './repositories/PostgresPersonalItemRepository.js';
import { PostgresVerifiedRecordSet, type KnownRecordRow } from './repositories/PostgresVerifiedRecordSet.js';
import { SyncAuditEventDispatcher, type SyncAuditAction } from './repositories/SyncAuditEventDispatcher.js';

import type { Queryable } from '../../db.js';

export interface ActivationCandidate { integrationId: string; accountId: string; itemId: string }

export interface PersonalSyncItemApplyOutcome {
  applied: boolean;
  conflictCopy: boolean;
  activationCandidate: ActivationCandidate | null;
  clearActivationForItemId?: boolean;
}

interface SyncWarningLogger { warn(...data: unknown[]): void }

/** Applies one verified personal Cloud record while enforcing local/remote eligibility boundaries. */
export class PersonalSyncItemApplyService {
  constructor(
    private readonly items: PostgresPersonalItemRepository,
    private readonly records: PostgresVerifiedRecordSet,
    private readonly audit: SyncAuditEventDispatcher,
    private readonly eligibility: SyncItemEligibilityPolicy = new SyncItemEligibilityPolicy(),
    private readonly parser: RemoteItemParser = new RemoteItemParser(),
    private readonly widening: PolicyWideningDecision = new PolicyWideningDecision(),
    private readonly logger: SyncWarningLogger = console,
  ) {}

  async apply(
    client: Queryable, envelope: DomainVaultSyncCodec, userId: string, userKey: Uint8Array, record: SyncRecord, prior: KnownRecordRow | undefined,
  ): Promise<PersonalSyncItemApplyOutcome> {
    const local = await this.items.lockForApply(client, userId, record.id);
    if (local && this.eligibility.isLocalRowExcluded(local)) {
      await this.records.remember(client, userId, record, null);
      return { applied: false, conflictCopy: false, activationCandidate: null, clearActivationForItemId: true };
    }

    const localChanged = Boolean(local && (!prior || this.number(prior.local_revision) !== this.number(local.revision)));
    let revision: number | null = local ? this.number(local.revision) : null;
    if (record.deleted === true) {
      if (local && !local.deleted_at && localChanged) {
        await this.records.remember(client, userId, record, prior ? this.number(prior.local_revision) : null);
        return { applied: false, conflictCopy: false, activationCandidate: null, clearActivationForItemId: true };
      }
      let applied = false;
      if (local && !local.deleted_at) {
        revision = this.number(await this.items.softDelete(client, userId, record.id));
        await this.writeAudit(client, userId, 'cloud_sync_item_deleted', record.id);
        applied = true;
      }
      await this.records.remember(client, userId, record, revision);
      return { applied, conflictCopy: false, activationCandidate: null, clearActivationForItemId: true };
    }

    if (!record.item) throw new Error('Cloud record is missing its item body');
    const decryptedText = envelope.decryptItem(record.item, userKey, userId, record.id);
    const raw = this.parseRawObject(decryptedText);
    if (raw && this.eligibility.isSealedItemType(raw.type)) {
      await this.records.remember(client, userId, record, null);
      return { applied: false, conflictCopy: false, activationCandidate: null, clearActivationForItemId: true };
    }
    const plaintext = this.parser.parse(decryptedText);
    const classification = this.eligibility.classifyRemotePlaintext(plaintext);
    if (classification.excluded) {
      await this.records.remember(client, userId, record, null);
      return { applied: false, conflictCopy: false, activationCandidate: null, clearActivationForItemId: true };
    }

    let conflictCopy = false;
    if (local && !local.deleted_at && localChanged) {
      const mine = JSON.parse(await decryptItemText(
        { version: 1, ciphertext: local.ciphertext as never, encryptedItemKey: local.encrypted_item_key as never }, userKey,
        { itemId: record.id, ownerId: userId },
      )) as VaultItemPlaintext;
      const copyId = randomUUID();
      const copy: VaultItemPlaintext = {
        ...mine, name: `${ mine.name } (conflict copy)`, agentPolicy: { ...DEFAULT_AGENT_POLICY }, integration: undefined,
      };
      const sealed = await encryptItem(JSON.stringify(copy), userKey, { itemId: copyId, ownerId: userId });
      await this.items.insertConflictCopy(client, userId, copyId, copy.type, sealed.ciphertext, sealed.encryptedItemKey, copy.agentPolicy);
      await this.writeAudit(client, userId, 'cloud_sync_conflict_copy', copyId);
      conflictCopy = true;
    }

    const currentPolicy: AgentPolicy = local && !local.deleted_at ? local.agent_policy : { ...DEFAULT_AGENT_POLICY };
    if (this.widening.widens(currentPolicy, plaintext.agentPolicy)) {
      await this.records.remember(client, userId, record, revision, record);
      await this.writeAudit(client, userId, 'cloud_sync_policy_held', local ? record.id : null);
      return { applied: false, conflictCopy, activationCandidate: null };
    }

    let targetIntegrationRef = classification.integration?.integrationRef ?? null;
    if (targetIntegrationRef !== null && await this.items.findLiveIntegrationRefOwner(client, targetIntegrationRef, record.id)) {
      this.logger.warn('Cloud sync left a duplicate integration reference unset', {
        itemId: record.id, integrationRef: targetIntegrationRef,
      });
      targetIntegrationRef = null;
    }

    const result = local
      ? await this.items.replaceFromCloud(
        client, userId, record.id, plaintext.type, record.item.ciphertext, record.item.encryptedItemKey, plaintext.agentPolicy, targetIntegrationRef,
      )
      : await this.items.insertFromCloud(
        client, userId, record.id, plaintext.type, record.item.ciphertext, record.item.encryptedItemKey, plaintext.agentPolicy, targetIntegrationRef,
      );
    revision = this.number(result.revision);
    await this.writeAudit(client, userId, local ? 'cloud_sync_item_updated' : 'cloud_sync_item_created', record.id);
    await this.records.remember(client, userId, record, revision);
    const activationCandidate = classification.integration && result.integrationRefPersisted
      ? {
        integrationId: classification.integration.integrationId,
        accountId: classification.integration.accountId,
        itemId: record.id,
      }
      : null;
    return {
      applied: true, conflictCopy, activationCandidate,
      ...(!activationCandidate ? { clearActivationForItemId: true } : {}),
    };
  }

  private parseRawObject(text: string): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  private writeAudit(client: Queryable, userId: string, action: SyncAuditAction, itemId: string | null): Promise<void> {
    return this.audit.record(client, userId, action, itemId);
  }

  private number(value: string | number | null | undefined): number {
    return Number(value ?? 0);
  }
}
