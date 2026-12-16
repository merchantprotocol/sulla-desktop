// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import { LocalVaultError } from '../localAuthority/LocalVaultError.js';

export const CALL_TIMING_STAGES = [
  'nodeRequestDispatchMs',
  'callerIdentityMs',
  'credentialLookupMs',
  'credentialLookupPoolWaitMs',
  'credentialLookupQueryMs',
  'decryptMs',
  'policyMs',
  'dnsMs',
  'upstreamSocketAssignmentMs',
  'connectTlsMs',
  'upstreamHeadersMs',
  'firstByteMs',
  'lastByteMs',
] as const;

export type CallTimingStage = typeof CALL_TIMING_STAGES[number];
export type CallEndReason = 'ok' | 'client_abort' | 'upstream_error' | 'timeout' | 'refused' | 'internal_error';

export interface VaultCallMetricsSnapshot {
  inFlightCalls: number;
  inFlightStreams: number;
}

/** Process-local counters shared by call timelines and the periodic vitals sampler. */
export class VaultCallMetrics {
  private calls = 0;
  private streams = 0;

  start(stream: boolean): void {
    this.calls++;
    if (stream) this.streams++;
  }

  finish(stream: boolean): void {
    this.calls = Math.max(0, this.calls - 1);
    if (stream) this.streams = Math.max(0, this.streams - 1);
  }

  snapshot(): VaultCallMetricsSnapshot {
    return { inFlightCalls: this.calls, inFlightStreams: this.streams };
  }
}

/** One request's timings and counters. The only log payload is ids, timings, byte sizes and status. */
export class CallTimeline {
  private readonly totalStartedAt: number;
  private readonly stages: Record<CallTimingStage, number | null> = {
    nodeRequestDispatchMs: null,
    callerIdentityMs: null,
    credentialLookupMs: null,
    credentialLookupPoolWaitMs: null,
    credentialLookupQueryMs: null,
    decryptMs: null,
    policyMs: null,
    dnsMs: null,
    upstreamSocketAssignmentMs: null,
    connectTlsMs: null,
    upstreamHeadersMs: null,
    firstByteMs: null,
    lastByteMs: null,
  };
  private requestBytes = 0;
  private responseBytes = 0;
  private readonly upstreamSocketAssignmentOutcomes: Array<{
    attempt: number;
    outcome: 'assigned' | 'failed_before_assignment';
  }> = [];
  private responseStatus: number | null = null;
  private sentStatus: number | null = null;
  private credentialCacheHit = 0;
  private credentialCacheMiss = 0;
  private credentialCacheJoined = 0;
  private decryptAttemptCount = 0;
  private endReason: CallEndReason | null = null;
  private finished = false;

  constructor(
    initialCallId: string,
    private readonly isStream: boolean,
    nodeRequestAt: number | undefined,
    private readonly metrics: VaultCallMetrics,
    private readonly writeLog: (line: string) => void = line => console.info(line),
    private readonly now: () => number = () => performance.now(),
  ) {
    this.currentCallId = initialCallId;
    const observedAt = this.now();
    // This is only Node's request-event-to-instrumentation delay. Node has
    // already dispatched the parsed request by this point; kernel accept and
    // pre-dispatch JS queue time are not observable here.
    this.totalStartedAt = nodeRequestAt ?? observedAt;
    if (nodeRequestAt !== undefined) this.recordDuration('nodeRequestDispatchMs', observedAt - nodeRequestAt);
    this.metrics.start(isStream);
  }

  private currentCallId: string;

  get callId(): string { return this.currentCallId; }

  measureSync<T>(stage: CallTimingStage, operation: () => T): T {
    const startedAt = this.now();
    try { return operation(); }
    finally { this.recordDuration(stage, this.now() - startedAt); }
  }

  measureAsync<T>(stage: CallTimingStage, operation: () => Promise<T>): Promise<T> {
    const startedAt = this.now();
    let result: Promise<T>;
    try { result = operation(); }
    catch (error) {
      this.recordDuration(stage, this.now() - startedAt);
      throw error;
    }
    return result.then(
      value => { this.recordDuration(stage, this.now() - startedAt); return value; },
      error => { this.recordDuration(stage, this.now() - startedAt); throw error; },
    );
  }

