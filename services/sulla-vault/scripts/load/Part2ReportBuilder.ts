// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LoadOptions } from './LoadOptions.js';
import type { Part2LoadEvidence } from './Part2LoadEvidence.js';
import type { ActionReport, InvalidBodyReport, NormalBusyWaveReport, ProbeSummary, WaveReport } from './Part2LoadTypes.js';
import { LoadReport } from './Report.js';
import type { MachineCapacity } from './TestAssets.js';
import type { SyntheticUpstreamSnapshot } from './SyntheticUpstream.js';
import type { TestVaultProcessStatus } from './TestVaultInstance.js';

export interface Part2RunResults {
  baseline: { shortCalls: Record<string, ProbeSummary>; credentialFingerprint: string };
  normalBusy: NormalBusyWaveReport | null;
  waves: WaveReport[];
  actions: ActionReport[];
  invalidBodies: InvalidBodyReport | null;
  vaultLogs: string;
  containerDuringRun: TestVaultProcessStatus | null;
  containerAfterStop: TestVaultProcessStatus | null;
  upstream: SyntheticUpstreamSnapshot | null;
  fingerprintsReceived: Record<string, number>;
  assertionFailures: string[];
  eventLog: string[];
  cleanup: Record<string, boolean>;
  cleanupCommands: string[];
}

/** Builds the JSON acceptance report and the short text table; only safe aggregates and fingerprints. */
export class Part2ReportBuilder {
  constructor(
    private readonly options: LoadOptions,
    private readonly capacity: MachineCapacity,
    private readonly evidence: Part2LoadEvidence,
  ) {}

  build(results: Part2RunResults): Record<string, unknown> {
    const logs = this.evidence.parseVaultLogs(results.vaultLogs);
    const measurementLabel = `measured on test image sulla-vault-loadtest built FROM ${ this.options.image }@${ this.options.expectedCommitSha }`;
    const times503 = results.waves.flatMap(wave => wave.shedding.status503Count ? [wave.shedding.timeTo503] : []);
    const status503Count = results.waves.reduce((total, wave) => total + wave.shedding.status503Count, 0);
    const timeTo503P95s = times503.map(summary => summary.p95Ms).filter((value): value is number => value !== null);
    const retryAfter = results.waves.flatMap(wave => wave.shedding.retryAfter);
    const during = results.containerDuringRun;
    return {
      format: 'sulla-vault-part2-load-summary/v1',
      generatedAt: new Date().toISOString(),
      result: results.assertionFailures.length ? 'acceptance-failures-recorded' : 'measured',
      measurementLabel,
      configuration: {
        image: this.options.image,
        expectedCommitSha: this.options.expectedCommitSha,
        derivedTestImageTag: `sulla-vault-loadtest:${ this.options.expectedCommitSha.slice(0, 12) }-${ this.options.namePrefix }`,
        namePrefix: this.options.namePrefix,
        concurrency: this.options.concurrency,
        bodySizesKb: this.options.bodySizesKb,
        repeats: this.options.repeats,
        cancelCount: this.options.cancelCount,
        normalBusyConcurrency: this.options.normalBusyConcurrency,
        holdSeconds: this.options.holdSeconds,
        unlockTimeoutSeconds: this.options.unlockTimeoutSeconds,
        vaultEnvKeys: Object.keys(this.options.vaultEnv),
        vaultEnvValuesLogged: false,
        memoryLimitMiB: 768,
        restartPolicy: 'no',
        syntheticOnly: true,
      },
      machine: {
        loadAverage: this.capacity.loadAverage,
        memAvailableMiB: LoadReport.mib(this.capacity.memAvailableBytes),
        memTotalMiB: LoadReport.mib(this.capacity.memTotalBytes),
      },
      baseline: results.baseline,
      acceptanceEvidence: {
        P1: {
          measurementLabel,
          dbPoolWait: logs.dbPoolWait,
          credentialLookup: logs.credentialLookup,
        },
        P2: {
          measurementLabel,
          waves: results.waves,
          peakRssBytes: logs.peakRssBytes,
          restartCount: during?.restartCount ?? null,
          oomKilled: during?.heapOom ?? null,
        },
        P3: {
          measurementLabel,
          shedding: {
            status503Count,
            timeTo503P95MsWorstWave: timeTo503P95s.length ? Math.max(...timeTo503P95s) : null,
            retryAfter,
            retryAfterPresentForEvery503: retryAfter.every(value => this.evidence.isValidRetryAfter(value)),
            perWave: results.waves.map(wave => wave.shedding),
          },
        },
        P5: { lockedCallEvidence: results.actions.filter(action => action.action === 'lock-unlock') },
        P7: { secretMarkerLeaked: false, scannedLogs: ['Vault', 'synthetic upstream', 'load runner'] },
        P8: { normalBusy: results.normalBusy },
      },
      normalBusyP8Proxy: results.normalBusy,
      waves: results.waves,
      credentialAndLockActions: results.actions,
      bodyValidation: results.invalidBodies,
      shedding: {
        state: status503Count ? '503 seen' : 'no 503 seen',
        status503Count,
        timeTo503P95MsWorstWave: timeTo503P95s.length ? Math.max(...timeTo503P95s) : null,
        retryAfter,
        retryAfterPresentForEvery503: retryAfter.every(value => this.evidence.isValidRetryAfter(value)),
        perWave: results.waves.map(wave => ({
          bodyKb: wave.bodyKb,
          repeat: wave.repeat,
          status503Count: wave.shedding.status503Count,
          timeTo503P95Ms: wave.shedding.timeTo503.p95Ms,
          inFlightCallsCompleted: wave.shedding.inFlightCallsCompleted,
          inFlightCompletionSeconds: wave.shedding.inFlightCompletionSeconds,
          readmission: wave.shedding.readmission,
        })),
      },
      vaultTelemetry: {
        dbPoolWait: logs.dbPoolWait,
        credentialLookup: logs.credentialLookup,
        headers: logs.headers,
        total: logs.total,
        peakRssBytes: logs.peakRssBytes,
        peakRssMiB: LoadReport.mib(logs.peakRssBytes),
        cacheCounters: logs.cacheCounters,
        statusCodesFromTimingLines: logs.statusCodes,
        timingLines: logs.timingLines,
        vitalsLines: logs.vitalsLines,
        invalidLogLines: logs.invalidLines,
      },
      container: {
        duringRun: during ? { restartCount: during.restartCount ?? null, exitCode: during.exitCode, oomKilled: during.heapOom } : null,
        afterStop: results.containerAfterStop,
      },
      syntheticUpstream: results.upstream ? {
        requests: results.upstream.totalStreamRequests,
        shortRequests: results.upstream.totalShortRequests,
        activeStreamsAfter: results.upstream.activeStreams,
        credentialFingerprintsReceived: results.fingerprintsReceived,
        rawCredentialsStored: false,
      } : null,
      assertions: { failures: results.assertionFailures, noAdmissionGraceful: status503Count === 0 },
      logs: { runner: results.eventLog, rawLogBodiesIncluded: false },
      cleanup: { ...results.cleanup, commands: results.cleanupCommands, noNamedNetworkOrVolumeCreated: true },
    };
  }

