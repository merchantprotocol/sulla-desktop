// SPDX-License-Identifier: GPL-2.0-or-later
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

export const POSTGRES_IMAGE = 'postgres:16-alpine';
export const SYNTHETIC_POSTGRES_PORT = 55432;

/** CLI options intentionally contain no database URL or target-host setting. */
export class BenchmarkOptions {
  static parse(argv, defaults = {}) {
    const options = {
      baselineSqlFile: defaults.baselineSqlFile,
      minutes: 1,
      rows: 50_000,
      seed: 20_261_202,
    };
    const names = new Map([
      ['--minutes', 'minutes'],
      ['--rows', 'rows'],
      ['--seed', 'seed'],
    ]);

    for (let index = 0; index < argv.length; index++) {
      const argument = argv[index];
      if (argument === '--help' || argument === '-h') return { help: true };
      const [flag, inlineValue] = argument.split('=', 2);
      const property = names.get(flag);
      if (!property) throw new Error(`Unknown option: ${ flag }`);
      const value = inlineValue ?? argv[++index];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${ flag }`);
      if (property.endsWith('File')) {
        options[property] = value;
        continue;
      }
      if (!/^\d+$/.test(value)) throw new Error(`${ flag } must be an integer`);
      options[property] = Number(value);
    }

    if (!options.baselineSqlFile) throw new Error('A baseline SQL file is required.');
    if (!Number.isSafeInteger(options.minutes) || options.minutes < 1 || options.minutes > 10) {
      throw new Error('--minutes must be between 1 and 10.');
    }
    if (!Number.isSafeInteger(options.rows) || options.rows < 1_000 || options.rows > 250_000) {
      throw new Error('--rows must be between 1000 and 250000.');
    }
    if (!Number.isSafeInteger(options.seed) || options.seed < 0 || options.seed > 2_147_483_647) {
      throw new Error('--seed must be between 0 and 2147483647.');
    }
    return options;
  }
}

/** Restricts query replay to one read-only SELECT against the synthetic fixture. */
export class SqlContract {
  static stripComments(sql) {
    return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*--.*$/gm, ' ').trim();
  }

  static query(sql, label = 'query') {
    const statement = this.stripComments(sql).replace(/;\s*$/, '').trim();
    if (!/^(SELECT|WITH)\b/i.test(statement)) throw new Error(`${ label } must be a read-only SELECT.`);
    if (statement.includes(';')) throw new Error(`${ label } must contain exactly one SQL statement.`);
    if (/\b(INSERT|UPDATE|DELETE|MERGE|COPY|CALL|DO|ALTER|CREATE|DROP|TRUNCATE|GRANT|REVOKE)\b/i.test(statement)) {
      throw new Error(`${ label } must not contain a data-changing statement.`);
    }
    if (!/\bFROM\s+(?:(?:public)\s*\.\s*)?human_decisions\b/i.test(statement)) {
      throw new Error(`${ label } must read the synthetic public.human_decisions fixture.`);
    }
    return statement;
  }

  static fingerprint(source) {
    return createHash('sha256').update(source).digest('hex');
  }
}

/** Deterministically staggers 50 agents within each polling interval. */
export class CadenceSchedule {
  static build({ agents = 50, intervalMs = 60_000, minutes = 1 } = {}) {
    if (!Number.isInteger(agents) || agents !== 50) throw new Error('The benchmark requires exactly 50 agents.');
    if (!Number.isSafeInteger(intervalMs) || intervalMs < agents) throw new Error('Invalid cadence interval.');
    if (!Number.isSafeInteger(minutes) || minutes < 1) throw new Error('At least one minute is required.');
    const events = [];
    const windowMs = 60_000 * minutes;
    for (let round = 0; round * intervalMs < windowMs; round++) {
      for (let agent = 0; agent < agents; agent++) {
        const scheduledOffsetMs = round * intervalMs + Math.floor(agent * intervalMs / agents);
        if (scheduledOffsetMs < windowMs) {
          events.push({ agent, minute: Math.floor(scheduledOffsetMs / 60_000), scheduledOffsetMs });
        }
      }
    }
    return { agents, intervalMs, minutes, windowMs, events };
  }
}

/** Hashes JSON results independent of object-key ordering. */
export class ResultFingerprint {
  static canonical(value) {
    if (Array.isArray(value)) return `[${ value.map(item => this.canonical(item)).join(',') }]`;
    if (value && typeof value === 'object') {
      return `{${ Object.keys(value).sort().map(key => `${ JSON.stringify(key) }:${ this.canonical(value[key]) }`).join(',') }}`;
    }
    return JSON.stringify(value);
  }

  static rows(rows) {
    if (!Array.isArray(rows) || rows.some(row => !row || !Object.hasOwn(row, 'record'))) {
      throw new Error('Replay query must return a record column.');
    }
    return createHash('sha256').update(rows.map(row => this.canonical(row.record)).join('\n')).digest('hex');
  }
}

/** Sulla Docker surface; the PostgreSQL container joins only this agent container's network namespace. */
export class SullaDockerRuntime {
  constructor({ anchor = hostname(), toolRunner = execFileSync } = {}) {
    this.anchor = anchor;
    this.toolRunner = toolRunner;
  }

  tool(name, input) {
    let raw;
    try {
      raw = this.toolRunner('sulla', [`docker/${ name }`, JSON.stringify(input)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const firstLine = String(error?.stderr ?? '').split('\n')[0];
      throw new Error(`sulla docker/${ name } failed${ firstLine ? `: ${ firstLine }` : ''}`);
    }
    const result = JSON.parse(raw);
    if (!result.success) throw new Error(`sulla docker/${ name } failed: ${ String(result.error?.message ?? 'unknown').split('\n')[0] }`);
    return String(result.result ?? '');
  }

  options(args) {
    if (args.some(argument => /\s/.test(argument))) throw new Error('Docker runtime options cannot contain whitespace.');
    return args.join(' ');
  }

  ensureImage(image) {
    const lines = this.tool('images', { all: true }).split('\n');
    const available = lines.some(line => {
      const [first, second] = line.trim().split(/\s+/);
      return first === image || (first === image.slice(0, image.lastIndexOf(':')) && second === image.slice(image.lastIndexOf(':') + 1));
    });
    if (!available) this.tool('pull', { image });
  }

  startPostgres({ name, user, password, database, port }) {
    const args = [
      '-d', '--network', `container:${ this.anchor }`,
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=256m',
      '--label', 'sulla.synthetic-only=decisions-seq-scan-benchmark',
      '-e', `POSTGRES_USER=${ user }`, '-e', `POSTGRES_PASSWORD=${ password }`, '-e', `POSTGRES_DB=${ database }`,
    ];
    this.tool('run', {
      image: POSTGRES_IMAGE,
      name,
      options: this.options(args),
      command: `postgres -c port=${ port } -c max_connections=80`,
    });
  }

  stop(name) { this.tool('stop', { container: name }); }
  remove(name) { this.tool('rm', { container: name, force: true }); }
}

/** A disposable PostgreSQL-only fixture. No caller-supplied database target is accepted. */
export class DisposablePostgres {
  constructor({ runtime, Client, port = SYNTHETIC_POSTGRES_PORT, random = randomBytes }) {
    this.runtime = runtime;
    this.Client = Client;
    this.port = port;
    this.suffix = random(6).toString('hex');
    this.name = `decisions-seqscan-${ this.suffix }`;
    this.user = `synth_${ this.suffix }`;
    this.database = `synth_decisions_${ this.suffix }`;
    this.password = random(24).toString('base64url');
    this.admin = undefined;
  }

  get connectionOptions() {
    return {
      host: '127.0.0.1', port: this.port, user: this.user, database: this.database, password: this.password,
      connectionTimeoutMillis: 3_000, statement_timeout: 30_000,
    };
  }

  async start() {
    this.runtime.ensureImage(POSTGRES_IMAGE);
    this.runtime.startPostgres({
      name: this.name, user: this.user, password: this.password, database: this.database, port: this.port,
    });
    for (let attempt = 0; attempt < 60; attempt++) {
      const client = new this.Client({ ...this.connectionOptions, application_name: 'decisions-seqscan-admin' });
      try {
        await client.connect();
        const identity = await client.query('SELECT current_database() AS database, current_user AS username');
        if (identity.rows[0]?.database !== this.database || identity.rows[0]?.username !== this.user) {
          throw new Error('Refusing an unexpected synthetic PostgreSQL identity.');
        }
        this.admin = client;
        return client;
      } catch (error) {
        await client.end().catch(() => undefined);
        if (String(error?.message ?? '').includes('unexpected synthetic PostgreSQL identity')) throw error;
        if (attempt === 59) throw new Error('Disposable PostgreSQL did not become ready with its synthetic identity.');
        await sleep(500);
      }
    }
    throw new Error('Disposable PostgreSQL did not become ready.');
  }

  async stop() {
    if (this.admin) await this.admin.end().catch(() => undefined);
    this.admin = undefined;
    try { this.runtime.stop(this.name) } catch { /* removal below is authoritative */ }
    try { this.runtime.remove(this.name) } catch { /* failed starts may never have created the container */ }
  }
}

/** Same seeded table and baseline schema are rebuilt for each comparison side. */
export class SyntheticDecisionFixture {
  async createAndSeed(client, { rows, seed }) {
    await client.query(`CREATE TABLE public.human_decisions (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL,
      record JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await client.query('CREATE INDEX human_decisions_status ON public.human_decisions(status, updated_at)');
    await client.query('CREATE INDEX human_decisions_session ON public.human_decisions(session_id)');
    const openRows = Math.max(500, Math.ceil(rows * 0.05));
    await client.query(`WITH generated AS (
        SELECT n,
          'decision-' || lpad(n::text, 8, '0') AS id,
          CASE WHEN n <= $3 THEN CASE WHEN n % 2 = 0 THEN 'pending' ELSE 'deferred' END
            WHEN n % 5 = 0 THEN 'approved'
            WHEN n % 5 = 1 THEN 'denied'
            WHEN n % 5 = 2 THEN 'expired'
            ELSE 'answered' END AS status,
          'synthetic-agent-' || lpad((((n - 1) % 50) + 1)::text, 2, '0') AS conversation_id
        FROM generate_series(1, $1::integer) AS n
      )
      INSERT INTO public.human_decisions (id, session_id, status, record, updated_at)
      SELECT id, conversation_id, status,
        jsonb_build_object(
          'id', id, 'kind', 'question', 'status', status,
          'attention', CASE WHEN status IN ('pending', 'deferred') THEN 'active' ELSE 'answered' END,
          'conversationId', conversation_id, 'channel', 'synthetic',
          'createdAt', $2::bigint * 1000 + n::bigint,
          'expiresAt', $2::bigint * 1000 + n::bigint + 1800000,
          'title', 'Synthetic decision ' || n::text,
          'questions', jsonb_build_array(jsonb_build_object('question', 'Synthetic prompt', 'header', 'Synthetic')),
          'payload', jsonb_build_object('synthetic', true, 'seed', $2::integer)
        ),
        TIMESTAMPTZ '2026-01-01 00:00:00+00' + (((n::bigint * 104729 + $2::bigint) % 1000000000) * INTERVAL '1 millisecond')
      FROM generated`, [rows, seed, openRows]);
    return { rows, openRows };
  }

  async analyze(client) { await client.query('ANALYZE public.human_decisions'); }

  async fingerprint(client) {
    const result = await client.query(`SELECT count(*)::bigint::text AS rows,
      md5(string_agg(id || ':' || md5(record::text), ',' ORDER BY id)) AS sha
      FROM public.human_decisions`);
    return { rows: Number(result.rows[0].rows), md5: result.rows[0].sha };
  }
}

/** Flushes each backend after use, then polls snapshots until counters stop changing. */
export class DecisionStatsCollector {
  constructor(client, {
    now = () => performance.now(),
    delay = milliseconds => sleep(milliseconds),
    pollIntervalMs = 250,
    timeoutMs = 10_000,
    stableSamples = 2,
  } = {}) {
    this.client = client;
    this.now = now;
    this.delay = delay;
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.stableSamples = stableSamples;
  }

  async snapshot() {
    await this.client.query('SELECT pg_stat_clear_snapshot()');
    const database = await this.client.query(`SELECT seq_tup_read::text, tup_returned::text, tup_fetched::text,
      blks_hit::text, blks_read::text, xact_commit::text
      FROM pg_stat_database WHERE datname = current_database()`);
    const table = await this.client.query(`SELECT seq_scan::text, seq_tup_read::text, idx_scan::text,
      idx_tup_fetch::text, n_tup_ins::text, n_tup_upd::text, n_tup_del::text
      FROM pg_stat_user_tables WHERE relid = 'public.human_decisions'::regclass`);
    if (!database.rows[0] || !table.rows[0]) throw new Error('PostgreSQL statistics did not include the synthetic decisions fixture.');
    return { database: database.rows[0], table: table.rows[0] };
  }

  async waitForStableSnapshot() {
    const startedAt = this.now();
    const deadline = startedAt + this.timeoutMs;
    let previous;
    let equalSamples = 0;
    let polls = 0;
    while (this.now() < deadline) {
      const current = await this.snapshot();
      polls++;
      if (previous && JSON.stringify(current) === JSON.stringify(previous)) {
        equalSamples++;
        if (equalSamples >= this.stableSamples) {
          return { snapshot: current, polls, lagMs: Math.max(0, this.now() - startedAt), stable: true };
        }
      } else {
        equalSamples = 0;
      }
      previous = current;
      await this.delay(this.pollIntervalMs);
    }
    throw new Error(`PostgreSQL statistics did not stabilize within ${ this.timeoutMs }ms.`);
  }

  static delta(before, after) {
    const difference = (left, right) => Object.fromEntries(Object.keys(left).map(key => {
      const value = BigInt(right[key]) - BigInt(left[key]);
      return [key, Number(value)];
    }));
    return { database: difference(before.database, after.database), table: difference(before.table, after.table) };
  }
}

/** Replays the ranked read on 50 separate PostgreSQL sessions. */
export class SqlReplayWorkload {
  constructor({
    Client,
    clock = () => performance.now(),
    delay = milliseconds => sleep(milliseconds),
  }) {
    this.Client = Client;
    this.clock = clock;
    this.delay = delay;
  }

  async run({ connectionOptions, query, minutes, agents = 50, intervalMs = 60_000, beforeWorkload = async() => {} }) {
    const schedule = CadenceSchedule.build({ agents, intervalMs, minutes });
    const clients = Array.from({ length: agents }, (_, agent) => new this.Client({
      ...connectionOptions,
      application_name: `decisions-seqscan-agent-${ String(agent + 1).padStart(2, '0') }`,
      query_timeout: 30_000,
    }));
    let connected = [];
    try {
      connected = clients;
      await Promise.all(clients.map(client => client.connect()));
      const warmupFingerprints = await Promise.all(clients.map(async client => {
        await client.query('SET default_transaction_read_only = on');
        const result = await client.query(query);
        await client.query('SELECT pg_stat_force_next_flush()');
        return { rows: result.rows.length, sha256: ResultFingerprint.rows(result.rows) };
      }));
      const expected = warmupFingerprints[0];
      if (warmupFingerprints.some(value => value.rows !== expected.rows || value.sha256 !== expected.sha256)) {
        throw new Error('Synthetic warmup results differed between agents.');
      }

      await beforeWorkload();
      const startedAt = this.clock();
      const requestResults = await Promise.all(schedule.events.map(async event => {
        const scheduledAt = startedAt + event.scheduledOffsetMs;
        await this.delay(Math.max(0, scheduledAt - this.clock()));
        const actualStart = this.clock();
        const result = await clients[event.agent].query(query);
        const latencyMs = Math.max(0, this.clock() - actualStart);
        await clients[event.agent].query('SELECT pg_stat_force_next_flush()');
        const fingerprint = ResultFingerprint.rows(result.rows);
        if (result.rows.length !== expected.rows || fingerprint !== expected.sha256) {
          throw new Error('Baseline and candidate replay results must be semantically identical.');
        }
        return {
          agent: event.agent + 1,
          minute: event.minute + 1,
          scheduledOffsetMs: event.scheduledOffsetMs,
          actualOffsetMs: Math.round(actualStart - startedAt),
          latencyMs,
          rows: result.rows.length,
        };
      }));
      await this.delay(Math.max(0, startedAt + schedule.windowMs - this.clock()));
      const durationMs = Math.max(0, this.clock() - startedAt);
      await Promise.all(clients.map(client => client.end()));
      connected = [];
      return {
        schedule: { agents, requestsPerAgentPerMinute: 60_000 / intervalMs, intervalMs, minutes, windowMs: schedule.windowMs },
        requests: requestResults,
        resultRows: expected.rows,
        resultSha256: expected.sha256,
        durationMs: Math.round(durationMs),
      };
    } finally {
      await Promise.allSettled(connected.map(client => client.end()));
    }
  }
}

export class BenchmarkReport {
  static percentile(values, percentile) {
    const sorted = [...values].sort((a, b) => a - b);
    if (sorted.length === 0) return 0;
    return sorted[Math.min(sorted.length - 1, Math.ceil(percentile * sorted.length) - 1)];
  }

  static phase({ label, querySource, setupSource, querySha256, setupSha256, fixture, workload, counters, statsLagMs }) {
    const durationMs = workload.durationMs;
    const perMinute = value => Math.round(value * 60_000 / durationMs * 100) / 100;
    const latencies = workload.requests.map(request => request.latencyMs);
    const table = counters.table;
    const database = counters.database;
    return {
      label,
      executionMode: 'SQL replay (not the full application path)',
      querySource,
      querySha256,
      candidateSetupSource: setupSource ?? null,
      candidateSetupSha256: setupSha256 ?? null,
      dataset: fixture,
      cadence: workload.schedule,
      requests: workload.requests.length,
      resultRows: workload.resultRows,
      resultSha256: workload.resultSha256,
      durationMs,
      requestsPerMinute: perMinute(workload.requests.length),
      statsLagMs,
      counters: {
        database: {
          seq_tup_read: database.seq_tup_read,
          tup_returned: database.tup_returned,
          tup_fetched: database.tup_fetched,
          blks_hit: database.blks_hit,
          blks_read: database.blks_read,
          xact_commit: database.xact_commit,
          seq_tup_read_per_minute: perMinute(database.seq_tup_read),
        },
        human_decisions: {
          seq_scan: table.seq_scan,
          seq_tup_read: table.seq_tup_read,
          idx_scan: table.idx_scan,
          idx_tup_fetch: table.idx_tup_fetch,
          n_tup_ins: table.n_tup_ins,
          n_tup_upd: table.n_tup_upd,
          n_tup_del: table.n_tup_del,
          seq_scans_per_minute: perMinute(table.seq_scan),
          seq_tup_read_per_minute: perMinute(table.seq_tup_read),
        },
      },
      latencyMs: {
        min: Math.min(...latencies),
        median: this.percentile(latencies, 0.5),
        p95: this.percentile(latencies, 0.95),
        max: Math.max(...latencies),
      },
    };
  }

  static compare(baseline, candidate) {
    if (baseline.dataset.md5 !== candidate.dataset.md5 || baseline.dataset.rows !== candidate.dataset.rows) {
      throw new Error('Baseline and candidate did not use the same seeded dataset.');
    }
    if (baseline.cadence.agents !== candidate.cadence.agents ||
        baseline.cadence.windowMs !== candidate.cadence.windowMs) {
      throw new Error('Baseline and candidate must use the same agent count and measurement window.');
    }
    if (baseline.querySha256 !== candidate.querySha256) {
      throw new Error('Ranked-read SQL differed.');
    }
    if (baseline.resultRows !== candidate.resultRows || baseline.resultSha256 !== candidate.resultSha256) {
      throw new Error('Baseline and candidate returned different decision results.');
    }
    const reduction = (before, after) => before === 0 ? null : Math.round((before - after) / before * 10000) / 100;
    return {
      sameDataset: true,
      sameMeasurementWindow: true,
      sameQuery: true,
      sameQueryResults: true,
      human_decisions: {
        seq_scan_reduction_percent: reduction(baseline.counters.human_decisions.seq_scan, candidate.counters.human_decisions.seq_scan),
        seq_tup_read_reduction_percent: reduction(baseline.counters.human_decisions.seq_tup_read, candidate.counters.human_decisions.seq_tup_read),
        seq_tup_read_per_minute_before: baseline.counters.human_decisions.seq_tup_read_per_minute,
        seq_tup_read_per_minute_after: candidate.counters.human_decisions.seq_tup_read_per_minute,
      },
      database: {
        seq_tup_read_reduction_percent: reduction(baseline.counters.database.seq_tup_read, candidate.counters.database.seq_tup_read),
        seq_tup_read_per_minute_before: baseline.counters.database.seq_tup_read_per_minute,
        seq_tup_read_per_minute_after: candidate.counters.database.seq_tup_read_per_minute,
      },
      durationMs: { baseline: baseline.durationMs, candidate: candidate.durationMs },
      latencyMs: { baseline: baseline.latencyMs, candidate: candidate.latencyMs },
    };
  }
}
