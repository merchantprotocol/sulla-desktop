// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BenchmarkOptions,
  BenchmarkReport,
  CadenceSchedule,
  DecisionStatsCollector,
  DisposablePostgres,
  ResultFingerprint,
  SqlContract,
  SqlReplayWorkload,
} from './core.mjs';

class SequencedStatsClient {
  constructor(snapshots) {
    this.snapshots = snapshots;
    this.index = 0;
    this.current = undefined;
  }

  async query(sql) {
    if (sql.includes('pg_stat_clear_snapshot')) this.current = this.snapshots[Math.min(this.index++, this.snapshots.length - 1)];
    else if (sql.includes('FROM pg_stat_database')) return { rows: [this.current.database] };
    else if (sql.includes('FROM pg_stat_user_tables')) return { rows: [this.current.table] };
    else throw new Error(`Unexpected stats query: ${ sql }`);
    return { rows: [] };
  }
}

class ReplayClient {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.queries = [];
    this.ended = false;
    ReplayClient.instances.push(this);
  }

  async connect() {}
  async end() { this.ended = true; }
  async query(sql) {
    this.queries.push(sql);
    if (sql === 'SELECT record FROM human_decisions') return { rows: [{ record: { id: 'synthetic-1' } }] };
    return { rows: [] };
  }
}

// risk: invalid cadence makes before/after read counters incomparable.
test('50 agents have the same staggered one-read-per-minute cadence on both phases', () => {
  const schedule = CadenceSchedule.build({ agents: 50, intervalMs: 60_000, minutes: 2 });
  assert.equal(schedule.events.length, 100);
  assert.equal(schedule.events[0].scheduledOffsetMs, 0);
  assert.equal(schedule.events[49].scheduledOffsetMs, 58_800);
  assert.equal(schedule.events[50].scheduledOffsetMs, 60_000);
  assert.equal(schedule.events[99].scheduledOffsetMs, 118_800);
  for (let agent = 0; agent < 50; agent++) {
    assert.deepEqual(schedule.events.filter(event => event.agent === agent).map(event => event.minute), [0, 1]);
  }
  assert.throws(() => CadenceSchedule.build({ agents: 49 }), /exactly 50/);
});

// risk: a schedule aligned to poll rounds instead of wall-clock minutes understates load.
test('polling profiles schedule 1000 and 100 reads in equal 60-second windows', () => {
  for (const [intervalMs, requests] of [[3_000, 1_000], [30_000, 100]]) {
    const schedule = CadenceSchedule.build({ intervalMs });
    assert.equal(schedule.windowMs, 60_000);
    assert.equal(schedule.events.length, requests);
    assert.equal(schedule.events[50].scheduledOffsetMs, intervalMs);
  }
});

// risk: benchmark input could otherwise write to or target an installed app database.
test('the query input rejects remote targets, writes and multiple statements', () => {
  assert.equal(BenchmarkOptions.parse([], { baselineSqlFile: 'baseline.sql' }).rows, 50_000);
  assert.throws(() => BenchmarkOptions.parse([
    '--database-url', 'postgresql://localhost/live',
  ], { baselineSqlFile: 'baseline.sql' }), /Unknown option/);
  assert.equal(SqlContract.query('SELECT record FROM public.human_decisions LIMIT 1').startsWith('SELECT'), true);
  assert.throws(() => SqlContract.query('SELECT record FROM human_decisions; DELETE FROM human_decisions'), /exactly one/);
  assert.throws(() => SqlContract.query('WITH changed AS (DELETE FROM human_decisions RETURNING record) SELECT record FROM human_decisions'), /data-changing/);
  assert.throws(() => SqlContract.query('SELECT record FROM agent_jobs'), /synthetic public/);
});

// risk: a port collision must not let the harness write to an installed PostgreSQL server.
test('a PostgreSQL listener with the wrong random identity is refused before fixture SQL runs', async() => {
  let started = false;
  const runtime = {
    ensureImage() {},
    startPostgres() { started = true; },
    stop() {},
    remove() {},
  };
  class WrongIdentityClient {
    async connect() {}
    async end() {}
    async query() { return { rows: [{ database: 'sulla', username: 'sulla' }] }; }
  }
  const postgres = new DisposablePostgres({ runtime, Client: WrongIdentityClient });
  await assert.rejects(postgres.start(), /unexpected synthetic PostgreSQL identity/);
  assert.equal(started, true);
  await postgres.stop();
});

