// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Hotfix: under VM-wide CPU starvation the vault's /healthz ran SELECT 1 through the
// shared pool on every Docker healthcheck, missed the 3 s healthcheck timeout and the
// container went "unhealthy" although Postgres was fine. /healthz now answers from the
// last background probe. These tests drive the real Express app and the real monitor;
// only the Postgres pool is a synthetic stand-in.

import http from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../../../../services/sulla-vault/src/app';
import { DatabaseHealthMonitor } from '../../../../../../services/sulla-vault/src/health/DatabaseHealthMonitor';
import { PostgresVaultHealthRepository } from '../../../../../../services/sulla-vault/src/repositories/PostgresVaultHealthRepository';

import type { VaultConfig } from '../../../../../../services/sulla-vault/src/config';
import type { Database } from '../../../../../../services/sulla-vault/src/db';
import type { LocalVaultAuthority } from '../../../../../../services/sulla-vault/src/localAuthority';

/** A pool stand-in that can be healthy, down, or exhausted (every query waits forever for a client). */
class SyntheticPool {
  state: 'up' | 'down' | 'exhausted' = 'up';
  queries = 0;

  readonly database = {
    query: () => {
      this.queries += 1;
      if (this.state === 'exhausted') return new Promise(() => undefined);
      if (this.state === 'down') return Promise.reject(Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' }));
      return Promise.resolve({ rows: [{ '?column?': 1 }], rowCount: 1 });
    },
    connect: () => new Promise(() => undefined),
  } as unknown as Database;
}

/** A database probe whose answers the test releases by hand, so a hung SELECT 1 can outlive its timeout. */
class HeldPing {
  calls = 0;
  private readonly releases: (() => void)[] = [];

  readonly probe = {
    ping: (): Promise<void> => {
      this.calls += 1;
      return new Promise<void>(resolve => { this.releases.push(resolve) });
    },
  };

  releaseAll(): void {
    this.releases.splice(0).forEach(release => release());
  }
}

class ManualClock {
  nowMs = 1_000_000;
  readonly now = () => this.nowMs;
  advance(ms: number): void { this.nowMs += ms }
}

class HealthServer {
  private server: http.Server | null = null;
  private baseUrl = '';

  async start(database: Database, monitor: DatabaseHealthMonitor): Promise<void> {
    const config: VaultConfig = {
      mode:                  'desktop',
      port:                  0,
      databaseUrl:           'postgresql://synthetic/unused',
      extensionOrigins:      [],
      bootstrapServiceToken: 'bootstrap_' + 'a'.repeat(64),
      controlServiceToken:   'control_' + 'b'.repeat(64),
      approvalServiceToken:  'approval_' + 'c'.repeat(64),
      brokerServiceToken:    'broker_' + 'd'.repeat(64),
      filesServiceId:        'sulla-files',
      filesServiceToken:     'files_' + 'e'.repeat(64),
    };
    this.server = http.createServer(createApp(database, config, {
      localAuthority: {} as unknown as LocalVaultAuthority,
      healthCheck:    monitor,
      buildCommitSha: 'synthetic-sha',
    }));
    await new Promise<void>(resolve => this.server!.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('test server did not bind');
    this.baseUrl = `http://127.0.0.1:${ address.port }`;
  }

  /** GET /healthz with the same 3 s budget the Docker healthcheck has (1 s here; the answer must not wait on Postgres). */
  /** Uses node:http (the spec network guard blocks fetch) without keep-alive, so no socket outlives the call. */
  healthz(): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
      const request = http.get(new URL('/healthz', this.baseUrl), { agent: false, timeout: 1_000 }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, json: JSON.parse(body) }));
        response.on('error', reject);
      });
      request.on('timeout', () => request.destroy(new Error('/healthz did not answer within 1 s')));
      request.on('error', reject);
    });
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server!.close(() => resolve()));
    this.server = null;
  }
}

