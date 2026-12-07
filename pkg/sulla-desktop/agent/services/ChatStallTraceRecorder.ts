// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationEvent } from './SullaLogger';
import { createHash } from 'node:crypto';

export type ChatStallTracePhase =
  | 'stall_enter' | 'stall_clear' | 'stop_snapshot'
  | 'process_started' | 'runtime_exec_started'
  | 'turn_started' | 'turn_completed' | 'turn_failed' | 'turn_stopped' | 'turn_timed_out' | 'turn_disconnected'
  | 'tool_started' | 'executor_completed' | 'result_queued' | 'ui_result_sent' | 'ui_result_not_sent'
  | 'provider_handoff_started' | 'model_activity' | 'cli_receipt' | 'provider_ack_unknown'
  | 'retrying' | 'process_exit' | 'runtime_exec_exit' | 'disconnected' | 'timeout' | 'result_sent' | 'result_not_sent';

export type ChatStallTraceIndicator = 'bubble' | 'glow';
export type ChatStallTraceSource =
  | 'timer' | 'root_turn' | 'chat_activity' | 'tool_start' | 'tool_result' | 'stream'
  | 'agent_activity' | 'user_stop' | 'backend_stop' | 'provider_stream' | 'cli_output' | 'runtime_exec' | 'unknown';
export type ChatStallTraceProvider = 'codex' | 'claude-code' | 'cursor' | 'opencode' | 'api' | 'unknown';

/** Only bounded identifiers, enums and times cross into the local conversation log. */
export interface ChatStallTraceInput {
  threadId: unknown;
  clientRunId?: unknown;
  runId?: unknown;
  callId?: unknown;
  phase: unknown;
  indicator?: unknown;
  transition?: unknown;
  source?: unknown;
  activitySource?: unknown;
  provider?: unknown;
  success?: unknown;
  status?: unknown;
  quietMs?: unknown;
  lastActivityAt?: unknown;
  at?: unknown;
}

export type ChatStallTraceFields = Omit<ChatStallTraceInput, 'threadId' | 'runId' | 'clientRunId'>;

export interface ChatStallTraceWriter {
  write(threadId: string, event: ConversationEvent): boolean;
}

export type ChatStallTraceResult = 'written' | 'duplicate' | 'invalid' | 'capped' | 'failed';

/**
 * A privacy-bounded adapter into the existing thread-scoped SullaLogger JSONL.
 * State is instance-local and capped so repeated renderer updates or noisy
 * providers cannot grow memory or produce unbounded diagnostics.
 */
export class ChatStallTraceRecorder {
  static readonly maxRememberedEvents = 4096;
  static readonly maxRunEvents = 512;
  static readonly terminalEventReserve = 32;
  static readonly maxRememberedRuns = 256;

  private readonly phases = new Set<ChatStallTracePhase>([
    'stall_enter', 'stall_clear', 'stop_snapshot',
    'process_started', 'runtime_exec_started',
    'turn_started', 'turn_completed', 'turn_failed', 'turn_stopped', 'turn_timed_out', 'turn_disconnected',
    'tool_started', 'executor_completed', 'result_queued', 'ui_result_sent', 'ui_result_not_sent',
    'provider_handoff_started', 'model_activity', 'cli_receipt', 'provider_ack_unknown',
    'retrying', 'process_exit', 'runtime_exec_exit', 'disconnected', 'timeout', 'result_sent', 'result_not_sent',
  ]);
  private readonly sources = new Set<ChatStallTraceSource>([
    'timer', 'root_turn', 'chat_activity', 'tool_start', 'tool_result', 'stream',
    'agent_activity', 'user_stop', 'backend_stop', 'provider_stream', 'cli_output', 'runtime_exec', 'unknown',
  ]);
  private readonly providers = new Set<ChatStallTraceProvider>(['codex', 'claude-code', 'cursor', 'opencode', 'api', 'unknown']);
  private readonly indicators = new Set<ChatStallTraceIndicator>(['bubble', 'glow']);
  private readonly transitions = new Set(['entered', 'cleared']);
  private readonly seen = new Map<string, true>();
  private readonly runCounts = new Map<string, number>();
  private readonly terminalPhases = new Set<ChatStallTracePhase>([
    'stall_enter', 'stall_clear', 'stop_snapshot', 'turn_completed', 'turn_failed', 'turn_stopped',
    'turn_timed_out', 'turn_disconnected', 'process_exit', 'runtime_exec_exit', 'disconnected', 'timeout', 'retrying',
  ]);

  constructor(
    private readonly writer: ChatStallTraceWriter,
    private readonly now: () => number = () => Date.now(),
  ) {}

  record(input: ChatStallTraceInput, resolvedRunId?: unknown): ChatStallTraceResult {
    const threadId = this.safeThreadId(input?.threadId);
    const phase = this.safePhase(input?.phase);
    if (!threadId || !phase) return 'invalid';

    // Renderer- and provider-owned opaque identifiers are never persisted as-is.
    // Hash at the recorder boundary so content accidentally passed as an ID cannot
    // escape into logs, while equal IDs still correlate across process boundaries.
    const runId = this.deriveId(resolvedRunId ?? input.runId);
    const clientRunId = this.deriveId(input.clientRunId);
    const callId = this.deriveId(input.callId);
    const hashedThreadId = this.deriveId(threadId)!;

    const now = this.safeTimestamp(this.now(), Number.POSITIVE_INFINITY);
    if (now === undefined) return 'invalid';
    const at = this.safeTimestamp(input.at, now) ?? now;
    const indicator = this.enumValue(input.indicator, this.indicators);
    const transition = this.enumValue(input.transition, this.transitions);
    if ((phase === 'stall_enter' || phase === 'stall_clear') && (!indicator || !transition)) return 'invalid';

