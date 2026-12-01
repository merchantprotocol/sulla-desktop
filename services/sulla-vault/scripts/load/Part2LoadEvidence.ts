// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LoadReport } from './Report.js';

export interface LoadCallObservation {
  requestId: string;
  startedAtNs: string;
  completedAtNs: string;
  status: number | null;
  credentialFingerprint: string | null;
  errorCode: string | null;
  elapsedMs: number;
}

export interface WaveCallOutcome {
  status: number | null;
  failed: boolean;
  canceled: boolean;
}

export interface PoolMetricSample {
  pgPoolWaiting: number | null;
  pgPoolIdle: number | null;
}

export interface BusyWaveCallOutcome {
  status: number | null;
  errorCode: string | null;
}

export interface ShedHeaderObservation {
  status: number | null;
  elapsedMs: number | null;
  retryAfter: string | null;
}

export interface SheddingSummary {
  state: '503 seen' | 'no 503 seen';
  status503Count: number;
  timeTo503: ReturnType<typeof LoadReport.latency>;
  retryAfter: Array<string | null>;
  retryAfterPresentForEvery503: boolean;
  failures: string[];
}

export interface CredentialChangeBoundary {
  appliedAtNs: string;
  oldFingerprint: string;
  expectedFingerprint?: string;
  mustRefuse: boolean;
}

export interface ParsedVaultLogEvidence {
  timingLines: number;
  vitalsLines: number;
  invalidLines: number;
  dbPoolWait: ReturnType<typeof LoadReport.latency>;
  credentialLookup: ReturnType<typeof LoadReport.latency>;
  headers: ReturnType<typeof LoadReport.latency>;
  total: ReturnType<typeof LoadReport.latency>;
  peakRssBytes: number | null;
  cacheCounters: Record<string, number>;
  statusCodes: Record<string, number>;
}

/** Converts only safe timing/vitals telemetry and enforces the Part 2 break-it invariants. */
export class Part2LoadEvidence {
  percentiles(values: number[]): ReturnType<typeof LoadReport.latency> {
    return LoadReport.latency(values);
  }

  assertWaveOutcomes(calls: WaveCallOutcome[]): { total: number; succeeded: number; shed: number; canceled: number } {
    if (!calls.length) throw new Error('No wave call outcomes were recorded');
    let succeeded = 0;
    let shed = 0;
    let canceled = 0;
    for (const call of calls) {
      if (call.canceled) { canceled++; continue; }
      if (call.status === 503) { shed++; continue; }
      if (call.status !== null && call.status >= 200 && call.status < 300 && !call.failed) { succeeded++; continue; }
      throw new Error('unexpected wave outcome: every uncanceled call must succeed or receive HTTP 503');
    }
    return { total: calls.length, succeeded, shed, canceled };
  }

  summarizeNormalBusy(samples: PoolMetricSample[], calls: BusyWaveCallOutcome[]): {
    sampledMetrics: number;
    pgPoolWaiting: ReturnType<typeof LoadReport.latency>;
    pgPoolIdle: ReturnType<typeof LoadReport.latency>;
    failedCalls: number;
    deadlineExceededCalls: number;
    timeoutCalls: number;
  } {
    const waiting = samples.map(sample => sample.pgPoolWaiting).filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
    const idle = samples.map(sample => sample.pgPoolIdle).filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
    const timeoutCode = /deadline[_-]?exceeded|timed[_-]?out|timeout/i;
    const deadlineCode = /deadline[_-]?exceeded/i;
    return {
      sampledMetrics: samples.length,
      pgPoolWaiting: LoadReport.latency(waiting),
      pgPoolIdle: LoadReport.latency(idle),
      failedCalls: calls.filter(call => call.status === null || call.status < 200 || call.status >= 300).length,
      deadlineExceededCalls: calls.filter(call => deadlineCode.test(call.errorCode ?? '')).length,
      timeoutCalls: calls.filter(call => timeoutCode.test(call.errorCode ?? '') || call.status === 408 || call.status === 504).length,
    };
  }

  /** A Vault without admission control never sends 503: that is recorded as "no 503 seen", not a failure. */
  summarizeShedding(headers: ShedHeaderObservation[], timeTo503CeilingMs: number): SheddingSummary {
    const shed = headers.filter(header => header.status === 503);
    const timeTo503 = LoadReport.latency(shed.map(header => header.elapsedMs).filter((value): value is number => value !== null));
    const retryAfter = shed.map(header => header.retryAfter ?? null);
    const retryAfterPresentForEvery503 = retryAfter.every(value => this.isValidRetryAfter(value));
    const failures: string[] = [];
    if (shed.length) {
      if (!retryAfterPresentForEvery503) failures.push('A 503 response omitted or had an invalid Retry-After header');
      if ((timeTo503.p95Ms ?? Infinity) > timeTo503CeilingMs) failures.push(`time-to-503 p95 exceeded ${ timeTo503CeilingMs } ms`);
    }
    return { state: shed.length ? '503 seen' : 'no 503 seen', status503Count: shed.length, timeTo503, retryAfter, retryAfterPresentForEvery503, failures };
  }

