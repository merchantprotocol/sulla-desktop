// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import WebSocket from 'ws';

import type {
  RelayEnvelope, RelayError, RelayToolCallEnvelope, RelayToolCallProgressEnvelope,
  RelayToolExecutionContext, RelayToolResult, RelayToolResultAckEnvelope,
} from './relayProtocol.js';
import {
  RELAY_RESULT_OUTBOX_ERROR_RESERVE_BYTES, RELAY_RESULT_OUTBOX_MAX_BYTES,
  RELAY_RESULT_OUTBOX_MAX_ENTRIES, RELAY_TOOL_RESULT_MAX_BYTES,
} from './relayProtocol.js';
import {
  HUMAN_WAIT_HEARTBEAT_MS,
  HumanWaitAwareDeadline,
  type HumanWaitScope,
} from '../../../packages/runtime-protocol/src/humanWaitHeartbeat.js';
import { ToolDeadlinePolicy } from '../../../packages/runtime-protocol/src/toolDeadlinePolicy.js';
import { LateToolResultStore, type LateToolResult } from './LateToolResultStore.js';

const BASE_RECONNECT_MS = 1_000;
const MAX_RECONNECT_MS = 60_000;
const RESULT_RETRY_MS = 5_000;
const LATE_RESULT_WINDOW_MS = 10 * 60_000;
const MAX_DEADLINE_MS = new ToolDeadlinePolicy().maxDeadlineMs;
const ERROR_RESERVE_BYTES = RELAY_RESULT_OUTBOX_ERROR_RESERVE_BYTES;

export interface RelayToolExecuteContext {
  localToolSession?: string;
  humanWaitScope?:   HumanWaitScope;
}

export interface RelayToolTunnelOptions {
  relayUrl:      string;
  deviceToken:   string | (() => string | Promise<string>);
  deviceId:      () => Promise<string>;
  currentUserId: () => Promise<string>;
  execute:       (
    ctx: RelayToolExecutionContext,
    category: string,
    tool: string,
    args: unknown,
    signal: AbortSignal,
    context?: RelayToolExecuteContext,
  ) => Promise<RelayToolResult>;
  operationTypes?: (category: string, tool: string) => readonly string[];
  lateResults?:    LateToolResultStore;
  createSocket?: (url: string, token: string) => WebSocket;
  log?:          Pick<Console, 'log' | 'warn' | 'error'>;
}

interface QueuedResult {
  envelope: RelayEnvelope;
  bytes: number;
  lastSentAt: number;
}

interface ActiveCall {
  controller:         AbortController;
  deadline:           HumanWaitAwareDeadline;
  deviceId:           string;
  requestFingerprint: string;
  startedAt:          number;
  delay:              number;
  timedOut:           boolean;
  timedOutAt:         number | null;
  cancelled:          boolean;
  expired:            boolean;
  settled:            boolean;
  humanWaitDepth:     number;
  heartbeatTimer:     ReturnType<typeof setInterval> | null;
  expiryTimer:        ReturnType<typeof setTimeout> | null;
}

export function validateRelayToolCallUser(ctx: RelayToolExecutionContext, ownUserId: string): RelayError | null {
  if (!ownUserId || ctx.sub !== ownUserId) {
    return { code: 'FORBIDDEN', message: 'Tool call user does not own this Desktop' };
  }
  return null;
}

function byteLength(value: unknown): number {
  try {
    const encoded = JSON.stringify(value);
    return Buffer.byteLength(encoded === undefined ? '' : encoded, 'utf8');
  } catch { return Number.POSITIVE_INFINITY }
}

function compactError(code: RelayError['code'], message: string): RelayError {
  return { code, message };
}

/** True when a rejection is the deadline abort itself, not a later tool failure. Message text is not a signal. */
function isDeadlineCancellation(cause: unknown, signal: AbortSignal): boolean {
  return signal.aborted && !!cause && typeof cause === 'object' && (cause as { name?: unknown }).name === 'AbortError';
}

export class RelayToolTunnel {
  private readonly deadlinePolicy = new ToolDeadlinePolicy();
  private readonly lateResults: LateToolResultStore;
  private socket:         WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private resultRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectMs = BASE_RECONNECT_MS;
  private running = false;
  private calls = new Map<string, ActiveCall>();
  private readonly offers = new Map<string, RelayToolCallEnvelope>();
  /** Desktop-monotonic send time lets execute grants age across their entire round trip. */
  private readonly pendingClaims = new Map<string, number>();
  private readonly outbox = new Map<string, QueuedResult>();
  private outboxBytes = 0;

