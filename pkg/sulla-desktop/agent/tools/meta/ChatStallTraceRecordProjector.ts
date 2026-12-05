// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

type ChatStallTracePhase =
  | 'stall_enter' | 'stall_clear' | 'stop_snapshot'
  | 'process_started' | 'runtime_exec_started'
  | 'turn_started' | 'turn_completed' | 'turn_failed' | 'turn_stopped' | 'turn_timed_out' | 'turn_disconnected'
  | 'tool_started' | 'executor_completed' | 'result_queued' | 'ui_result_sent' | 'ui_result_not_sent'
  | 'provider_handoff_started' | 'model_activity' | 'cli_receipt' | 'provider_ack_unknown'
  | 'retrying' | 'process_exit' | 'runtime_exec_exit' | 'disconnected' | 'timeout' | 'result_sent' | 'result_not_sent';

export interface ChatStallTraceProjection {
  ts: string;
  eventId: string;
  threadId: string;
  runId?: string | null;
  clientRunId?: string | null;
  callId?: string | null;
  phase: ChatStallTracePhase;
  indicator?: 'bubble' | 'glow';
  transition?: 'entered' | 'cleared';
  source?: string;
  activitySource?: string;
  provider?: string;
  success?: boolean;
  status?: string;
  quietMs?: number;
  lastActivityAt?: number;
  cliReceipt?: 'observed' | 'unknown';
  providerAck?: 'unknown';
}

export interface ChatStallTraceEpisode {
  eventId: string;
  threadId: string;
  runId?: string | null;
  clientRunId?: string | null;
  indicator: 'bubble' | 'glow';
  startedAt: string;
  quietMs?: number;
  lastActivityAt?: number;
  clearEventId?: string;
  clearedAt?: string;
}

export interface SearchConversationLogsDependencies {
  resolveLogsDir: () => string;
  getFileAssociations: (threadId: string) => Promise<{ log_file: string | null }>;
}

const DEFAULT_DEPENDENCIES: SearchConversationLogsDependencies = {
  resolveLogsDir: () => resolveSullaLogsDir(),
  getFileAssociations: threadId => ConversationHistoryModel.getFileAssociations(threadId),
};

/** Validates the on-disk trace contract and emits only an explicit metadata projection. */
export class ChatStallTraceRecordProjector {
  private readonly allowedKeys = new Set([
    'type', 'schemaVersion', 'ts', 'eventId', 'threadId', 'runId', 'clientRunId', 'callId', 'phase',
    'indicator', 'transition', 'source', 'activitySource', 'provider', 'success', 'status', 'quietMs',
    'lastActivityAt', 'cliReceipt', 'providerAck',
  ]);
  private readonly phases = new Set<ChatStallTracePhase>([
    'stall_enter', 'stall_clear', 'stop_snapshot',
    'process_started', 'runtime_exec_started',
    'turn_started', 'turn_completed', 'turn_failed', 'turn_stopped', 'turn_timed_out', 'turn_disconnected',
    'tool_started', 'executor_completed', 'result_queued', 'ui_result_sent', 'ui_result_not_sent',
    'provider_handoff_started', 'model_activity', 'cli_receipt', 'provider_ack_unknown',
    'retrying', 'process_exit', 'runtime_exec_exit', 'disconnected', 'timeout', 'result_sent', 'result_not_sent',
  ]);
  private readonly sources = new Set([
    'timer', 'root_turn', 'chat_activity', 'tool_start', 'tool_result', 'stream',
    'agent_activity', 'user_stop', 'backend_stop', 'provider_stream', 'cli_output', 'runtime_exec', 'unknown',
  ]);
  private readonly providers = new Set(['codex', 'claude-code', 'cursor', 'opencode', 'api', 'unknown']);
  private readonly statuses = new Set(['started', 'completed', 'failed', 'stopped', 'cancelled', 'timeout', 'disconnected', 'ok', 'error', 'unknown']);
  private readonly receipts = new Set<'observed' | 'unknown'>(['observed', 'unknown']);
  private readonly providerAcks = new Set<'unknown'>(['unknown']);

  project(value: unknown, filename: string, requestedThreadId?: string): ChatStallTraceProjection | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    if (Object.keys(row).some(key => !this.allowedKeys.has(key))) return undefined;
    if (row.type !== 'chat_stall_trace' || row.schemaVersion !== 1) return undefined;
    if (!('cliReceipt' in row) || !('providerAck' in row)) return undefined;

    const threadId = this.digestIdentifier(row.threadId);
    const eventId = this.digestIdentifier(row.eventId);
    const phase = typeof row.phase === 'string' && this.phases.has(row.phase as ChatStallTracePhase)
      ? row.phase as ChatStallTracePhase : undefined;
    const ts = this.isoTimestamp(row.ts);
    const fileThreadId = filename.startsWith('conv_') && filename.endsWith('.jsonl')
      ? filename.slice('conv_'.length, -'.jsonl'.length) : '';
    const canonicalThreadId = this.canonicalThreadIdentity(fileThreadId);
    const expectedThreadDigest = canonicalThreadId ? this.hashIdentifier(canonicalThreadId) : undefined;
    const requestedFileMatches = !requestedThreadId || sanitizeConversationLogId(requestedThreadId) === fileThreadId;
    if (!threadId || !eventId || !phase || !ts || !expectedThreadDigest || threadId !== expectedThreadDigest || !requestedFileMatches) {
      return undefined;
    }

