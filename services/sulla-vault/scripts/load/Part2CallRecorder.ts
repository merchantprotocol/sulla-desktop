// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import type { Part2LoadEvidence, LoadCallObservation } from './Part2LoadEvidence.js';
import type { CallRecord, ProbeSummary } from './Part2LoadTypes.js';
import { LoadReport } from './Report.js';
import type { SyntheticUpstreamSnapshot } from './SyntheticUpstream.js';
import type { ObservedProbeResult } from './VaultProbeClient.js';

/** Source of the synthetic upstream's per-request credential fingerprints. */
export interface FingerprintSource {
  snapshot(): SyntheticUpstreamSnapshot;
}

/** Joins probe outcomes with the fingerprint the synthetic upstream received; never sees a raw credential. */
export class Part2CallRecorder {
  private readonly fingerprintCounts: Record<string, number> = {};
  private readonly countedRequestIds = new Set<string>();

  constructor(private readonly upstream: FingerprintSource, private readonly evidence: Part2LoadEvidence) {}

  /** Must match SyntheticUpstream: SHA-256 of the full Authorization header value. */
  fingerprint(credential: string): string {
    return `sha256:${ createHash('sha256').update(`Bearer ${ credential }`).digest('hex') }`;
  }

  observations(calls: ObservedProbeResult[]): LoadCallObservation[] {
    const fingerprints = this.upstream.snapshot().credentialFingerprintByRequestId;
    return calls.map(call => ({
      requestId: call.requestId,
      startedAtNs: call.startedAtNs,
      completedAtNs: call.completedAtNs,
      status: call.status,
      credentialFingerprint: fingerprints[call.requestId] ?? null,
      errorCode: call.errorCode,
      elapsedMs: call.elapsedMs,
    }));
  }

  records(calls: ObservedProbeResult[], phase: string): CallRecord[] {
    const retryAfter = new Map(calls.map(call => [call.requestId, call.retryAfter]));
    return this.observations(calls).map(call => ({
      ...call,
      elapsedMs: LoadReport.round(call.elapsedMs),
      phase,
      retryAfter: retryAfter.get(call.requestId) ?? null,
    }));
  }

  summarize(calls: ObservedProbeResult[]): ProbeSummary {
    const statuses: Record<string, number> = {};
    for (const call of calls) {
      const key = call.status === null ? 'no_headers' : String(call.status);
      statuses[key] = (statuses[key] ?? 0) + 1;
    }
    return {
      count: calls.length,
      failures: calls.filter(call => call.failed).length,
      statuses,
      latency: LoadReport.latency(calls.map(call => call.elapsedMs)),
    };
  }

  successes(calls: ObservedProbeResult[]): ObservedProbeResult[] {
    return calls.filter(call => call.status !== null && call.status >= 200 && call.status < 300);
  }

  /** Every successful call must carry the current credential, and at least one call must succeed. */
  requireFreshSuccess(calls: ObservedProbeResult[], credential: string, context: string): void {
    const fingerprint = this.fingerprint(credential);
    this.evidence.assertCredentialBoundary(this.observations(calls), {
      appliedAtNs: '0', oldFingerprint: `unused:${ context }`, expectedFingerprint: fingerprint, mustRefuse: false,
    });
    if (!this.successes(calls).length) throw new Error(`No successful fresh-credential call was observed ${ context }`);
  }

  countFingerprints(snapshot: SyntheticUpstreamSnapshot): void {
    for (const [requestId, fingerprint] of Object.entries(snapshot.credentialFingerprintByRequestId)) {
      if (this.countedRequestIds.has(requestId)) continue;
      this.countedRequestIds.add(requestId);
      this.fingerprintCounts[fingerprint] = (this.fingerprintCounts[fingerprint] ?? 0) + 1;
    }
  }

  fingerprintsReceived(): Record<string, number> { return { ...this.fingerprintCounts }; }
}
