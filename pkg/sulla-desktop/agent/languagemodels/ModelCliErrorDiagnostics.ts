// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { CliFaultError, CliHandoffFailure, CliRecoveryExhaustedError, ContainerLifecycleLostError } from './cliFaultRecovery';
import { QuotaExceeded, RateLimited } from './failures';
import { InfrastructureFailure } from './providerRecovery';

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

type BridgeRunScope = 'guest' | 'container';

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

type DiagnosticWriter = (line: string) => void;
type Clock = () => number;
type RunIdFactory = () => string;

/** Creates one privacy-safe recorder per high-level CLI execution. */
export class ModelCliErrorDiagnostics {
  constructor(
    private readonly write: DiagnosticWriter,
    private readonly now: Clock = () => Date.now(),
    private readonly createRunId: RunIdFactory = () => randomUUID(),
  ) {}

  start(cli: ModelCliId, bridgeRunId?: unknown): ModelCliDiagnosticRun {
    const safeCli = this.safeCli(cli);
    let candidate: string;
    try { candidate = this.createRunId() } catch { candidate = '' }
    const runId = this.safeRunId(candidate) ?? randomUUID();
    return new ModelCliDiagnosticRun(safeCli, runId, this.write, this.now, this.safeRunId(bridgeRunId));
  }

  /**
   * Resolve the bridge's existing trusted turn correlation for this runtime.
   * Guest bridge leases prefer turn timing; reusable container leases prefer
   * the active job's metadata run id. The returned token is never free text.
   */
  bridgeRunIdForState(state: unknown, scope: BridgeRunScope): string | undefined {
    if (!state || typeof state !== 'object') return undefined;
    const value = state as { metadata?: { runId?: unknown }; __turnTiming?: { runId?: unknown } };
    const candidates = scope === 'container'
      ? [value.metadata?.runId, value.__turnTiming?.runId]
      : [value.__turnTiming?.runId, value.metadata?.runId];
    return candidates.map(candidate => this.safeRunId(candidate)).find((candidate): candidate is string => !!candidate);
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

  constructor(
    private readonly cli: ModelCliId,
    readonly runId: string,
    private readonly write: DiagnosticWriter,
    private readonly now: Clock,
    private readonly expectedBridgeRunId?: string,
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
  }

  /** Accepts only typed fields; message/reason/body text is deliberately ignored. */
  observeProviderEvidence(input: ModelCliProviderEvidence): void {
    this.currentEvidence = this.reduceEvidence(input);
  }

  /** Bridge messages are pod-wide; only accept evidence scoped to this run. */
  observeBridgeProviderEvidence(input: ModelCliProviderEvidence, bridgeRunId: unknown): void {
    if (!this.expectedBridgeRunId || this.safeBridgeRunId(bridgeRunId) !== this.expectedBridgeRunId) return;
    this.observeProviderEvidence(input);
  }

  retry(error: unknown, nextAttempt?: number): void {
    const evidence = this.evidenceFor(error);
    const reason = evidence.reason === 'unknown' ? this.reasonFromTypedError(error) : evidence.reason;
    this.lastReason = reason;
    this.retryCount++;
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

  private safeBridgeRunId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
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