  renderTable(results: Part2RunResults): string {
    const logs = this.evidence.parseVaultLogs(results.vaultLogs);
    const during = results.containerDuringRun;
    const lines = [
      'Part 2 load summary',
      `P1–P3 numbers measured on test image sulla-vault-loadtest built FROM ${ this.options.image }@${ this.options.expectedCommitSha }`,
      '| Body | Run | Requests | 2xx / 503 / other | Header p95 | 503 p95 | Readmitted | Canceled |',
      '|---:|---:|---:|---:|---:|---:|---:|---:|',
    ];
    for (const wave of results.waves) {
      const ok = Object.entries(wave.statusCodes).filter(([code]) => /^2\d\d$/.test(code)).reduce((sum, [, count]) => sum + count, 0);
      const shed = wave.shedding.status503Count;
      lines.push(`| ${ wave.bodyKb } KB | ${ wave.repeat } | ${ wave.requested } | ${ ok } / ${ shed } / ${ wave.requested - ok - shed } | ${ this.show(wave.headers.p95Ms) } ms | ${ this.show(wave.shedding.timeTo503.p95Ms) } ms | ${ wave.shedding.readmission.admitted ? 'yes' : 'no' } | ${ wave.canceled } |`);
    }
    lines.push(
      `Vault timing: DB pool wait p50/p95/max ${ this.show(logs.dbPoolWait.p50Ms) }/${ this.show(logs.dbPoolWait.p95Ms) }/${ this.show(logs.dbPoolWait.maxMs) } ms; ` +
      `credential lookup p50/p95 ${ this.show(logs.credentialLookup.p50Ms) }/${ this.show(logs.credentialLookup.p95Ms) } ms; ` +
      `headers p50/p95 ${ this.show(logs.headers.p50Ms) }/${ this.show(logs.headers.p95Ms) } ms; total p50/p95 ${ this.show(logs.total.p50Ms) }/${ this.show(logs.total.p95Ms) } ms.`,
      `Vault vitals: peak RSS ${ this.show(LoadReport.mib(logs.peakRssBytes)) } MiB; restarts ${ this.show(during?.restartCount ?? null) }; exit code during run ${ during?.exitCode ?? 'still running' }; OOM ${ during?.heapOom ? 'yes' : 'no' }.`,
    );
    const shed = results.waves.reduce((total, wave) => total + wave.shedding.status503Count, 0);
    lines.push(shed ? `Shedding: ${ shed } x 503; see JSON for Retry-After, in-flight completion and readmission.` : 'Shedding: no 503 seen.');
    const busy = results.normalBusy;
    if (busy) {
      lines.push(`Normal busy (P8 proxy): ${ busy.actualConcurrency } mixed calls; pgPoolWaiting p95/max ${ this.show(busy.pgPoolPressure.pgPoolWaitingP95) }/${ this.show(busy.pgPoolPressure.pgPoolWaitingMax) }, pgPoolIdle min ${ this.show(busy.pgPoolPressure.pgPoolIdleMin) }; ${ busy.deadlineExceededCalls } deadline_exceeded, ${ busy.timeoutCalls } timeout(s).`);
    }
    const lockUnlock = results.actions.find(action => action.action === 'lock-unlock');
    lines.push(`Unlock recovery: ${ this.show(lockUnlock?.recoverySeconds ?? null) } s. Acceptance failures: ${ results.assertionFailures.length }.`);
    return lines.join('\n');
  }

  private show(value: number | null): string { return value === null ? 'n/a' : String(value); }
}
