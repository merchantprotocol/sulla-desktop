// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../PostgresClient';
import type { AgentModelChoice } from '../../languagemodels/modelRoutingTypes';
import type { HeartbeatLastSkip } from '../../languagemodels/modelDefaultsTypes';

export interface HeartbeatRunProvenance {
  assignedAgentId: string | null;
  ranAsAgentId: string;
  fellBack: boolean;
  fallbackReason?: string;
  modelChoice?: AgentModelChoice;
  modelChoiceSource: 'agent' | 'heartbeat_default' | 'settings';
  startedAt: string;
  /** Filled by BaseNode after its provider/model route has been resolved. */
  resolvedProvider?: string | null;
  resolvedModel?: string | null;
  /** True when preflight deferred the wake to avoid silently using another model. */
  deferred?: boolean;
  /** A picked route was unavailable, so HeartbeatService recorded a quiet skipped wake. */
  skipReason?: string;
  /** No agent could run the wake (the shipped Heartbeat agent is unavailable); recorded as a failed wake. */
  failureReason?: string;
}

export interface HeartbeatRunAuditInput {
  runId:                     string;
  startedAt:                 Date;
  completedAt?:              Date | null;
  durationMs?:               number | null;
  eventType:                 'started' | 'completed' | 'skipped' | 'error' | 'aborted';
  status?:                   string | null;
  statusNote?:               string | null;
  blockerReason?:            string | null;
  error?:                    string | null;
  cycleCount?:               number | null;
  selectedProjectId?:        string | null;
  selectedEpicId?:           string | null;
  selectedTaskId?:           string | null;
  selectedTaskStatus?:       string | null;
  selectedTaskAssignee?:     string | null;
  selectedTaskLastMovedAt?:  string | Date | null;
  actualProvider?:           string | null;
  quotaProvider?:            string | null;
  paceMode?:                 'pause' | 'hold' | 'slow' | 'accelerate' | 'steady' | null;
  paceReason?:               string | null;
  quotaUsedPercent?:         number | null;
  fairSharePercent?:         number | null;
  projectedEndPercent?:      number | null;
  nextIntervalMinutes?:      number | null;
  workSize?:                 number | null;
  quotaDataState?:           'fresh' | 'stale' | 'missing' | null;
  quotaCapturedAt?:          string | Date | null;
  heartbeatRun?:             HeartbeatRunProvenance | null;
}

/**
 * Normalize a timestamp for a TIMESTAMPTZ parameter. Project rows hand back
 * Date objects that callers stringify with String(date), producing
 * "Wed Sep 02 2026 10:06:56 GMT-0700 (Pacific Daylight Time)"; Postgres
 * rejects that zone and the whole completion upsert was silently dropped.
 */
