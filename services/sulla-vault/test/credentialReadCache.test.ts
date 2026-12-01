// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';

import { CredentialReadCache } from '../src/localAuthority/CredentialReadCache.js';
import { LocalVaultAuthority } from '../src/localAuthority.js';
import type { BrokerExecuteRequest } from '../src/contracts.js';
import type { Database } from '../src/db.js';
import type { ItemRow, UnlockedKeys } from '../src/localAuthority/LocalAuthorityTypes.js';
import { ProfileGeneration } from '@sulla/vault-profiles';
import { VaultProfileSession } from '../src/profiles/VaultProfileSession.js';
import { VaultRepositories } from '../src/repositories/VaultRepositories.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ITEM_ID = '00000000-0000-4000-8000-000000000002';

class SyntheticItemDatabase extends EventEmitter {
  acquisitions = 0;
  row: ItemRow = {
    id: ITEM_ID,
    owner_user_id: USER_ID,
    collection_id: null,
    ciphertext: { marker: 'synthetic-original' },
    encrypted_item_key: { marker: 'synthetic-key' },
    agent_policy: { mode: 'agents', level: 'autofill', agents: ['synthetic-agent'], sites: [] },
    revision: '1',
    item_type: 'login',
    integration_ref: 'synthetic-integration/synthetic-account',
    org_id: null,
    role: null,
    can_use_by_agents: null,
    group_can_use_by_agents: false,
  };

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<pg.QueryResult<T>> {
    return this.run<T>(sql, values);
  }

  async connect(): Promise<pg.PoolClient> {
    this.acquisitions++;
    return {
      query: async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, values: unknown[] = []) => this.run<T>(sql, values),
      release: () => undefined,
    } as unknown as pg.PoolClient;
  }

  async end(): Promise<void> {}

  readonly withPoolQuery = async <T>(
    operation: (client: pg.PoolClient) => Promise<T>, timing: { onPoolWait(elapsedMs: number): void; onQuery(elapsedMs: number): void },
  ): Promise<T> => {
    const acquiredAt = performance.now();
    const client = await this.connect();
    timing.onPoolWait(performance.now() - acquiredAt);
    const queryAt = performance.now();
    try { return await operation(client); }
    finally { timing.onQuery(performance.now() - queryAt); client.release(); }
  };

  private async run<T extends pg.QueryResultRow>(sql: string, values: unknown[]): Promise<pg.QueryResult<T>> {
    if (sql.includes('FROM items i LEFT JOIN collections')) {
      return { rows: [{ ...this.row }] as unknown as T[], rowCount: 1 } as pg.QueryResult<T>;
    }
    if (sql.startsWith('UPDATE items SET ciphertext=')) {
      this.row = { ...this.row, ciphertext: values[0], encrypted_item_key: values[1], revision: '2' };
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    return { rows: [], rowCount: 0 } as unknown as pg.QueryResult<T>;
  }
}

class BrokerCredentialHarness {
  readonly database = new SyntheticItemDatabase();
  readonly authority: LocalVaultAuthority;
  readonly input: BrokerExecuteRequest = {
    operation: 'provider.cli',
    claims: {
      sub: USER_ID,
      agent_id: 'synthetic-agent',
      pod_id: 'synthetic-pod',
      credential_scope: { integration_id: 'synthetic-integration', account_id: 'synthetic-account' },
    },
    ref: { integrationId: 'synthetic-integration', accountId: 'synthetic-account' },
    injections: [],
    url: 'https://synthetic.example/execute',
  };

  constructor(cacheEnabled = true) {
    const session = new VaultProfileSession({ profileId: 'synthetic-profile', generation: new ProfileGeneration(1) }, this.database as unknown as Database);
    const repositories = new VaultRepositories(session);
    this.authority = new LocalVaultAuthority(this.database as unknown as Database, {
      bootstrapServiceToken: 'synthetic-bootstrap-token-00000000000000',
      controlServiceToken: 'synthetic-control-token-000000000000000',
      approvalServiceToken: 'synthetic-approval-token-00000000000000',
      brokerServiceToken: 'synthetic-broker-token-0000000000000000',
      filesServiceToken: 'synthetic-files-token-00000000000000000',
      credentialReadCacheEnabled: cacheEnabled,
    }, undefined, repositories);
    this.installUnlockedKeys();
  }

