// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as crypto from 'crypto';
import { Repository } from '@sulla/foundation';
import type { PoolClient } from 'pg';

import { AgentJobMessage as AgentJobMessageModel } from '../Models/AgentJobMessage';
import type { AgentJobTaskTarget, AgentJobMessage, AgentJobMessageKind, AgentJobCheckin, AgentJobCheckinReceipt, AgentJobTaskTelemetry, DelegatedDecisionClaim, DelegatedDecisionCustody, DelegatedDecisionMailState } from '../../database/models/AgentJobMessagingModel';

type DecisionReceiverRoute = { taskStatus: 'running' | 'parked'; visibility: 'tab' | 'hidden' };

export class AgentJobMessagingRepository extends Repository<AgentJobMessageModel> {
  protected readonly model = AgentJobMessageModel;
  private static readonly TELEMETRY_TTL_MS = 5_000;
  // Process-local authority to settle a provider receipt after return_result.
  // A crash leaves the durable claim held, never eligible for replay.
  private readonly providerAdmittedClaims = new WeakSet<DelegatedDecisionClaim>();
  private telemetryVersion = 0;
  private readonly telemetryReads = new Map<string, { expiresAt: number; version: number; value: Record<string, Record<number, AgentJobTaskTelemetry>> }>();
  private readonly telemetryInFlight = new Map<string, Promise<Record<string, Record<number, AgentJobTaskTelemetry>>>>();
  private telemetryClock: () => number = Date.now;
  /** Test seam for the telemetry cache clock. */
  setClock(clock: () => number): void { this.telemetryClock = clock; }
  /** Every check-in/message write goes through this repository; each one invalidates the telemetry cache. */
  private telemetryChanged(): void { this.telemetryVersion++; this.telemetryReads.clear(); }
  private rowToTarget(row: any): AgentJobTaskTarget { return { jobId: row.job_id, taskIndex: Number(row.task_index), jobStatus: row.job_status, taskStatus: row.task_status, threadId: row.thread_id || undefined, parentChannel: row.parent_channel || undefined, parentThreadId: row.parent_thread_id || undefined, label: row.label || undefined, agentId: row.agent_id || undefined, spawnMode: row.spawn_mode === 'sync' ? 'sync' : row.spawn_mode === 'async' ? 'async' : undefined, parentJobId: row.parent_job_id ?? null }; }
  private rowToMessage(row: any): AgentJobMessage { return { id: row.id, jobId: row.job_id, taskIndex: Number(row.task_index), message: row.message, messageKind: row.message_kind ?? 'orchestrator', createdAt: new Date(row.created_at).getTime(), deliveredAt: row.delivered_at ? new Date(row.delivered_at).getTime() : undefined }; }
  private rowToCheckin(row: any): AgentJobCheckin { return { step: row.step, summary: row.summary, filesTouched: Array.isArray(row.files_touched) ? row.files_touched : [], blockers: Array.isArray(row.blockers) ? row.blockers : [], percent: row.percent == null ? undefined : Number(row.percent), createdAt: new Date(row.created_at).getTime() }; }

  async taskForThread(threadId: string): Promise<AgentJobTaskTarget | null> {
    const rows = await this.connection.select<any>(
      `SELECT j.job_id, j.status AS job_status, j.parent_channel, j.parent_thread_id, j.parent_job_id,
              task.ordinality - 1 AS task_index,
              task.value->>'status' AS task_status,
              task.value->>'threadId' AS thread_id,
              task.value->>'label' AS label,
              task.value->>'agentId' AS agent_id,
              task.value->>'spawnMode' AS spawn_mode
         FROM agent_jobs j
         CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality)
        WHERE task.value->>'threadId' = $1
        LIMIT 1`,
      [threadId],
    );

    return rows?.[0] ? this.rowToTarget(rows[0]) : null;
  }

