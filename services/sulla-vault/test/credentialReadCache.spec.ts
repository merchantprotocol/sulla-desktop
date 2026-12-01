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
import { CallTimeline, VaultCallMetrics } from '../src/observability/CallTimeline.js';
import { ProfileGeneration } from '@sulla/vault-profiles';
import { VaultProfileSession } from '../src/profiles/VaultProfileSession.js';
import { VaultRepositories } from '../src/repositories/VaultRepositories.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ITEM_ID = '00000000-0000-4000-8000-000000000002';

class SyntheticItemDatabase extends EventEmitter {
  acquisitions = 0;
  deleted = false;
  row: ItemRow & { item_type: string; integration_ref: string } = {
    id: ITEM_ID,
    owner_user_id: USER_ID,
    collection_id: null,
    ciphertext: { marker: 'synthetic-original' } as never,
    encrypted_item_key: { marker: 'synthetic-key' } as never,
    agent_policy: { mode: 'agents', level: 'autofill', agents: ['synthetic-agent'], sites: [] },
    revision: 1,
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
      return { rows: this.deleted ? [] : [{ ...this.row }] as unknown as T[], rowCount: this.deleted ? 0 : 1 } as pg.QueryResult<T>;
    }
    if (sql.startsWith('UPDATE items SET deleted_at=now()')) {
      this.deleted = true;
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    if (sql.includes('UPDATE items SET ciphertext=$1,encrypted_item_key=$2,agent_policy=$3')) {
      this.row = {
        ...this.row,
        ciphertext: values[0] as never,
        encrypted_item_key: values[1] as never,
        agent_policy: values[2] as never,
        revision: 2,
      };
      return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
    }
    if (sql.startsWith('UPDATE items SET ciphertext=')) {
      this.row = { ...this.row, ciphertext: values[0] as never, encrypted_item_key: values[1] as never, revision: 2 };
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

  async read(host: string | null = null, timeline?: CallTimeline): Promise<ItemRow> {
    return this.authority.parts.brokerRequests.loadBrokerItem(this.input, host, false, timeline);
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

  it('invalidates a cached agent policy transactionally and records hit/miss on the existing timing line', async() => {
    // risk: authorization — a cached credential row must reflect a committed policy revocation on the next broker call.
    const harness = new BrokerCredentialHarness();
    const lines: string[] = [];
    const missTimeline = new CallTimeline('11111111-1111-4111-8111-111111111111', false, undefined, new VaultCallMetrics(), line => lines.push(line));
    await harness.read(null, missTimeline);
    missTimeline.finish(200);
    const miss = JSON.parse(lines.pop()!.replace('[VaultCallTiming] ', '')) as Record<string, unknown>;
    expect(miss.credentialCacheHit).toBe(0);
    expect(miss.credentialCacheMiss).toBe(1);
    expect(JSON.stringify(miss)).not.toContain('synthetic-original');

    const hitTimeline = new CallTimeline('22222222-2222-4222-8222-222222222222', false, undefined, new VaultCallMetrics(), line => lines.push(line));
    await harness.read(null, hitTimeline);
    hitTimeline.finish(200);
    const hit = JSON.parse(lines.pop()!.replace('[VaultCallTiming] ', '')) as Record<string, unknown>;
    expect(hit.credentialCacheHit).toBe(1);
    expect(hit.credentialCacheMiss).toBe(0);

    await harness.authority.runTransaction(client => harness.authority.itemRepository.updateIntegrationCiphertextAndPolicyIfRevision(
      [{ marker: 'synthetic-policy-update' }, { marker: 'synthetic-key-2' }, { mode: 'only_me', level: 'metadata', agents: [], sites: [] }, ITEM_ID, 1], client,
    ).then(() => undefined));
    await expect(harness.read('allowed.example')).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
  });

  it('does not return a cached credential after transactional revoke/delete', async() => {
    // risk: credential custody — a credential revoked in the vault is unavailable on the immediately following broker call.
    const harness = new BrokerCredentialHarness();
    await harness.read();
    await harness.authority.runTransaction(client => harness.authority.itemRepository.softDeleteOwnedIfRevision(
      [ITEM_ID, USER_ID, 1], client,
    ).then(() => undefined));
    await expect(harness.read()).rejects.toMatchObject({ code: 'policy_denied', status: 403 });
    expect(harness.database.acquisitions).toBe(3);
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
    await cache.getOrLoad('c', async() => { reloads++; return 'synthetic-c2'; });
    expect(reloads).toBe(2);
  });
});