  async read(): Promise<ItemRow> {
    return this.authority.parts.brokerRequests.loadBrokerItem(this.input, null);
  }

  installUnlockedKeys(): void {
    const keys: UnlockedKeys = {
      userId: USER_ID,
      publicKey: 'synthetic-public-key',
      userKey: new Uint8Array([1, 2, 3]),
      privateKey: new Uint8Array([4, 5, 6]),
    };
    (this.authority as unknown as { keys: UnlockedKeys }).keys = keys;
  }
}

describe('broker credential read cache', () => {
  it('coalesces concurrent real repository reads and observes transactionally rotated credentials next call', async() => {
    // risk: credential integrity and availability — a burst must share one pool acquisition, and a rotation must not return a cached prior row.
    const harness = new BrokerCredentialHarness();
    const concurrent = await Promise.all(Array.from({ length: 40 }, () => harness.read()));
    expect(concurrent.every(item => item.ciphertext && item.id === ITEM_ID)).toBe(true);
    expect(harness.database.acquisitions).toBe(1);

    await harness.authority.runTransaction(client => harness.authority.itemRepository.updateIntegrationCiphertextIfRevision(
      [{ marker: 'synthetic-rotated' }, { marker: 'synthetic-key-2' }, ITEM_ID, '1'], client,
    ).then(() => undefined));

    const next = await harness.read();
    expect(next.ciphertext).toEqual({ marker: 'synthetic-rotated' });
    expect(harness.database.acquisitions).toBe(3);
  });

  it('discards an in-flight fill after invalidation and never serves a locked cache', async() => {
    // risk: credential custody — an older in-flight load cannot repopulate the cache, and lock must fail before any cached credential is consulted.
    const cache = new CredentialReadCache({ enabled: true, maxEntries: 4, ttlMs: 1000 });
    let finishOld!: (value: string) => void;
    let loads = 0;
    const oldLoad = cache.getOrLoad('synthetic-key', () => {
      loads++;
      return new Promise<string>(resolve => { finishOld = resolve; });
    });
    cache.invalidateAll();
    const fresh = await cache.getOrLoad('synthetic-key', async() => { loads++; return 'synthetic-new'; });
    finishOld('synthetic-old');
    await expect(oldLoad).resolves.toMatchObject({ value: 'synthetic-new' });
    expect(fresh.value).toBe('synthetic-new');
    expect(loads).toBe(2);

    const harness = new BrokerCredentialHarness();
    await harness.read();
    const acquisitionsBeforeLock = harness.database.acquisitions;
    harness.authority.lockNow();
    await expect(harness.read()).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(harness.database.acquisitions).toBe(acquisitionsBeforeLock);
    harness.installUnlockedKeys();
    await harness.read();
    expect(harness.database.acquisitions).toBe(acquisitionsBeforeLock + 1);
  });

  it('does not retain results when the explicit disable switch is off and enforces bounded LRU expiry', async() => {
    // risk: rollback and memory safety — operators can bypass the cache, and process memory remains bounded by count and TTL.
    const harness = new BrokerCredentialHarness(false);
    await harness.read();
    await harness.read();
    expect(harness.database.acquisitions).toBe(2);

    let now = 0;
    const cache = new CredentialReadCache({ enabled: true, maxEntries: 2, ttlMs: 10, now: () => now });
    await cache.getOrLoad('a', async() => 'synthetic-a');
    await cache.getOrLoad('b', async() => 'synthetic-b');
    await cache.getOrLoad('a', async() => 'unexpected-a');
    await cache.getOrLoad('c', async() => 'synthetic-c');
    expect(cache.size).toBe(2);
    let reloads = 0;
    await cache.getOrLoad('b', async() => { reloads++; return 'synthetic-b2'; });
    expect(reloads).toBe(1);
    now = 11;
    await cache.getOrLoad('a', async() => { reloads++; return 'synthetic-a2'; });
    expect(reloads).toBe(2);
  });
});