    const runId = this.optionalIdentifier(row, 'runId');
    const clientRunId = this.optionalIdentifier(row, 'clientRunId');
    if (runId === false || clientRunId === false) return undefined;
    const callId = this.optionalIdentifier(row, 'callId');
    if (callId === false) return undefined;

    const indicator = this.enumValue(row, 'indicator', ['bubble', 'glow'] as const);
    const transition = this.enumValue(row, 'transition', ['entered', 'cleared'] as const);
    if (indicator === false || transition === false) return undefined;
    if ((phase === 'stall_enter' && (indicator === undefined || transition !== 'entered')) ||
      (phase === 'stall_clear' && (indicator === undefined || transition !== 'cleared'))) return undefined;

    const source = this.stringEnum(row, 'source', this.sources);
    const activitySource = this.stringEnum(row, 'activitySource', this.sources);
    const provider = this.stringEnum(row, 'provider', this.providers);
    const status = this.stringEnum(row, 'status', this.statuses);
    const cliReceipt = this.stringEnum(row, 'cliReceipt', this.receipts);
    const providerAck = this.stringEnum(row, 'providerAck', this.providerAcks);
    if (source === false || activitySource === false || provider === false || status === false || cliReceipt === false || providerAck === false) {
      return undefined;
    }
    if ((phase === 'runtime_exec_started' || phase === 'runtime_exec_exit') && source !== 'runtime_exec') return undefined;
    if ((phase === 'cli_receipt') !== (cliReceipt === 'observed')) return undefined;
    if (row.success !== undefined && typeof row.success !== 'boolean') return undefined;

    const quietMs = this.boundedInteger(row, 'quietMs', 24 * 60 * 60_000);
    const lastActivityAt = this.boundedInteger(row, 'lastActivityAt', Number.MAX_SAFE_INTEGER, 1);
    if (quietMs === false || lastActivityAt === false) return undefined;
    if (typeof lastActivityAt === 'number' && lastActivityAt > Date.parse(ts) + 60_000) return undefined;

    return {
      ts,
      eventId,
      threadId,
      ...(runId !== undefined ? { runId } : {}),
      ...(clientRunId !== undefined ? { clientRunId } : {}),
      ...(callId !== undefined ? { callId } : {}),
      phase,
      ...(indicator !== undefined ? { indicator } : {}),
      ...(transition !== undefined ? { transition } : {}),
      ...(source !== undefined ? { source } : {}),
      ...(activitySource !== undefined ? { activitySource } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(row.success !== undefined ? { success: row.success } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(quietMs !== undefined ? { quietMs } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      ...(cliReceipt !== undefined ? { cliReceipt } : {}),
      ...(providerAck !== undefined ? { providerAck } : {}),
    };
  }

  private canonicalThreadIdentity(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length > 100) return undefined;
    // SullaLogger.resolveJsonlPath replaces invalid characters but preserves UUID case;
    // hash the exact canonical basename spelling that the writer used.
    const canonical = /^(?:thread_[0-9]{1,16}_[a-z0-9]{1,16}|t_[a-z0-9]{1,16}_[a-z0-9]{1,16}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(value)
      ? value : undefined;
    return canonical && sanitizeConversationLogId(canonical) === canonical ? canonical : undefined;
  }

  private digestIdentifier(value: unknown): string | undefined {
    return typeof value === 'string' && value.length === 64 && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
  }

  private hashIdentifier(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private optionalIdentifier(row: Record<string, unknown>, key: string): string | null | undefined | false {
    if (!(key in row)) return undefined;
    if (row[key] === null) return null;
    return this.digestIdentifier(row[key]) ?? false;
  }

  private isoTimestamp(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const millis = Date.parse(value);
    if (!Number.isFinite(millis)) return undefined;
    try { return new Date(millis).toISOString() === value ? value : undefined } catch { return undefined }
  }

  private enumValue<T extends string>(row: Record<string, unknown>, key: string, values: readonly T[]): T | undefined | false {
    if (!(key in row)) return undefined;
    return typeof row[key] === 'string' && values.includes(row[key] as T) ? row[key] as T : false;
  }

  private stringEnum<T extends string>(row: Record<string, unknown>, key: string, values: ReadonlySet<T>): T | undefined | false {
    if (!(key in row)) return undefined;
    return typeof row[key] === 'string' && values.has(row[key] as T) ? row[key] as T : false;
  }

  private boundedInteger(row: Record<string, unknown>, key: string, max: number, min = 0): number | undefined | false {
    if (!(key in row)) return undefined;
    const value = row[key];
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : false;
  }
}

// Matches the sanitization SullaLogger applies when building filenames
// (resolveFilePath / resolveJsonlPath in SullaLogger.ts) — must stay in
// sync with that logic or thread-id lookups silently miss.

export function sanitizeConversationLogId(id: string): string {
  return id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 200);
}