  isValidRetryAfter(value: string | null): boolean {
    if (!value) return false;
    if (/^\d+$/.test(value.trim())) return true;
    return /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value.trim()) && Number.isFinite(Date.parse(value));
  }

  assertCredentialBoundary(calls: LoadCallObservation[], boundary: CredentialChangeBoundary): { testedCalls: number; refusedCalls: number } {
    const appliedAt = this.parseTimestamp(boundary.appliedAtNs);
    const afterChange = calls.filter(call => this.parseTimestamp(call.startedAtNs) >= appliedAt);
    if (!afterChange.length) throw new Error('No calls were recorded after the credential change');
    for (const call of afterChange) {
      if (call.credentialFingerprint === boundary.oldFingerprint) {
        throw new Error(`Call ${ call.requestId } used a stale credential fingerprint after change`);
      }
      const succeeded = call.status !== null && call.status >= 200 && call.status < 300;
      if (boundary.mustRefuse && (succeeded || call.credentialFingerprint !== null)) {
        throw new Error(`Call ${ call.requestId } was served after revocation or policy denial`);
      }
      if (boundary.expectedFingerprint && succeeded && call.credentialFingerprint !== boundary.expectedFingerprint) {
        throw new Error(`Call ${ call.requestId } did not use the expected credential fingerprint`);
      }
    }
    return {
      testedCalls: afterChange.length,
      refusedCalls: afterChange.filter(call => call.status === null || call.status < 200 || call.status >= 300).length,
    };
  }

  assertLockedCalls(calls: LoadCallObservation[], maximumLatencyMs: number): { testedCalls: number } {
    if (!calls.length) throw new Error('No calls were recorded while the Vault was locked');
    for (const call of calls) {
      const succeeded = call.status !== null && call.status >= 200 && call.status < 300;
      if (succeeded) throw new Error(`Call ${ call.requestId } was served while locked`);
      if (!call.errorCode || !/lock/i.test(call.errorCode)) throw new Error(`Call ${ call.requestId } did not return a locked error`);
      if (call.elapsedMs > maximumLatencyMs) throw new Error(`Call ${ call.requestId } was not fast while locked`);
      if (call.credentialFingerprint !== null) throw new Error(`Call ${ call.requestId } reached upstream while locked`);
    }
    return { testedCalls: calls.length };
  }

  parseVaultLogs(logs: string): ParsedVaultLogEvidence {
    const timings: Array<Record<string, unknown>> = [];
    const vitals: Array<Record<string, unknown>> = [];
    let invalidLines = 0;
    for (const line of logs.split(/\r?\n/)) {
      const target = line.startsWith('[VaultCallTiming] ')
        ? timings
        : line.startsWith('[VaultVitals] ')
          ? vitals
          : null;
      if (!target) continue;
      const json = line.slice(line.indexOf('] ') + 2);
      try {
        const record = JSON.parse(json) as unknown;
        if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('invalid record');
        target.push(record as Record<string, unknown>);
      } catch { invalidLines++; }
    }

    const timingsWith = (field: string) => timings
      .map(record => record[field])
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const rssValues = vitals
      .map(record => record.rssBytes)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const cacheCounters: Record<string, number> = {};
    for (const record of [...timings, ...vitals]) {
      for (const [key, value] of Object.entries(record)) {
        if (/(?:cache.*(?:hit|miss)|(?:hit|miss).*cache)/i.test(key)) {
          if (typeof value === 'number' && Number.isFinite(value)) cacheCounters[key] = value;
          else if (typeof value === 'boolean') cacheCounters[key] = (cacheCounters[key] ?? 0) + Number(value);
        }
      }
    }
    const statusCodes: Record<string, number> = {};
    for (const record of timings) {
      if (typeof record.status === 'number' && Number.isInteger(record.status)) {
        const code = String(record.status);
        statusCodes[code] = (statusCodes[code] ?? 0) + 1;
      }
    }
    return {
      timingLines: timings.length,
      vitalsLines: vitals.length,
      invalidLines,
      dbPoolWait: LoadReport.latency(timingsWith('credentialLookupPoolWaitMs')),
      credentialLookup: LoadReport.latency(timingsWith('credentialLookupMs')),
      headers: LoadReport.latency(timingsWith('upstreamHeadersMs')),
      total: LoadReport.latency(timingsWith('totalMs')),
      peakRssBytes: rssValues.length ? Math.max(...rssValues) : null,
      cacheCounters,
      statusCodes,
    };
  }

  assertNoSecretLeak(logs: Record<string, string>, secretMarker: string): void {
    if (!secretMarker) throw new Error('Secret leak scan requires a non-empty synthetic marker');
    for (const [source, content] of Object.entries(logs)) {
      if (content.includes(secretMarker)) throw new Error(`Synthetic secret marker found in ${ source } log`);
    }
  }

  private parseTimestamp(value: string): bigint {
    try { return BigInt(value); }
    catch { throw new Error('Load evidence timestamp was not an integer nanosecond value'); }
  }
}