  async targetsForJob(jobId: string, requestedTaskIndex?: number): Promise<AgentJobTaskTarget[]> {
    const rows = await this.connection.select<any>(
      `SELECT j.job_id, j.status AS job_status, j.parent_channel, j.parent_thread_id, j.parent_job_id,
              task.ordinality - 1 AS task_index,
              task.value->>'status' AS task_status,
              task.value->>'threadId' AS thread_id,
              task.value->>'label' AS label,
              task.value->>'agentId' AS agent_id,
              task.value->>'spawnMode' AS spawn_mode
         FROM agent_jobs j
         CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality)
        WHERE j.job_id = $1
        ORDER BY task.ordinality`,
      [jobId],
    );
    const targets = (rows ?? []).map(row => this.rowToTarget(row));

    return targets.filter(target =>
      (requestedTaskIndex === undefined || target.taskIndex === requestedTaskIndex) &&
      ['queued', 'running', 'parked'].includes(target.taskStatus),
    );
  }

  async queueMessage(target: AgentJobTaskTarget, message: string, messageKind: AgentJobMessageKind = 'orchestrator'): Promise<AgentJobMessage> {
    const id = crypto.randomUUID();
    const rows = await this.connection.select<any>(
      `INSERT INTO agent_job_messages (id, job_id, task_index, message, message_kind)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [id, target.jobId, target.taskIndex, message, messageKind],
    );
    this.telemetryChanged();

    return this.rowToMessage(rows[0]);
  }

  // agent_jobs.tasks is the generation authority (including claimReopen). A
  // write must lock that job row before touching mail, not just read a snapshot.
  private static readonly EXACT_DECISION_CUSTODY = `
    SELECT job_id FROM agent_jobs
     WHERE job_id = $1 AND tasks -> $2::int ->> 'threadId' = $3
       AND COALESCE(NULLIF(tasks -> $2::int -> 'generation', 'null'::jsonb), '1'::jsonb) = to_jsonb($4::int)`;
  private static readonly OPEN_DECISION_ROUTE = `
    status IN ('running', 'parked')
    AND tasks -> $2::int ->> 'status' IN ('queued', 'running', 'parked')
    AND tasks -> $2::int ->> 'returnedAt' IS NULL`;
  private static readonly OPEN_DECISION_CUSTODY = `
    ${ AgentJobMessagingRepository.EXACT_DECISION_CUSTODY } AND (${ AgentJobMessagingRepository.OPEN_DECISION_ROUTE })`;
  private static readonly MATCH_DECISION_ROUTE = `
    AND ($7::text IS NULL OR tasks -> $2::int ->> 'status' = $7)
    AND ($8::text IS NULL OR CASE WHEN tasks -> $2::int -> 'promotedToTab' = 'true'::jsonb
      OR COALESCE(tasks -> $2::int ->> 'visibility', visibility) = 'tab' THEN 'tab' ELSE 'hidden' END = $8)`;
  private static readonly EXACT_DECISION_MAIL = `
    m.job_id = $1 AND m.task_index = $2::int AND m.thread_id = $3 AND m.generation = $4::int`;

  private decisionCustodyBindings(custody: DelegatedDecisionCustody): [string, number, string, number] {
    return [custody.jobId, custody.taskIndex, custody.threadId, custody.generation];
  }

  /**
   * Call on the same transaction client as authorized settlement, using the
   * original trusted custody. Missing/ambiguous generation is not a wildcard.
   * Publish a wake only after commit and only for pending mail. A duplicate
   * preserves the first body, target and receipt, even if its retry body differs.
   */
  async enqueueDecisionMessage(
    tx: Pick<PoolClient, 'query'>, decisionId: string, custody: DelegatedDecisionCustody, message: string,
  ): Promise<{ id: string; state: DelegatedDecisionMailState }> {
    const id = `decision-answer:${ decisionId }`;
    const bindings = this.decisionCustodyBindings(custody);
    if (!decisionId || !custody.jobId || !custody.threadId
      || !Number.isInteger(custody.taskIndex) || custody.taskIndex < 0 || custody.taskIndex > 2_147_483_647
      || !Number.isInteger(custody.generation) || custody.generation < 1 || custody.generation > 2_147_483_647) {
      return { id, state: 'unavailable' };
    }
    const owner = await tx.query(`${ AgentJobMessagingRepository.OPEN_DECISION_CUSTODY } FOR UPDATE`, bindings);
    if (!owner.rows.length) return { id, state: 'unavailable' };

    await tx.query(`INSERT INTO agent_job_decision_mail (job_id, task_index, thread_id, generation, id, message)
      VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`, [...bindings, id, message]);
    // Separate statement: under READ COMMITTED a conflict can be with a row
    // committed after the INSERT statement took its snapshot.
    const { rows } = await tx.query<{ state: DelegatedDecisionMailState }>(`
      SELECT CASE WHEN consumed_at IS NOT NULL THEN 'consumed'
                  WHEN claim_id IS NOT NULL THEN 'claimed' ELSE 'pending' END AS state
        FROM agent_job_decision_mail m
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL } AND m.id = $5`, [...bindings, id]);
    return { id, state: rows[0]?.state ?? 'unavailable' };
  }

  /** Reconcile a known stable mail ID. A stale/missing key never resolves to a replacement task. */
  async decisionMessageState(id: string, custody: DelegatedDecisionCustody): Promise<DelegatedDecisionMailState | 'missing'> {
    const rows = await this.connection.select<{ state: DelegatedDecisionMailState }>(`
      SELECT CASE WHEN (${ AgentJobMessagingRepository.EXACT_DECISION_MAIL }) IS NOT TRUE THEN 'unavailable'
                  WHEN m.consumed_at IS NOT NULL THEN 'consumed'
                  WHEN NOT EXISTS (${ AgentJobMessagingRepository.OPEN_DECISION_CUSTODY }) THEN 'unavailable'
                  WHEN m.claim_id IS NOT NULL THEN 'claimed' ELSE 'pending' END AS state
        FROM agent_job_decision_mail m WHERE m.id = $5`, [...this.decisionCustodyBindings(custody), id]);
    return rows[0]?.state ?? 'missing';
  }

  /** Replay only the original receiver keys persisted with pending mail. */
  async pendingDecisionCustodies(): Promise<DelegatedDecisionCustody[]> {
    const rows = await this.connection.select<DelegatedDecisionCustody>(`
      SELECT DISTINCT m.job_id AS "jobId", m.task_index AS "taskIndex", m.thread_id AS "threadId", m.generation
        FROM agent_job_decision_mail m
        JOIN agent_jobs j ON j.job_id = m.job_id
       WHERE m.consumed_at IS NULL AND m.claim_id IS NULL AND j.status IN ('running', 'parked')
         AND j.tasks -> m.task_index ->> 'status' IN ('queued', 'running', 'parked')
         AND j.tasks -> m.task_index ->> 'threadId' = m.thread_id
         AND COALESCE(NULLIF(j.tasks -> m.task_index -> 'generation', 'null'::jsonb), '1'::jsonb) = to_jsonb(m.generation)
         AND j.tasks -> m.task_index ->> 'returnedAt' IS NULL`, []);
    return rows;
  }

  /** A claimed row may already have reached a provider; generic recovery must not bypass it. */
  async hasUnresolvedDecisionMail(custody: DelegatedDecisionCustody): Promise<boolean> {
    const rows = await this.connection.select<{ id: string }>(`
      SELECT m.id FROM agent_job_decision_mail m
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL } AND m.consumed_at IS NULL
       LIMIT 1`, this.decisionCustodyBindings(custody));
    return rows.length > 0;
  }

  /** Discovery only; do not hand off mail without winning the claim. */
  async pendingDecisionMessageIds(custody: DelegatedDecisionCustody): Promise<string[]> {
    const rows = await this.connection.select<{ id: string }>(`
      SELECT m.id FROM agent_job_decision_mail m
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL }
         AND m.consumed_at IS NULL AND m.claim_id IS NULL
         AND EXISTS (${ AgentJobMessagingRepository.OPEN_DECISION_CUSTODY })
       ORDER BY m.created_at, m.id`, this.decisionCustodyBindings(custody));
    return rows.map(row => row.id);
  }

  /** Claim at intake, not when a wake or tab transport is accepted. */
  async claimDecisionMessage(id: string, custody: DelegatedDecisionCustody,
    route?: DecisionReceiverRoute): Promise<DelegatedDecisionClaim | null> {
    const claimId = crypto.randomUUID();
    const bindings = this.decisionCustodyBindings(custody);
    const rows = await this.connection.select<{ message: string }>(`
      WITH owner AS (${ AgentJobMessagingRepository.OPEN_DECISION_CUSTODY }
        ${ AgentJobMessagingRepository.MATCH_DECISION_ROUTE }
        FOR UPDATE)
      UPDATE agent_job_decision_mail m SET claim_id = $6::uuid, claimed_at = now()
       FROM owner
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL } AND m.id = $5
         AND m.consumed_at IS NULL AND m.claim_id IS NULL
       RETURNING m.message`, [...bindings, id, claimId, route?.taskStatus ?? null, route?.visibility ?? null]);
    return rows[0] ? {
      id, custody: { jobId: bindings[0], taskIndex: bindings[1], threadId: bindings[2], generation: bindings[3] },
      message: rows[0].message, claimId,
    } : null;
  }

  /** Last durable fence before exposing the answer to the current provider. */
  async canAdmitDecisionClaim(claim: DelegatedDecisionClaim, route: DecisionReceiverRoute): Promise<boolean> {
    const rows = await this.connection.select<{ id: string }>(`
      WITH owner AS (${ AgentJobMessagingRepository.OPEN_DECISION_CUSTODY }
        ${ AgentJobMessagingRepository.MATCH_DECISION_ROUTE } FOR UPDATE)
      SELECT m.id FROM owner CROSS JOIN agent_job_decision_mail m
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL }
         AND m.id = $5 AND m.claim_id = $6::uuid AND m.consumed_at IS NULL
       FOR UPDATE OF m`, [...this.decisionCustodyBindings(claim.custody), claim.id, claim.claimId, route.taskStatus, route.visibility]);
    if (rows.length !== 1) return false;
    this.providerAdmittedClaims.add(claim);
    return true;
  }

  /** Only call for an admitted claim after verified provider consumption, not merely after dispatch. */
  async consumeDecisionMessage(claim: DelegatedDecisionClaim): Promise<boolean> {
    return this.finishDecisionClaim(claim, true);
  }

  /** Release only a proven pre-submit failure. Uncertain claims stay held, not automatically replayed. */
  async releaseUnsubmittedDecisionMessage(claim: DelegatedDecisionClaim): Promise<boolean> {
    return this.finishDecisionClaim(claim, false);
  }

  private async finishDecisionClaim(claim: DelegatedDecisionClaim, consumed: boolean): Promise<boolean> {
    const rows = await this.connection.select<{ id: string }>(`
      WITH owner AS (${ AgentJobMessagingRepository.EXACT_DECISION_CUSTODY }
        AND ((${ AgentJobMessagingRepository.OPEN_DECISION_ROUTE })
          OR ($8::boolean AND tasks -> $2::int ->> 'returnedAt' IS NOT NULL)) FOR UPDATE)
      UPDATE agent_job_decision_mail m
         SET claim_id = NULL, claimed_at = NULL, consumed_at = CASE WHEN $7::boolean THEN now() ELSE NULL END
        FROM owner
       WHERE ${ AgentJobMessagingRepository.EXACT_DECISION_MAIL }
         AND m.id = $5 AND m.claim_id = $6::uuid AND m.consumed_at IS NULL
       RETURNING m.id`, [...this.decisionCustodyBindings(claim.custody), claim.id, claim.claimId, consumed,
        consumed && this.providerAdmittedClaims.has(claim)]);
    if (rows.length !== 1) return false;
    this.providerAdmittedClaims.delete(claim);
    return true;
  }

  async pendingMessagesForThread(threadId: string): Promise<AgentJobMessage[]> {
    const rows = await this.connection.select<any>(
      `SELECT m.*
         FROM agent_job_messages m
         JOIN agent_jobs j ON j.job_id = m.job_id
         CROSS JOIN LATERAL jsonb_array_elements(j.tasks) WITH ORDINALITY AS task(value, ordinality)
        WHERE task.value->>'threadId' = $1
          AND m.task_index = task.ordinality - 1
          AND m.delivered_at IS NULL
          AND j.status IN ('running', 'parked')
          AND task.value->>'status' IN ('queued', 'running', 'parked')
        ORDER BY m.created_at ASC`,
      [threadId],
    );

    return (rows ?? []).map(row => this.rowToMessage(row));
  }

  async markMessagesDelivered(ids: string[], threadId: string): Promise<void> {
    if (ids.length === 0) return;
    await this.connection.run(
      `UPDATE agent_job_messages
          SET delivered_at = now(), delivery_thread_id = $2
        WHERE id = ANY($1::text[]) AND delivered_at IS NULL`,
      [ids as unknown as string, threadId],
    );
    this.telemetryChanged();
  }

  async appendCheckin(threadId: string, input: {
    step: string;
    summary: string;
    filesTouched?: string[];
    blockers?: string[];
    percent?: number;
  }): Promise<AgentJobCheckinReceipt | null> {
    const target = await this.taskForThread(threadId);
    // A parked manager's job row only flips back to 'running' when its own
    // run settles (completeJob) — it never un-parks mid-wake. Rejecting
    // 'parked' here would silently drop every check-in a rehydrated manager
    // sends before it finishes, so it is accepted the same as recordTaskReturn
    // and sendJobMessage already do.
    if (!target || !['running', 'parked'].includes(target.jobStatus) || !['queued', 'running', 'parked'].includes(target.taskStatus)) return null;

    const rows = await this.connection.select<any>(
      `WITH previous AS (
         SELECT blockers
           FROM agent_job_checkins
          WHERE job_id = $1 AND task_index = $2
          ORDER BY created_at DESC
          LIMIT 1
       ), inserted AS (
         INSERT INTO agent_job_checkins
         (job_id, task_index, step, summary, files_touched, blockers, percent)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
       RETURNING *
       )
       SELECT inserted.*,
              NOT EXISTS (SELECT 1 FROM previous WHERE previous.blockers = inserted.blockers) AS blockers_changed
         FROM inserted`,
      [
        target.jobId,
        target.taskIndex,
        input.step,
        input.summary,
        JSON.stringify(input.filesTouched ?? []),
        JSON.stringify(input.blockers ?? []),
        input.percent ?? null,
      ],
    );
    this.telemetryChanged();

    return { target, checkin: this.rowToCheckin(rows[0]), blockersChanged: Boolean(rows[0].blockers_changed) };
  }

  async checkinsForTask(jobId: string, taskIndex: number): Promise<AgentJobCheckin[]> {
    const rows = await this.connection.select<any>(
      'SELECT * FROM agent_job_checkins WHERE job_id = $1 AND task_index = $2 ORDER BY created_at ASC',
      [jobId, taskIndex],
    );
    return (rows ?? []).map(row => this.rowToCheckin(row));
  }

  /** Every message queued to one task, oldest first, word for word. */
  async messagesForTask(jobId: string, taskIndex: number): Promise<AgentJobMessage[]> {
    const rows = await this.connection.select<any>(
      'SELECT * FROM agent_job_messages WHERE job_id = $1 AND task_index = $2 ORDER BY created_at ASC',
      [jobId, taskIndex],
    );
    return (rows ?? []).map(row => this.rowToMessage(row));
  }

  async telemetryForJob(jobId: string): Promise<Record<number, AgentJobTaskTelemetry>> {
    const [checkinRows, messageRows] = await Promise.all([
      this.connection.select<any>(
        // Only the 3 newest per task are ever kept below; do not drag a long-running job's whole history.
        `SELECT * FROM (
           SELECT c.*, row_number() OVER (PARTITION BY task_index ORDER BY created_at DESC) AS rn
             FROM agent_job_checkins c WHERE job_id = $1
         ) recent WHERE rn <= 3
          ORDER BY task_index, created_at DESC`,
        [jobId],
      ),
      this.connection.select<any>(
        `SELECT task_index,
                count(*) FILTER (WHERE delivered_at IS NULL)::int AS count,
                max(delivered_at) AS last_delivered_at
           FROM agent_job_messages
          WHERE job_id = $1
          GROUP BY task_index`,
        [jobId],
      ),
    ]);
    const telemetry: Record<number, AgentJobTaskTelemetry> = {};
    const ensure = (index: number) => telemetry[index] ??= {
      latestCheckin: null,
      checkins: [],
      undeliveredMessages: 0,
      lastMessageDeliveredAt: null,
    };

    for (const row of checkinRows ?? []) {
      const entry = ensure(Number(row.task_index));
      if (entry.checkins.length < 3) entry.checkins.push(this.rowToCheckin(row));
      entry.latestCheckin ??= this.rowToCheckin(row);
    }
    for (const row of messageRows ?? []) {
      const entry = ensure(Number(row.task_index));
      entry.undeliveredMessages = Number(row.count);
      entry.lastMessageDeliveredAt = row.last_delivered_at ? new Date(row.last_delivered_at).getTime() : null;
    }

    return telemetry;
  }

  /** Newest check-in time (ms) for one task: a single (job_id, task_index, created_at DESC) index probe. */
  async latestCheckinAt(jobId: string, taskIndex: number): Promise<number | null> {
    const rows = await this.connection.select<any>(
      `SELECT created_at FROM agent_job_checkins WHERE job_id = $1 AND task_index = $2 ORDER BY created_at DESC LIMIT 1`,
      [jobId, taskIndex],
    );
    return rows?.[0]?.created_at ? new Date(rows[0].created_at).getTime() : null;
  }

  /** Compact telemetry for a job list: one latest check-in and one message count per task. */
  async latestTelemetryForJobs(jobIds: string[]): Promise<Record<string, Record<number, AgentJobTaskTelemetry>>> {
    if (jobIds.length === 0) return {};
    // Polled by several surfaces: serve a recent identical read, and share one query between concurrent callers.
    const key = [...new Set(jobIds)].sort().join('\u0000');
    const cached = this.telemetryReads.get(key);
    if (cached && cached.expiresAt > this.telemetryClock() && cached.version === this.telemetryVersion) return cached.value;
    const running = this.telemetryInFlight.get(key);
    if (running) return running;
    const version = this.telemetryVersion;
    const read = this.queryLatestTelemetry(jobIds).then((value) => {
      if (version === this.telemetryVersion) {
        if (this.telemetryReads.size >= 64) this.telemetryReads.delete(this.telemetryReads.keys().next().value!);
        this.telemetryReads.set(key, { expiresAt: this.telemetryClock() + AgentJobMessagingRepository.TELEMETRY_TTL_MS, version, value });
      }
      return value;
    }).finally(() => { if (this.telemetryInFlight.get(key) === read) this.telemetryInFlight.delete(key); });
    this.telemetryInFlight.set(key, read);
    return read;
  }

  private async queryLatestTelemetry(jobIds: string[]): Promise<Record<string, Record<number, AgentJobTaskTelemetry>>> {
    const [checkinRows, messageRows] = await Promise.all([
      this.connection.select<any>(
        `SELECT DISTINCT ON (job_id, task_index) job_id, task_index, step, summary, files_touched, blockers, percent, created_at
           FROM agent_job_checkins
          WHERE job_id = ANY($1::text[])
          ORDER BY job_id, task_index, created_at DESC`,
        [jobIds as unknown as string],
      ),
      this.connection.select<any>(
        `SELECT job_id, task_index,
                count(*) FILTER (WHERE delivered_at IS NULL)::int AS count,
                max(delivered_at) AS last_delivered_at
           FROM agent_job_messages
          WHERE job_id = ANY($1::text[])
          GROUP BY job_id, task_index`,
        [jobIds as unknown as string],
      ),
    ]);
    const result: Record<string, Record<number, AgentJobTaskTelemetry>> = {};
    const ensure = (jobId: string, index: number) => {
      result[jobId] ??= {};
      return result[jobId][index] ??= { latestCheckin: null, checkins: [], undeliveredMessages: 0, lastMessageDeliveredAt: null };
    };
    for (const row of checkinRows ?? []) ensure(row.job_id, Number(row.task_index)).latestCheckin = this.rowToCheckin(row);
    for (const row of messageRows ?? []) {
      const entry = ensure(row.job_id, Number(row.task_index));
      entry.undeliveredMessages = Number(row.count);
      entry.lastMessageDeliveredAt = row.last_delivered_at ? new Date(row.last_delivered_at).getTime() : null;
    }
    return result;
  }
}
