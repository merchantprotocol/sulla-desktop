// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { FilesKeyring } from '../src/keyring.js';

type Internals = { master: Buffer; cache: Map<string, { data: Uint8Array; dedup: Uint8Array }> };

describe('Files encryption key warm-read counter', () => {
  // Story: Sulla Files reads and writes use the warm encryption secret without another Postgres read
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md, acceptance C2
  // Catches: any of 20 ordinary warm key resolutions falling through to the wrapped-key SQL path
  it('records zero cache-miss SQL attempts across 20 warm file-operation key resolutions', async() => {
    const database = { query: async() => { throw new Error('warm Files key resolution reached SQL'); } };
    const keyring = new FilesKeyring(database as never);
    const internals = keyring as unknown as Internals;
    internals.master = Buffer.alloc(32, 1);
    internals.cache.set('profile_unscoped\u0000synthetic-collection', { data: Buffer.alloc(32, 0x31), dedup: Buffer.alloc(32, 0x32) });
    const before = keyring.readCounterSnapshot();
    const operationKeys = await Promise.all(Array.from({ length: 20 }, () => keyring.keys('synthetic-collection')));
    const after = keyring.readCounterSnapshot();
    expect(operationKeys).toHaveLength(20);
    expect(operationKeys.every(keys => keys.data[0] === 0x31 && keys.dedup[0] === 0x32)).toBe(true);
    expect(after.cacheMissReadAttempts - before.cacheMissReadAttempts).toBe(0);
    expect(after.freshReadAttempts - before.freshReadAttempts).toBe(0);
    expect(after.unlockBulkReadAttempts - before.unlockBulkReadAttempts).toBe(0);
    console.info('VAULT_CACHE_CI C2', {
      keyResolutions: operationKeys.length,
      cacheMissSqlAttempts: after.cacheMissReadAttempts - before.cacheMissReadAttempts,
      freshSqlAttempts: after.freshReadAttempts - before.freshReadAttempts,
      unlockBulkSqlAttempts: after.unlockBulkReadAttempts - before.unlockBulkReadAttempts,
    });
    for (const keys of operationKeys) { keys.data.fill(0); keys.dedup.fill(0); }
    keyring.close();
  });
});
