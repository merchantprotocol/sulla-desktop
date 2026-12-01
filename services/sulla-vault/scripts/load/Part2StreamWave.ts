// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopStreamClient, StreamCall, StreamCallOutcome } from './DesktopStreamClient.js';
import type { Part2CallRecorder } from './Part2CallRecorder.js';
import type { Part2LoadEvidence } from './Part2LoadEvidence.js';
import type { WaveReport } from './Part2LoadTypes.js';
import type { Part2RunState } from './Part2RunState.js';
import { LoadReport } from './Report.js';
import type { SyntheticUpstream } from './SyntheticUpstream.js';
import type { VaultProbeClient } from './VaultProbeClient.js';

export interface StreamWaveSettings {
  concurrency: number;
  holdSeconds: number;
  cancelCount: number;
  /** p95 ceiling for time-to-503 once the Vault starts shedding. */
  timeTo503CeilingMs: number;
}

/**
 * One wave: N concurrent provider streams at a fixed body size, short tool/status calls alongside, then
 * mid-stream cancels and any mid-load actions while the remaining streams are still held open.
 */
export class Part2StreamWave {
  constructor(
    private readonly client: DesktopStreamClient,
    private readonly probes: VaultProbeClient,
    private readonly upstream: SyntheticUpstream,
    private readonly evidence: Part2LoadEvidence,
    private readonly recorder: Part2CallRecorder,
    private readonly state: Part2RunState,
    private readonly settings: StreamWaveSettings,
  ) {}

  async run(bodyKb: number, repeat: number, midLoad: () => Promise<void>): Promise<WaveReport> {
    this.recorder.countFingerprints(this.upstream.snapshot());
    this.upstream.reset();
    const body = this.syntheticProviderBody(bodyKb);
    const waveStartNs = process.hrtime.bigint();
    const startOffsetMs = new Map<string, number>();
    const completedAtNs = new Map<string, bigint>();
    const calls: StreamCall[] = Array.from({ length: this.settings.concurrency }, () => {
      const call = this.client.open({ holdSeconds: Math.max(1, this.settings.holdSeconds), body });
      startOffsetMs.set(call.id, Number(process.hrtime.bigint() - waveStartNs) / 1e6);
      return call;
    });
    this.state.track(calls);
    try {
      const headers = await Promise.all(calls.map(call => call.headers));
      this.state.assertNotAborted();
      const [toolExecute, status] = await Promise.all([
        this.probes.runObservedGroup('brokerExecute', Math.min(10, this.settings.concurrency)),
        this.probes.runObservedGroup('status', Math.min(10, this.settings.concurrency)),
      ]);

      const requestedCancels = Math.min(this.settings.cancelCount, calls.length);
      const reachedUpstream = this.upstream.snapshot().credentialFingerprintByRequestId;
      const admittedIds = new Set(headers.filter(header => this.isSuccess(header.status) && reachedUpstream[header.id]).map(header => header.id));
      const toCancel = calls.filter(call => admittedIds.has(call.id)).slice(0, requestedCancels);
      const activeAtAbort = this.upstream.snapshot().activeStreams;
      for (const call of toCancel) call.abort();

      await midLoad();
      const outcomes: StreamCallOutcome[] = await Promise.all(calls.map(call => call.done.then(outcome => {
        completedAtNs.set(call.id, process.hrtime.bigint());
        return outcome;
      })));
      const waveEndNs = process.hrtime.bigint();
      this.state.assertNotAborted();
      this.checkOutcomes(outcomes, bodyKb, repeat);
      const canceled = outcomes.filter(outcome => outcome.canceled).length;
      if (canceled < requestedCancels) {
        this.state.fail(`Only ${ canceled } of ${ requestedCancels } requested mid-stream cancels were observed (${ toCancel.length } eligible requests reached the synthetic upstream)`);
      }

      const snapshot = this.upstream.snapshot();
      this.recorder.countFingerprints(snapshot);
      const shedding = this.evidence.summarizeShedding(headers.map(header => ({
        status: header.status, elapsedMs: header.elapsedMs, retryAfter: header.retryAfter ?? null,
      })), this.settings.timeTo503CeilingMs);
      const first503 = headers
        .filter(header => header.status === 503 && header.elapsedMs !== null)
        .map(header => (startOffsetMs.get(header.id) ?? 0) + (header.elapsedMs ?? 0));
      const completedInFlight = outcomes.filter(outcome => this.isSuccess(outcome.status) && !outcome.failed && !outcome.canceled);
      const lastInFlightNs = completedInFlight.reduce((latest, outcome) => {
        const at = completedAtNs.get(outcome.id) ?? waveStartNs;
        return at > latest ? at : latest;
      }, waveStartNs);
      const readmission = await this.readmission(waveEndNs);
      if (shedding.status503Count) {
        for (const failure of shedding.failures) this.state.fail(`${ bodyKb } KB wave ${ repeat }: ${ failure }`);
        if (!completedInFlight.length) this.state.fail(`${ bodyKb } KB wave ${ repeat }: no admitted in-flight call completed while shedding`);
        if (!readmission.admitted) this.state.fail(`${ bodyKb } KB wave ${ repeat }: Vault did not readmit a call after the wave drained`);
      }

      const statusCodes: Record<string, number> = {};
      for (const header of headers) {
        const code = header.status === null ? 'no_headers' : String(header.status);
        statusCodes[code] = (statusCodes[code] ?? 0) + 1;
      }
      return {
        bodyKb,
        repeat,
        elapsedSeconds: LoadReport.round(Number(waveEndNs - waveStartNs) / 1e9, 2),
        requested: calls.length,
        statusCodes,
        failures: outcomes.filter(outcome => outcome.failed).length,
        canceled,
        upstreamActivePeak: snapshot.maxConcurrentStreams,
        upstreamRequests: snapshot.totalStreamRequests,
        requestBodyBytes: snapshot.requestBodyBytes,
        requestBodyMaxBytes: snapshot.maxRequestBodyBytes,
        headers: LoadReport.latency(headers.map(header => header.elapsedMs).filter((value): value is number => value !== null)),
        shortCalls: { toolExecute: this.recorder.summarize(toolExecute), status: this.recorder.summarize(status) },
        cancellations: { requested: requestedCancels, actuallyCanceled: canceled, activeAtAbort },
        shedding: {
          ...shedding,
          first503AtMs: first503.length ? LoadReport.round(Math.min(...first503)) : null,
          inFlightCallsCompleted: completedInFlight.length,
          inFlightCompletionSeconds: LoadReport.round(Number(lastInFlightNs - waveStartNs) / 1e9, 2),
          readmission,
        },
      };
    } finally {
      this.state.untrackAll();
    }
  }