describe('Vault /healthz under CPU starvation', () => {
  let server: HealthServer | undefined;
  let monitor: DatabaseHealthMonitor | undefined;

  afterEach(async() => {
    monitor?.stop();
    monitor = undefined;
    await server?.stop();
    server = undefined;
  });

  it('answers healthy without touching the pool while every pool client is taken', async() => {
    // risk: availability — a starved pool made Docker mark a working vault unhealthy and dependents stopped.
    const pool = new SyntheticPool();
    const clock = new ManualClock();
    monitor = new DatabaseHealthMonitor(new PostgresVaultHealthRepository(pool.database), { intervalMs: 5_000, timeoutMs: 5_000, stalenessMs: 30_000 }, clock.now);
    await monitor.probeOnce();
    server = new HealthServer();
    await server.start(pool.database, monitor);

    pool.state = 'exhausted';
    const queriesBefore = pool.queries;
    clock.advance(10_000);

    await expect(server.healthz()).resolves.toEqual({ status: 200, json: { ok: true, mode: 'desktop', commitSha: 'synthetic-sha' } });
    await expect(server.healthz()).resolves.toMatchObject({ status: 200 });
    expect(pool.queries).toBe(queriesBefore);
  });

  it('stays healthy through short probe failures and turns unhealthy once they outlast the staleness window', async() => {
    // risk: availability — a really dead database must still go red, but one slow probe must not flap the container.
    const pool = new SyntheticPool();
    const clock = new ManualClock();
    monitor = new DatabaseHealthMonitor(new PostgresVaultHealthRepository(pool.database), { intervalMs: 5_000, timeoutMs: 5_000, stalenessMs: 30_000 }, clock.now);
    await monitor.probeOnce();
    server = new HealthServer();
    await server.start(pool.database, monitor);

    pool.state = 'down';
    clock.advance(10_000);
    await monitor.probeOnce();
    await expect(server.healthz()).resolves.toMatchObject({ status: 200, json: { ok: true } });

    clock.advance(21_000);
    await monitor.probeOnce();
    await expect(server.healthz()).resolves.toEqual({
      status: 503, json: { ok: false, error: 'database_unavailable', commitSha: 'synthetic-sha' },
    });

    pool.state = 'up';
    clock.advance(5_000);
    await monitor.probeOnce();
    await expect(server.healthz()).resolves.toMatchObject({ status: 200, json: { ok: true } });
  });

  it('reports unhealthy before the first probe has succeeded', async() => {
    // risk: availability — dependents must not start against a vault whose database was never reached.
    const pool = new SyntheticPool();
    pool.state = 'down';
    monitor = new DatabaseHealthMonitor(new PostgresVaultHealthRepository(pool.database), { intervalMs: 5_000, timeoutMs: 5_000, stalenessMs: 30_000 });
    server = new HealthServer();
    await server.start(pool.database, monitor);

    await expect(server.healthz()).resolves.toMatchObject({ status: 503, json: { ok: false, error: 'database_unavailable' } });
    await monitor.probeOnce();
    await expect(server.healthz()).resolves.toMatchObject({ status: 503, json: { ok: false, error: 'database_unavailable' } });
  });

  it('bounds a hung probe by its own timeout and never stacks probes on a starved pool', async() => {
    // risk: resource exhaustion — piling SELECT 1 probes onto a stuck pool would deepen the starvation.
    const pool = new SyntheticPool();
    const clock = new ManualClock();
    monitor = new DatabaseHealthMonitor(new PostgresVaultHealthRepository(pool.database), { intervalMs: 5_000, timeoutMs: 50, stalenessMs: 30_000 }, clock.now);
    await monitor.probeOnce();
    pool.state = 'exhausted';
    const queriesBefore = pool.queries;

    const first = monitor.probeOnce();
    const overlapping = monitor.probeOnce();
    await Promise.all([first, overlapping]);

    expect(pool.queries).toBe(queriesBefore + 1);
    await expect(monitor.check()).resolves.toBeUndefined();
    clock.advance(30_001);
    await expect(monitor.check()).rejects.toMatchObject({ code: '08006' });
  });

  it('does not issue another query on a scheduled tick while a timed-out ping is still pending', async() => {
    // risk: resource exhaustion — the timeout ended the probe but not its SELECT 1; each tick stacked another stuck query on the starved pool.
    vi.useFakeTimers();
    try {
      const held = new HeldPing();
      monitor = new DatabaseHealthMonitor(held.probe, { intervalMs: 1_000, timeoutMs: 100, stalenessMs: 30_000 });
      const started = monitor.start();
      // trackPing starts the database probe in a microtask; let that real async boundary run before asserting.
      await Promise.resolve();
      expect(held.calls).toBe(1);

      await vi.advanceTimersByTimeAsync(100);
      await started;
      await expect(monitor.check()).rejects.toMatchObject({ code: '08006', message: 'Database health probe timed out' });

      await vi.advanceTimersByTimeAsync(5_000);
      expect(held.calls).toBe(1);
      await expect(monitor.check()).rejects.toMatchObject({ code: '08006' });

      held.releaseAll();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(held.calls).toBe(2);
      held.releaseAll();
      await vi.advanceTimersByTimeAsync(0);
      await expect(monitor.check()).resolves.toBeUndefined();
    } finally {
      monitor?.stop();
      vi.useRealTimers();
    }
  });

  it('retries on the next scheduled tick after a synchronous probe failure', async() => {
    // risk: availability — a synchronous adapter exception must not leave pingPending stuck and suppress every future health probe.
    vi.useFakeTimers();
    try {
      let calls = 0;
      const probe = {
        ping: (): Promise<void> => {
          calls += 1;
          if (calls === 1) throw new Error('synchronous database probe failure');
          return Promise.resolve();
        },
      };
      monitor = new DatabaseHealthMonitor(probe, { intervalMs: 1_000, timeoutMs: 100, stalenessMs: 30_000 });
      const started = monitor.start();
      await started;

      expect(calls).toBe(1);
      await expect(monitor.check()).rejects.toThrow('synchronous database probe failure');

      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(2);
      await expect(monitor.check()).resolves.toBeUndefined();
    } finally {
      monitor?.stop();
      vi.useRealTimers();
    }
  });
});