export function toAuditTimestamp(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class HeartbeatRunAuditModel {
  private static tableReady = false;

  static async ensureTable(): Promise<void> {
    if (HeartbeatRunAuditModel.tableReady) return;

    await postgresClient.query(`
      CREATE TABLE IF NOT EXISTS heartbeat_run_audit (
        run_id                       TEXT        PRIMARY KEY,
        started_at                   TIMESTAMPTZ NOT NULL,
        completed_at                 TIMESTAMPTZ,
        duration_ms                  INTEGER,
        event_type                   TEXT        NOT NULL DEFAULT 'started',
        status                       TEXT,
        status_note                  TEXT,
        blocker_reason               TEXT,
        error                        TEXT,
        cycle_count                  INTEGER,
        selected_project_id          TEXT,
        selected_epic_id             TEXT,
        selected_task_id             TEXT,
        selected_task_status         TEXT,
        selected_task_assignee       TEXT,
        selected_task_last_moved_at  TIMESTAMPTZ,
        actual_provider              TEXT,
        quota_provider               TEXT,
        pace_mode                    TEXT,
        pace_reason                  TEXT,
        quota_used_pct               DOUBLE PRECISION,
        fair_share_pct               DOUBLE PRECISION,
        projected_end_pct            DOUBLE PRECISION,
        next_interval_min            INTEGER,
        work_size                    INTEGER,
        quota_data_state             TEXT,
        quota_captured_at            TIMESTAMPTZ,
        heartbeat_run                JSONB,
        created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS actual_provider TEXT`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS quota_provider TEXT`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS pace_mode TEXT`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS pace_reason TEXT`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS quota_used_pct DOUBLE PRECISION`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS fair_share_pct DOUBLE PRECISION`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS projected_end_pct DOUBLE PRECISION`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS next_interval_min INTEGER`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS work_size INTEGER`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS quota_data_state TEXT`);
    await postgresClient.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS quota_captured_at TIMESTAMPTZ`);
    // Existing installations already have this table; add the JSON audit column
    // without a numbered SQL migration because the payload is additive metadata.
    await postgresClient.query('ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS heartbeat_run JSONB');
    await postgresClient.query(`
      CREATE INDEX IF NOT EXISTS idx_heartbeat_run_audit_started_at
        ON heartbeat_run_audit (started_at DESC)
    `);
    await postgresClient.query(`
      CREATE INDEX IF NOT EXISTS idx_heartbeat_run_audit_task
        ON heartbeat_run_audit (selected_task_id, started_at DESC)
    `);
    await postgresClient.query(`
      CREATE INDEX IF NOT EXISTS idx_heartbeat_run_audit_event_type
        ON heartbeat_run_audit (event_type, started_at DESC)
    `);

    HeartbeatRunAuditModel.tableReady = true;
  }

  static async record(input: HeartbeatRunAuditInput): Promise<void> {
    try {
      await HeartbeatRunAuditModel.ensureTable();
      await postgresClient.query(
        `INSERT INTO heartbeat_run_audit (
           run_id, started_at, completed_at, duration_ms, event_type,
           status, status_note, blocker_reason, error, cycle_count,
           selected_project_id, selected_epic_id, selected_task_id,
           selected_task_status, selected_task_assignee,
           selected_task_last_moved_at, actual_provider, quota_provider,
           pace_mode, pace_reason, quota_used_pct, fair_share_pct,
           projected_end_pct, next_interval_min, work_size,
           quota_data_state, quota_captured_at, heartbeat_run
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9, $10,
           $11, $12, $13,
           $14, $15,
           $16, $17, $18,
           $19, $20, $21, $22,
           $23, $24, $25,
           $26, $27, $28
         )
         ON CONFLICT (run_id) DO UPDATE SET
           completed_at = EXCLUDED.completed_at,
           duration_ms = EXCLUDED.duration_ms,
           event_type = EXCLUDED.event_type,
           status = EXCLUDED.status,
           status_note = EXCLUDED.status_note,
           blocker_reason = EXCLUDED.blocker_reason,
           error = EXCLUDED.error,
           cycle_count = EXCLUDED.cycle_count,
           selected_project_id = EXCLUDED.selected_project_id,
           selected_epic_id = EXCLUDED.selected_epic_id,
           selected_task_id = EXCLUDED.selected_task_id,
           selected_task_status = EXCLUDED.selected_task_status,
           selected_task_assignee = EXCLUDED.selected_task_assignee,
           selected_task_last_moved_at = EXCLUDED.selected_task_last_moved_at,
           actual_provider = COALESCE(EXCLUDED.actual_provider, heartbeat_run_audit.actual_provider),
           quota_provider = COALESCE(EXCLUDED.quota_provider, heartbeat_run_audit.quota_provider),
           pace_mode = COALESCE(EXCLUDED.pace_mode, heartbeat_run_audit.pace_mode),
           pace_reason = COALESCE(EXCLUDED.pace_reason, heartbeat_run_audit.pace_reason),
           quota_used_pct = COALESCE(EXCLUDED.quota_used_pct, heartbeat_run_audit.quota_used_pct),
           fair_share_pct = COALESCE(EXCLUDED.fair_share_pct, heartbeat_run_audit.fair_share_pct),
           projected_end_pct = COALESCE(EXCLUDED.projected_end_pct, heartbeat_run_audit.projected_end_pct),
           next_interval_min = COALESCE(EXCLUDED.next_interval_min, heartbeat_run_audit.next_interval_min),
           work_size = COALESCE(EXCLUDED.work_size, heartbeat_run_audit.work_size),
           quota_data_state = COALESCE(EXCLUDED.quota_data_state, heartbeat_run_audit.quota_data_state),
           quota_captured_at = COALESCE(EXCLUDED.quota_captured_at, heartbeat_run_audit.quota_captured_at),
           heartbeat_run = COALESCE(EXCLUDED.heartbeat_run, heartbeat_run_audit.heartbeat_run),
           updated_at = NOW()
         WHERE heartbeat_run_audit.completed_at IS NULL
            OR heartbeat_run_audit.completed_at < EXCLUDED.completed_at`,
        [
          input.runId,
          toAuditTimestamp(input.startedAt),
          toAuditTimestamp(input.completedAt),
          input.durationMs ?? null,
          input.eventType,
          input.status ?? null,
          input.statusNote ?? null,
          input.blockerReason ?? null,
          input.error ?? null,
          input.cycleCount ?? null,
          input.selectedProjectId ?? null,
          input.selectedEpicId ?? null,
          input.selectedTaskId ?? null,
          input.selectedTaskStatus ?? null,
          input.selectedTaskAssignee ?? null,
          toAuditTimestamp(input.selectedTaskLastMovedAt),
          input.actualProvider ?? null,
          input.quotaProvider ?? null,
          input.paceMode ?? null,
          input.paceReason ?? null,
          input.quotaUsedPercent ?? null,
          input.fairSharePercent ?? null,
          input.projectedEndPercent ?? null,
          input.nextIntervalMinutes ?? null,
          input.workSize ?? null,
          input.quotaDataState ?? null,
          toAuditTimestamp(input.quotaCapturedAt),
          input.heartbeatRun ?? null,
        ],
      );
    } catch (err) {
      console.error('[HeartbeatRunAuditModel] Failed to record heartbeat run audit', {
        runId: input.runId,
        eventType: input.eventType,
        error: err,
      });
    }
  }

  static async lastActualProvider(): Promise<string | null> {
    try {
      await HeartbeatRunAuditModel.ensureTable();
      const row = await postgresClient.queryOne<{ actual_provider: string | null }>(
        `SELECT actual_provider
         FROM heartbeat_run_audit
         WHERE actual_provider IS NOT NULL AND actual_provider <> ''
         ORDER BY started_at DESC
         LIMIT 1`,
      );
      return row?.actual_provider ?? null;
    } catch {
      return null;
    }
  }

  static async latestSkipAfterLastCompletedRun(): Promise<HeartbeatLastSkip | undefined> {
    try {
      await HeartbeatRunAuditModel.ensureTable();
      const row = await postgresClient.queryOne<{ started_at: string | Date; status_note: string | null }>(
        `SELECT skipped.started_at, skipped.status_note
         FROM heartbeat_run_audit AS skipped
         WHERE skipped.event_type = 'skipped'
           AND skipped.started_at > COALESCE(
             (SELECT MAX(completed_at)
              FROM heartbeat_run_audit
              WHERE event_type = 'completed'),
             '-infinity'::timestamptz
           )
         ORDER BY skipped.started_at DESC
         LIMIT 1`,
      );
      if (!row) return undefined;
      const at = toAuditTimestamp(row.started_at);
      if (!at) return undefined;
      const reason = row.status_note?.trim() || 'unspecified';
      const providerId = reason.startsWith('picked_model_unavailable:')
        ? reason.slice('picked_model_unavailable:'.length).trim()
        : '';
      return { at, reason, ...(providerId ? { providerId } : {}) };
    } catch {
      return undefined;
    }
  }
}
