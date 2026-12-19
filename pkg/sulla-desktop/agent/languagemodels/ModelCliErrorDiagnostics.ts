// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { ProviderBridgeRunCorrelation } from './ProviderBridgeRunCorrelation';
import { ModelCliDiagnosticRun } from './ModelCliDiagnosticRun';
import { ModelCliQuotaGateService } from './quota/ModelCliQuotaGateService';

export { ModelCliDiagnosticRun };

export type ModelCliId = 'codex' | 'claude-code' | 'cursor' | 'opencode' | 'antigravity' | 'unknown';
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
  source?: string;
  /** Exit code of the provider process, when a failed attempt's process exited. */
  exitCode?: number;
  signal?: string;
  /** Last stderr lines of that process (bounded, secrets masked; see CliExitEvidence). */
  stderrTail?: string;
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
    private readonly quotaGate = new ModelCliQuotaGateService(),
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
    let source: string | undefined;
    try {
      const traceState = state && typeof state === 'object'
        ? state as {
          __turnTiming?: { runId?: unknown };
          metadata?: { conversationId?: unknown; threadId?: unknown; runId?: unknown; clientRunId?: unknown; isSubAgent?: unknown; source?: unknown; wakeSource?: unknown; inputSource?: unknown };
        }
        : undefined;
      const metadata = traceState?.metadata;
      threadId = typeof metadata?.conversationId === 'string' ? metadata.conversationId
        : typeof metadata?.threadId === 'string' ? metadata.threadId : undefined;
      canonicalRunId = this.safeRunId(traceState?.__turnTiming?.runId) ?? this.safeRunId(metadata?.runId);
      clientRunId = metadata?.isSubAgent === true || typeof metadata?.clientRunId !== 'string'
        ? undefined
        : metadata.clientRunId;
      source = this.safeSource(metadata?.source) ?? this.safeSource(metadata?.wakeSource) ?? this.safeSource(metadata?.inputSource);
    } catch {
      // An unusual state object must not prevent a CLI run from starting.
    }
    return new ModelCliDiagnosticRun(
      safeCli,
      runId,
      this.write,
      this.now,
      bridgeCorrelation,
      this.lifecycleTraceWriter,
      threadId,
      canonicalRunId,
      clientRunId,
      this.quotaGate,
      state,
      source,
      this.quotaGate.resolveAccountKey(safeCli, state),
    );
  }

  private safeCli(value: unknown): ModelCliId {
    switch (value) {
      case 'codex':
      case 'claude-code':
      case 'cursor':
      case 'opencode':
      case 'antigravity':
        return value;
      default:
        return 'unknown';
    }
  }

  private safeRunId(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : undefined;
  }

  private safeSource(value: unknown): string | undefined {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(value) ? value : undefined;
  }
}
