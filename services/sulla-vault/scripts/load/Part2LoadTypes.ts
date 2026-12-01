// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LoadCallObservation, SheddingSummary } from './Part2LoadEvidence.js';
import type { LatencySummary } from './Report.js';

/** One safe per-call record: ids, status/error codes and a SHA-256 credential fingerprint only. */
export interface CallRecord extends LoadCallObservation {
  phase: string;
  retryAfter?: string | null;
}

export interface ProbeSummary {
  count: number;
  failures: number;
  statuses: Record<string, number>;
  latency: LatencySummary;
}

export interface WaveReport {
  bodyKb: number;
  repeat: number;
  elapsedSeconds: number;
  requested: number;
  statusCodes: Record<string, number>;
  failures: number;
  canceled: number;
  upstreamActivePeak: number;
  upstreamRequests: number;
  requestBodyBytes: number;
  requestBodyMaxBytes: number;
  headers: LatencySummary;
  shortCalls: Record<string, ProbeSummary>;
  cancellations: { requested: number; actuallyCanceled: number; activeAtAbort: number };
  shedding: SheddingSummary & {
    first503AtMs: number | null;
    inFlightCallsCompleted: number;
    inFlightCompletionSeconds: number;
    readmission: { status: number | null; elapsedMs: number; afterDrainMs: number | null; admitted: boolean };
  };
}

export interface NormalBusyCallReport extends ProbeSummary {
  errorCodes: Record<string, number>;
  deadlineExceededCalls: number;
  timeoutCalls: number;
}

export interface NormalBusyWaveReport {
  targetConcurrency: number;
  actualConcurrency: number;
  elapsedSeconds: number;
  mix: { vaultList: number; credentialInjected: number; status: number };
  calls: { vaultList: NormalBusyCallReport; credentialInjected: NormalBusyCallReport; status: NormalBusyCallReport };
  pgPoolPressure: {
    sampledMetrics: number;
    pgPoolWaiting: LatencySummary;
    pgPoolIdle: LatencySummary;
    pgPoolWaitingP95: number | null;
    pgPoolWaitingMax: number | null;
    pgPoolIdleMin: number | null;
  };
  failedCalls: number;
  deadlineExceededCalls: number;
  timeoutCalls: number;
  observations: Array<{ kind: string; requestId: string; status: number | null; errorCode: string | null; elapsedMs: number }>;
}

export interface ActionReport {
  action: string;
  appliedAtNs: string;
  oldFingerprint: string;
  expectedFingerprint?: string;
  mustRefuse: boolean;
  before: CallRecord[];
  after: CallRecord[];
  assertion: { testedCalls: number; refusedCalls?: number };
  recovery?: { fingerprint: string; successfulCalls: number };
  recoveryAppliedAtNs?: string;
  recoveryCalls?: CallRecord[];
  recoverySeconds?: number | null;
}

export interface InvalidBodyReport {
  probes: Array<{ kind: string; status: number | null; elapsedMs: number; refused: boolean }>;
  concurrentNormalCallLatency: Array<{ probe: string; p95Ms: number | null; withinLimit: boolean }>;
  normalCallP95LimitMs: number;
}
