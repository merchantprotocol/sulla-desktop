// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { PostgresClient } from '../../database/PostgresClient';

export type AgentTaskWaitState = 'scheduled' | 'claimed' | 'cancelled' | 'consumed';

export interface ScheduleAgentTaskWaitOptions {
  /** Authoritative delay in milliseconds computed against PostgreSQL `now()` instead of host wall-clock time. */
  delayMs?: number;
}

export interface AgentTaskWait {
  /** Stable identity for this specific wait, independent of a later wait by the same task. */
  waitId?: string;
  jobId: string;
  taskIndex: number;
  wakeAt: Date;
  reason: string;
  state: AgentTaskWaitState;
  claimedUntil?: Date | null;
  /**
   * Authoritative PostgreSQL `now()` captured in the same SQL statement as `wakeAt`/`claimedUntil`.
   * Must never be retained on an object whose `wakeAt`/`claimedUntil` is replaced with a host timestamp.
   */
  readonly dbNow?: Date;
  /**
   * Authoritative milliseconds until `wakeAt` computed in the same SQL statement as `wakeAt`.
   * Must never be retained on an object whose `wakeAt` is replaced with a host timestamp.
   */
  readonly remainingMs?: number;
  /**
   * Authoritative milliseconds until `claimedUntil` computed in the same SQL statement as `claimedUntil`.
   * Must never be retained on an object whose `claimedUntil` is replaced with a host timestamp.
   */
  readonly claimedRemainingMs?: number;
}

export class AgentTaskWaitRepository {
  static readonly CLAIM_LEASE_MS = 5 * 60_000;
  static readonly MAX_DELAY_MS = 10 * 365 * 24 * 60 * 60 * 1_000;
  private static readonly WAIT_COLUMNS = `*,
    now() AS db_now,
    GREATEST(0, CEIL(EXTRACT(EPOCH FROM (wake_at - now())) * 1000))::bigint AS remaining_ms,
    CASE WHEN claimed_until IS NULL THEN NULL ELSE GREATEST(0, CEIL(EXTRACT(EPOCH FROM (claimed_until - now())) * 1000))::bigint END AS claimed_remaining_ms`;

  constructor(private readonly database: PostgresClient, private readonly createWaitId: () => string = randomUUID) {}

  private static normalizeDelayMs(delayMs?: number): number | null {
    if (typeof delayMs !== 'number' || !Number.isFinite(delayMs) || delayMs <= 0) return null;
    return Math.min(delayMs, AgentTaskWaitRepository.MAX_DELAY_MS);
  }

  private static nonNegativeNumber(value: unknown): number | undefined {
    if (value == null) return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
  }

  private map(row: any): AgentTaskWait {
    const parsedDbNow = row.db_now != null ? new Date(row.db_now) : undefined;
    const dbNow = parsedDbNow && Number.isFinite(parsedDbNow.getTime()) ? parsedDbNow : undefined;
    const remainingMs = AgentTaskWaitRepository.nonNegativeNumber(row.remaining_ms);
    const claimedRemainingMs = AgentTaskWaitRepository.nonNegativeNumber(row.claimed_remaining_ms);
    return {
      waitId: String(row.wait_id),
      jobId: String(row.job_id), taskIndex: Number(row.task_index), wakeAt: new Date(row.wake_at), reason: String(row.reason), state: row.state,
      claimedUntil: row.claimed_until == null ? null : new Date(row.claimed_until),
      ...(dbNow ? { dbNow } : {}),
      ...(remainingMs !== undefined ? { remainingMs } : {}),
      ...(claimedRemainingMs !== undefined ? { claimedRemainingMs } : {}),
    };
  }

