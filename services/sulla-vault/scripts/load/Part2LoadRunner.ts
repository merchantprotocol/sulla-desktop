// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { DesktopStreamClient } from './DesktopStreamClient.js';
import { DerivedVaultTestImage } from './DerivedVaultTestImage.mjs';
import { ImageBackedTestVaultInstance } from './ImageBackedTestVaultInstance.js';
import { LoadContainerRuntime } from './LoadContainerRuntime.mjs';
import { LoadOptionsParser, type LoadOptions } from './LoadOptions.js';
import { Part2CallRecorder } from './Part2CallRecorder.js';
import { Part2CredentialCharter } from './Part2CredentialCharter.js';
import { Part2InvalidBodyProbe } from './Part2InvalidBodyProbe.js';
import { Part2LoadEvidence } from './Part2LoadEvidence.js';
import type { ActionReport, InvalidBodyReport, NormalBusyWaveReport, ProbeSummary, WaveReport } from './Part2LoadTypes.js';
import { Part2NormalBusyWave } from './Part2NormalBusyWave.js';
import { Part2ReportBuilder, type Part2RunResults } from './Part2ReportBuilder.js';
import { Part2RunState } from './Part2RunState.js';
import { Part2StreamWave } from './Part2StreamWave.js';
import { SyntheticPostgres } from './SyntheticPostgres.mjs';
import { SyntheticUpstream, type SyntheticUpstreamSnapshot } from './SyntheticUpstream.js';
import { CertificateFactory, MachineCapacityGuard, type MachineCapacity } from './TestAssets.js';
import type { SyntheticServiceIdentities, TestVaultProcessStatus } from './TestVaultInstance.js';
import { VaultProbeClient } from './VaultProbeClient.js';

/** Runs the Part 2 break-it charter against one pinned, disposable, image-backed Vault and prints the evidence. */
export class Part2LoadRunner {
  private static readonly scratchParent = '/mnt/worktrees/_scratch';
  private static readonly timeTo503CeilingMs = 100;

  private readonly evidence = new Part2LoadEvidence();
  private readonly derivedImageBuilder = new DerivedVaultTestImage();
  private readonly state = new Part2RunState();
  private readonly runtime: LoadContainerRuntime;
  private readonly scratchRoot: string;
  private readonly secretMarker = `SYNTHETIC_SECRET_MARKER_${ randomBytes(20).toString('hex') }`;
  private signalHandler?: () => void;
  private shutdownPromise?: Promise<void>;
  private ownsScratch = false;
  private upstream?: SyntheticUpstream;
  private vault?: ImageBackedTestVaultInstance;
  private streamClient?: DesktopStreamClient;
  private probes?: VaultProbeClient;
  private recorder?: Part2CallRecorder;
  private baseline: Part2RunResults['baseline'] = { shortCalls: {}, credentialFingerprint: '' };
  private normalBusy: NormalBusyWaveReport | null = null;
  private readonly waves: WaveReport[] = [];
  private actions: ActionReport[] = [];
  private invalidBodies: InvalidBodyReport | null = null;
  private containerDuringRun: TestVaultProcessStatus | null = null;
  private containerAfterStop: TestVaultProcessStatus | null = null;
  private upstreamSnapshot: SyntheticUpstreamSnapshot | null = null;
  private vaultLogs = '';
  private upstreamLogs = '';
  private readonly cleanup = {
    vaultStopped: false,
    allPrefixedContainersRemoved: false,
    allPrefixedResourcesRemoved: false,
    derivedImageRemoved: false,
    prefixedNetworksRemoved: false,
    prefixedVolumesRemoved: false,
    scratchRemoved: false,
  };

  constructor(private readonly options: LoadOptions, private readonly capacity: MachineCapacity) {
    if (!options.image || !options.namePrefix) throw new Error('Part 2 requires --image and --name-prefix');
    this.runtime = new LoadContainerRuntime(options.namePrefix);
    this.scratchRoot = resolve(Part2LoadRunner.scratchParent, options.namePrefix);
  }

  static async fromArgs(argv: string[]): Promise<Part2LoadRunner> {
    const options = new LoadOptionsParser().parse(argv);
    if (!options.image) throw new Error('Part 2 runner requires --image');
    return new Part2LoadRunner(options, await new MachineCapacityGuard().check());
  }

  async run(): Promise<void> {
    this.installSignalHandlers();
    let failure: unknown = null;
    try {
      await this.startEnvironment();
      await this.runCharter();
    } catch (error) {
      failure = error;
    } finally {
      await this.shutdown();
      this.removeSignalHandlers();
    }
    const results = this.results();
    const builder = new Part2ReportBuilder(this.options, this.capacity, this.evidence);
    const summary = failure ? null : builder.build(results);
    // Fail loudly, without printing any log content, if the marker reached any captured log or the report.
    this.evidence.assertNoSecretLeak({
      vault: this.vaultLogs,
      upstream: this.upstreamLogs,
      runner: `${ JSON.stringify(this.state.eventLog) }\n${ summary ? JSON.stringify(summary) : '' }`,
    }, this.secretMarker);
    if (!this.cleanup.allPrefixedResourcesRemoved) process.stderr.write(`Cleanup warning: Docker resources named ${ this.options.namePrefix }-* or the derived image may remain\n`);
    if (failure) throw failure;
    process.stdout.write(`${ JSON.stringify(summary, null, 2) }\n\n${ builder.renderTable(results) }\n`);
    if (this.state.assertionFailures.length || !this.cleanup.allPrefixedResourcesRemoved) process.exitCode = 1;
  }

