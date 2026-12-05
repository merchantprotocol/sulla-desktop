// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InvalidBodyReport } from './Part2LoadTypes.js';
import type { Part2RunState } from './Part2RunState.js';
import { LoadReport } from './Report.js';
import type { VaultProbeClient } from './VaultProbeClient.js';

/** Sends a malformed and an oversized body mid-load; both must be refused and normal calls must not stall. */
export class Part2InvalidBodyProbe {
  private static readonly normalCallP95LimitMs = 500;

  constructor(private readonly probes: VaultProbeClient, private readonly state: Part2RunState) {}

  async run(): Promise<InvalidBodyReport> {
    const [malformed, oversized, status, broker] = await Promise.all([
      this.probes.runMalformedBody(),
      this.probes.runOversizedBody(),
      this.probes.runObservedGroup('status', 10),
      this.probes.runObservedGroup('brokerExecute', 10),
    ]);
    const limit = Part2InvalidBodyProbe.normalCallP95LimitMs;
    const report: InvalidBodyReport = {
      probes: [
        { kind: 'malformed', status: malformed.status, elapsedMs: LoadReport.round(malformed.elapsedMs), refused: this.isClientRefusal(malformed.status) },
        { kind: 'oversized', status: oversized.status, elapsedMs: LoadReport.round(oversized.elapsedMs), refused: this.isClientRefusal(oversized.status) },
      ],
      concurrentNormalCallLatency: ([['status', status], ['toolExecute', broker]] as const).map(([probe, calls]) => {
        const p95Ms = LoadReport.latency(calls.map(call => call.elapsedMs)).p95Ms;
        return { probe, p95Ms, withinLimit: p95Ms !== null && p95Ms <= limit };
      }),
      normalCallP95LimitMs: limit,
    };
    for (const probe of report.probes) if (!probe.refused) this.state.fail(`${ probe.kind } body was not rejected with a client error`);
    for (const probe of report.concurrentNormalCallLatency) {
      if (!probe.withinLimit) this.state.fail(`${ probe.probe } p95 exceeded ${ limit } ms during invalid-body probe`);
    }
    this.state.event('invalid-body-probes-complete');
    return report;
  }

  /** 413/400-class refusals count; a 503 is shedding, not body validation. */
  private isClientRefusal(status: number | null): boolean { return status !== null && status >= 400 && status < 500; }
}
