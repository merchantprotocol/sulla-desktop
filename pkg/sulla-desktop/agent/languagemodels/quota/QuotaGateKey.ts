// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

/**
 * Builds the gate's key for a provider + account. The account key is hashed
 * so the persisted file never holds an email, account id or token, even when
 * a caller passes one. No account means the provider-wide key.
 */
export class QuotaGateKey {
  private static readonly SEPARATOR = '\u0000';

  normalizeProvider(providerId: string): string {
    return providerId.trim().toLowerCase();
  }

  accountRef(accountKey?: string | null): string | undefined {
    const account = accountKey?.trim();
    if (!account) return undefined;
    return createHash('sha256').update(account).digest('hex').slice(0, 24);
  }

  key(providerId: string, accountRef?: string): string {
    return `${ this.normalizeProvider(providerId) }${ QuotaGateKey.SEPARATOR }${ accountRef ?? '' }`;
  }
}