  private async startEnvironment(): Promise<void> {
    await mkdir(Part2LoadRunner.scratchParent, { recursive: true, mode: 0o700 });
    await mkdir(this.scratchRoot, { mode: 0o700 });
    this.ownsScratch = true;
    const tempDir = join(this.scratchRoot, 'runtime');
    await mkdir(tempDir, { mode: 0o700 });
    const certificates = await new CertificateFactory().create(tempDir);
    this.state.event('certificates-created');

    this.upstream = new SyntheticUpstream(certificates.upstreamCertificatePem, await readFile(certificates.upstreamPrivateKeyPath));
    const upstreamAddress = await this.upstream.start();
    const identities = this.syntheticIdentities();
    this.vault = new ImageBackedTestVaultInstance({
      tempDir,
      vaultCertificatePath: certificates.vaultCertificatePath,
      vaultPrivateKeyPath: certificates.vaultPrivateKeyPath,
      vaultCertificatePem: certificates.vaultCertificatePem,
      upstreamCertificatePath: certificates.upstreamCertificatePath,
      upstreamOrigin: upstreamAddress.origin,
      identities,
    }, {
      imageRef: this.options.image,
      expectedCommitSha: this.options.expectedCommitSha,
      namePrefix: this.options.namePrefix,
      runtime: this.runtime,
      database: new SyntheticPostgres(this.runtime, this.runtime.name('postgres'), tempDir),
      vaultEnv: this.options.vaultEnv,
    });
    await this.vault.start();
    this.state.assertNotAborted();
    const { principalId } = await this.vault.provisionSyntheticCredential(this.initialCredential());
    process.env.XDG_DATA_HOME = join(tempDir, 'xdg-data');
    this.streamClient = new DesktopStreamClient(this.vault.origin, upstreamAddress.origin, principalId, identities);
    await this.streamClient.create();
    this.probes = new VaultProbeClient(this.vault.origin, upstreamAddress.origin, principalId, identities, certificates.vaultCertificatePem);
    this.recorder = new Part2CallRecorder(this.upstream, this.evidence);
    this.state.event('test-vault-ready');
  }

  private async runCharter(): Promise<void> {
    const vault = this.require(this.vault, 'Image-backed test Vault');
    const probes = this.require(this.probes, 'Vault probe client');
    const recorder = this.require(this.recorder, 'Call recorder');
    await this.captureBaseline(probes, recorder);
    this.normalBusy = await new Part2NormalBusyWave(vault, probes, this.evidence, recorder)
      .run(this.options.normalBusyConcurrency, `${ this.secretMarker }:website-password`);
    this.state.event('normal-busy-complete');

    const wave = new Part2StreamWave(
      this.require(this.streamClient, 'Desktop stream client'), probes, this.require(this.upstream, 'Synthetic upstream'),
      this.evidence, recorder, this.state,
      { concurrency: this.options.concurrency, holdSeconds: this.options.holdSeconds, cancelCount: this.options.cancelCount, timeTo503CeilingMs: Part2LoadRunner.timeTo503CeilingMs },
    );
    const charter = new Part2CredentialCharter(vault, probes, this.evidence, recorder, this.state, this.secretMarker, this.options.unlockTimeoutSeconds);
    let charterPending = true;
    for (const bodyKb of this.options.bodySizesKb) {
      for (let repeat = 1; repeat <= this.options.repeats; repeat++) {
        this.state.assertNotAborted();
        const midLoad = charterPending
          ? async() => {
            this.actions = (await charter.run(this.initialCredential())).actions;
            this.invalidBodies = await new Part2InvalidBodyProbe(probes, this.state).run();
          }
          : async() => undefined;
        charterPending = false;
        this.waves.push(await wave.run(bodyKb, repeat, midLoad));
        this.state.event(`wave-complete:${ bodyKb }kb:${ repeat }`);
      }
    }

    this.containerDuringRun = await vault.status();
    if ((this.containerDuringRun.restartCount ?? 0) > 0) this.state.fail('Vault container restarted during the run');
    if (this.containerDuringRun.exitCode !== null) this.state.fail(`Vault container exited during the run with code ${ this.containerDuringRun.exitCode }`);
    if (this.containerDuringRun.heapOom) this.state.fail('Vault container was OOM-killed during the run');
  }

  private async captureBaseline(probes: VaultProbeClient, recorder: Part2CallRecorder): Promise<void> {
    const [status, broker] = await Promise.all([probes.runObservedGroup('status', 5), probes.runObservedGroup('brokerExecute', 5)]);
    recorder.requireFreshSuccess(broker, this.initialCredential(), 'at baseline');
    const shortCalls: Record<string, ProbeSummary> = { status: recorder.summarize(status), toolExecute: recorder.summarize(broker) };
    this.baseline = { shortCalls, credentialFingerprint: recorder.fingerprint(this.initialCredential()) };
  }

