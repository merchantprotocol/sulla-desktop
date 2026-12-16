// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { PGlite } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { up as createProviderCliCacheLeases } from '../../../database/migrations/0192_create_provider_cli_cache_leases';
import { up as addProviderCliCacheLeaseOwners } from '../../../database/migrations/0193_provider_cli_cache_lease_owners';
import type { ProviderCliVersionDirectory } from '@pkg/backend/ProviderCliVersionPruner';
import { GuestDirectoryJanitor, GuestScriptRunner } from '@pkg/main/vmStorageRetention/GuestShellScripts';
import { ProviderCliCacheRuntime } from '@pkg/main/vmStorageRetention/ProviderCliCacheRuntime';
import { ProviderCliMaintenanceMutationGuard } from '@pkg/main/vmStorageRetention/ProviderCliMaintenanceMutationGuard';
import { ProviderCliVersionPruneTask } from '@pkg/main/vmStorageRetention/ProviderCliVersionPruneTask';
import { ProviderCliCacheDurableJobInventoryRepository } from '@pkg/main/vmStorageRetention/repositories/ProviderCliCacheDurableJobInventoryRepository';
import { ProviderCliCacheLeaseOwner } from '@pkg/main/vmStorageRetention/repositories/ProviderCliCacheLeaseRepository';
import { VmStorageMaintenanceSettings } from '@pkg/main/vmStorageRetention/VmStorageMaintenanceSettings';
import { PROVIDER_CLI_IDS, VERSIONED_PROVIDER_CLI_IDS, type VersionedProviderCliId } from '@pkg/shared/providerCliSelection';

const imageDefaults = Object.fromEntries(PROVIDER_CLI_IDS.map(provider => [provider, { mode: 'image-default' }]));
const claudeSnapshot = (version: string) => ({ ...imageDefaults, 'claude-code': { mode: 'versioned', version } });
const entries = (...names: string[]) => names.map(name => ({ name, type: 'd' as const, mtimeMs: 0 }));
const isNewer = (current: string | undefined, candidate: string) => current === undefined || Number(candidate.split('.').join('')) > Number(current.split('.').join(''));
const noTaskPins = { pinnedVersions: async() => new Map<VersionedProviderCliId, Set<string>>(VERSIONED_PROVIDER_CLI_IDS.map(provider => [provider, new Set<string>()])) };
const enabledGuard = new ProviderCliMaintenanceMutationGuard({ read: async() => VmStorageMaintenanceSettings.defaults() });
const CLAUDE_ROOT = '/mnt/data/sulla/provider-clis/claude-code';

/** PostgresClient.transaction over an embedded Postgres; lease deletes can be made to fail. */
class EmbeddedDatabase {
  failLeaseDeletes = 0;

  constructor(readonly embedded: PGlite) {}

  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    return this.embedded.transaction(async(transaction) => {
      const client = {
        query: async(sql: string, params: unknown[] = []) => {
          if (this.failLeaseDeletes > 0 && sql.startsWith('DELETE FROM provider_cli_cache_leases WHERE lease_id')) {
            this.failLeaseDeletes--;
            throw new Error('connection terminated');
          }
          return await transaction.query(sql, params);
        },
      };
      return await callback(client as unknown as PoolClient);
    });
  }

  async leaseModes(): Promise<string[]> {
    const rows = await this.embedded.query<{ lease_mode: string }>('SELECT lease_mode FROM provider_cli_cache_leases ORDER BY lease_mode');
    return rows.rows.map(row => row.lease_mode);
  }

  async exclusiveHeld(): Promise<boolean> {
    return (await this.leaseModes()).includes('exclusive');
  }
}

/** Only the columns the durable-job inventory reads; mirrors 0043/0155 keys and cascade. */
const JOB_TABLES = `
  CREATE TABLE agent_jobs (job_id TEXT PRIMARY KEY, tasks JSONB NOT NULL DEFAULT '[]'::jsonb);
  CREATE TABLE agent_job_tasks (
    job_id TEXT NOT NULL REFERENCES agent_jobs(job_id) ON DELETE CASCADE,
    task_index INTEGER NOT NULL,
    task_status TEXT NOT NULL,
    PRIMARY KEY (job_id, task_index)
  );`;

let shared: { embedded: PGlite; database: EmbeddedDatabase } | undefined;

