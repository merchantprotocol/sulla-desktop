// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { CliFaultError, CliHandoffFailure, CliRecoveryExhaustedError, ContainerLifecycleLostError } from './cliFaultRecovery';
import { QuotaExceeded, RateLimited } from './failures';
import { InfrastructureFailure } from './providerRecovery';
import { ProviderBridgeRunCorrelation } from './ProviderBridgeRunCorrelation';

export type ModelCliId = 'codex' | 'claude-code' | 'cursor' | 'opencode' | 'unknown';
export type ModelCliFailurePhase = 'spawn' | 'transport' | 'protocol' | 'process_exit' | 'stall' | 'provider' | 'unknown' | 'recovery' | 'stop';
export type ModelCliFailureOutcome = 'retrying' | 'recovered' | 'failed' | 'stopped';
export type ModelCliFailureReason = 'request_rate' | 'quota_usage' | 'provider_busy' | 'unknown' | 'intentional_stop' | 'unsafe_recovery';

export type ModelCliProviderCode =
  | 'rate_limit_exceeded'
  | 'rate_limit_error'
  | 'usage_limit_reached'
  | 'usage_not_included'
  | 'overloaded_error'
  | 'service_unavailable';

export interface ModelCliProviderEvidence {
  status?: unknown;
  code?: unknown;
  retryAfterSeconds?: unknown;
  resetAfterSeconds?: unknown;
}

type SafeEvidence = {
  status?: number;
  code?: ModelCliProviderCode;
  retryAfterSeconds?: number;
  resetAfterSeconds?: number;
  reason: Exclude<ModelCliFailureReason, 'intentional_stop' | 'unsafe_recovery'>;
};

export interface ModelCliDiagnosticRecord {
  timestamp: number;
  cli: ModelCliId;
  runId: string;
  attempt: number;
  phase: ModelCliFailurePhase;
  outcome: ModelCliFailureOutcome;
  reason: ModelCliFailureReason;
  status?: number;
  code?: ModelCliProviderCode;
  retryAfterSeconds?: number;
  resetAfterSeconds?: number;
}

export type ModelCliLifecycleTracePhase =
  | 'process_started'
  | 'runtime_exec_started'
  | 'model_activity'
  | 'retrying'
  | 'process_exit'
  | 'runtime_exec_exit'
  | 'turn_stopped'
  | 'turn_failed'
  | 'timeout';

export interface ModelCliLifecycleTraceRecord {
  threadId: string;
  runId?: string;
  clientRunId?: string;
  provider: ModelCliId;
  phase: ModelCliLifecycleTracePhase;
  source: 'cli_output' | 'runtime_exec' | 'unknown';
  status?: 'started' | 'completed' | 'failed' | 'stopped' | 'timeout' | 'unknown';
  success?: boolean;
  at: number;
}

export interface ModelCliLifecycleTraceWriter {
  record(record: ModelCliLifecycleTraceRecord): void;
}

export interface ModelCliLifecycleTraceLogger {
  recordChatStallTrace?: (input: ModelCliLifecycleTraceRecord, resolvedRunId?: unknown) => unknown;
}

/**
 * Optional bridge into ChatStallTraceRecorder. The recorder hashes all ids
 * before it persists the event; until the trace feature is present this stays
 * a no-op rather than falling back to a second logging format.
 */
export class ConversationLoggerModelCliLifecycleTraceWriter implements ModelCliLifecycleTraceWriter {
  constructor(
    private readonly resolveLogger: () => ModelCliLifecycleTraceLogger = () => {
      const { getConversationLogger } = require('../services/ConversationLogger');
      return getConversationLogger() as unknown as ModelCliLifecycleTraceLogger;
    },
  ) {}

  record(record: ModelCliLifecycleTraceRecord): void {
    try {
      const logger = this.resolveLogger();
      if (typeof logger.recordChatStallTrace !== 'function') return;
      logger.recordChatStallTrace(record, record.runId);
    } catch {
      // Trace writes are best-effort and must never affect model execution.
    }
  }
}

type DiagnosticWriter = (line: string) => void;
type Clock = () => number;
type RunIdFactory = () => string;

/** Creates one privacy-safe recorder per high-level CLI execution. */
export class ModelCliErrorDiagnostics {
  constructor(
    private readonly write: DiagnosticWriter,
    private readonly now: Clock = () => Date.now(),
    private readonly createRunId: RunIdFactory = () => randomUUID(),
    private readonly lifecycleTraceWriter?: ModelCliLifecycleTraceWriter,
  ) {}