  constructor(private readonly options: RelayToolTunnelOptions) {
    this.lateResults = options.lateResults ?? new LateToolResultStore();
  }

  getLateResult(requestId: string): LateToolResult | undefined { return this.lateResults.get(requestId) }

  start(): void {
    if (this.running || !this.options.relayUrl || !this.options.deviceToken) return;
    this.running = true;
    this.connect().catch(error => this.options.log?.warn('[RelayToolTunnel] Connection failed:', error));
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.resultRetryTimer) clearTimeout(this.resultRetryTimer);
    this.reconnectTimer = null;
    this.resultRetryTimer = null;
    for (const call of this.calls.values()) {
      call.cancelled = true;
      call.expired = true;
      if (call.heartbeatTimer) {
        clearInterval(call.heartbeatTimer);
        call.heartbeatTimer = null;
      }
      if (call.expiryTimer) {
        clearTimeout(call.expiryTimer);
        call.expiryTimer = null;
      }
      call.deadline.dispose();
      call.controller.abort();
    }
    this.calls.clear();
    this.offers.clear();
    this.pendingClaims.clear();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private async connect(): Promise<void> {
    if (!this.running) return;
    try {
      const deviceId = await this.options.deviceId();
      const deviceToken = typeof this.options.deviceToken === 'function'
        ? await this.options.deviceToken()
        : this.options.deviceToken;
      const base = this.options.relayUrl.replace(/^http/, 'ws').replace(/\/$/, '');
      const url = `${ base }/v1/tunnel?deviceId=${ encodeURIComponent(deviceId) }`;
      const socket = this.options.createSocket?.(url, deviceToken) ?? new WebSocket(url, {
        headers: { Authorization: `Bearer ${ deviceToken }` },
      });
      this.socket = socket;
      socket.on('open', () => {
        this.reconnectMs = BASE_RECONNECT_MS;
        this.options.log?.log(`[RelayToolTunnel] Connected as device ${ deviceId }`);
        this.flushOutbox();
        this.flushClaims();
        this.flushHumanWaitHeartbeats();
      });
      socket.on('message', data => {
        this.handleMessage(String(data)).catch(error => this.options.log?.warn('[RelayToolTunnel] Message failed:', error));
      });
      socket.on('close', () => this.disconnected(socket));
      socket.on('error', () => this.disconnected(socket));
    } catch (error) {
      this.options.log?.warn('[RelayToolTunnel] Connection failed:', error);
      this.scheduleReconnect();
    }
  }

