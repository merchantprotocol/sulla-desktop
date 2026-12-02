// SPDX-License-Identifier: GPL-2.0-or-later
import { execFileSync } from 'node:child_process';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

import {
  BenchmarkOptions,
  BenchmarkReport,
  DecisionStatsCollector,
  DisposablePostgres,
  POSTGRES_IMAGE,
  SqlContract,
  SqlReplayWorkload,
  SullaDockerRuntime,
  SyntheticDecisionFixture,
} from './core.mjs';

const require = createRequire(import.meta.url);
const { Client } = require('pg');

class DecisionsSeqScanBenchmark {
  constructor({ ClientClass = Client, runtime = new SullaDockerRuntime() } = {}) {
    this.Client = ClientClass;
    this.runtime = runtime;
  }

  async readSource(filePath, description) {
    const absolutePath = resolve(filePath);
    try {
      return { sql: await readFile(absolutePath, 'utf8'), path: absolutePath };
    } catch {
      throw new Error(`Could not read ${ description } SQL file: ${ relative(process.cwd(), absolutePath) }`);
    }
  }

  async runPhase({ label, querySql, querySource, migration, intervalMs, rows, seed, minutes }) {
    const phaseStartedAt = performance.now();
    const postgres = new DisposablePostgres({ runtime: this.runtime, Client: this.Client });
    let admin;
    try {
      admin = await postgres.start();
      const version = (await admin.query('SHOW server_version')).rows[0].server_version;
      const fixtureBuilder = new SyntheticDecisionFixture();
      const fixture = await fixtureBuilder.createAndSeed(admin, { rows, seed });
      if (migration) {
        const indexClient = new this.Client(postgres.connectionOptions);
        try {
          await indexClient.connect();
          await migration.indexes.up(indexClient);
        } finally {
          await indexClient.end();
        }
      }
      await fixtureBuilder.analyze(admin);
      const dataset = await fixtureBuilder.fingerprint(admin);
      if (dataset.rows !== fixture.rows) throw new Error('Synthetic fixture row count did not match the requested row count.');

      const stats = new DecisionStatsCollector(admin);
      let before;
      const workload = await new SqlReplayWorkload({ Client: this.Client }).run({
        connectionOptions: postgres.connectionOptions,
        query: querySql,
        minutes,
        agents: 50,
        intervalMs,
        beforeWorkload: async() => {
          await admin.query('SELECT pg_stat_reset()');
          before = await stats.snapshot();
        },
      });
      const flushed = await stats.waitForStableSnapshot();
      return {
        postgresVersion: version,
        setupDurationMs: Math.round(performance.now() - phaseStartedAt - workload.durationMs - flushed.lagMs),
        phase: BenchmarkReport.phase({
          label,
          querySource,
          setupSource: migration?.source,
          querySha256: SqlContract.fingerprint(querySql),
          setupSha256: migration?.sha256 ?? null,
          fixture: { rows: dataset.rows, openRows: fixture.openRows, seed, md5: dataset.md5 },
          workload,
          counters: DecisionStatsCollector.delta(before, flushed.snapshot),
          statsLagMs: Math.round(flushed.lagMs),
        }),
      };
    } finally {
      await postgres.stop();
    }
  }

  printPhase({ phase }) {
    process.stderr.write(`${ JSON.stringify({ label: phase.label, requests: phase.requests,
      durationMs: phase.durationMs, ...phase.counters.human_decisions }) }\n`);
  }

  async run(options) {
    const baseline = await this.readSource(options.baselineSqlFile, 'baseline');
    const migrationSource = 'debded2f3e0efc9e3be83996fbf24a0492f89042:pkg/sulla-desktop/agent/database/migrations/0182_index_decision_reads.ts';
    const source = execFileSync('git', ['show', migrationSource], { encoding: 'utf8' });
    const moduleSource = stripTypeScriptTypes(source, { mode: 'transform' });
    const url = `data:text/javascript;base64,${ Buffer.from(moduleSource).toString('base64') }`;
    const { DecisionReadIndexes } = await import(url);
    const migration = { source: migrationSource, sha256: SqlContract.fingerprint(source), indexes: DecisionReadIndexes };
    const querySql = SqlContract.query(baseline.sql, 'Ranked decision read');
    const common = { querySql, querySource: 'cb637103b:HumanDecisionRepository.listRecent()', rows: options.rows,
      seed: options.seed, minutes: options.minutes };

    const baselinePhase = await this.runPhase({ ...common, label: 'baseline', intervalMs: 3_000 });
    this.printPhase(baselinePhase);
    const candidatePhase = await this.runPhase({ ...common, label: 'candidate', migration, intervalMs: 30_000 });
    this.printPhase(candidatePhase);
    const comparison = BenchmarkReport.compare(baselinePhase.phase, candidatePhase.phase);
    return {
      benchmark: 'decisions-list-recent-seq-scan',
      executionMode: 'Ranked-read SQL replay only; the full DecisionService/application path is not executed.',
      databaseIsolation: `${ POSTGRES_IMAGE } in a uniquely named container, tmpfs data directory, no published ports, synthetic rows only`,
      databaseTarget: 'Created and removed by this run; external connection targets are not accepted.',
      seed: options.seed,
      datasetRows: options.rows,
      virtualAgents: 50,
      cadence: 'Each synthetic agent reads every 3 seconds at baseline and every 30 seconds in the candidate (141224b24bd), staggered within each polling interval.',
      comparison,
      baseline: baselinePhase,
      candidate: candidatePhase,
      statsLagPolicy: 'Each replay backend forces a stats flush and is closed before measurement; the collector calls pg_stat_clear_snapshot() and waits for two consecutive identical relation-counter snapshots (10s maximum).',
    };
  }
}

const help = `Usage:
  node scripts/decisions-seq-scan-benchmark/benchmark.mjs [options]

Options:
  --minutes <1..10>                   Complete 60-second windows to measure (default: 1)
  --rows <1000..250000>               Synthetic decisions to seed (default: 50000)
  --seed <0..2147483647>              Deterministic dataset seed (default: 20261202)

The only database is a temporary, private PostgreSQL 16 container created by this script.
The report identifies this as SQL replay, not an application-path execution.
`;

async function main(argv) {
  const defaultBaseline = fileURLToPath(new URL('./baseline.sql', import.meta.url));
  const options = BenchmarkOptions.parse(argv, { baselineSqlFile: defaultBaseline });
  if (options.help) {
    process.stdout.write(help);
    return;
  }
  const result = await new DecisionsSeqScanBenchmark().run(options);
  process.stdout.write(`${ JSON.stringify(result, null, 2) }\n`);
}

main(process.argv.slice(2)).catch(error => {
  process.stderr.write(`Benchmark failed: ${ error.message }\n`);
  process.exitCode = 1;
});
