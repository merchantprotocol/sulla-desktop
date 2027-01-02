// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import { SealedIntegrationPolicy } from '../../localAuthority/SealedIntegrationPolicy.js';

export type RemoteIntegrationClassification =
  | { excluded: true; reason: string }
  | { excluded: false; integration: { integrationId: string; accountId: string; integrationRef: string } | null };

/** One policy boundary for data which may enter or leave personal Cloud sync. */
export class SyncItemEligibilityPolicy {
  private static readonly EXTRA_SYNC_EXCLUDED_SLUGS: readonly string[] = Object.freeze(['apple_signin', 'apple-signin']);
  private static readonly DOUBLE_ENCODED_PERCENT_PATTERN = /%25/i;

  constructor(private readonly sealedPolicy: SealedIntegrationPolicy = new SealedIntegrationPolicy()) {}

  static defaultSyncExcludedSlugs(): readonly string[] {
    return new SyncItemEligibilityPolicy().getSyncExcludedSlugs();
  }

  getSyncExcludedSlugs(): readonly string[] {
    return [...this.sealedPolicy.getSealedSlugs(), ...SyncItemEligibilityPolicy.EXTRA_SYNC_EXCLUDED_SLUGS];
  }

  isSyncExcludedSlug(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    const normalized = value.trim().toLowerCase();
    return this.getSyncExcludedSlugs().some(slug => slug === normalized);
  }

  isSealedItemType(value: unknown): boolean {
    return this.isSyncExcludedSlug(value);
  }

  isLocalRowExcluded(row: { item_type?: string | null; integration_ref?: string | null }): boolean {
    if (this.isSealedItemType(row.item_type)) return true;
    if (typeof row.integration_ref !== 'string') return false;
    const slashIndex = row.integration_ref.indexOf('/');
    const rawPrefix = slashIndex < 0 ? row.integration_ref : row.integration_ref.slice(0, slashIndex);
    return rawPrefix.includes('%') || this.isSyncExcludedSlug(rawPrefix);
  }

  isLocalPlaintextExcluded(rawJsonText: string): boolean {
    let raw: unknown;
    try {
      raw = JSON.parse(rawJsonText);
    } catch {
      return false;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const item = raw as Record<string, unknown>;
    if (this.isSealedItemType(item.type) || this.sealedPolicy.hasBackupBindingMetadata(item as unknown as VaultItemPlaintext)) return true;
    const integration = item.integration;
    if (!integration || typeof integration !== 'object' || Array.isArray(integration)) return false;
    return this.integrationSlugMatches((integration as Record<string, unknown>).integrationId);
  }

  classifyRemotePlaintext(plaintext: VaultItemPlaintext): RemoteIntegrationClassification {
    if (this.isSealedItemType(plaintext.type)) return { excluded: true, reason: 'sealed_item_type' };
    if (this.sealedPolicy.hasBackupBindingMetadata(plaintext)) return { excluded: true, reason: 'backup_binding_metadata' };
    if (plaintext.integration == null) return { excluded: false, integration: null };

    const rawId: unknown = plaintext.integration.integrationId;
    const rawAccountId: unknown = plaintext.integration.accountId;
    if (typeof rawId === 'string') {
      if (SyncItemEligibilityPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(rawId)) {
        return { excluded: true, reason: 'double_encoded_integration_id' };
      }
      let decodedId: string | null = null;
      try {
        decodedId = decodeURIComponent(rawId);
      } catch {
        // Invalid encodings fail closed below by omitting the integration reference.
      }
      if (this.isSyncExcludedSlug(rawId) || (decodedId !== null && this.isSyncExcludedSlug(decodedId))) {
        return { excluded: true, reason: 'excluded_integration_slug' };
      }
      if (!SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(rawId) || rawId === '.' || rawId === '..') {
        return { excluded: false, integration: null };
      }
      let accountId: string;
      try {
        accountId = this.sealedPolicy.validateAccountId(rawAccountId);
      } catch {
        return { excluded: false, integration: null };
      }
      return {
        excluded: false,
        integration: { integrationId: rawId, accountId, integrationRef: `${ rawId }/${ accountId }` },
      };
    }
    return { excluded: false, integration: null };
  }

  private integrationSlugMatches(value: unknown): boolean {
    if (typeof value !== 'string') return false;
    if (SyncItemEligibilityPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(value)) return true;
    if (this.isSyncExcludedSlug(value)) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      return false;
    }
    if (this.isSyncExcludedSlug(decoded)) return true;
    if (!SyncItemEligibilityPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(value)) return false;
    try {
      return this.isSyncExcludedSlug(decodeURIComponent(decoded));
    } catch {
      return false;
    }
  }
}
