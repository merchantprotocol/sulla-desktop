// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

type LiveRow = Record<string, any>;

/**
 * Remembers the large JSON columns of running/parked agent_jobs rows, keyed by
 * the row's physical version (`xmin:ctid`). Any UPDATE writes a new tuple with
 * a new version, so a matching version proves the row is byte-for-byte the one
 * cached, in any process. liveJobs() sends the known versions and Postgres
 * returns NULL for the big columns of rows that have not changed, so a poll
 * stops re-detoasting and re-transferring every live job's tasks and results.
 */
export class AgentJobLiveRowCache {
  static readonly HEAVY_COLUMNS = ['tasks', 'results', 'orphaned_child_notices'] as const;
  private rows = new Map<string, { version: string; heavy: LiveRow }>();

  /** Parallel arrays bound as `unnest($1::text[], $2::text[])`. */
  known(): { jobIds: string[]; versions: string[] } {
    const jobIds: string[] = [];
    const versions: string[] = [];
    for (const [jobId, entry] of this.rows) { jobIds.push(jobId); versions.push(entry.version); }
    return { jobIds, versions };
  }

  /**
   * Fills elided heavy columns from the cache and replaces the cache with
   * this read's rows (jobs that left the live set are dropped). A row marked
   * unchanged without a matching cache entry (a concurrent read replaced it)
   * cannot be completed; the caller then re-reads with an empty known set.
   */
  merge(rows: LiveRow[]): { rows: LiveRow[]; missing: string[] } {
    const next = new Map<string, { version: string; heavy: LiveRow }>();
    const merged: LiveRow[] = [];
    const missing: string[] = [];
    for (const row of rows) {
      const jobId = String(row.job_id);
      const version = String(row.row_version);
      const cached = this.rows.get(jobId);
      const unchanged = row.row_unchanged === true || row.row_unchanged === 't';
      if (unchanged && cached?.version !== version) { missing.push(jobId); continue; }
      const heavy = unchanged && cached ? cached.heavy : this.heavyOf(row);
      next.set(jobId, { version, heavy });
      merged.push({ ...row, ...structuredClone(heavy) });
    }
    this.rows = next;
    return { rows: merged, missing };
  }

  private heavyOf(row: LiveRow): LiveRow {
    const heavy: LiveRow = {};
    for (const column of AgentJobLiveRowCache.HEAVY_COLUMNS) heavy[column] = row[column];
    return heavy;
  }
}