  async schedule(wait: AgentTaskWait, options?: ScheduleAgentTaskWaitOptions): Promise<AgentTaskWait> {
    const scheduled = { ...wait, waitId: wait.waitId ?? this.createWaitId(), state: 'scheduled' as const, claimedUntil: null };
    const delayMs = AgentTaskWaitRepository.normalizeDelayMs(options?.delayMs);
    const rows = await this.database.query<any>(`INSERT INTO agent_task_waits (wait_id, job_id, task_index, wake_at, reason, state, claimed_until)
      VALUES ($1,$2,$3,COALESCE(now() + ($6::double precision * interval '1 millisecond'), $4::timestamptz),$5,'scheduled',NULL)
      ON CONFLICT (job_id, task_index) DO UPDATE SET wait_id=EXCLUDED.wait_id, wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', claimed_until=NULL, updated_at=now()
      RETURNING ${ AgentTaskWaitRepository.WAIT_COLUMNS }`, [scheduled.waitId, scheduled.jobId, scheduled.taskIndex, scheduled.wakeAt, scheduled.reason, delayMs]);
    return this.map(rows[0]);
  }

  /**
   * Inserts or replaces a wait row only when no active ('scheduled' or 'claimed') wait
   * already exists for (job_id, task_index). Returns null when an active wait exists so
   * restart recovery can never overwrite a concurrent real agents/wait timer.
   */
  async scheduleIfAbsent(wait: AgentTaskWait, options?: ScheduleAgentTaskWaitOptions): Promise<AgentTaskWait | null> {
    const scheduled = { ...wait, waitId: wait.waitId ?? this.createWaitId(), state: 'scheduled' as const, claimedUntil: null };
    const delayMs = AgentTaskWaitRepository.normalizeDelayMs(options?.delayMs);
    const rows = await this.database.query<any>(`INSERT INTO agent_task_waits (wait_id, job_id, task_index, wake_at, reason, state, claimed_until)
      VALUES ($1,$2,$3,COALESCE(now() + ($6::double precision * interval '1 millisecond'), $4::timestamptz),$5,'scheduled',NULL)
      ON CONFLICT (job_id, task_index) DO UPDATE
        SET wait_id=EXCLUDED.wait_id, wake_at=EXCLUDED.wake_at, reason=EXCLUDED.reason, state='scheduled', claimed_until=NULL, updated_at=now()
        WHERE agent_task_waits.state NOT IN ('scheduled', 'claimed')
      RETURNING ${ AgentTaskWaitRepository.WAIT_COLUMNS }`, [scheduled.waitId, scheduled.jobId, scheduled.taskIndex, scheduled.wakeAt, scheduled.reason, delayMs]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  async pending(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(
      `SELECT ${ AgentTaskWaitRepository.WAIT_COLUMNS } FROM agent_task_waits WHERE job_id=$1 AND task_index=$2 AND state='scheduled'`,
      [jobId, taskIndex],
    );
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Return the active scheduled or claimed wait row with authoritative database clock metadata. */
  async current(jobId: string, taskIndex: number): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(
      `SELECT ${ AgentTaskWaitRepository.WAIT_COLUMNS } FROM agent_task_waits WHERE job_id=$1 AND task_index=$2 AND state IN ('scheduled', 'claimed')`,
      [jobId, taskIndex],
    );
    return rows[0] ? this.map(rows[0]) : null;
  }

  async claim(jobId: string, taskIndex: number, waitId?: string): Promise<AgentTaskWait | null> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits
      SET state='claimed', claimed_until=now() + ($3 * interval '1 millisecond'), updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND ($4::text IS NULL OR wait_id=$4) AND wake_at <= now()
        AND (state='scheduled' OR (state='claimed' AND claimed_until <= now()))
      RETURNING ${ AgentTaskWaitRepository.WAIT_COLUMNS }`, [jobId, taskIndex, AgentTaskWaitRepository.CLAIM_LEASE_MS, waitId ?? null]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Hand a claimed wake that could not be delivered back to the schedule. Never revives a cancelled or replaced wait. */
  async release(jobId: string, taskIndex: number, wakeAt: Date, claimedUntil: Date, waitId?: string, delayMs?: number): Promise<AgentTaskWait | null> {
    const normalizedDelayMs = AgentTaskWaitRepository.normalizeDelayMs(delayMs);
    const rows = await this.database.query<any>(`UPDATE agent_task_waits
      SET state='scheduled', wake_at=COALESCE(now() + ($6::double precision * interval '1 millisecond'), $3::timestamptz), claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND ($5::text IS NULL OR wait_id=$5) AND state='claimed' AND claimed_until=$4
      RETURNING ${ AgentTaskWaitRepository.WAIT_COLUMNS }`, [jobId, taskIndex, wakeAt, claimedUntil, waitId ?? null, normalizedDelayMs]);
    return rows[0] ? this.map(rows[0]) : null;
  }

  /** Atomically consume delivery only for the wait identity and lease that claimed it. */
  async completeClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='consumed', claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND ($4::text IS NULL OR wait_id=$4) AND state='claimed' AND claimed_until=$3 RETURNING job_id`,
    [jobId, taskIndex, claimedUntil, waitId ?? null]);
    return rows.length > 0;
  }

