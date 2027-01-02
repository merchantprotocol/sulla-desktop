// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { decryptItemText } from '@sulla/vault-crypto';

import { CloudSyncError } from '../CloudSyncError.js';
import type { DomainVaultSyncCodec } from '../DomainVaultSyncCodec.js';
import type { SyncRecord } from '../envelope.js';
import { RemoteItemParser } from '../RemoteItemParser.js';
import { PersonalSyncItemApplyService, type ActivationCandidate } from './PersonalSyncItemApplyService.js';
import { SyncItemEligibilityPolicy } from './SyncItemEligibilityPolicy.js';
import { PostgresPersonalItemRepository } from './repositories/PostgresPersonalItemRepository.js';
import { PostgresVerifiedRecordSet, type KnownRecordRow, type PendingHeldRecordRow } from './repositories/PostgresVerifiedRecordSet.js';

import type { Queryable } from '../../db.js';

interface SyncWarningLogger { warn(...data: unknown[]): void }

export interface HeldRecordDrainOutcome {
  drained: number;
  conflictCopies: number;
  activationCandidates: Map<string, ActivationCandidate>;
}

/** Drains existing review holds during pull, including pulls with no new Cloud deltas. */
export class HeldRecordDrainService {
  constructor(
    private readonly records: PostgresVerifiedRecordSet,
    private readonly items: PostgresPersonalItemRepository,
    private readonly applyService: PersonalSyncItemApplyService,
    private readonly eligibility: SyncItemEligibilityPolicy = new SyncItemEligibilityPolicy(),
    private readonly parser: RemoteItemParser = new RemoteItemParser(),
    private readonly logger: SyncWarningLogger = console,
  ) {}

  async drain(
    client: Queryable,
    userId: string,
    userKey: Uint8Array,
    vaultId: string,
    envelope: DomainVaultSyncCodec,
    known: Map<string, KnownRecordRow>,
    deltas: readonly SyncRecord[],
  ): Promise<HeldRecordDrainOutcome> {
    if (![...known.values()].some(row => row.policy_review_pending)) {
      return { drained: 0, conflictCopies: 0, activationCandidates: new Map() };
    }
    const deltaMaxGenById = new Map<string, number>();
    for (const delta of deltas) {
      deltaMaxGenById.set(delta.id, Math.max(deltaMaxGenById.get(delta.id) ?? 0, this.number(delta.generation)));
    }

    const outcome: HeldRecordDrainOutcome = { drained: 0, conflictCopies: 0, activationCandidates: new Map() };
    const pending = await this.records.listPendingHeldForUpdate(client, userId);
    for (const held of pending) {
      if (deltaMaxGenById.has(held.record_id) && deltaMaxGenById.get(held.record_id)! > this.number(held.generation)) continue;
      if (held.held_record) {
        await this.drainRecordHold(client, userId, userKey, vaultId, envelope, held, known, outcome);
      } else {
        await this.drainLegacyHold(client, userId, userKey, held, known, outcome);
      }
    }
    return outcome;
  }

