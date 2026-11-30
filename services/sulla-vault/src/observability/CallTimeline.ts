// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { performance } from 'node:perf_hooks';

import { LocalVaultError } from '../localAuthority/LocalVaultError.js';

export const CALL_TIMING_STAGES = [
  'acceptedMs',
  'callerIdentityMs',
  'credentialLookupMs',
  'credentialLookupPoolWaitMs',
  'credentialLookupQueryMs',
  'decryptMs',
  'policyMs',
  'dnsMs',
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
    acceptedMs: null,
    callerIdentityMs: null,
    credentialLookupMs: null,
    credentialLookupPoolWaitMs: null,
    credentialLookupQueryMs: null,
    decryptMs: null,
    policyMs: null,
    dnsMs: null,
    connectTlsMs: null,
    upstreamHeadersMs: null,
    firstByteMs: null,
    lastByteMs: null,
  };
  private requestBytes = 0;
  private responseBytes = 0;
  private responseStatus: number | null = null;
  private endReason: CallEndReason | null = null;
  private finished = false;

  constructor(
    readonly callId: string,
    private readonly isStream: boolean,
    acceptedAt: number | undefined,
    private readonly metrics: VaultCallMetrics,
    private readonly writeLog: (line: string) => void = line => console.info(line),
    private readonly now: () => number = () => performance.now(),
  ) {
    const observedAt = this.now();
    this.totalStartedAt = acceptedAt ?? observedAt;
    if (acceptedAt !== undefined) this.recordDuration('acceptedMs', observedAt - acceptedAt);
    this.metrics.start(isStream);
  }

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

  setRequestBytes(bytes: number): void {
    if (Number.isFinite(bytes)) this.requestBytes = Math.max(0, Math.floor(bytes));
  }

  addResponseBytes(bytes: number): void {
    if (Number.isFinite(bytes)) this.responseBytes += Math.max(0, Math.floor(bytes));
  }

  setStatus(status: number): void {
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.responseStatus = status;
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
      this.setStatus(error.status);
      if (error.status === 499) this.endReason = 'client_abort';
      else if (/timeout/i.test(error.code)) this.endReason = 'timeout';
      else if (error.code.startsWith('upstream_') || error.code === 'invalid_upstream_response') this.endReason = 'upstream_error';
      else if (error.status >= 400 && error.status < 500) this.endReason = 'refused';
      else this.endReason = 'internal_error';
      return;
    }
    const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
      ? error.status : 500;
    this.setStatus(status);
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
      totalMs,
      bytesIn: this.requestBytes,
      bytesOut: this.responseBytes,
      status: this.responseStatus,
      endReason: this.endReason,
    };
    try { this.writeLog(`[VaultCallTiming] ${ JSON.stringify(line) }`); }
    finally { this.metrics.finish(this.isStream); }
  }

  private round(milliseconds: number): number {
    return Math.round(milliseconds * 1000) / 1000;
  }
}