  /** Idempotent: Ctrl-C, SIGTERM, failure and success all converge here exactly once. */
  private shutdown(): Promise<void> {
    this.shutdownPromise ??= this.closeOwnedResources();
    return this.shutdownPromise;
  }

  private async closeOwnedResources(): Promise<void> {
    this.state.abortActiveCalls();
    await this.streamClient?.close().catch(() => undefined);
    await this.probes?.close().catch(() => undefined);
    if (this.vault) {
      try {
        await this.vault.stop();
        this.cleanup.vaultStopped = true;
      } catch (error) { this.state.event(`cleanup-vault-error:${ error instanceof Error ? error.name : 'unknown' }`); }
      const vaultCleanup = this.vault.cleanupStatus;
      this.cleanup.allPrefixedContainersRemoved = vaultCleanup.containersRemoved;
      this.cleanup.prefixedNetworksRemoved = vaultCleanup.networksRemoved;
      this.cleanup.prefixedVolumesRemoved = vaultCleanup.volumesRemoved;
      this.cleanup.derivedImageRemoved = vaultCleanup.imageRemoved;
      this.containerAfterStop = await this.vault.status().catch(() => null);
      this.vaultLogs = await this.vault.readContainerLogs().catch(() => '');
    }
    const ownedImage = this.vault?.cleanupImageRef;
    if (ownedImage) {
      this.cleanup.allPrefixedContainersRemoved = this.sweepPrefixedContainers();
      try {
        const cleanup = this.runtime.cleanupOwnedResources(ownedImage);
        this.cleanup.allPrefixedContainersRemoved = cleanup.containersRemoved;
        this.cleanup.prefixedNetworksRemoved = cleanup.networksRemoved;
        this.cleanup.prefixedVolumesRemoved = cleanup.volumesRemoved;
        this.cleanup.derivedImageRemoved = cleanup.imageRemoved;
        this.cleanup.allPrefixedResourcesRemoved = Object.values(cleanup).every(Boolean);
      } catch {
        this.cleanup.allPrefixedResourcesRemoved = false;
      }
    }
    if (this.upstream) {
      await this.upstream.stop().catch(() => undefined);
      this.upstreamLogs = this.upstream.capturedLogs();
      this.upstreamSnapshot = this.upstream.snapshot();
      this.recorder?.countFingerprints(this.upstreamSnapshot);
    }
    if (this.ownsScratch) {
      await rm(this.scratchRoot, { recursive: true, force: true }).catch(() => undefined);
      this.cleanup.scratchRemoved = true;
    }
  }

  /** Last line of hygiene: force-remove anything still carrying this run's prefix, then verify none remain. */
  private sweepPrefixedContainers(): boolean {
    try {
      for (const name of this.runtime.prefixedContainerNames()) {
        try { this.runtime.remove(name); } catch { /* verified below */ }
      }
      return this.runtime.prefixedContainerNames().length === 0;
    } catch {
      return false;
    }
  }

  private results(): Part2RunResults {
    return {
      baseline: this.baseline,
      normalBusy: this.normalBusy,
      waves: this.waves,
      actions: this.actions,
      invalidBodies: this.invalidBodies,
      vaultLogs: this.vaultLogs,
      containerDuringRun: this.containerDuringRun,
      containerAfterStop: this.containerAfterStop,
      upstream: this.upstreamSnapshot,
      fingerprintsReceived: this.recorder?.fingerprintsReceived() ?? {},
      assertionFailures: this.state.assertionFailures,
      eventLog: this.state.eventLog,
      cleanup: this.cleanup,
      cleanupCommands: this.runtime.cleanupCommandList(
        this.derivedImageBuilder.tag(this.options.expectedCommitSha, this.options.namePrefix),
      ),
    };
  }

  private initialCredential(): string { return `${ this.secretMarker }:initial`; }

  private syntheticIdentities(): SyntheticServiceIdentities {
    const token = () => randomBytes(48).toString('base64url');
    return { broker: token(), control: token(), approval: token(), files: token(), bootstrap: token() };
  }

  private installSignalHandlers(): void {
    this.signalHandler = () => {
      this.state.markAborted();
      process.stderr.write(`Interrupted: removing ${ this.options.namePrefix }-* containers before exit\n`);
      void this.shutdown().finally(() => process.exit(130));
    };
    process.on('SIGINT', this.signalHandler);
    process.on('SIGTERM', this.signalHandler);
  }

  private removeSignalHandlers(): void {
    if (!this.signalHandler) return;
    process.removeListener('SIGINT', this.signalHandler);
    process.removeListener('SIGTERM', this.signalHandler);
    this.signalHandler = undefined;
  }

  private require<T>(value: T | undefined, label: string): T {
    if (value === undefined) throw new Error(`${ label } is not ready`);
    return value;
  }
}