// risk: incorrect session count or cadence would overstate/understate synthetic read pressure.
test('SQL replay opens 50 isolated read-only sessions and issues 50 timed reads', async() => {
  ReplayClient.instances = [];
  const workload = new SqlReplayWorkload({
    Client: ReplayClient,
    clock: () => 0,
    delay: async() => {},
  });
  let prepared = false;
  const result = await workload.run({
    connectionOptions: { host: '127.0.0.1' },
    query: 'SELECT record FROM human_decisions',
    agents: 50,
    minutes: 1,
    intervalMs: 60_000,
    // Drive the real replay workload without a wall-clock minute.
    beforeWorkload: async() => { prepared = true; },
  });
  assert.equal(prepared, true);
  assert.equal(result.requests.length, 50);
  assert.equal(result.resultRows, 1);
  assert.equal(ReplayClient.instances.length, 50);
  assert.equal(ReplayClient.instances.every(client => client.ended), true);
  assert.equal(ReplayClient.instances.every(client => client.queries.includes('SET default_transaction_read_only = on')), true);
  assert.equal(ReplayClient.instances.reduce((count, client) => count + client.queries.filter(sql => sql === 'SELECT record FROM human_decisions').length, 0), 100);
  assert.equal(ReplayClient.instances.every(client => client.queries.filter(sql => sql === 'SELECT record FROM human_decisions').length === 2), true);
});

// risk: stale PostgreSQL statistics can make scan reductions look better than they are.
test('stats collector waits for lagged counters to become stable before publishing', async() => {
  const snapshot = seq => ({
    database: { tup_returned: String(seq) },
    table: { seq_scan: String(seq ? 1 : 0), seq_tup_read: String(seq), idx_scan: '0' },
  });
  const client = new SequencedStatsClient([snapshot(0), snapshot(7), snapshot(7), snapshot(7)]);
  let now = 0;
  const collector = new DecisionStatsCollector(client, {
    now: () => now,
    delay: async milliseconds => { now += milliseconds; },
    pollIntervalMs: 5,
    timeoutMs: 100,
    stableSamples: 2,
  });
  const stable = await collector.waitForStableSnapshot();
  assert.equal(stable.stable, true);
  assert.equal(stable.polls, 4);
  assert.equal(stable.snapshot.table.seq_tup_read, '7');
  assert.equal(stable.lagMs, 15);
});

// risk: semantically different results are not a valid before/after performance comparison.
test('result comparison refuses changed synthetic results and computes scan reduction', () => {
  assert.equal(ResultFingerprint.rows([{ record: { b: 2, a: 1 } }]), ResultFingerprint.rows([{ record: { a: 1, b: 2 } }]));
  const before = {
    dataset: { rows: 50_000, md5: 'same' }, cadence: { agents: 50, intervalMs: 3_000, windowMs: 60_000 }, requests: 1_000,
    querySha256: 'same-query',
    resultRows: 500, resultSha256: 'same-result', durationMs: 60_000,
    counters: {
      database: { tup_returned: 2_500_010 },
      human_decisions: { seq_scan: 50, seq_tup_read: 2_500_000, seq_tup_read_per_minute: 2_500_000 },
    },
    latencyMs: { median: 10 },
  };
  const after = structuredClone(before);
  after.cadence.intervalMs = 30_000;
  after.requests = 100;
  after.counters.human_decisions.seq_scan = 0;
  after.counters.human_decisions.seq_tup_read = 0;
  after.counters.human_decisions.seq_tup_read_per_minute = 0;
  after.counters.database.seq_tup_read_per_minute = 10;
  assert.equal(BenchmarkReport.compare(before, after).human_decisions.seq_tup_read_reduction_percent, 100);
  after.cadence.windowMs = 30_000;
  assert.throws(() => BenchmarkReport.compare(before, after), /measurement window/);
  after.cadence.windowMs = 60_000;
  after.querySha256 = 'different-query';
  assert.throws(() => BenchmarkReport.compare(before, after), /SQL differed/);
  after.querySha256 = before.querySha256;
  after.dataset.md5 = 'different';
  assert.throws(() => BenchmarkReport.compare(before, after), /same seeded dataset/);
});