  private async drainRecordHold(
    client: Queryable, userId: string, userKey: Uint8Array, vaultId: string, envelope: DomainVaultSyncCodec,
    held: PendingHeldRecordRow, known: Map<string, KnownRecordRow>, outcome: HeldRecordDrainOutcome,
  ): Promise<void> {
    const record = held.held_record!;
    if (this.number(record.generation) !== this.number(held.generation) || record.mac !== held.record_mac) {
      this.logger.warn('Cloud sync left a mismatched held record untouched', { itemId: held.record_id });
      return;
    }
    try {
      envelope.verifyRecord(record, userKey, { vaultId, scope: 'personal', id: held.record_id });
      if (record.deleted !== true) {
        if (!record.item) throw new CloudSyncError('remote_item_invalid', 422, 'A held Cloud record has no item body');
        const decryptedText = envelope.decryptItem(record.item, userKey, userId, held.record_id);
        const raw = this.parseRawObject(decryptedText);
        if (!(raw && this.eligibility.isSealedItemType(raw.type))) this.parser.parse(decryptedText);
      }
    } catch (error) {
      this.logger.warn('Cloud sync left an invalid held record untouched', { itemId: held.record_id, error });
      return;
    }

    const local = await this.items.lockForApply(client, userId, held.record_id);
    if (local && this.eligibility.isLocalRowExcluded(local)) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }
    if (local && local.deleted_at !== null &&
        (held.local_revision === null || this.number(local.revision) !== this.number(held.local_revision))) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }

    const prior = known.get(held.record_id);
    const applied = await this.applyService.apply(client, envelope, userId, userKey, record, prior);
    outcome.drained += applied.applied ? 1 : 0;
    outcome.conflictCopies += applied.conflictCopy ? 1 : 0;
    if (applied.activationCandidate) outcome.activationCandidates.set(held.record_id, applied.activationCandidate);
    else if (applied.clearActivationForItemId) outcome.activationCandidates.delete(held.record_id);

    this.setKnown(known, held, applied.localRevision, false);
  }

  private async drainLegacyHold(
    client: Queryable, userId: string, userKey: Uint8Array, held: PendingHeldRecordRow,
    known: Map<string, KnownRecordRow>, outcome: HeldRecordDrainOutcome,
  ): Promise<void> {
    const local = await this.items.lockForApply(client, userId, held.record_id);
    if (!local || local.deleted_at !== null) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }
    if (this.eligibility.isLocalRowExcluded(local)) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }
    if (held.local_revision === null || this.number(local.revision) !== this.number(held.local_revision)) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }

    let decryptedText: string;
    try {
      decryptedText = await decryptItemText(
        { version: 1, ciphertext: local.ciphertext as never, encryptedItemKey: local.encrypted_item_key as never }, userKey,
        { itemId: held.record_id, ownerId: userId },
      );
    } catch (error) {
      this.logger.warn('Cloud sync left an invalid legacy held record untouched', { itemId: held.record_id, error });
      return;
    }
    const raw = this.parseRawObject(decryptedText);
    if (raw && this.eligibility.isSealedItemType(raw.type)) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }
    let plaintext: ReturnType<RemoteItemParser['parse']>;
    try {
      plaintext = this.parser.parse(decryptedText);
    } catch (error) {
      this.logger.warn('Cloud sync left an invalid legacy held record untouched', { itemId: held.record_id, error });
      return;
    }
    const classification = this.eligibility.classifyRemotePlaintext(plaintext);
    if (classification.excluded) {
      await this.clearHold(client, userId, held, null, known);
      return;
    }

    let targetIntegrationRef = classification.integration?.integrationRef ?? null;
    if (targetIntegrationRef !== null && await this.items.findLiveIntegrationRefOwner(client, targetIntegrationRef, held.record_id)) {
      this.logger.warn('Cloud sync left a duplicate integration reference unset while draining a legacy hold', {
        itemId: held.record_id, integrationRef: targetIntegrationRef,
      });
      targetIntegrationRef = null;
    }
    const write = await this.items.updateLegacyHeldInPlace(
      client, userId, held.record_id, plaintext.type, plaintext.agentPolicy, targetIntegrationRef,
    );
    await this.clearHold(client, userId, held, this.number(write.revision), known);
    const candidate = classification.integration && write.integrationRefPersisted
      ? {
        integrationId: classification.integration.integrationId,
        accountId: classification.integration.accountId,
        itemId: held.record_id,
      }
      : null;
    if (candidate) outcome.activationCandidates.set(held.record_id, candidate);
    else outcome.activationCandidates.delete(held.record_id);
    outcome.drained += 1;
  }

  private async clearHold(
    client: Queryable, userId: string, held: PendingHeldRecordRow, localRevision: number | null, known: Map<string, KnownRecordRow>,
  ): Promise<void> {
    await this.records.clearPendingHold(client, userId, held.record_id, localRevision);
    this.setKnown(known, held, localRevision, false);
  }

  private setKnown(known: Map<string, KnownRecordRow>, held: PendingHeldRecordRow, localRevision: number | null, pending: boolean): void {
    known.set(held.record_id, {
      record_id: held.record_id,
      generation: held.generation,
      deleted: held.deleted,
      record_mac: held.record_mac,
      local_revision: localRevision,
      policy_review_pending: pending,
    });
  }

  private parseRawObject(text: string): Record<string, unknown> | null {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  }

  private number(value: string | number | null | undefined): number {
    return Number(value ?? 0);
  }

}