async function openDatabase(): Promise<EmbeddedDatabase> {
  if (!shared) {
    const embedded = new PGlite();
    const database = new EmbeddedDatabase(embedded);
    await database.transaction(createProviderCliCacheLeases);
    await database.transaction(addProviderCliCacheLeaseOwners);
    await embedded.exec(JOB_TABLES);
    shared = { embedded, database };
  }
  await shared.embedded.exec('DELETE FROM provider_cli_cache_leases; DELETE FROM agent_jobs;');
  shared.database.failLeaseDeletes = 0;
  return shared.database;
}

afterAll(async() => {
  await shared?.embedded.close();
  shared = undefined;
});

function runtimeOver(database: EmbeddedDatabase): ProviderCliCacheRuntime {
  return new ProviderCliCacheRuntime(async() => database, { info: vi.fn(), warn: vi.fn() }, new ProviderCliCacheLeaseOwner('session-current', 1234));
}

const context = () => ({ dryRun: false, settings: VmStorageMaintenanceSettings.defaults(), freedSoFarBytes: 0, manual: false });

describe('provider CLI launch fence under lease failures', () => {
  // Story: A failed release of the prune's lease never stalls later launches
  // Asked: 2026-12-15 · Source: PR #3987 review M1
  // Catches: a same-session exclusive row nobody purges making every pinned launch wait out the full backoff for the rest of the session
  it('admits the next launch at once after the prune\'s exclusive release failed', async() => {
    // risk: availability — every agent launch delayed for the rest of the session
    const database = await openDatabase();
    const runtime = runtimeOver(database);
    const ownership = await runtime.ownership();

    // The release and its background retries all fail (database blip).
    database.failLeaseDeletes = 10;
    await ownership.withCleanupLease(async() => 'pruned');
    expect(await database.leaseModes()).toEqual(['exclusive']);

    const startedAt = Date.now();
    const admission = await runtime.fence.admit(1);
    const elapsed = Date.now() - startedAt;

    expect(admission.leased).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
    expect(await database.leaseModes()).toEqual(['shared']);
    database.failLeaseDeletes = 0;
    admission.release();
    await vi.waitFor(async() => expect(await database.leaseModes()).toEqual([]));
  });

  // Story: A launch is never delayed past the fence deadline, even while a prune holds the lease
  // Asked: 2026-12-15 · Source: PR #3987 review M1
  // Catches: the old ~63 s retry schedule (or a hung database) holding a launch for minutes
  it('launches unfenced within the deadline while a live prune holds the exclusive lease', async() => {
    // risk: availability — launch stall
    const database = await openDatabase();
    const runtime = runtimeOver(database);
    const ownership = await runtime.ownership();
    let finishPrune!: () => void;
    const prune = ownership.withCleanupLease(() => new Promise<void>((resolve) => { finishPrune = resolve }));
    await vi.waitFor(async() => expect(await database.exclusiveHeld()).toBe(true));

    const startedAt = Date.now();
    const admission = await runtime.fence.admit(1);
    const elapsed = Date.now() - startedAt;

    expect(admission.leased).toBe(false);
    expect(elapsed).toBeGreaterThanOrEqual(2_900);
    expect(elapsed).toBeLessThan(3_600);
    finishPrune();
    await prune;
    expect(await database.leaseModes()).toEqual([]);
  });
});