  start(cli: ModelCliId, state?: unknown): ModelCliDiagnosticRun {
    const safeCli = this.safeCli(cli);
    let candidate: string;
    try { candidate = this.createRunId() } catch { candidate = '' }
    const runId = this.safeRunId(candidate) ?? randomUUID();
    const bridgeCorrelation = new ProviderBridgeRunCorrelation(state, runId);
    let threadId: string | undefined;
    let canonicalRunId: string | undefined;
    let clientRunId: string | undefined;
    try {
      const traceState = state && typeof state === 'object'
        ? state as {
          __turnTiming?: { runId?: unknown };
          metadata?: { conversationId?: unknown; threadId?: unknown; runId?: unknown; clientRunId?: unknown; isSubAgent?: unknown };
        }
        : undefined;
      const metadata = traceState?.metadata;
      threadId = typeof metadata?.conversationId === 'string' ? metadata.conversationId
        : typeof metadata?.threadId === 'string' ? metadata.threadId : undefined;
      canonicalRunId = this.safeRunId(traceState?.__turnTiming?.runId) ?? this.safeRunId(metadata?.runId);
      clientRunId = metadata?.isSubAgent === true || typeof metadata?.clientRunId !== 'string'
        ? undefined
        : metadata.clientRunId;
    } catch {
      // An unusual state object must not prevent a CLI run from starting.
    }
    return new ModelCliDiagnosticRun(safeCli, runId, this.write, this.now, bridgeCorrelation, this.lifecycleTraceWriter, threadId, canonicalRunId, clientRunId);
  }

  private safeCli(value: unknown): ModelCliId {
    switch (value) {
      case 'codex':
      case 'claude-code':
      case 'cursor':
      case 'opencode':
        return value;
      default:
        return 'unknown';
    }
  }

  private safeRunId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
  }
}

/** Run-scoped lifecycle state; provider fields are reduced before any line is written. */
export class ModelCliDiagnosticRun {
  private attempt = 1;
  private retryCount = 0;
  private currentEvidence: SafeEvidence | undefined;
  private lastReason: ModelCliFailureReason = 'unknown';
  private traceStarted = false;
  private processStartedForAttempt = false;
  private runtimeExecStartedForAttempt = false;
  private timeoutRecordedForAttempt = false;
  private lastActivityTraceAt: number | undefined;

  constructor(
    private readonly cli: ModelCliId,
    readonly runId: string,
    private readonly write: DiagnosticWriter,
    private readonly now: Clock,
    readonly bridgeCorrelation: ProviderBridgeRunCorrelation,
    private readonly lifecycleTraceWriter?: ModelCliLifecycleTraceWriter,
    private readonly threadId?: string,
    private readonly canonicalRunId?: string,
    private readonly clientRunId?: string,
  ) {}

  async execute<T>(operation: (run: ModelCliDiagnosticRun) => Promise<T>): Promise<T> {
    try {
      const result = await operation(this);
      this.recovered();
      return result;
    } catch (error) {
      this.failed(error);
      throw error;
    }
  }

  beginAttempt(attempt: number): void {
    this.attempt = Math.max(this.attempt, this.safeAttempt(attempt));
    this.currentEvidence = undefined;
    this.processStartedForAttempt = false;
    this.runtimeExecStartedForAttempt = false;
    this.timeoutRecordedForAttempt = false;
    this.lastActivityTraceAt = undefined;
  }

  /** Called only from an observed provider child-process `spawn`, never its runtime wrapper. */
  processStarted(): void {
    if (this.processStartedForAttempt) return;
    this.processStartedForAttempt = true;
    this.traceStarted = true;
    this.emitLifecycleTrace('process_started', { status: 'started' });
  }

  /** Called only when the local `sulla-runtime exec` transport wrapper spawns. */
  runtimeExecStarted(): void {
    if (this.runtimeExecStartedForAttempt) return;
    this.runtimeExecStartedForAttempt = true;
    this.traceStarted = true;
    this.emitLifecycleTrace('runtime_exec_started', { status: 'started', source: 'runtime_exec' });
  }

