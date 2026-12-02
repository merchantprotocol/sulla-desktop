// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config.js';
import type { VaultConfig } from '../src/config.js';
import { VaultDatabaseConnector } from '../src/database/VaultDatabaseConnector.js';

class SyntheticPingPool extends EventEmitter {
  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(): Promise<pg.QueryResult<T>> {
    return { rows: [], rowCount: 1 } as unknown as pg.QueryResult<T>;
  }
  async connect(): Promise<pg.PoolClient> { throw new Error('pool probe must use query'); }
  async end(): Promise<void> {}
}

describe('Vault database pool configuration', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('reads explicit pool, acquire-timeout, and credential-cache rollback settings from the environment', () => {
    // risk: availability and rollback — bad pool sizing must not silently keep the old 10-client setting, and cache can be disabled without a code change.
    vi.stubEnv('SULLA_VAULT_DATABASE_URL', 'postgres://synthetic/test');
    vi.stubEnv('SULLA_VAULT_DATABASE_POOL_MAX', '24');
    vi.stubEnv('SULLA_VAULT_DATABASE_ACQUIRE_TIMEOUT_MS', '7500');
    vi.stubEnv('SULLA_VAULT_CREDENTIAL_CACHE_ENABLED', 'false');
    const config = loadConfig();
    expect(config.databasePoolMax).toBe(24);
    expect(config.databaseAcquireTimeoutMs).toBe(7500);
    expect(config.credentialReadCacheEnabled).toBe(false);
  });

  it('uses a conservative 15-connection pool default when no override is set', () => {
    // risk: availability — do not amplify CPU-bound Postgres backend pressure on a busy Vault.
    vi.stubEnv('SULLA_VAULT_DATABASE_URL', 'postgres://synthetic/test');
    vi.stubEnv('SULLA_VAULT_DATABASE_POOL_MAX', '');
    expect(loadConfig().databasePoolMax).toBe(15);
  });

  it('uses configured acquire timeout and max while keeping a bounded production default', async() => {
    // risk: availability — a starved request must fail clearly without expanding the shared Postgres pool beyond the bundled server default.
    const pool = new SyntheticPingPool();
    let options: pg.PoolConfig | undefined;
    const connector = new VaultDatabaseConnector(
      { warn: () => undefined } as never,
      { untilReady: async<T>(_label: string, operation: () => Promise<T>) => operation() } as never,
      value => { options = value; return pool as unknown as pg.Pool; },
    );
    await connector.connect({ databaseUrl: 'postgres://synthetic/test', databasePoolMax: 25, databaseAcquireTimeoutMs: 6000 } as VaultConfig);
    expect(options).toMatchObject({ max: 25, connectionTimeoutMillis: 6000, idleTimeoutMillis: 30_000 });

    const defaultConnector = new VaultDatabaseConnector(
      { warn: () => undefined } as never,
      { untilReady: async<T>(_label: string, operation: () => Promise<T>) => operation() } as never,
      value => { options = value; return pool as unknown as pg.Pool; },
    );
    await defaultConnector.connect({ databaseUrl: 'postgres://synthetic/test' } as VaultConfig);
    expect(options?.max).toBe(15);
  });
});