describe('provider CLI prune with the real runtime', () => {
  beforeEach(async() => { await openDatabase() });

  // Story: The lease covers only the decision and the rename; the slow rm runs after launches are free again
  // Asked: 2026-12-15 · Source: PR #3987 review S2
  // Catches: launches waiting out a multi-minute rm, or a leftover aside directory never being cleaned
  it('renames candidates aside under the lease, then removes them (and earlier leftovers) after releasing it', async() => {
    // risk: availability (launch stall) and unbounded disk growth from leftovers
    const database = await openDatabase();
    const runtime = runtimeOver(database);
    const events: string[] = [];
    const directory: Required<ProviderCliVersionDirectory> = {
      list: async root => root === CLAUDE_ROOT ? entries('3.0.0', '2.0.0', '1.0.0', '.sulla-removing-0.9.0-77') : [],
      setAside: async(root, names) => {
        events.push(`aside:${ names.join(',') }:exclusive=${ await database.exclusiveHeld() }`);
        return names.map(name => ({ path: `${ root }/${ name }`, asideName: `.sulla-removing-${ name }-99`, bytes: 0 }));
      },
      delete: async(root, names) => {
        events.push(`rm:${ names.join(',') }:exclusive=${ await database.exclusiveHeld() }`);
        return names.map(name => ({ path: `${ root }/${ name }`, deleted: true, bytes: 100 }));
      },
    };
    const pruner = await runtime.createPruner({ selections: { read: async() => ({ 'claude-code': '3.0.0' }) }, directory, isNewer, pins: noTaskPins, mutationGuard: enabledGuard });

    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());

    expect(events).toEqual([
      'aside:1.0.0:exclusive=true',
      'rm:.sulla-removing-0.9.0-77:exclusive=false',
      'rm:.sulla-removing-1.0.0-99:exclusive=false',
    ]);
    expect(receipt.status).toBe('completed');
    expect(receipt.bytesFreed).toBe(200);
    expect(receipt.notes).toContain('provider-cli-removed:2');
  });

  // Story: A failed rm of a renamed-aside version is retried by the next pass, never lost
  // Asked: 2026-12-15 · Source: PR #3987 review S2
  // Catches: an rm failure throwing out of the prune (losing the receipt) or reporting space it did not free
  it('keeps a renamed directory whose removal failed and reports it as not freed', async() => {
    // risk: data accuracy — bytes reported but not freed
    const database = await openDatabase();
    const runtime = runtimeOver(database);
    const directory: Required<ProviderCliVersionDirectory> = {
      list: async root => root === CLAUDE_ROOT ? entries('3.0.0', '2.0.0', '1.0.0') : [],
      setAside: async(root, names) => names.map(name => ({ path: `${ root }/${ name }`, asideName: `.sulla-removing-${ name }-99`, bytes: 0 })),
      delete: async() => { throw new Error('guest unreachable') },
    };
    const pruner = await runtime.createPruner({ selections: { read: async() => ({ 'claude-code': '3.0.0' }) }, directory, isNewer, pins: noTaskPins, mutationGuard: enabledGuard });

    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());

    expect(receipt.bytesFreed).toBe(0);
    expect(receipt.notes).toContain('provider-cli-skipped-set-aside-remove-failed:1');
    expect(await database.leaseModes()).toEqual([]);
  });

  // Story: A launch that starts after the prune read its owners still keeps its CLI version
  // Asked: 2026-12-15 · Source: PR #3987 review S1
  // Catches: the race where a launch registers its live snapshot between owner resolution and the delete
  it('refuses to touch a version a live launch pinned after owners were resolved', async() => {
    // risk: data loss — deleting the CLI a starting agent is about to mount
    const database = await openDatabase();
    const runtime = runtimeOver(database);
    const touched: string[] = [];
    const directory: Required<ProviderCliVersionDirectory> = {
      list: async root => root === CLAUDE_ROOT ? entries('3.0.0', '2.0.0', '1.0.0') : [],
      setAside: async(root, names) => { touched.push(...names); return [] },
      delete: async(root, names) => { touched.push(...names); return [] },
    };
    const selections = {
      read: async() => {
        // Owners are already resolved here; this launch is not in that snapshot.
        runtime.liveSnapshots.hold(claudeSnapshot('1.0.0'));
        return { 'claude-code': '3.0.0' };
      },
    };
    const pruner = await runtime.createPruner({ selections, directory, isNewer, pins: noTaskPins, mutationGuard: enabledGuard });

    const receipt = await new ProviderCliVersionPruneTask(pruner).run(context());

    expect(touched).toEqual([]);
    expect(receipt.notes.join(' ')).toContain('mutation-guard-blocked:1');
  });
});

