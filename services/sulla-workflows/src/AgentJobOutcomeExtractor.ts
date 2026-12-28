// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Settlement of one Desktop agent job as seen by a workflow agent step.
 *
 * - `pending`   keep polling.
 * - `succeeded` the task settled with a deliverable (never the raw job snapshot).
 * - `failed`    the task settled as failed/blocked/stopped/error, or the job is gone.
 * - `parked`    the job is parked for a provider quota, or until a wake time past the step's deadline.
 */
export type AgentJobOutcome =
  | { state: 'pending' }
  | { state: 'succeeded'; output: unknown; threadId?: string }
  | { state: 'failed'; status: string; message: string; threadId?: string }
  | { state: 'parked'; quota: boolean; reason: string; wakeAt?: number; providerId?: string };

export type AgentStepFailureKind = 'failed' | 'missing' | 'quota' | 'parked' | 'timeout';

/** A workflow agent step whose Desktop job did not produce a usable deliverable. */
export class AgentStepFailed extends Error {
  constructor(
    message: string,
    readonly kind: AgentStepFailureKind,
    readonly label: string,
    readonly jobId?: string,
    readonly status?: string,
  ) {
    super(message);
    this.name = 'AgentStepFailed';
  }
}

/**
 * The agent step's job is parked behind an exhausted provider quota. Carries the structured
 * `providerQuotaWaitActive` marker so quota classifiers can detect it without parsing text.
 */
export class AgentStepQuotaExhausted extends AgentStepFailed {
  readonly providerQuotaWaitActive = true;

  constructor(
    message: string,
    label: string,
    jobId: string,
    readonly wakeAt?: number,
    readonly providerId?: string,
  ) {
    super(message, 'quota', label, jobId, 'parked');
    this.name = 'AgentStepQuotaExhausted';
  }
}

export interface AgentJobOutcomeExtractorOptions {
  /** Clock used to judge how far away a parked job's wake time is. */
  now?: () => number;
  /**
   * Fallback for callers that pass no step deadline to `inspect()`: a non-quota park whose wake
   * time is further away than this is reported as `parked`.
   */
  farParkMs?: number;
}

type JsonRecord = Record<string, unknown>;

interface ContractEnvelope {
  status: string;
  summary: string;
  output?: unknown;
}

/**
 * Reads a `agents/check_agent_jobs` by-id snapshot (a FleetJobView, or a legacy direct record)
 * and decides whether the agent step settled. Only authoritative fields settle a step: a
 * terminal `job.status`, or the task's durable completion (`task.completion` / `job.results[i]`).
 * The presentation `tasks[i].status` ("done" as soon as a task returns or finishes) is never
 * trusted, so the window between `return_result` and `completeJob` stays pending.
 */
export class AgentJobOutcomeExtractor {
  static readonly DEFAULT_FAR_PARK_MS = 60 * 60_000;