  recordDuration(stage: CallTimingStage, elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || this.finished) return;
    const previous = this.stages[stage] ?? 0;
    this.stages[stage] = this.round(previous + Math.max(0, elapsedMs));
  }

  /**
   * Count one credential lookup outcome. `true`/`false` remain accepted as hit/miss.
   * 'joined' is a waiter that shared another caller's in-flight cold fill: it
   * paid the cold-fill latency, so it is reported apart from warm hits.
   */
  recordCredentialCacheOutcome(outcome: boolean | 'hit' | 'miss' | 'joined'): void {
    if (this.finished) return;
    if (outcome === 'joined') this.credentialCacheJoined++;
    else if (outcome === true || outcome === 'hit') this.credentialCacheHit++;
    else this.credentialCacheMiss++;
  }

  /** Count actual decrypt invocations only; cache hits never call this method. */
  recordDecryptAttempt(): void {
    if (!this.finished) this.decryptAttemptCount++;
  }

  setRequestBytes(bytes: number): void {
    if (Number.isFinite(bytes)) this.requestBytes = Math.max(0, Math.floor(bytes));
  }

  addResponseBytes(bytes: number): void {
    if (Number.isFinite(bytes)) this.responseBytes += Math.max(0, Math.floor(bytes));
  }

  recordUpstreamSocketAssignment(elapsedMs: number, outcome: 'assigned' | 'failed_before_assignment', attempt: number): void {
    if (this.finished) return;
    this.recordDuration('upstreamSocketAssignmentMs', elapsedMs);
    this.upstreamSocketAssignmentOutcomes.push({ attempt, outcome });
  }

  setStatus(status: number): void {
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.responseStatus = status;
  }

  setSentStatus(status: number): void {
    if (this.sentStatus === null && Number.isInteger(status) && status >= 100 && status <= 599) this.sentStatus = status;
  }

  adoptAuthenticatedCallId(callId: string): void {
    if (!this.finished && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(callId)) {
      this.currentCallId = callId.toLowerCase();
    }
  }

  setEndReason(reason: CallEndReason): void {
    if (!this.finished) this.endReason = reason;
  }

  markClientAbort(): void {
    if (this.finished) return;
    if (this.endReason === null) this.endReason = 'client_abort';
    if (this.responseStatus === null) this.responseStatus = 499;
  }

  fail(error: unknown): void {
    if (this.finished || this.endReason === 'client_abort') return;
    if (error instanceof LocalVaultError) {
      if (this.responseStatus === null) this.setStatus(error.status);
      if (error.status === 499) this.endReason = 'client_abort';
      else if (/timeout/i.test(error.code)) this.endReason = 'timeout';
      else if (error.code.startsWith('upstream_') || error.code === 'invalid_upstream_response') this.endReason = 'upstream_error';
      else if (error.status >= 400 && error.status < 500) this.endReason = 'refused';
      else this.endReason = 'internal_error';
      return;
    }
    const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? error.status : 500;
    if (this.responseStatus === null) this.setStatus(status);
    this.endReason = status >= 400 && status < 500 ? 'refused' : 'internal_error';
  }

  finish(status?: number): void {
    if (this.finished) return;
    this.finished = true;
    if (this.responseStatus === null && status !== undefined) this.setStatus(status);
    this.responseStatus ??= 200;
    this.endReason ??= 'ok';
    const totalMs = this.round(Math.max(0, this.now() - this.totalStartedAt));
    const line = {
      callId: this.callId,
      ...this.stages,
      credentialCacheHit: this.credentialCacheHit,
      credentialCacheMiss: this.credentialCacheMiss,
      credentialCacheJoined: this.credentialCacheJoined,
      decryptAttemptCount: this.decryptAttemptCount,
      totalMs,
      upstreamSocketAssignmentOutcomes: this.upstreamSocketAssignmentOutcomes,
      preDispatchQueueMs: null,
      eventLoopLagProxy: 'VaultVitals.windowed_p50_p99_max',
      bytesIn: this.requestBytes,
      appResponseWriteBytes: this.responseBytes,
      status: this.responseStatus,
      sentStatus: this.sentStatus,
      endReason: this.endReason,
    };
    try { this.writeLog(`[VaultCallTiming] ${ JSON.stringify(line) }`); }
    finally { this.metrics.finish(this.isStream); }
  }

  private round(milliseconds: number): number {
    return Math.round(milliseconds * 1000) / 1000;
  }
}