describe('ProviderCliCacheDurableJobInventoryRepository', () => {
  // Story: Months of finished agent jobs never switch CLI cleanup off for good
  // Asked: 2026-12-15 · Source: PR #3987 review S3
  // Catches: >5,000 terminal agent_jobs rows (or an incomplete finished job) making the inventory permanently non-authoritative
  it('stays authoritative with more than 5,000 terminal jobs and reports only the eligible one', async() => {
    // risk: unbounded disk growth (cleanup permanently blocked)
    const database = await openDatabase();
    await database.embedded.exec(`
      INSERT INTO agent_jobs (job_id, tasks)
        SELECT 'done-' || lpad(g::text, 5, '0'), jsonb_build_array(jsonb_build_object('status', 'stopped')) FROM generate_series(1, 5100) g;
      INSERT INTO agent_job_tasks (job_id, task_index, task_status) SELECT job_id, 0, 'stopped' FROM agent_jobs;
      INSERT INTO agent_jobs (job_id, tasks) VALUES ('done-exhausted', '[{"status":"completed","reopenCount":99}]');
      INSERT INTO agent_job_tasks VALUES ('done-exhausted', 0, 'completed');
      INSERT INTO agent_jobs (job_id, tasks) VALUES ('done-partial', '[{"status":"error"},{"status":"error"}]');
      INSERT INTO agent_job_tasks VALUES ('done-partial', 0, 'error');
    `);
    await database.embedded.query('INSERT INTO agent_jobs (job_id, tasks) VALUES ($1, $2)', ['live-1', JSON.stringify([{ status: 'parked', providerCliSnapshot: claudeSnapshot('1.5.0') }])]);
    await database.embedded.query('INSERT INTO agent_job_tasks VALUES ($1, 0, $2)', ['live-1', 'parked']);

    const inventory = await new ProviderCliCacheDurableJobInventoryRepository(database).read();

    expect(inventory).toEqual({
      authoritative: true,
      jobs: [{ jobId: 'live-1', taskCount: 1, tasks: [{ taskIndex: 0, providerCliSnapshot: claudeSnapshot('1.5.0') }] }],
    });
  });

  // Story: An eligible job with a missing task row still blocks cleanup
  // Asked: 2026-12-15 · Source: PR #3987 review S3
  // Catches: the terminal-job filter also skipping completeness for jobs that can still start a container
  it('is not authoritative when an eligible job is missing a task row', async() => {
    // risk: data loss — a partial owner set authorizing a delete
    const database = await openDatabase();
    await database.embedded.query('INSERT INTO agent_jobs (job_id, tasks) VALUES ($1, $2)', ['live-2', JSON.stringify([{ status: 'running' }, { status: 'queued' }])]);
    await database.embedded.query('INSERT INTO agent_job_tasks VALUES ($1, 0, $2)', ['live-2', 'running']);

    expect(await new ProviderCliCacheDurableJobInventoryRepository(database).read()).toEqual({ authoritative: false });
  });
});

/** Runs janitor scripts with the local sh and a fake docker that reports one mount source. */
class LocalGuest {
  constructor(private readonly binDir: string) {}

  run(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(args[0], args.slice(1), { env: { ...process.env, PATH: `${ this.binDir }:${ process.env.PATH }` } }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
  }
}

describe('GuestDirectoryJanitor.setAside', () => {
  // Story: A version directory is only ever renamed aside when no container mounts it, and stays inside the CLI root
  // Asked: 2026-12-15 · Source: PR #3987 review S2
  // Catches: renaming a mounted CLI version (breaking a running agent) or moving it outside the cache root
  it('renames unmounted versions aside inside the root and refuses a mounted one', async() => {
    // risk: data loss — mounted CLI removed under a running agent
    const scratch = await mkdtemp(path.join(tmpdir(), 'cli-aside-'));
    try {
      const root = path.join(scratch, 'claude-code');
      const bin = path.join(scratch, 'bin');
      await mkdir(path.join(root, '1.0.0'), { recursive: true });
      await mkdir(path.join(root, '1.2.0'), { recursive: true });
      await mkdir(bin);
      await writeFile(path.join(bin, 'docker'), `#!/bin/sh\nif [ "$1" = ps ]; then echo c1; else echo "${ root }/1.2.0"; fi\n`);
      await chmod(path.join(bin, 'docker'), 0o755);
      const janitor = new GuestDirectoryJanitor(new GuestScriptRunner(new LocalGuest(bin)));

      const outcomes = await janitor.setAside(root, ['1.0.0', '1.2.0']);

      expect(outcomes).toHaveLength(2);
      expect(outcomes[0]).toMatchObject({ path: `${ root }/1.0.0`, asideName: expect.stringMatching(/^\.sulla-removing-1\.0\.0-\d+$/) });
      expect(outcomes[1]).toEqual({ path: `${ root }/1.2.0`, bytes: 0, skipReason: 'mounted-or-docker-unavailable' });
      expect((await readdir(root)).sort()).toEqual([outcomes[0].asideName, '1.2.0'].sort());
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
