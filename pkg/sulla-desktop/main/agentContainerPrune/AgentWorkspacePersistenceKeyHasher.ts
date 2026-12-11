// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

/**
 * Mirrors the launcher's conversation-workspace naming: sha256(persistenceKey) hex, first 32 chars.
 * Hidden delegated jobs use their threadId as the persistence key.
 */
export class PersistenceKeyHasher {
  private static readonly HASH_PATTERN = /^[0-9a-f]{32}$/;
  private static readonly CONVERSATION_MOUNT_PATTERN = /\/conversations\/([0-9a-f]{32})(?:\/|$)/;

  hash(persistenceKey: string): string {
    return createHash('sha256').update(persistenceKey).digest('hex').slice(0, 32);
  }

  isHash(value: unknown): value is string {
    return typeof value === 'string' && PersistenceKeyHasher.HASH_PATTERN.test(value);
  }

  /** Legacy containers carry no hash label; their provider homes are bind-mounted from <root>/<hash>/home/*. */
  hashFromMountSource(source: string): string | null {
    const match = PersistenceKeyHasher.CONVERSATION_MOUNT_PATTERN.exec(source);

    return match ? match[1] : null;
  }
}
