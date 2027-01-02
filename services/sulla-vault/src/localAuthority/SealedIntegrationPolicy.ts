// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { ItemRow } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';

/**
 * Shared canonicalization and sealed-integration boundary policy aligned with #4335.
 * Enforces single-decode canonicalization, pre-decrypt sealed/reserved/collection/deleted/only_me
 * rejection (zero `openItemText` calls), and post-decrypt backup-binding metadata rejection.
 */
export class SealedIntegrationPolicy {
  static readonly IDENTIFIER_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

  private static readonly CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
  private static readonly DOUBLE_ENCODED_PERCENT_PATTERN = /%25/i;
  private static readonly WALLET_IDENTIFIERS: ReadonlySet<string> = new Set([
    'crypto-wallet', 'crypto_wallet', 'wallet',
  ]);
  private static readonly SULLA_CLOUD_IDENTIFIERS: ReadonlySet<string> = new Set([
    'sulla-cloud', 'sulla_cloud',
  ]);
  private static readonly BACKUP_IDENTIFIERS: ReadonlySet<string> = new Set([
    's3-backup', 's3_backup', 'nas-backup', 'nas_backup',
  ]);
  private static readonly CLERK_IDENTIFIERS: ReadonlySet<string> = new Set([
    'clerk',
  ]);
  private static readonly SEALED_SLUGS: ReadonlySet<string> = new Set([
    ...SealedIntegrationPolicy.WALLET_IDENTIFIERS,
    ...SealedIntegrationPolicy.SULLA_CLOUD_IDENTIFIERS,
    ...SealedIntegrationPolicy.BACKUP_IDENTIFIERS,
    ...SealedIntegrationPolicy.CLERK_IDENTIFIERS,
  ]);
  private static readonly BACKUP_METADATA_KEYS: ReadonlySet<string> = new Set([
    'backup_kind', 'backup_target',
  ]);

  /**
   * Canonicalizes an integration identifier exactly once: rejects malformed or double percent-encoding,
   * decodes once, trims, lowercases, and enforces `^[A-Za-z0-9._-]{1,128}$` with no path separators.
   */
  canonicalizeIntegrationId(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length === 0) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid.');
    }
    if (SealedIntegrationPolicy.CONTROL_CHAR_PATTERN.test(raw) || raw.includes('/') || raw.includes('\\')) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid.');
    }
    if (SealedIntegrationPolicy.DOUBLE_ENCODED_PERCENT_PATTERN.test(raw)) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier encoding is invalid.');
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier encoding is invalid.');
    }
    if (SealedIntegrationPolicy.CONTROL_CHAR_PATTERN.test(decoded) ||
        decoded.includes('/') || decoded.includes('\\') || decoded.includes('%')) {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid.');
    }
    const canonical = decoded.trim().toLowerCase();
    if (!SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(canonical) || canonical === '.' || canonical === '..') {
      throw new LocalVaultError('invalid_operation', 400, 'Integration identifier is invalid.');
    }
    return canonical;
  }

  /** Validates an exact account identifier (preserving case) without path separators or control chars. */
  validateAccountId(raw: unknown): string {
    if (typeof raw !== 'string' || raw.length === 0 ||
        SealedIntegrationPolicy.CONTROL_CHAR_PATTERN.test(raw) ||
        raw.includes('/') || raw.includes('\\') ||
        !SealedIntegrationPolicy.IDENTIFIER_PATTERN.test(raw) ||
        raw === '.' || raw === '..') {
      throw new LocalVaultError('invalid_operation', 400, 'Account identifier is invalid.');
    }
    return raw;
  }

  isSealedSlug(value: unknown): boolean {
    const normalized = this.normalize(value);
    return normalized.length > 0 && SealedIntegrationPolicy.SEALED_SLUGS.has(normalized);
  }

  /** Read-only source list for sync eligibility; callers must not maintain a second sealed list. */
  getSealedSlugs(): readonly string[] {
    return [...SealedIntegrationPolicy.SEALED_SLUGS];
  }

  isSealedItemType(value: unknown): boolean {
    const normalized = this.normalize(value);
    return normalized.length > 0 && SealedIntegrationPolicy.SEALED_SLUGS.has(normalized);
  }

  /** Pre-decrypt deny (403 policy_denied, zero DB/decrypt) for sealed and reserved integrations. */
  assertIntegrationAllowedForPresence(canonicalIntegrationId: string): void {
    if (this.isSealedSlug(canonicalIntegrationId)) {
      throw new LocalVaultError('policy_denied', 403, 'This integration is sealed and unavailable for presence reads.');
    }
  }

  /** Extracts the normalized integration prefix before `/` from an `integration_ref`. */
  integrationRefPrefix(integrationRef: string | null | undefined): string {
    if (typeof integrationRef !== 'string') return '';
    const trimmed = integrationRef.trim();
    if (!trimmed) return '';
    const slashIndex = trimmed.indexOf('/');
    const prefix = slashIndex === -1 ? trimmed : trimmed.slice(0, slashIndex);
    return prefix.trim().toLowerCase();
  }

  /**
   * Row-level pre-decrypt guard so sealed, collection, soft-deleted/archived, and explicit
   * owner-only rows are rejected BEFORE `openItemText` is ever called.
   */
  isRowAllowedPreDecrypt(row: ItemRow, expectedIntegrationRef: string): boolean {
    if (row.integration_ref !== expectedIntegrationRef) return false;
    if (row.collection_id != null) return false;
    if (row.deleted_at != null || row.archived_at != null) return false;
    if (row.agent_policy?.mode === 'only_me') return false;
    if (this.isSealedItemType(row.item_type)) return false;
    if (this.isSealedSlug(this.integrationRefPrefix(row.integration_ref))) return false;
    return true;
  }

  /** Detects backup-credential binding metadata across properties, fields, and customFields (#4335). */
  hasBackupBindingMetadata(item: VaultItemPlaintext): boolean {
    const isBackupKey = (candidate: unknown): boolean =>
      SealedIntegrationPolicy.BACKUP_METADATA_KEYS.has(this.normalize(candidate));

    const properties = item.integration?.properties;
    if (properties && typeof properties === 'object' && !Array.isArray(properties) &&
        Object.keys(properties).some(key => isBackupKey(key))) {
      return true;
    }

    const lists: unknown[] = [item.fields, item.customFields];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || typeof entry !== 'object') continue;
        const record = entry as Record<string, unknown>;
        if (isBackupKey(record.name) || isBackupKey(record.label) || isBackupKey(record.key)) {
          return true;
        }
      }
    }
    return false;
  }

  /** Post-decrypt verification that the decrypted item matches the requested account and is not sealed or backup-bound. */
  isDecryptedItemAllowed(
    item: VaultItemPlaintext,
    canonicalIntegrationId: string,
    accountId: string,
  ): boolean {
    if (item.integration?.integrationId !== canonicalIntegrationId || item.integration.accountId !== accountId) {
      return false;
    }
    if (this.isSealedItemType(item.type) || this.isSealedSlug(item.integration.integrationId)) {
      return false;
    }
    if (this.hasBackupBindingMetadata(item)) {
      return false;
    }
    return true;
  }

  private normalize(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }
}