  /** Sample output activity so long token streams never become per-token logs. */
  activity(): void {
    if (!this.processStartedForAttempt && !this.runtimeExecStartedForAttempt) return;
    const at = this.safeTimestamp(this.now());
    if (at === 0 || (this.lastActivityTraceAt !== undefined && at - this.lastActivityTraceAt < 5_000)) return;
    this.lastActivityTraceAt = at;
    this.emitLifecycleTrace('model_activity', { at, source: 'cli_output' });
  }

  processExited(outcome: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'unknown'): void {
    if (!this.processStartedForAttempt) return;
    const status = outcome === 'cancelled' ? 'stopped' : outcome;
    const success = outcome === 'completed' ? true
      : outcome === 'failed' || outcome === 'timeout' ? false : undefined;
    this.emitLifecycleTrace('process_exit', { status, source: 'unknown', ...(success !== undefined ? { success } : {}) });
    this.processStartedForAttempt = false;
  }

  /** Records the local runtime wrapper's exit without claiming the remote provider process exited. */
  runtimeExecExited(outcome: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'unknown'): void {
    if (!this.runtimeExecStartedForAttempt) return;
    const status = outcome === 'cancelled' ? 'stopped' : outcome;
    const success = outcome === 'completed' ? true
      : outcome === 'failed' || outcome === 'timeout' ? false : undefined;
    this.emitLifecycleTrace('runtime_exec_exit', { status, source: 'runtime_exec', ...(success !== undefined ? { success } : {}) });
    this.runtimeExecStartedForAttempt = false;
  }

  /** Called only when an adapter's existing watchdog declares a run stalled. */
  timeout(): void {
    if ((!this.processStartedForAttempt && !this.runtimeExecStartedForAttempt) || this.timeoutRecordedForAttempt) return;
    this.timeoutRecordedForAttempt = true;
    this.emitLifecycleTrace('timeout', { status: 'timeout', success: false, source: 'unknown' });
  }

  /** Accepts only typed fields; message/reason/body text is deliberately ignored. */
  observeProviderEvidence(input: ModelCliProviderEvidence): void {
    this.currentEvidence = this.reduceEvidence(input);
  }

  /** Bridge messages are pod-wide; only accept evidence scoped to this run. */
  observeBridgeProviderEvidence(input: ModelCliProviderEvidence, bridgeRunId: unknown): void {
    if (!this.bridgeCorrelation.matches(bridgeRunId)) return;
    this.observeProviderEvidence(input);
  }

  retry(error: unknown, nextAttempt?: number): void {
    const evidence = this.evidenceFor(error);
    const reason = evidence.reason === 'unknown' ? this.reasonFromTypedError(error) : evidence.reason;
    this.lastReason = reason;
    this.retryCount++;
    this.emitLifecycleTrace('retrying', { status: 'unknown', source: 'unknown' });
    this.emit({
      attempt: this.attempt,
      phase:   this.phaseFor(error),
      outcome: 'retrying',
      reason,
      ...this.evidenceFields(evidence),
    });
    this.attempt = Math.max(this.attempt + 1, this.safeAttempt(nextAttempt));
    this.currentEvidence = undefined;
  }

  recovered(): void {
    if (this.retryCount === 0) return;
    this.emit({ attempt: this.attempt, phase: 'recovery', outcome: 'recovered', reason: this.lastReason });
  }

  failed(error: unknown): void {
    const stopped = this.isIntentionalStop(error);
    const unsafe = !stopped && this.isUnsafeRecovery(error);
    const evidence = this.evidenceFor(error);
    const reason: ModelCliFailureReason = stopped
      ? 'intentional_stop'
      : unsafe ? 'unsafe_recovery'
        : evidence.reason === 'unknown' ? this.reasonFromTypedError(error) : evidence.reason;
    this.lastReason = reason;
    if (this.traceStarted) {
      this.emitLifecycleTrace(stopped ? 'turn_stopped' : 'turn_failed', {
        status: stopped ? 'stopped' : 'failed',
        ...(stopped ? {} : { success: false }),
        source: 'unknown',
      });
    }
    this.emit({
      attempt: this.attempt,
      phase:   stopped ? 'stop' : this.phaseFor(error),
      outcome: stopped || unsafe ? 'stopped' : 'failed',
      reason,
      ...(!stopped && !unsafe ? this.evidenceFields(evidence) : {}),
    });
  }

