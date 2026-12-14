// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { MemoryWriterInboxRepository } from '../../../app/Repositories/MemoryWriterInboxRepository';
import type { PostgresClient } from '../../../database/PostgresClient';
import { up as migration0191 } from '../../../database/migrations/0191_create_multi_domain_observation_storage';
import { up as migration0192 } from '../../../database/migrations/0192_create_memory_writer_inbox';
import { MemoryDomainCatalog } from '../../../memory/writerInbox/MemoryDomainCatalog';
import { MemoryWriterInboxService } from '../../../memory/writerInbox/MemoryWriterInboxService';
import { MemoryWriterInboxWakeHub } from '../../../memory/writerInbox/MemoryWriterInboxWakeHub';

const databaseUrl = process.env.SULLA_TEST_DATABASE_URL ?? '';
const schema = `mdm_inbox_${ randomUUID().replaceAll('-', '') }`;
let admin: Pool;
let pool: Pool;
let inbox: MemoryWriterInboxRepository;

const quietLogger = { info: () => {}, warn: () => {} };
const inertInterval = { every: () => Symbol('interval'), cancel: () => {} };
const inertTimers = { set: () => Symbol('timer'), clear: () => {} };

function service(ownerId = 'test-owner'): MemoryWriterInboxService {
  return new MemoryWriterInboxService(
    inbox,
    new MemoryWriterInboxWakeHub(inertTimers),
    { settleMs: 0 },
    quietLogger,
    inertInterval,
    ownerId,
  );
}

async function apply(poolToMigrate: Pool, migration: string): Promise<void> {
  await poolToMigrate.query(migration);
}