    const identity = runId ?? clientRunId ?? 'unknown';
    const runKey = `${hashedThreadId}:${identity}`;
    const source = this.enumValue(input.source, this.sources);
    const activitySource = this.enumValue(input.activitySource, this.sources);
    const provider = this.enumValue(input.provider, this.providers);
    if ((phase === 'runtime_exec_started' || phase === 'runtime_exec_exit') && source !== 'runtime_exec') return 'invalid';
    const success = typeof input.success === 'boolean' ? input.success : undefined;
    const status = this.safeStatus(input.status);
    const quietMs = this.safeDuration(input.quietMs);
    const lastActivityAt = this.safeTimestamp(input.lastActivityAt);
    const eventId = this.defaultEventId({
      threadId: hashedThreadId, runId, clientRunId, callId, phase, indicator, transition,
      source, activitySource, provider, success, status, quietMs, lastActivityAt, at,
    });
    const seenKey = `${hashedThreadId}:${eventId}`;
    if (this.seen.has(seenKey)) return 'duplicate';
    const runCount = this.runCounts.get(runKey) ?? 0;
    const ordinaryLimit = ChatStallTraceRecorder.maxRunEvents - ChatStallTraceRecorder.terminalEventReserve;
    if (runCount >= ChatStallTraceRecorder.maxRunEvents
      || (!this.terminalPhases.has(phase) && runCount >= ordinaryLimit)) return 'capped';

    const event: ConversationEvent = {
      type: 'chat_stall_trace',
      schemaVersion: 1,
      ts: new Date(at).toISOString(),
      phase,
      threadId: hashedThreadId,
      runId: runId ?? null,
      clientRunId: clientRunId ?? null,
      ...(callId ? { callId } : {}),
      eventId,
      ...(indicator ? { indicator } : {}),
      ...(transition ? { transition } : {}),
      ...(source ? { source } : {}),
      ...(activitySource ? { activitySource } : {}),
      ...(provider ? { provider } : {}),
      ...(success !== undefined ? { success } : {}),
      ...(status ? { status } : {}),
      ...(quietMs !== undefined ? { quietMs } : {}),
      ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
      cliReceipt: phase === 'cli_receipt' ? 'observed' : 'unknown',
      providerAck: 'unknown',
    };

    let written = false;
    try { written = this.writer.write(threadId, event) } catch { written = false }
    if (!written) return 'failed';
    this.remember(this.seen, seenKey, ChatStallTraceRecorder.maxRememberedEvents);
    this.remember(this.runCounts, runKey, ChatStallTraceRecorder.maxRememberedRuns, (count = 0) => count + 1);
    return 'written';
  }

  private safeThreadId(value: unknown): string | undefined {
    // Thread IDs originate from the app's canonical generators. Do not let an
    // arbitrary renderer/provider string choose a log filename.
    if (typeof value !== 'string' || value.length > 100) return undefined;
    return /^(?:thread_[0-9]{1,16}_[a-z0-9]{1,16}|t_[a-z0-9]{1,16}_[a-z0-9]{1,16}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/i.test(value)
      ? value : undefined;
  }

  private deriveId(value: unknown): string | undefined {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512) return undefined;
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }

  private safePhase(value: unknown): ChatStallTracePhase | undefined {
    return typeof value === 'string' && this.phases.has(value as ChatStallTracePhase) ? value as ChatStallTracePhase : undefined;
  }

  private enumValue<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | undefined {
    return typeof value === 'string' && allowed.has(value as T) ? value as T : undefined;
  }

  private safeStatus(value: unknown): string | undefined {
    return typeof value === 'string' && /^(started|completed|failed|stopped|cancelled|timeout|disconnected|ok|error|unknown)$/.test(value)
      ? value : undefined;
  }

  private safeDuration(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 24 * 60 * 60_000
      ? Math.trunc(value) : undefined;
  }

  private safeTimestamp(value: unknown, now = this.now()): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= now + 60_000
      ? Math.trunc(value) : undefined;
  }

  private defaultEventId(input: {
    threadId: string; runId?: string; clientRunId?: string; callId?: string; phase: string;
    indicator?: string; transition?: string; source?: string; activitySource?: string; provider?: string;
    success?: boolean; status?: string; quietMs?: number; lastActivityAt?: number; at: number;
  }): string {
    // UI transitions with a stable last-activity time dedupe across tabs and renderer reloads.
    // Other events use their timestamp as the final discriminator.
    const discriminator = input.lastActivityAt ?? input.at;
    const isIndicatorTransition = input.phase === 'stall_enter' || input.phase === 'stall_clear';
    const stable = isIndicatorTransition
      ? [input.threadId, input.runId ?? '-', input.clientRunId ?? '-', input.phase, input.indicator ?? '-', input.transition ?? '-', input.callId ?? '-', input.source ?? '-', input.activitySource ?? '-', discriminator].join('\0')
      : [input.threadId, input.runId ?? '-', input.clientRunId ?? '-', input.phase, input.indicator ?? '-', input.transition ?? '-', input.callId ?? '-', input.source ?? '-', input.activitySource ?? '-', input.provider ?? '-', input.success === undefined ? '-' : String(input.success), input.status ?? '-', input.quietMs ?? '-', input.lastActivityAt ?? '-', input.at].join('\0');
    return createHash('sha256').update(stable, 'utf8').digest('hex');
  }

  private remember<T>(map: Map<string, T>, key: string, limit: number, value?: (previous: T | undefined) => T): void {
    const previous = map.get(key);
    if (previous !== undefined) map.delete(key);
    map.set(key, value ? value(previous) : true as T);
    while (map.size > limit) map.delete(map.keys().next().value as string);
  }
}