  private emit(fields: Omit<ModelCliDiagnosticRecord, 'timestamp' | 'cli' | 'runId'>): void {
    const timestamp = this.safeTimestamp(this.now());
    const record: ModelCliDiagnosticRecord = {
      timestamp,
      cli: this.cli,
      runId: this.runId,
      attempt: this.safeAttempt(fields.attempt),
      phase: this.safePhase(fields.phase),
      outcome: this.safeOutcome(fields.outcome),
      reason: this.safeReason(fields.reason),
      ...(this.safeStatus(fields.status) !== undefined ? { status: this.safeStatus(fields.status) } : {}),
      ...(this.safeCode(fields.code) ? { code: this.safeCode(fields.code) } : {}),
      ...(this.safeSeconds(fields.retryAfterSeconds, 24 * 60 * 60) !== undefined
        ? { retryAfterSeconds: this.safeSeconds(fields.retryAfterSeconds, 24 * 60 * 60) }
        : {}),
      ...(this.safeSeconds(fields.resetAfterSeconds, 30 * 24 * 60 * 60) !== undefined
        ? { resetAfterSeconds: this.safeSeconds(fields.resetAfterSeconds, 30 * 24 * 60 * 60) }
        : {}),
    };
    try { this.write(`[ModelCliError] ${ JSON.stringify(record) }`) } catch { /* diagnostics must never affect a CLI run */ }
  }

  private emitLifecycleTrace(
    phase: ModelCliLifecycleTracePhase,
    fields: { status?: ModelCliLifecycleTraceRecord['status']; success?: boolean; at?: number; source?: ModelCliLifecycleTraceRecord['source'] } = {},
  ): void {
    if (!this.lifecycleTraceWriter || !this.threadId) return;
    const timestamp = this.safeTimestamp(fields.at ?? this.now());
    try {
      this.lifecycleTraceWriter.record({
        threadId: this.threadId,
        ...(this.canonicalRunId ? { runId: this.canonicalRunId } : {}),
        ...(this.clientRunId ? { clientRunId: this.clientRunId } : {}),
        provider: this.cli,
        phase,
        source: fields.source ?? 'unknown',
        ...(fields.status ? { status: fields.status } : {}),
        ...(fields.success !== undefined ? { success: fields.success } : {}),
        at: timestamp,
      });
    } catch {
      // Trace writes are best-effort and must never affect a CLI run.
    }
  }

  private reduceEvidence(input: ModelCliProviderEvidence): SafeEvidence {
    const status = this.safeStatus(input.status);
    const code = this.safeCode(input.code);
    const evidence: SafeEvidence = {
      ...(status !== undefined ? { status } : {}),
      ...(code ? { code } : {}),
      ...(this.safeSeconds(input.retryAfterSeconds, 24 * 60 * 60) !== undefined
        ? { retryAfterSeconds: this.safeSeconds(input.retryAfterSeconds, 24 * 60 * 60) }
        : {}),
      ...(this.safeSeconds(input.resetAfterSeconds, 30 * 24 * 60 * 60) !== undefined
        ? { resetAfterSeconds: this.safeSeconds(input.resetAfterSeconds, 30 * 24 * 60 * 60) }
        : {}),
      reason: 'unknown',
    };
    if (status === 503 || code === 'overloaded_error' || code === 'service_unavailable') evidence.reason = 'provider_busy';
    else if (code === 'usage_limit_reached' || code === 'usage_not_included') evidence.reason = 'quota_usage';
    else if (code === 'rate_limit_exceeded' || code === 'rate_limit_error') evidence.reason = 'request_rate';
    return evidence;
  }

  private evidenceFor(error: unknown): SafeEvidence {
    const typed = this.typedEvidence(error);
    const observed = this.currentEvidence;
    const merged = this.reduceEvidence({
      status: observed?.status ?? typed?.status,
      code: observed?.code ?? typed?.code,
      retryAfterSeconds: observed?.retryAfterSeconds ?? typed?.retryAfterSeconds,
      resetAfterSeconds: observed?.resetAfterSeconds ?? typed?.resetAfterSeconds,
    });
    if (observed?.reason !== undefined && observed.reason !== 'unknown') merged.reason = observed.reason;
    else if (typed?.reason !== undefined && typed.reason !== 'unknown') merged.reason = typed.reason;
    return merged;
  }