describe.sequential.skipIf(!databaseUrl)('memory writer inbox on disposable PostgreSQL', () => {
  beforeAll(async() => {
    admin = new Pool({ connectionString: databaseUrl });
    await admin.query(`CREATE SCHEMA "${ schema }"`);
    pool = new Pool({ connectionString: databaseUrl, options: `-csearch_path=${ schema },public`, max: 20 });
    await apply(pool, migration0191);
    await apply(pool, migration0192);
    inbox = new MemoryWriterInboxRepository({
      query: async<T>(sql: string, values: unknown[] = []) => (await pool.query(sql, values)).rows as T[],
    } as PostgresClient);
  });

  afterEach(async() => {
    await pool.query('TRUNCATE memory_writer_inbox');
  });

  afterAll(async() => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS "${ schema }" CASCADE`);
    await admin?.end();
  });

  // Story: Jonathon can deploy the inbox after migration 0191 so an empty database upgrades safely and malformed claims cannot enter the queue
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: migration-order failure or missing domain/claim-shape enforcement
  it('applies 0192 after 0191 and rejects invalid domain and partial claim rows', async() => {
    const isolatedSchema = `mdm_migration_${ randomUUID().replaceAll('-', '') }`;
    await admin.query(`CREATE SCHEMA "${ isolatedSchema }"`);
    const isolated = new Pool({ connectionString: databaseUrl, options: `-csearch_path=${ isolatedSchema },public` });
    try {
      await expect(apply(isolated, migration0191)).resolves.toBeUndefined();
      await expect(apply(isolated, migration0192)).resolves.toBeUndefined();
      await expect(isolated.query("INSERT INTO memory_writer_inbox(domain, thread_id) VALUES ('invalid', 'thread')"))
        .rejects.toMatchObject({ code: '23514' });
      await expect(isolated.query("INSERT INTO memory_writer_inbox(domain, thread_id, claimed_batch_id) VALUES ('agent', 'thread', 'batch')"))
        .rejects.toMatchObject({ code: '23514' });
    } finally {
      await isolated.end();
      await admin.query(`DROP SCHEMA IF EXISTS "${ isolatedSchema }" CASCADE`);
    }
  });

  // Story: Jonathon's eight singleton writers receive one coalesced row per thread while repeated notifications preserve how much new work arrived
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: duplicate rows or notify counters/generations that stop advancing
  it('coalesces repeated notification bursts across all eight domains', async() => {
    const repeats = 7;
    const writerInbox = service();
    for (let index = 0; index < repeats; index += 1) await writerInbox.notify('thread-coalesced');

    const rows = await pool.query<{ domain: string; notify_count: number; notify_generation: string }>(
      'SELECT domain, notify_count, notify_generation FROM memory_writer_inbox ORDER BY domain',
    );
    expect(rows.rows).toHaveLength(8);
    expect(rows.rows.map(row => row.domain)).toEqual([...MemoryDomainCatalog.ALL].sort());
    expect(rows.rows.every(row => row.notify_count === repeats && Number(row.notify_generation) === repeats)).toBe(true);
    writerInbox.stop();
  });

  // Story: Jonathon's singleton writer can race duplicate claimers without processing a thread twice or dropping it
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: broken SKIP LOCKED ownership that double-claims or loses ready threads
  it('returns 100 ready threads exactly once across eight concurrent claimers', async() => {
    await Promise.all(Array.from({ length: 100 }, (_, index) => inbox.notify(`race-${ index }`, ['agent'])));
    const batches = await Promise.all(Array.from({ length: 8 }, (_, index) => inbox.claimBatch('agent', `batch-${ index }`, `owner-${ index }`, 0)));
    const claimed = batches.flatMap(batch => batch.map(row => row.threadId));
    expect(claimed).toHaveLength(100);
    expect(new Set(claimed).size).toBe(100);
    expect([...claimed].sort()).toEqual(Array.from({ length: 100 }, (_, index) => `race-${ index }`).sort());
  });

  // Story: Jonathon's memory writer never loses a turn notification that arrives while its prior work is claimed
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: ack deleting a row whose notify generation advanced during processing
  it('requeues a notification that arrives after claim and before ack', async() => {
    await inbox.notify('during-claim', ['human']);
    const claimed = await inbox.claimBatch('human', 'claim-before-notify', 'owner', 0);
    expect(claimed.map(row => row.threadId)).toEqual(['during-claim']);
    await inbox.notify('during-claim', ['human']);
    await expect(inbox.ack('claim-before-notify')).resolves.toEqual({ completed: 0, requeued: 1 });
    const next = await inbox.claimBatch('human', 'claim-after-notify', 'owner', 0);
    expect(next.map(row => row.threadId)).toEqual(['during-claim']);
    expect(next[0].notifyCount).toBe(2);
  });

  // Story: Jonathon's recovered writer ignores a late acknowledgement from an expired batch so the new owner keeps its work
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: an old batch id deleting or releasing a row after stale reclaim
  it('treats ack from an old batch as a no-op after stale reclaim and re-claim', async() => {
    await inbox.notify('stale-ack', ['business']);
    await inbox.claimBatch('business', 'old-batch', 'dead-owner', 0);
    await expect(inbox.reclaimStale('new-owner', 60_000)).resolves.toEqual([{ domain: 'business', threadId: 'stale-ack' }]);
    await inbox.claimBatch('business', 'new-batch', 'new-owner', 0);
    await expect(inbox.ack('old-batch')).resolves.toEqual({ completed: 0, requeued: 0 });
    const row = await pool.query('SELECT claimed_batch_id FROM memory_writer_inbox WHERE domain=$1 AND thread_id=$2', ['business', 'stale-ack']);
    expect(row.rows).toEqual([{ claimed_batch_id: 'new-batch' }]);
  });

  // Story: Jonathon's writer defers unsettled work until not_before but stops retrying it after maxAttempts
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: early reclaim of deferred work or an infinite defer loop
  it('honours not_before and completes normally once max attempts is reached', async() => {
    await inbox.notify('deferred', ['projects']);
    const first = await inbox.claimBatch('projects', 'defer-first', 'owner', 0);
    expect(first[0].attempts).toBe(1);
    await expect(inbox.defer('defer-first', ['deferred'], 60_000, 2)).resolves.toEqual(['deferred']);
    await expect(inbox.claimBatch('projects', 'too-early', 'owner', 0)).resolves.toEqual([]);
    await pool.query("UPDATE memory_writer_inbox SET not_before=now() - interval '1 second' WHERE thread_id='deferred'");
    const last = await inbox.claimBatch('projects', 'defer-last', 'owner', 0);
    expect(last[0].attempts).toBe(2);
    await expect(inbox.defer('defer-last', ['deferred'], 60_000, 2)).resolves.toEqual([]);
    await expect(inbox.ack('defer-last')).resolves.toEqual({ completed: 1, requeued: 0 });
    await expect(pool.query('SELECT 1 FROM memory_writer_inbox WHERE thread_id=$1', ['deferred'])).resolves.toMatchObject({ rowCount: 0 });
  });

  // Story: Jonathon's writer startup recovers claims left by a crashed previous process
  // Asked: 2026-12-14 · Source: delegated MDM inbox PostgreSQL proof brief
  // Catches: a prior owner id permanently stranding claimed work
  it('reclaims a previous owner claim and makes it claimable at startup', async() => {
    await inbox.notify('crash-recovery', ['world']);
    await inbox.claimBatch('world', 'crashed-batch', 'previous-process', 0);
    const restarted = service('current-process');
    await expect(restarted.start()).resolves.toBeUndefined();
    const recovered = await inbox.claimBatch('world', 'recovered-batch', 'current-process', 0);
    expect(recovered.map(row => row.threadId)).toEqual(['crash-recovery']);
    restarted.stop();
  });
});