  private checkOutcomes(outcomes: StreamCallOutcome[], bodyKb: number, repeat: number): void {
    try { this.evidence.assertWaveOutcomes(outcomes); }
    catch (error) {
      this.state.fail(`${ bodyKb } KB wave ${ repeat }: ${ error instanceof Error ? error.message : 'invalid wave outcome' }`);
    }
  }

  /** One credential-injected call after the wave fully drains: does the Vault admit work again? */
  private async readmission(drainedAtNs: bigint): Promise<WaveReport['shedding']['readmission']> {
    const [probe] = await this.probes.runObservedGroup('brokerExecute', 1);
    return {
      status: probe?.status ?? null,
      elapsedMs: LoadReport.round(probe?.elapsedMs ?? 0),
      afterDrainMs: probe ? LoadReport.round(Number(BigInt(probe.completedAtNs) - drainedAtNs) / 1e6) : null,
      admitted: this.isSuccess(probe?.status ?? null),
    };
  }

  private syntheticProviderBody(bodyKb: number): Record<string, unknown> {
    const targetBytes = bodyKb * 1_000;
    const empty = JSON.stringify({ model: 'gpt-4.1', input: '', stream: true });
    const inputBytes = targetBytes - Buffer.byteLength(empty);
    if (inputBytes < 1) throw new Error('Synthetic provider JSON size is too small');
    return { model: 'gpt-4.1', input: 'x'.repeat(inputBytes), stream: true };
  }

  private isSuccess(status: number | null): boolean { return status !== null && status >= 200 && status < 300; }
}