  private typedEvidence(error: unknown): SafeEvidence | undefined {
    for (const cause of this.causeChain(error)) {
      if (!cause || typeof cause !== 'object') continue;
      const typed = cause as { status?: unknown; limitCode?: unknown; retryAfterSeconds?: unknown; resetAfterSeconds?: unknown };
      const evidence = this.reduceEvidence({
        status: typed.status,
        code: typed.limitCode,
        retryAfterSeconds: typed.retryAfterSeconds,
        resetAfterSeconds: typed.resetAfterSeconds,
      });
      if (this.hasProviderEvidence(evidence)) return evidence;
    }
    return undefined;
  }

  private evidenceFields(evidence: SafeEvidence): Pick<ModelCliDiagnosticRecord, 'status' | 'code' | 'retryAfterSeconds' | 'resetAfterSeconds'> {
    return {
      ...(evidence.status !== undefined ? { status: evidence.status } : {}),
      ...(evidence.code ? { code: evidence.code } : {}),
      ...(evidence.retryAfterSeconds !== undefined ? { retryAfterSeconds: evidence.retryAfterSeconds } : {}),
      ...(evidence.resetAfterSeconds !== undefined ? { resetAfterSeconds: evidence.resetAfterSeconds } : {}),
    };
  }

  private reasonFromTypedError(error: unknown): ModelCliFailureReason {
    for (const cause of this.causeChain(error)) {
      if (cause instanceof QuotaExceeded) return 'quota_usage';
    }
    return 'unknown';
  }

  private phaseFor(error: unknown): ModelCliFailurePhase {
    for (const cause of this.causeChain(error)) {
      if (cause instanceof CliRecoveryExhaustedError) return cause.faultKind;
      if (cause instanceof CliHandoffFailure || cause instanceof ContainerLifecycleLostError) return 'transport';
      if (cause instanceof InfrastructureFailure) return 'spawn';
      if (cause instanceof CliFaultError) {
        switch (cause.kind) {
          case 'spawn':
          case 'transport':
          case 'protocol':
          case 'process_exit':
          case 'stall':
            return cause.kind;
        }
      }
      if (cause instanceof QuotaExceeded || cause instanceof RateLimited) return 'provider';
    }
    return this.hasProviderEvidence(this.currentEvidence) ? 'provider' : 'unknown';
  }

  private isIntentionalStop(error: unknown): boolean {
    return this.causeChain(error).some(cause => cause instanceof Error && cause.name === 'AbortError');
  }

  private isUnsafeRecovery(error: unknown): boolean {
    return this.causeChain(error).some(cause => cause instanceof CliFaultError && cause.unsafeToFallback);
  }

  private causeChain(error: unknown): unknown[] {
    const result: unknown[] = [];
    let current: unknown = error;
    for (let depth = 0; current && depth < 8; depth++) {
      result.push(current);
      current = current instanceof Error ? current.cause : undefined;
    }
    return result;
  }

  private hasProviderEvidence(evidence: SafeEvidence | undefined): boolean {
    return !!evidence && (evidence.status !== undefined || evidence.code !== undefined || evidence.retryAfterSeconds !== undefined || evidence.resetAfterSeconds !== undefined);
  }

  private safeTimestamp(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  }

  private safeAttempt(value: unknown): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 99 ? value : 0;
  }

  private safeStatus(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
  }

  private safeSeconds(value: unknown, max: number): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.min(Math.ceil(value), max) : undefined;
  }

  private safeCode(value: unknown): ModelCliProviderCode | undefined {
    switch (value) {
      case 'rate_limit_exceeded':
      case 'rate_limit_error':
      case 'usage_limit_reached':
      case 'usage_not_included':
      case 'overloaded_error':
      case 'service_unavailable':
        return value;
      default:
        return undefined;
    }
  }

  private safePhase(value: unknown): ModelCliFailurePhase {
    switch (value) {
      case 'spawn':
      case 'transport':
      case 'protocol':
      case 'process_exit':
      case 'stall':
      case 'provider':
      case 'unknown':
      case 'recovery':
      case 'stop':
        return value;
      default:
        return 'unknown';
    }
  }

  private safeOutcome(value: unknown): ModelCliFailureOutcome {
    return value === 'retrying' || value === 'recovered' || value === 'failed' || value === 'stopped' ? value : 'failed';
  }

  private safeReason(value: unknown): ModelCliFailureReason {
    return value === 'request_rate' || value === 'quota_usage' || value === 'provider_busy' || value === 'intentional_stop' || value === 'unsafe_recovery' || value === 'unknown'
      ? value
      : 'unknown';
  }
}