  async isConsumed(waitId: string): Promise<boolean> {
    const rows = await this.database.query<any>(`SELECT 1 FROM agent_task_waits WHERE wait_id=$1 AND state='consumed' LIMIT 1`, [waitId]);
    return rows.length > 0;
  }

  async ownsClaim(jobId: string, taskIndex: number, claimedUntil: Date, waitId?: string): Promise<boolean> {
    const rows = await this.database.query<any>(`SELECT 1 FROM agent_task_waits
      WHERE job_id=$1 AND task_index=$2 AND ($4::text IS NULL OR wait_id=$4)
        AND state='claimed' AND claimed_until=$3 LIMIT 1`, [jobId, taskIndex, claimedUntil, waitId ?? null]);
    return rows.length > 0;
  }

  async cancel(jobId: string, taskIndex: number, waitId?: string): Promise<boolean> {
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='cancelled', claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2 AND ($3::text IS NULL OR wait_id=$3) AND state IN ('scheduled','claimed') RETURNING job_id`, [jobId, taskIndex, waitId ?? null]);
    return rows.length > 0;
  }

  /**
   * Cancels an active ('scheduled' or 'claimed') wait only when its reason matches one of
   * `reasons` (and optionally excludes `excludeWaitId` when a timer wake is delivering itself).
   * Used when a real wake resumes a parked task so stale restart-recovery waits are cleared
   * without touching normal user-scheduled agents/wait timers.
   */
  async cancelIfReasonIn(
    jobId: string,
    taskIndex: number,
    reasons: readonly string[],
    excludeWaitId?: string,
  ): Promise<boolean> {
    const normalized = [...new Set(reasons.filter(Boolean))];
    if (normalized.length === 0) return false;
    const rows = await this.database.query<any>(`UPDATE agent_task_waits SET state='cancelled', claimed_until=NULL, updated_at=now()
      WHERE job_id=$1 AND task_index=$2
        AND state IN ('scheduled','claimed')
        AND reason = ANY($3::text[])
        AND ($4::text IS NULL OR wait_id <> $4)
      RETURNING job_id`, [jobId, taskIndex, normalized, excludeWaitId ?? null]);
    return rows.length > 0;
  }

  async scheduled(): Promise<AgentTaskWait[]> {
    return (await this.database.query<any>(`SELECT ${ AgentTaskWaitRepository.WAIT_COLUMNS } FROM agent_task_waits
      WHERE state='scheduled' OR (state='claimed' AND claimed_until <= now()) ORDER BY wake_at`)).map(row => this.map(row));
  }

  /**
   * Claimed waits whose lease is still in the future. Used once at startup to recover
   * claims left by a previous process that scheduled() skips until the lease expires.
   */
  async leasedClaims(): Promise<AgentTaskWait[]> {
    return (await this.database.query<any>(`SELECT ${ AgentTaskWaitRepository.WAIT_COLUMNS } FROM agent_task_waits
      WHERE state='claimed' AND claimed_until > now() ORDER BY claimed_until`)).map(row => this.map(row));
  }
}