  private disconnected(socket: WebSocket): void {
    if (this.socket !== socket) return;
    this.socket = null;
    if (this.resultRetryTimer) clearTimeout(this.resultRetryTimer);
    this.resultRetryTimer = null;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(this.reconnectMs * 2, MAX_RECONNECT_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(error => this.options.log?.warn('[RelayToolTunnel] Connection failed:', error));
    }, delay + Math.floor(Math.random() * Math.min(1_000, delay / 4)));
  }

  /** Test seam is also the only application-message entry point from the relay. */
  async handleMessage(raw: string): Promise<void> {
    let envelope: RelayEnvelope;
    try { envelope = JSON.parse(raw) as RelayEnvelope } catch { return }
    if (envelope.type === 'tool-result-ack') {
      this.acknowledge(envelope);
      return;
    }
    if (envelope.type !== 'tool-call') return;
    const call = envelope;
    const localToolSession = call.action === 'execute' ? call.localToolSession : undefined;
    delete call.localToolSession;
    if (call.action === 'cancel') {
      this.offers.delete(call.requestId);
      this.pendingClaims.delete(call.requestId);
      this.cancel(call.requestId);
      return;
    }
    if (call.action === 'offer') {
      const error = await this.validateCall(call, false);
      if (error) {
        this.enqueueResult({
          type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
          requestFingerprint: call.requestFingerprint, resultRevision: 1, error,
        });
        return;
      }
      if (this.calls.has(call.requestId) || this.outbox.has(call.requestId)) {
        this.flushOutbox();
        return;
      }
      this.offers.set(call.requestId, call);
      this.flushClaims();
      return;
    }
    const claimSentAt = this.pendingClaims.get(call.requestId);
    if (!this.offers.has(call.requestId) || claimSentAt === undefined) return;
    const error = await this.validateCall(call, true);
    if (error) {
      this.offers.delete(call.requestId);
      this.pendingClaims.delete(call.requestId);
      this.enqueueResult({
        type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
        requestFingerprint: call.requestFingerprint, resultRevision: 1, error,
      });
      return;
    }
    this.offers.delete(call.requestId);
    this.pendingClaims.delete(call.requestId);
    // Redis-backed relay idempotency normally prevents duplicate dispatches. This
    // local fence protects against reordered bus deliveries and overlapping sockets.
    if (this.calls.has(call.requestId) || this.outbox.has(call.requestId)) {
      this.flushOutbox();
      return;
    }

    // remainingMs is stamped from Redis PTTL when the claim reaches the relay.
    // Subtract the full Desktop-monotonic claim round trip, including response transit,
    // so a delayed grant cannot renew an already-expired request lease.
    const claimRoundTripMs = Math.max(0, Math.ceil(performance.now() - claimSentAt));
    const delay = Math.min(MAX_DEADLINE_MS, call.remainingMs! - claimRoundTripMs);
    if (delay <= 0) {
      this.enqueueResult({
        type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
        requestFingerprint: call.requestFingerprint, resultRevision: 1,
        error: {
          code: 'DEADLINE_EXCEEDED', message: 'The relay lease expired while its execution grant was in transit',
          details: { sideEffectUnknown: false, claimRoundTripMs },
        },
      });
      return;
    }
    const deadline = new HumanWaitAwareDeadline(delay);
    const active: ActiveCall = {
      controller:         new AbortController(),
      deadline,
      deviceId:           call.deviceId,
      requestFingerprint: call.requestFingerprint!,
      startedAt:          performance.now(),
      delay,
      timedOut:           false,
      timedOutAt:         null,
      cancelled:          false,
      expired:            false,
      settled:            false,
      humanWaitDepth:     0,
      heartbeatTimer:     null,
      expiryTimer:        null,
    };
    this.calls.set(call.requestId, active);

    const stopHeartbeat = () => {
      if (active.heartbeatTimer) {
        clearInterval(active.heartbeatTimer);
        active.heartbeatTimer = null;
      }
    };
    const clearExpiryTimer = () => {
      if (active.expiryTimer) {
        clearTimeout(active.expiryTimer);
        active.expiryTimer = null;
      }
    };
    const releaseCall = () => {
      if (this.calls.get(call.requestId) === active) this.calls.delete(call.requestId);
      this.flushClaims();
    };
    const enqueueIfNotCancelled = (resultEnvelope: Extract<RelayEnvelope, { type: 'tool-result' }>) => {
      if (active.cancelled) return;
      this.enqueueResult(resultEnvelope);
    };

    let rejectDeadline: (error: Error) => void = () => undefined;
    const deadlinePromise = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
    deadlinePromise.catch(() => undefined);

    let rejectCancel: (error: Error) => void = () => undefined;
    const cancelPromise = new Promise<never>((_resolve, reject) => { rejectCancel = reject; });
    cancelPromise.catch(() => undefined);

    // One canonical primary (revision 1) and one buffered original outcome. Settlement timing
    // never decides whether an outcome is kept: after a timeout primary, every original value or
    // genuine failure becomes late revision 2 exactly once; only a deadline AbortError is cancellation.
    let primary: 'on-time' | 'timeout' | null = null;
    let outcome: { kind: 'value'; result: RelayToolResult } | { kind: 'error'; cause: unknown } | null = null;
    let lateHandled = false;

    const executionSignal = AbortSignal.any([active.controller.signal, deadline.signal]);

    const deliverLate = () => {
      if (active.cancelled || primary !== 'timeout' || !outcome || lateHandled) return;
      lateHandled = true;
      const settled = outcome;
      if (!active.expired && active.timedOutAt !== null
        && performance.now() - active.timedOutAt <= LATE_RESULT_WINDOW_MS
        && !(settled.kind === 'error' && isDeadlineCancellation(settled.cause, executionSignal))) {
        const late = settled.kind === 'value'
          ? this.lateResults.record(call.requestId, settled.result)
          : this.lateResults.record(call.requestId, undefined, settled.cause);
        this.options.log?.warn(`[RelayToolTunnel] Late tool result for ${ call.requestId }: ${ late.outcome }`);
        enqueueIfNotCancelled(settled.kind === 'value'
          ? {
            type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
            requestFingerprint: call.requestFingerprint, resultRevision: 2, late: true, result: settled.result,
          }
          : {
            type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId, resultRevision: 2, late: true,
            requestFingerprint: call.requestFingerprint,
            error: { code: 'INTERNAL', message: settled.cause instanceof Error ? settled.cause.message : String(settled.cause) },
          });
      }
      // The late original outcome is retained above before its reservation is released.
      releaseCall();
    };

    const publishPrimaryTimeout = () => {
      if (active.cancelled || primary !== null) return;
      primary = 'timeout';
      active.timedOut = true;
      active.timedOutAt ??= performance.now();
      stopHeartbeat();
      const elapsedMs = Math.max(0, Math.round(active.timedOutAt - active.startedAt));
      const operationTypes = call.operationTypes ?? this.options.operationTypes?.(call.category!, call.tool!) ?? [];
      const error: RelayError = {
        code:      'DEADLINE_EXCEEDED',
        message:   `Desktop tool call deadline exceeded: ${ call.category }/${ call.tool } ran ${ elapsedMs } ms of its ${ delay } ms deadline; this timeout is retryable, and a late result is kept on Desktop for 10 minutes`,
        retryable: true,
        details:   this.deadlinePolicy.timeoutDetails(call.tool!, delay, elapsedMs, operationTypes),
      };
      enqueueIfNotCancelled({
        type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
        requestFingerprint: call.requestFingerprint, resultRevision: 1, provisional: true, error,
      });
      if (!active.settled && !active.expiryTimer) {
        active.expiryTimer = setTimeout(() => {
          active.expiryTimer = null;
          active.expired = true;
          active.controller.abort();
          releaseCall();
        }, LATE_RESULT_WINDOW_MS);
        active.expiryTimer.unref?.();
      }
      // An outcome that settled before or during the abort is now kept as revision 2.
      deliverLate();
    };

    // Register before invoking execute() so active.timedOut is set before any tool abort listener runs.
    const onDeadlineAbort = () => {
      if (active.cancelled || active.settled) return;
      active.timedOut = true;
      active.timedOutAt = performance.now();
      rejectDeadline(new Error('deadline'));
    };
    const onCancelAbort = () => {
      if (active.cancelled) rejectCancel(new Error('cancelled'));
    };
    deadline.signal.addEventListener('abort', onDeadlineAbort, { once: true });
    active.controller.signal.addEventListener('abort', onCancelAbort, { once: true });

    const humanWaitScope: HumanWaitScope = {
      whileWaitingOnHuman: async <T>(work: Promise<T>): Promise<T> => {
        if (active.cancelled || active.settled || active.timedOut) return work;
        const entered = active.humanWaitDepth === 0;
        active.humanWaitDepth += 1;
        if (entered) {
          clearExpiryTimer();
          this.sendProgress(call.requestId, active.deviceId, active.requestFingerprint, 'started');
          active.heartbeatTimer = setInterval(() => {
            if (active.cancelled || active.settled || active.timedOut || active.humanWaitDepth <= 0) {
              stopHeartbeat();
              return;
            }
            this.sendProgress(call.requestId, active.deviceId, active.requestFingerprint, 'heartbeat');
          }, HUMAN_WAIT_HEARTBEAT_MS);
          active.heartbeatTimer.unref?.();
        }
        try {
          return await deadline.whileWaitingOnHuman(work);
        } finally {
          active.humanWaitDepth = Math.max(0, active.humanWaitDepth - 1);
          if (active.humanWaitDepth === 0) {
            stopHeartbeat();
            if (active.cancelled || active.settled || active.timedOut) {
              deadline.dispose();
            } else {
              this.sendProgress(call.requestId, active.deviceId, active.requestFingerprint, 'resumed');
            }
          }
        }
      },
    };

    const executeContext: RelayToolExecuteContext = {
      ...(localToolSession !== undefined ? { localToolSession } : {}),
      humanWaitScope,
    };
    const execution = Promise.resolve().then(() =>
      this.options.execute(call.ctx!, call.category!, call.tool!, call.args, executionSignal, executeContext),
    );
    const settle = (settled: NonNullable<typeof outcome>) => {
      active.settled = true;
      stopHeartbeat();
      clearExpiryTimer();
      deadline.dispose();
      if (active.cancelled) return;
      outcome ??= settled;
      // Before the primary is published the continuation below owns publication and release.
      deliverLate();
    };
    execution.then(result => settle({ kind: 'value', result }), cause => settle({ kind: 'error', cause }));

    try {
      const result = await Promise.race([execution, deadlinePromise, cancelPromise]);
      if (active.cancelled) return;
      if (active.timedOut) {
        // The tool resolved during the deadline abort: report the timeout first, then keep the value late.
        outcome ??= { kind: 'value', result };
        publishPrimaryTimeout();
      } else {
        enqueueIfNotCancelled({
          type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
          requestFingerprint: call.requestFingerprint, resultRevision: 1, result,
        });
        primary = 'on-time';
      }
    } catch (cause) {
      if (active.cancelled) return;
      if (active.timedOut || deadline.signal.aborted) {
        publishPrimaryTimeout();
      } else {
        enqueueIfNotCancelled({
          type: 'tool-result', requestId: call.requestId, deviceId: call.deviceId,
          requestFingerprint: call.requestFingerprint, resultRevision: 1,
          error: { code: 'INTERNAL', message: cause instanceof Error ? cause.message : String(cause) },
        });
        primary = 'on-time';
      }
    } finally {
      deadline.signal.removeEventListener('abort', onDeadlineAbort);
      active.controller.signal.removeEventListener('abort', onCancelAbort);
      deadline.dispose();
      stopHeartbeat();
      if (active.cancelled) {
        clearExpiryTimer();
        releaseCall();
      } else if (active.settled && primary === 'on-time') {
        clearExpiryTimer();
        // The on-time result is in the outbox now; only then may the slot go to a queued offer.
        releaseCall();
      }
    }
  }

  private cancel(requestId: string): void {
    const active = this.calls.get(requestId);
    if (!active) return;
    active.cancelled = true;
    active.expired = true;
    if (active.heartbeatTimer) {
      clearInterval(active.heartbeatTimer);
      active.heartbeatTimer = null;
    }
    if (active.expiryTimer) {
      clearTimeout(active.expiryTimer);
      active.expiryTimer = null;
    }
    active.deadline.dispose();
    active.controller.abort();
    this.calls.delete(requestId);
    this.flushClaims();
  }

  private sendProgress(
    requestId: string,
    deviceId: string,
    requestFingerprint: string,
    state: RelayToolCallProgressEnvelope['state'],
  ): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const envelope: RelayToolCallProgressEnvelope = {
      type: 'tool-call-progress',
      requestId,
      deviceId,
      requestFingerprint,
      state,
    };
    try {
      socket.send(JSON.stringify(envelope));
    } catch (error) {
      this.options.log?.warn('[RelayToolTunnel] Progress send failed:', error);
      this.disconnected(socket);
    }
  }

  private flushHumanWaitHeartbeats(): void {
    for (const [requestId, active] of this.calls) {
      if (active.humanWaitDepth > 0 && !active.cancelled && !active.settled) {
        this.sendProgress(requestId, active.deviceId, active.requestFingerprint, 'heartbeat');
      }
    }
  }

  private acknowledge(ack: RelayToolResultAckEnvelope): void {
    const current = this.outbox.get(ack.requestId);
    if (!current || current.envelope.type !== 'tool-result') return;
    if (current.envelope.deviceId !== ack.deviceId || current.envelope.requestFingerprint !== ack.requestFingerprint
      || (current.envelope.resultRevision ?? 1) > ack.resultRevision) return;
    this.outbox.delete(ack.requestId);
    this.offers.delete(ack.requestId);
    this.pendingClaims.delete(ack.requestId);
    this.outboxBytes -= current.bytes;
    if (this.outboxBytes < 0) this.outboxBytes = 0;
    this.scheduleResultRetry();
    this.flushClaims();
  }

  private enqueueResult(envelope: Extract<RelayEnvelope, { type: 'tool-result' }>): void {
    if (this.calls.get(envelope.requestId)?.cancelled) return;
    const prior = this.outbox.get(envelope.requestId);
    // A duplicate or reordered publication must not replace a newer retained result.
    if (prior?.envelope.type === 'tool-result' && (envelope.resultRevision ?? 1) < (prior.envelope.resultRevision ?? 1)) return;
    if (envelope.result && byteLength(envelope.result) > RELAY_TOOL_RESULT_MAX_BYTES) {
      envelope = {
        type: 'tool-result', requestId: envelope.requestId, deviceId: envelope.deviceId,
        requestFingerprint: envelope.requestFingerprint,
        resultRevision: envelope.resultRevision,
        ...(envelope.provisional ? { provisional: true } : {}), ...(envelope.late ? { late: true } : {}),
        error: compactError('RESULT_TOO_LARGE', `Desktop tool result exceeds the ${ RELAY_TOOL_RESULT_MAX_BYTES } byte per-result limit`),
      };
    }
    let bytes = byteLength(envelope);
    const dataBudget = RELAY_RESULT_OUTBOX_MAX_BYTES - ERROR_RESERVE_BYTES;
    const nextBytes = this.outboxBytes - (prior?.bytes ?? 0) + bytes;
    if (nextBytes > dataBudget && !envelope.error) {
      envelope = {
        type: 'tool-result', requestId: envelope.requestId, deviceId: envelope.deviceId,
        requestFingerprint: envelope.requestFingerprint,
        resultRevision: envelope.resultRevision,
        ...(envelope.provisional ? { provisional: true } : {}), ...(envelope.late ? { late: true } : {}),
        error: compactError('RESULT_TOO_LARGE', 'Desktop result could not fit in the bounded reconnect outbox'),
      };
      bytes = byteLength(envelope);
    }
    if (this.outbox.size - (prior ? 1 : 0) >= RELAY_RESULT_OUTBOX_MAX_ENTRIES || this.outboxBytes - (prior?.bytes ?? 0) + bytes > RELAY_RESULT_OUTBOX_MAX_BYTES) {
      this.options.log?.error(`[RelayToolTunnel] Bounded result outbox is full; refusing new result ${ envelope.requestId }`);
      return;
    }
    this.outboxBytes = this.outboxBytes - (prior?.bytes ?? 0) + bytes;
    this.outbox.set(envelope.requestId, { envelope, bytes, lastSentAt: 0 });
    this.flushOutbox();
  }

  private flushOutbox(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    const now = performance.now();
    for (const item of this.outbox.values()) {
      if (item.lastSentAt && now - item.lastSentAt < RESULT_RETRY_MS) continue;
      try {
        socket.send(JSON.stringify(item.envelope));
        item.lastSentAt = now;
      } catch (error) {
        this.options.log?.warn('[RelayToolTunnel] Result send failed; retaining it for reconnect:', error);
        this.disconnected(socket);
        return;
      }
    }
    this.scheduleResultRetry();
  }

  private flushClaims(): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    for (const offer of this.offers.values()) {
      if (this.pendingClaims.has(offer.requestId)) continue;
      if (this.calls.size + this.pendingClaims.size + this.outbox.size >= RELAY_RESULT_OUTBOX_MAX_ENTRIES) return;
      this.pendingClaims.set(offer.requestId, performance.now());
      try {
        socket.send(JSON.stringify({
          type: 'tool-call-claim', requestId: offer.requestId, deviceId: offer.deviceId,
          requestFingerprint: offer.requestFingerprint,
        }));
      } catch (error) {
        this.pendingClaims.delete(offer.requestId);
        this.options.log?.warn('[RelayToolTunnel] Lease claim send failed; retaining it for reconnect:', error);
        this.disconnected(socket);
        return;
      }
    }
  }

  private scheduleResultRetry(): void {
    if (this.resultRetryTimer) clearTimeout(this.resultRetryTimer);
    this.resultRetryTimer = null;
    if (!this.outbox.size || !this.running || this.socket?.readyState !== WebSocket.OPEN) return;
    this.resultRetryTimer = setTimeout(() => {
      this.resultRetryTimer = null;
      this.flushOutbox();
    }, RESULT_RETRY_MS);
    this.resultRetryTimer.unref?.();
  }

  private async validateCall(call: RelayToolCallEnvelope, requireBudget: boolean): Promise<RelayError | null> {
    if (!call.ctx || !call.category || !call.tool || !call.requestFingerprint || !/^[a-f0-9]{64}$/.test(call.requestFingerprint)
      || (requireBudget && (!Number.isFinite(call.remainingMs) || !call.remainingMs || call.remainingMs < 0))) {
      return { code: 'BAD_REQUEST', message: 'Incomplete tool-call envelope' };
    }
    if (requireBudget && call.remainingMs! > MAX_DEADLINE_MS) {
      return { code: 'BAD_REQUEST', message: 'Relay supplied a tool budget above the shared maximum' };
    }
    if (call.ctx.device_id && call.ctx.device_id !== call.deviceId) {
      return { code: 'FORBIDDEN', message: 'Tool capability is bound to a different Desktop device' };
    }
    return validateRelayToolCallUser(call.ctx, await this.options.currentUserId());
  }
}
