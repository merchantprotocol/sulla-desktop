// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { up as createAgentTranscriptTables } from '@pkg/agent/database/migrations/0183_agent_transcript_messages';
import { up as boundAgentTranscriptStorage } from '@pkg/agent/database/migrations/0187_bound_agent_transcript_storage';
import { down as departition, up as partition } from '@pkg/agent/database/migrations/0211_partition_agent_transcript_messages';
import { AgentTranscriptStorageDeltasMigration } from '@pkg/agent/database/migrations/0208_agent_transcript_storage_deltas';
import { AgentTranscriptStorageSession } from '@pkg/agent/database/models/AgentTranscriptPartitionRepository';
import { AgentTranscriptRepository, type AgentTranscriptMessageInput } from '@pkg/agent/database/models/AgentTranscriptRepository';

// Real Postgres (PGlite) is the only way to prove the partitioned table, the dedupe and the
// live-job rule behave; a fake would only restate the SQL. Runs in milliseconds, no server.
const databases: PGlite[] = [];
afterEach(async() => { await Promise.all(databases.splice(0).map(db => db.close())); });

const sql = (db: PGlite) => ({ query: (text: string, params: unknown[] = []) => db.query(text, params) });

async function fixture(partitioned = true) {
  const db = new PGlite();
  databases.push(db);
  await db.exec("CREATE TABLE conversation_history (id text primary key, thread_id text, log_file text, tags text[] NOT NULL DEFAULT '{}')");
  await db.exec('CREATE TABLE agent_job_tasks (job_id text NOT NULL, task_index integer NOT NULL, thread_id text, agent_id text, task_status text)');
  await db.exec(createAgentTranscriptTables);
  await db.exec("ALTER TABLE agent_transcript_messages ADD COLUMN tags text[] NOT NULL DEFAULT '{}'");
  await db.exec(boundAgentTranscriptStorage);
  await AgentTranscriptStorageDeltasMigration.up({ query: (text: string) => db.query(text) } as never);
  if (partitioned) await partition(sql(db) as never);
  const client = {
    query: async(text: string, params: unknown[] = []) => (await db.query(text, params)).rows,
    transaction: async<T>(callback: (c: { query: (text: string, params?: unknown[]) => Promise<any> }) => Promise<T>) => {
      await db.exec('BEGIN');
      try {
        const result = await callback({ query: (text, params = []) => db.query(text, params) });
        await db.exec('COMMIT');
        return result;
      } catch (error) {
        await db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const session = new AgentTranscriptStorageSession({
    query: async(text: string, params: unknown[] = []) => {
      const result = await db.query(text, params);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    },
  } as never);
  return { db, client, repository: new AgentTranscriptRepository(client as never), session };
}

function message(offset: number, content: string, extra: Partial<AgentTranscriptMessageInput> = {}): AgentTranscriptMessageInput {
  const line = JSON.stringify({ content, offset });
  return {
    thread_id: 'thread-1', file_identity: '1:1', source_offset: offset, line_sha256: createHash('sha256').update(line).digest('hex'),
    event_at: new Date().toISOString(), event_type: 'message', role: 'user', job_id: null, task_index: null, agent_id: null,
    model: null, provider: null, raw_event: { content }, raw_line: null, raw_event_error: null, ...extra,
  } as AgentTranscriptMessageInput;
}
const append = (repository: AgentTranscriptRepository, messages: AgentTranscriptMessageInput[], threadId = 'thread-1') => repository.appendBatch({
  threadId, logFile: `/logs/${ threadId }.jsonl`, fileIdentity: '1:1', nextOffset: 1000, forceReset: false, skippedWallet: 0, walletCallIds: [], messages,
} as never);
const count = async(db: PGlite, where = 'true') => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM agent_transcript_messages WHERE ${ where }`)).rows[0].n;

// Story: Transcript writers keep saving each line exactly once after the table becomes partitioned (no lost or duplicated writes)
// Asked: 2026-12-23 · Source: Feature Brief T5 ("a slow DB never blocks transcript writes") + constraint "no data loss outside transcripts"
// Catches: the dedupe (advisory lock + NOT EXISTS replacing ON CONFLICT) storing a replayed line twice or dropping a new one
describe('S5 writers on the partitioned table', { timeout: 60_000 }, () => {
  it('stores a replayed spool once and a new line once, in a partition', async() => {
    const { db, repository } = await fixture();
    const first = [message(0, 'a'), message(10, 'b')];
    await append(repository, first);
    await append(repository, [...first, message(20, 'c')]);
    expect(await count(db)).toBe(3);
    const kind = (await db.query<{ relkind: string }>("SELECT relkind FROM pg_class WHERE relname='agent_transcript_messages'")).rows[0].relkind;
    expect(kind).toBe('p');
  });

  it('dedupes the same line repeated inside one batch, and the same line on different threads stays separate', async() => {
    const { db, repository } = await fixture();
    const line = message(0, 'same');
    await append(repository, [line, { ...line }]);
    await append(repository, [{ ...line, thread_id: 'thread-2' }], 'thread-2');
    expect(await count(db, "thread_id='thread-1'")).toBe(1);
    expect(await count(db, "thread_id='thread-2'")).toBe(1);
  });
});

// Story: The size-cap migration is reversible and loses no transcript lines either way
// Asked: 2026-12-23 · Source: Feature Brief constraints ("migrations reversible", "no data loss outside transcripts")
// Catches: up/down dropping existing rows, leaving the legacy table undrained, or breaking the unique dedupe after down
describe('S4 migration', { timeout: 60_000 }, () => {
  it('up keeps old rows reachable in the legacy table and down restores one plain table with every row', async() => {
    const { db, repository } = await fixture(false);
    await append(repository, [message(0, 'old-1'), message(10, 'old-2')]);
    await partition(sql(db) as never);
    expect(await count(db)).toBe(0);
    expect((await db.query<{ n: number }>('SELECT count(*)::int AS n FROM agent_transcript_messages_legacy')).rows[0].n).toBe(2);
    await append(repository, [message(20, 'new')]);
    await departition(sql(db) as never);
    expect(await count(db)).toBe(3);
    expect((await db.query("SELECT 1 FROM pg_class WHERE relname='agent_transcript_messages_legacy'")).rows).toHaveLength(0);
    expect((await db.query<{ relkind: string }>("SELECT relkind FROM pg_class WHERE relname='agent_transcript_messages'")).rows[0].relkind).toBe('r');
  });
});

// Story: Space really comes back: the old unpartitioned table is dropped, not row-deleted, and only the newest rows that fit are kept
// Asked: 2026-12-23 · Source: Feature Brief T3 ("space returned to the VM disk ... partition drop")
// Catches: the legacy table staying on disk, or recent transcripts being lost when it is drained
describe('S4 legacy drain', { timeout: 60_000 }, () => {
  it('copies recent legacy rows forward, then drops the legacy table', async() => {
    const { db, repository, session } = await fixture(false);
    await append(repository, [message(0, 'recent-1'), message(10, 'recent-2')]);
    await db.exec("UPDATE agent_transcript_messages SET event_at = now() - interval '30 days', ingested_at = now() - interval '30 days' WHERE raw_event->>'content' = 'recent-2'");
    await partition(sql(db) as never);
    const first = (await session.listPartitions())[0];
    const batch = await session.copyLegacyBatch({ horizonDays: 7, limit: 500, minRetentionAt: first.lowerAt });
    expect(batch.copiedRows).toBe(1);
    expect(await count(db, "raw_event->>'content'='recent-1'")).toBe(1);
    await session.dropLegacy();
    expect((await session.readLegacyDrain()).legacyExists).toBe(false);
  });
});

// Story: Queued/running/parked jobs keep their transcripts while finished ones are pruned
// Asked: 2026-12-23 · Source: Feature Brief S1/T2
// Catches: a live job's rows staying in a partition that is about to be dropped, or finished rows being moved/kept forever
describe('S1 live jobs vs finished jobs', { timeout: 60_000 }, () => {
  it('moves only live-job rows out of an old partition so the partition can be dropped', async() => {
    const { db, repository, session } = await fixture();
    await append(repository, [message(0, 'live', { job_id: 'job-live' }), message(10, 'done', { job_id: 'job-done' }), message(20, 'orphan')]);
    await db.exec("INSERT INTO agent_job_tasks (job_id, task_index, task_status) VALUES ('job-live',0,'running'),('job-done',0,'completed')");
    const old = (await session.listPartitions()).find(p => p.upperAt.getTime() < Date.now() - 24 * 3_600_000)!;
    await db.exec(`UPDATE agent_transcript_messages SET retention_at = '${ new Date(old.lowerAt.getTime() + 1000).toISOString() }'`);
    expect(await session.hasLiveJobRows(old)).toBe(true);
    expect(await session.moveLiveJobRowsForward(old, 100)).toBe(1);
    expect(await session.hasLiveJobRows(old)).toBe(false);
    expect(await count(db, "job_id='job-live' AND retention_at > now() - interval '1 minute'")).toBe(1);
    expect(await count(db, "retention_at = '" + new Date(old.lowerAt.getTime() + 1000).toISOString() + "'")).toBe(2);
  });
});

// Story: A transcript line is never lost when the retention job could not create the next partition in time
// Asked: 2026-12-23 · Source: Feature Brief T5 (writers never blocked) + Opus epic review (writer creates the partition and retries)
// Catches: appends failing for good with "no partition of relation", or the retry running for unrelated check violations or twice
describe('S5 writer recovers from a missing partition exactly once', { timeout: 60_000 }, () => {
  const missing = () => Object.assign(new Error('no partition of relation "agent_transcript_messages" found for row'), { code: '23514' });
  function failingFirst(client: any, error: () => Error) {
    const state = { attempts: 0 };
    return { state, database: { query: client.query, transaction: async(work: any) => { state.attempts += 1; if (state.attempts === 1) throw error(); return client.transaction(work); } } };
  }

  it('creates the covering partition and retries the whole write once, storing the line once', async() => {
    const { db, client } = await fixture();
    const { state, database } = failingFirst(client, missing);
    let provisioned = 0;
    const repository = new AgentTranscriptRepository(database as never, null, { ensureCoveringPartition: async() => { provisioned += 1; } } as never);
    await append(repository, [message(0, 'a')]);
    expect(provisioned).toBe(1);
    expect(state.attempts).toBe(2);
    expect(await count(db)).toBe(1);
  });

  it('does not retry other 23514 check violations', async() => {
    const { client } = await fixture();
    const { state, database } = failingFirst(client, () => Object.assign(new Error('violates check constraint "x"'), { code: '23514' }));
    let provisioned = 0;
    const repository = new AgentTranscriptRepository(database as never, null, { ensureCoveringPartition: async() => { provisioned += 1; } } as never);
    await expect(append(repository, [message(0, 'a')])).rejects.toThrow('check constraint');
    expect(provisioned).toBe(0);
    expect(state.attempts).toBe(1);
  });

  it('gives up after one retry when the partition is still missing', async() => {
    const { client } = await fixture();
    const attempts = { n: 0 };
    const database = { query: client.query, transaction: async() => { attempts.n += 1; throw missing(); } };
    const repository = new AgentTranscriptRepository(database as never, null, { ensureCoveringPartition: async() => {} } as never);
    await expect(append(repository, [message(0, 'a')])).rejects.toThrow('no partition');
    expect(attempts.n).toBe(2);
  });
});

// Story: Space really comes back without losing recent history: the legacy table drains newest-first in pages, every page continuing exactly where the last stopped
// Asked: 2026-12-23 · Source: Feature Brief T3 + Opus epic review (cursor query must be index-friendly: no OR, cursor kept as text)
// Catches: a second page that repeats or skips rows (cursor rounded through a JS Date), or a cursor query the planner scans the whole table for
describe('S4 legacy drain pages with a text cursor', { timeout: 60_000 }, () => {
  it('copies every recent row exactly once across pages of one row, cursor stays microsecond-exact text', async() => {
    const { db, repository, session } = await fixture(false);
    await append(repository, [message(0, 'r1'), message(10, 'r2'), message(20, 'r3')]);
    // identical millisecond, different microseconds: a JS Date cursor would repeat or skip these
    await db.exec("UPDATE agent_transcript_messages SET event_at = '2026-12-20 10:00:00.123456+00' WHERE raw_event->>'content'='r1'");
    await db.exec("UPDATE agent_transcript_messages SET event_at = '2026-12-20 10:00:00.123789+00' WHERE raw_event->>'content'='r2'");
    await db.exec("UPDATE agent_transcript_messages SET event_at = '2026-12-20 10:00:00.123000+00' WHERE raw_event->>'content'='r3'");
    await partition(sql(db) as never);
    const first = (await session.listPartitions())[0];
    const statements: string[] = [];
    const recording = new AgentTranscriptStorageSession({ query: async(text: string, params: unknown[] = []) => { statements.push(text); const result = await db.query(text, params); return { ...result, rowCount: result.affectedRows ?? result.rows.length }; } } as never);
    let copied = 0;
    for (let page = 0; page < 5; page += 1) {
      const batch = await recording.copyLegacyBatch({ horizonDays: 36500, limit: 1, minRetentionAt: first.lowerAt });
      copied += batch.copiedRows;
      if (batch.scannedRows === 0) break;
    }
    expect(copied).toBe(3);
    expect(await count(db)).toBe(3);
    const drain = await recording.readLegacyDrain();
    expect(typeof drain.cursorAt).toBe('string');
    const keyset = statements.filter(text => text.includes('legacy.id) <')); // pages after the first
    expect(keyset.length).toBeGreaterThan(0);
    expect(keyset.every(text => !/\bOR\b/i.test(text))).toBe(true);
  });
});

// Story: Transcripts of running jobs older than the age limit still move to the new table before the old one is dropped
// Asked: 2026-12-23 · Source: Feature Brief S1/T2 + Opus epic review
// Catches: a running agent's older transcript lines being lost when the legacy table is dropped, or finished jobs' old lines being resurrected
describe('S1/S4 legacy live-job copy', { timeout: 60_000 }, () => {
  it('copies only live-job legacy rows, once, even past the age horizon', async() => {
    const { db, repository, session } = await fixture(false);
    await append(repository, [message(0, 'live-old', { job_id: 'job-live' }), message(10, 'done-old', { job_id: 'job-done' })]);
    await db.exec("UPDATE agent_transcript_messages SET event_at = now() - interval '30 days', ingested_at = now() - interval '30 days'");
    await db.exec("INSERT INTO agent_job_tasks (job_id, task_index, task_status) VALUES ('job-live',0,'running'),('job-done',0,'completed')");
    await partition(sql(db) as never);
    const first = (await session.listPartitions())[0];
    const jobIds = await session.listLiveJobIds();
    expect(jobIds).toEqual(['job-live']);
    const one = await session.copyLegacyLiveJobBatch({ jobIds, limit: 500, minRetentionAt: first.lowerAt });
    expect(one.copiedRows).toBe(1);
    const again = await session.copyLegacyLiveJobBatch({ jobIds, limit: 500, minRetentionAt: first.lowerAt });
    expect(again.scannedRows).toBe(0);
    expect(await count(db, "job_id='job-live'")).toBe(1);
    expect(await count(db, "job_id='job-done'")).toBe(0);
  });
});