  private static readonly SUCCESS_JOB_STATUSES = new Set(['completed', 'succeeded', 'returned', 'done']);
  private static readonly FAILED_JOB_STATUSES = new Set(['failed', 'stopped', 'cancelled', 'canceled', 'error', 'lost', 'blocked']);
  private static readonly SETTLED_RESULT_STATUSES = new Set(['completed', 'succeeded', 'returned', 'blocked', 'error', 'failed', 'stopped', 'cancelled', 'canceled', 'lost']);
  private static readonly FAILED_RESULT_STATUSES = new Set(['blocked', 'error', 'failed', 'stopped', 'cancelled', 'canceled', 'lost']);
  private static readonly ENVELOPE_STATUSES = new Set(['completed', 'blocked', 'failed', 'stopped']);
  private static readonly QUOTA_WAIT_MARKER = /\[quota-wait provider=([^\s\]]+)(?: account=[^\]]*)?\]/i;

  private readonly now: () => number;
  private readonly farParkMs: number;

  constructor(options: AgentJobOutcomeExtractorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.farParkMs = options.farParkMs ?? AgentJobOutcomeExtractor.DEFAULT_FAR_PARK_MS;
  }

  /**
   * `deadlineAt` is the step's absolute deadline (epoch ms). A non-quota park fails the step only
   * when it wakes after that deadline; earlier wakes keep polling. Quota parks always fail fast.
   */
  inspect(snapshot: unknown, jobId: string, taskIndex = 0, deadlineAt?: number): AgentJobOutcome {
    const job = this.locate(snapshot, jobId);
    if (!job) return { state: 'failed', status: 'not_found', message: `job ${ jobId } was not found` };

    const jobStatus = this.normalized(job.status);
    const task = this.task(job, taskIndex);
    const settled = this.settledResult(job, task, taskIndex);
    const threadId = this.threadId(job, task, settled);

    if (AgentJobOutcomeExtractor.FAILED_JOB_STATUSES.has(jobStatus)) {
      return {
        state: 'failed',
        status: jobStatus,
        message: this.failureMessage(job, task, settled) ?? `job ended ${ jobStatus } without detail`,
        ...(threadId ? { threadId } : {}),
      };
    }

    if (settled) return this.fromSettledResult(settled, threadId);

    if (AgentJobOutcomeExtractor.SUCCESS_JOB_STATUSES.has(jobStatus)) {
      return this.fromTerminalRecordWithoutCompletion(job, task, jobStatus, threadId);
    }

    if (jobStatus === 'parked' || this.normalized(task?.lifecycleStatus) === 'parked') {
      return this.parkedOutcome(job, task, deadlineAt) ?? { state: 'pending' };
    }

    return { state: 'pending' };
  }

  /**
   * A check_agent_jobs lookup for an unknown id fails as a tool failure (thrown by the tool
   * client). Recognize that error so a vanished job fails the step instead of crashing the run
   * with an unrelated error type.
   */
  fromLookupError(error: unknown, jobId: string): AgentJobOutcome | undefined {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    const lower = message.toLowerCase();
    if (!lower.includes(jobId.toLowerCase()) || !lower.includes('not found')) return undefined;
    return { state: 'failed', status: 'not_found', message: `job ${ jobId } was not found` };
  }

  /** "resets in 3h 12m" style duration from now until `wakeAt` (epoch ms). */
  describeWake(wakeAt: number | undefined): string {
    if (wakeAt === undefined) return 'at an unknown time';
    const remainingMs = wakeAt - this.now();
    if (remainingMs <= 0) return 'now';
    const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60_000));
    const days = Math.floor(totalMinutes / 1_440);
    const hours = Math.floor((totalMinutes % 1_440) / 60);
    const minutes = totalMinutes % 60;
    const parts = [days ? `${ days }d` : '', hours ? `${ hours }h` : '', minutes ? `${ minutes }m` : ''].filter(Boolean);
    return `in ${ parts.join(' ') } (${ new Date(wakeAt).toISOString() })`;
  }

  private locate(snapshot: unknown, jobId: string): JsonRecord | undefined {
    const found = this.findRecord(snapshot, jobId, 0);
    if (found) return found;
    if (this.isNotFoundSnapshot(snapshot, jobId)) return undefined;
    // A direct by-id lookup may return the single record without an id field. Never adopt a
    // list response or a record that names a different job.
    if (this.isRecord(snapshot) && typeof snapshot.status === 'string' && snapshot.jobId === undefined && snapshot.id === undefined) {
      return snapshot;
    }
    return undefined;
  }

  private findRecord(value: unknown, jobId: string, depth: number): JsonRecord | undefined {
    if (depth > 6 || value === null || typeof value !== 'object') return undefined;
    if (!Array.isArray(value) && ((value as JsonRecord).jobId === jobId || (value as JsonRecord).id === jobId)) return value as JsonRecord;
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
      const found = this.findRecord(child, jobId, depth + 1);
      if (found) return found;
    }
    return undefined;
  }

  private isNotFoundSnapshot(snapshot: unknown, jobId: string): boolean {
    const id = jobId.toLowerCase();
    if (typeof snapshot === 'string') {
      const lower = snapshot.toLowerCase();
      return lower.includes(id) && lower.includes('not found');
    }
    if (!this.isRecord(snapshot)) return false;
    const status = this.normalized(snapshot.status).replace(/[_\s]+/g, '-');
    if (status === 'not-found' || status === 'notfound') return true;
    const details = [snapshot.error, snapshot.message, snapshot.responseString]
      .filter((value): value is string => typeof value === 'string')
      .join('\n')
      .toLowerCase();
    return details.includes(id) && details.includes('not found');
  }

  private task(job: JsonRecord, taskIndex: number): JsonRecord | undefined {
    const tasks = Array.isArray(job.tasks) ? job.tasks : [];
    const byIndex = tasks.find(candidate => this.isRecord(candidate) && candidate.taskIndex === taskIndex);
    const task = byIndex ?? tasks[taskIndex];
    return this.isRecord(task) ? task : undefined;
  }

  /** The task's durable settlement record: `task.completion`, else `job.results[i]`, when it is terminal. */
  private settledResult(job: JsonRecord, task: JsonRecord | undefined, taskIndex: number): JsonRecord | undefined {
    const results = Array.isArray(job.results) ? job.results : [];
    for (const candidate of [task?.completion, results[taskIndex]]) {
      if (this.isRecord(candidate) && AgentJobOutcomeExtractor.SETTLED_RESULT_STATUSES.has(this.normalized(candidate.status))) {
        return candidate;
      }
    }
    return undefined;
  }

  private fromSettledResult(settled: JsonRecord, threadId: string | undefined): AgentJobOutcome {
    const status = this.normalized(settled.status);
    const envelope = this.envelope(settled.result);
    const failedStatus = AgentJobOutcomeExtractor.FAILED_RESULT_STATUSES.has(status)
      ? status
      : envelope && envelope.status !== 'completed' ? envelope.status : undefined;
    if (failedStatus) {
      return {
        state: 'failed',
        status: failedStatus,
        message: this.firstText(envelope?.summary, settled.output, settled.error) ?? `agent ended ${ failedStatus } without detail`,
        ...(threadId ? { threadId } : {}),
      };
    }
    return { state: 'succeeded', output: this.deliverable(settled.result, settled.output), ...(threadId ? { threadId } : {}) };
  }

  /** Legacy direct records may carry a terminal status with a top-level result instead of a completion. */
  private fromTerminalRecordWithoutCompletion(job: JsonRecord, task: JsonRecord | undefined, jobStatus: string, threadId: string | undefined): AgentJobOutcome {
    const topLevel = job.result;
    const legacyResult = this.isRecord(topLevel) && !this.envelope(topLevel) && ('output' in topLevel) ? topLevel.output : topLevel;
    const candidates: unknown[] = [legacyResult, job.output, task?.result, job.summary];
    const value = candidates.find(candidate => candidate !== undefined && candidate !== null);
    if (value === undefined) {
      return { state: 'failed', status: jobStatus, message: `job ended ${ jobStatus } without returning a result`, ...(threadId ? { threadId } : {}) };
    }
    const envelope = this.envelope(value);
    if (envelope && envelope.status !== 'completed') {
      return { state: 'failed', status: envelope.status, message: envelope.summary, ...(threadId ? { threadId } : {}) };
    }
    return { state: 'succeeded', output: this.deliverable(value, undefined), ...(threadId ? { threadId } : {}) };
  }

  /**
   * Unwraps a returned contract: the default envelope `{status, summary, output}` yields `output`
   * (falling back to `summary`); a custom-schema `{result}` wrapper yields its value; any other
   * structured return is the deliverable itself. Without a returned contract the runner's
   * formatted output text is the deliverable.
   */
  private deliverable(returned: unknown, formattedOutput: unknown): unknown {
    const envelope = this.envelope(returned);
    if (envelope) {
      const output = envelope.output;
      if (output === undefined || output === null || (typeof output === 'string' && output.trim().length === 0)) return envelope.summary;
      return output;
    }
    if (this.isRecord(returned) && Object.keys(returned).length === 1 && 'result' in returned && returned.result !== undefined) {
      return returned.result;
    }
    if (returned !== undefined && returned !== null) return returned;
    return formattedOutput ?? '';
  }

  private envelope(value: unknown): ContractEnvelope | undefined {
    if (!this.isRecord(value)) return undefined;
    const rawStatus = value.status;
    const summary = value.summary;
    if (typeof rawStatus !== 'string' || typeof summary !== 'string') return undefined;
    const status = rawStatus.toLowerCase();
    if (!AgentJobOutcomeExtractor.ENVELOPE_STATUSES.has(status)) return undefined;
    return { status, summary, ...('output' in value ? { output: value.output } : {}) };
  }

  private parkedOutcome(job: JsonRecord, task: JsonRecord | undefined, deadlineAt: number | undefined): AgentJobOutcome | undefined {
    const wakeAt = this.timestamp(task?.wakeAt) ?? this.timestamp(job.wakeAt);
    const quota = this.quotaSignal(job, task);
    if (quota) {
      return { state: 'parked', quota: true, reason: quota.reason, ...(wakeAt !== undefined ? { wakeAt } : {}), ...(quota.providerId ? { providerId: quota.providerId } : {}) };
    }
    if (wakeAt !== undefined && this.wakesTooLate(wakeAt, deadlineAt)) {
      return { state: 'parked', quota: false, reason: this.firstText(task?.waitReason, task?.stateReason) ?? 'parked until after the step deadline', wakeAt };
    }
    return undefined;
  }

  /** Past the step's deadline when one is known; otherwise further away than `farParkMs`. */
  private wakesTooLate(wakeAt: number, deadlineAt: number | undefined): boolean {
    if (deadlineAt !== undefined && Number.isFinite(deadlineAt)) return wakeAt > deadlineAt;
    return wakeAt - this.now() > this.farParkMs;
  }

  /** Structured, system-written quota markers only; agent-written text (check-ins, output) is never screened. */
  private quotaSignal(job: JsonRecord, task: JsonRecord | undefined): { reason: string; providerId?: string } | undefined {
    for (const source of [task, job]) {
      if (!source) continue;
      const reason = this.firstText(source.waitReason, source.stateReason);
      const marker = reason?.match(AgentJobOutcomeExtractor.QUOTA_WAIT_MARKER);
      if (marker) return { reason: reason as string, providerId: this.decoded(marker[1]) };
      const structured = source.providerQuotaWaitActive === true
        || source.waitKind === 'quota' || source.waitKind === 'rate_limit'
        || source.settlement === 'quota_park' || source.waitReason === 'quota_park';
      if (structured) {
        const providerId = source.providerId;
        return { reason: reason ?? 'provider quota wait', ...(typeof providerId === 'string' ? { providerId } : {}) };
      }
    }
    return undefined;
  }

  private failureMessage(job: JsonRecord, task: JsonRecord | undefined, settled: JsonRecord | undefined): string | undefined {
    const envelope = this.envelope(settled?.result) ?? this.envelope(task?.result);
    return this.firstText(job.error, envelope?.summary, settled?.output, settled?.error, job.stopReason, task?.stopReason, job.summary);
  }

  private threadId(job: JsonRecord, task: JsonRecord | undefined, settled: JsonRecord | undefined): string | undefined {
    return this.firstText(settled?.threadId, task?.threadId, job.threadId, job.conversationId);
  }

  private timestamp(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  private decoded(value: string): string {
    try { return decodeURIComponent(value).toLowerCase() } catch { return value.toLowerCase() }
  }

  private firstText(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    return undefined;
  }

  private normalized(value: unknown): string {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
  }

  private isRecord(value: unknown): value is JsonRecord {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
}
