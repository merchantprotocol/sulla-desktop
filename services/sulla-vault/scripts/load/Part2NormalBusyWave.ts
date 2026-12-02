// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Part2CallRecorder } from './Part2CallRecorder.js';
import type { Part2LoadEvidence, PoolMetricSample } from './Part2LoadEvidence.js';
import type { NormalBusyCallReport, NormalBusyWaveReport } from './Part2LoadTypes.js';
import { LoadReport } from './Report.js';
import type { ObservedProbeResult, VaultProbeClient } from './VaultProbeClient.js';

/** The live Vault surface the P8 proxy needs: synthetic website-login setup and pool metrics. */
export interface NormalBusyVault {
  provisionSyntheticWebsiteLogin(password: string): Promise<void>;
  readMetrics(): Promise<Record<string, unknown>>;
}

/**
 * P8 proxy: ~30 concurrent "normal busy" calls (vault/list-equivalent listing, credential-injected
 * broker execute, desktop status) while sampling live pgPoolWaiting/pgPoolIdle every 25 ms.
 */
export class Part2NormalBusyWave {
  private static readonly sampleIntervalMs = 25;

  constructor(
    private readonly vault: NormalBusyVault,
    private readonly probes: VaultProbeClient,
    private readonly evidence: Part2LoadEvidence,
    private readonly recorder: Part2CallRecorder,
  ) {}

  async run(targetConcurrency: number, syntheticWebsitePassword: string): Promise<NormalBusyWaveReport> {
    await this.vault.provisionSyntheticWebsiteLogin(syntheticWebsitePassword);
    const vaultListCount = Math.ceil(targetConcurrency / 3);
    const credentialInjectedCount = Math.floor(targetConcurrency / 3);
    const statusCount = targetConcurrency - vaultListCount - credentialInjectedCount;
    const samples: PoolMetricSample[] = [];
    const sampler = { running: true };
    const sampling = this.samplePool(samples, sampler);
    const startedAt = process.hrtime.bigint();
    let vaultList: ObservedProbeResult[] = [];
    let credentialInjected: ObservedProbeResult[] = [];
    let status: ObservedProbeResult[] = [];
    try {
      [vaultList, credentialInjected, status] = await Promise.all([
        this.probes.runObservedGroup('vaultList', vaultListCount),
        this.probes.runObservedGroup('brokerExecute', credentialInjectedCount),
        this.probes.runObservedGroup('status', statusCount),
      ]);
    } finally {
      sampler.running = false;
      await sampling;
    }

    const allCalls = [...vaultList, ...credentialInjected, ...status];
    const pressure = this.evidence.summarizeNormalBusy(samples, allCalls);
    return {
      targetConcurrency,
      actualConcurrency: allCalls.length,
      elapsedSeconds: LoadReport.round(Number(process.hrtime.bigint() - startedAt) / 1e9, 3),
      mix: { vaultList: vaultList.length, credentialInjected: credentialInjected.length, status: status.length },
      calls: {
        vaultList: this.summarizeCalls(vaultList),
        credentialInjected: this.summarizeCalls(credentialInjected),
        status: this.summarizeCalls(status),
      },
      pgPoolPressure: {
        sampledMetrics: pressure.sampledMetrics,
        pgPoolWaiting: pressure.pgPoolWaiting,
        pgPoolIdle: pressure.pgPoolIdle,
        pgPoolWaitingP95: pressure.pgPoolWaiting.p95Ms,
        pgPoolWaitingMax: pressure.pgPoolWaiting.maxMs,
        pgPoolIdleMin: pressure.pgPoolIdle.minMs,
      },
      failedCalls: pressure.failedCalls,
      deadlineExceededCalls: pressure.deadlineExceededCalls,
      timeoutCalls: pressure.timeoutCalls,
      observations: [
        ...vaultList.map(call => this.observation('vaultList', call)),
        ...credentialInjected.map(call => this.observation('credentialInjected', call)),
        ...status.map(call => this.observation('status', call)),
      ],
    };
  }

  private async samplePool(samples: PoolMetricSample[], sampler: { running: boolean }): Promise<void> {
    let previousSampleSequence = -1;
    while (sampler.running) {
      try {
        const metrics = await this.vault.readMetrics();
        const sampleSequence = this.metricNumber(metrics.sampleSequence);
        if ((sampleSequence === null || sampleSequence > 0) && sampleSequence !== previousSampleSequence) {
          samples.push({ pgPoolWaiting: this.metricNumber(metrics.pgPoolWaiting), pgPoolIdle: this.metricNumber(metrics.pgPoolIdle) });
          if (sampleSequence !== null) previousSampleSequence = sampleSequence;
        }
      } catch { /* an unavailable sample stays absent rather than becoming a fabricated zero */ }
      await new Promise(resolveDelay => setTimeout(resolveDelay, Part2NormalBusyWave.sampleIntervalMs));
    }
  }

  private summarizeCalls(calls: ObservedProbeResult[]): NormalBusyCallReport {
    const base = this.recorder.summarize(calls);
    const outcomes = this.evidence.summarizeNormalBusy([], calls);
    const errorCodes: Record<string, number> = {};
    for (const call of calls) {
      if (call.errorCode) errorCodes[call.errorCode] = (errorCodes[call.errorCode] ?? 0) + 1;
    }
    return { ...base, errorCodes, deadlineExceededCalls: outcomes.deadlineExceededCalls, timeoutCalls: outcomes.timeoutCalls };
  }

  private observation(kind: string, call: ObservedProbeResult): NormalBusyWaveReport['observations'][number] {
    return { kind, requestId: call.requestId, status: call.status, errorCode: call.errorCode, elapsedMs: LoadReport.round(call.elapsedMs) };
  }

  private metricNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  }
}
