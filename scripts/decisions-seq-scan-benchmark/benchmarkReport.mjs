// SPDX-License-Identifier: GPL-2.0-or-later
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
          tup_returned: database.tup_returned,
          tup_fetched: database.tup_fetched,
          blks_hit: database.blks_hit,
          blks_read: database.blks_read,
          xact_commit: database.xact_commit,
          tup_returned_per_minute: perMinute(database.tup_returned),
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
      durationMs: { baseline: baseline.durationMs, candidate: candidate.durationMs },
      latencyMs: { baseline: baseline.latencyMs, candidate: candidate.latencyMs },
    };
  }
}
