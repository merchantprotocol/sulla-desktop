// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { chmod, readlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Agent, fetch as undiciFetch } from 'undici';

import { LoadContainerRuntime } from './LoadContainerRuntime.mjs';
import { DerivedVaultTestImage, TEST_IMAGE_NODE_OPTIONS } from './DerivedVaultTestImage.mjs';
import type { SyntheticPostgres } from './SyntheticPostgres.mjs';
import { SyntheticVaultDatabaseRepository } from './Repositories/SyntheticVaultDatabaseRepository.js';
import type { ProcessHandles } from './TestAssets.js';
import { REQUIRED_VAULT_MEMORY_BYTES, VaultImagePreflight } from './VaultImagePreflight.mjs';
import { VaultTelemetryCollector } from './VaultTelemetryCollector.mjs';
import { TestVaultSetupApi, type LoadTestVaultInstance, type SyntheticServiceIdentities, type TestVaultOptions, type TestVaultProcessStatus } from './TestVaultInstance.js';

const TEST_VAULT_PORT = 40_135;
const POSTGRES_PORT = 55_432;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

export interface ImageBackedVaultConfig {
  imageRef: string;
  expectedCommitSha: string;
  namePrefix: string;
  runtime: LoadContainerRuntime;
  database: SyntheticPostgres;
  vaultEnv: Record<string, string>;
}

/** Container-backed test adapter; the derived image preserves the shipped ENTRYPOINT/CMD and runs dist/index.js. */
export class ImageBackedTestVaultInstance implements LoadTestVaultInstance {
  readonly origin = `https://127.0.0.1:${ TEST_VAULT_PORT }`;
  readonly pid = undefined;
  readonly containerName: string;
  private readonly derivedImageBuilder = new DerivedVaultTestImage();
  private readonly adminAgent: Agent;
  private containerMayExist = false;
  private databaseMayExist = false;
  private derivedImageMayExist = false;
  private derivedImageRef = '';
  private removed = false;
  private finalStatus: TestVaultProcessStatus = { pid: null, exitCode: null, signal: null, heapOom: null };
  private logs = '';
  private telemetry = new VaultTelemetryCollector();
  private telemetryFetchedAt = 0;
  private cleanupState = { containersRemoved: false, networksRemoved: false, volumesRemoved: false, imageRemoved: false };
  private setupApi?: TestVaultSetupApi;

  constructor(private readonly options: TestVaultOptions, private readonly image: ImageBackedVaultConfig) {
    this.containerName = image.runtime.name('vault');
    this.adminAgent = new Agent({ connect: { ca: options.vaultCertificatePem } });
  }

  get cleanupStatus(): Record<string, boolean> { return { ...this.cleanupState }; }
  get cleanupImageRef(): string | undefined { return this.derivedImageMayExist ? this.derivedImageRef : undefined; }

  async start(): Promise<void> {
    VaultImagePreflight.validateSyntheticOrigin(this.options.upstreamOrigin);
    VaultImagePreflight.validateSyntheticDatabaseUrl(this.image.database.url);
    VaultImagePreflight.validateSyntheticIdentities(this.options.identities);
    await this.assertScratchAndCertificateFiles();
    this.image.runtime.assertNoPrefixedResourceCollision();
    await this.assertPortsAvailable();

    const agentNamespace = await readlink('/proc/self/ns/net');
    if (!/^net:\[[0-9]+\]$/.test(agentNamespace)) throw new Error('T1 refused: agent network namespace identity is unavailable');
    const processIdentity = this.testProcessIdentity();
    await this.image.runtime.ensureImage(this.image.imageRef);
    this.derivedImageRef = this.derivedImageBuilder.tag(this.image.expectedCommitSha, this.image.namePrefix);
    this.image.runtime.assertNoImageCollision(this.derivedImageRef);
    const scriptsPath = resolve(REPO_ROOT, 'services/sulla-vault/scripts/load');
    const buildContext = resolve(this.options.tempDir, 'derived-image');
    await this.derivedImageBuilder.prepareContext(buildContext, this.image.imageRef, scriptsPath);
    this.derivedImageMayExist = true;
    this.image.runtime.buildImage(buildContext, this.derivedImageRef);
    const probeNamespace = this.image.runtime.runOnce(
      ['--entrypoint', 'cat'],
      this.image.imageRef,
      ['/proc/self/ns/net'],
    ).trim();
    VaultImagePreflight.validateNamespace(agentNamespace, probeNamespace);

    // All resources use this job's own names. PostgreSQL gets only tmpfs PGDATA and must be empty.
    this.databaseMayExist = true;
    await this.image.database.start();
    VaultImagePreflight.validateSyntheticDatabaseUrl(this.image.database.url);
    const applicationTableCount = new SyntheticVaultDatabaseRepository(this.image.database).countApplicationTables();
    VaultImagePreflight.validateFreshPostgresTableCount(applicationTableCount);

    await this.writeVaultEnvironment(processIdentity);
    const certificateDir = resolve(this.options.tempDir, 'certificates');
    const envFile = resolve(this.options.tempDir, 'vault.env');
    this.containerMayExist = true;
    this.image.runtime.tool('run', {
      image: this.derivedImageRef,
      name: this.containerName,
      options: this.image.runtime.options([
        '-d',
        '--restart=no',
        ...this.image.runtime.networkArgs(),
        '--memory=768m',
        '--env-file', envFile,
        // Leave the image entrypoint root setup and su-exec handoff intact.
        // --user + --cap-drop=ALL prevented su-exec from changing uid/gid.
        '--security-opt=no-new-privileges',
        '-v', `${ certificateDir }:/run/sulla-load-certificates:ro`,
        '--tmpfs', `/tmp/sulla-load-audit:rw,noexec,nosuid,nodev,mode=0700,uid=${ processIdentity.uid },gid=${ processIdentity.gid }`,
      ]),
    });
    await this.waitForReady();
  }

  async provisionSyntheticCredential(value?: string): Promise<{ principalId: string }> {
    this.setupApi = new TestVaultSetupApi(this.origin, this.options.vaultCertificatePem);
    const principalId = await this.setupApi.createUserAndCredential(this.options.identities, value);
    return { principalId };
  }

  async provisionSyntheticWebsiteLogin(password: string): Promise<void> {
    await this.requireSetupApi().createSyntheticWebsiteLogin(password);
  }

  async rotateCredential(value: string): Promise<void> { await this.requireSetupApi().rotateCredential(value); }
  async revokeCredential(): Promise<void> { await this.requireSetupApi().revokeCredential(); }
  async changeCredentialPolicy(allowed: boolean): Promise<void> { await this.requireSetupApi().changeCredentialPolicy(allowed); }
  async lock(): Promise<void> { await this.requireSetupApi().lock(); }
  async unlock(): Promise<void> { await this.requireSetupApi().unlock(); }

  async readMetrics(): Promise<Record<string, unknown>> {
    const telemetry = await this.readTelemetryRecords();
    const vitals = Array.isArray(telemetry.vitals) ? telemetry.vitals as Array<Record<string, unknown>> : [];
    const latest = vitals.at(-1);
    const sampleSequence = vitals.length;
    return {
      ...(latest ?? {}),
      memory: latest ? { rss: latest.rssBytes, heapUsed: latest.heapUsedBytes } : undefined,
      processHandles: { fdCount: null, socketCount: latest?.openSockets ?? null },
      nodeVersion: this.preloadNodeVersion(),
      nodeOptions: TEST_IMAGE_NODE_OPTIONS,
      uvThreadpoolSize: '16',
      cgroupMemoryLimitBytes: REQUIRED_VAULT_MEMORY_BYTES,
      imageRef: this.image.imageRef,
      bakedCommitSha: this.image.expectedCommitSha,
      sampleSequence,
    };
  }

  async readProcessHandles(): Promise<ProcessHandles> {
    try {
      const metrics = await this.readMetrics();
      const handles = metrics.processHandles as Record<string, unknown> | undefined;
      const socketCount = handles?.socketCount;
      return { fdCount: null, socketCount: Number.isSafeInteger(socketCount) && Number(socketCount) >= 0 ? Number(socketCount) : null };
    } catch { /* unknown counts are reported as null and cannot satisfy the cancellation gate */ }
    return { fdCount: null, socketCount: null };
  }

  async readRequestTimings(): Promise<Record<string, string>> { return {}; }

  async readTelemetryRecords(): Promise<Record<string, unknown>> {
    if (!this.removed && Date.now() - this.telemetryFetchedAt >= 1_000) {
      this.logs = this.image.runtime.logs(this.containerName);
      this.telemetry = new VaultTelemetryCollector();
      for (const line of this.logs.split(/\r?\n/)) this.telemetry.record(line);
      this.telemetryFetchedAt = Date.now();
    }
    return this.telemetry.snapshot();
  }

  async status(): Promise<TestVaultProcessStatus> {
    if (this.removed) return { ...this.finalStatus };
    const inspect = this.image.runtime.inspectHealth(this.containerName);
    const stateParts = this.image.runtime.containerState(this.containerName) ?? [];
    const state = stateParts[1] ?? '';
    const statusText = stateParts[2] ?? '';
    const exitCode = this.numberFrom(inspect, /"ExitCode"\s*:\s*(\d+)/i) ?? this.numberFrom(statusText, /Exited\s*\((\d+)\)/i);
    const restartCount = this.numberFrom(inspect, /"RestartCount"\s*:\s*(\d+)/i) ?? 0;
    const oom = /"OOMKilled"\s*:\s*true/i.test(inspect);
    const running = state.toLowerCase() === 'running' || /\brunning\b/i.test(statusText);
    return { pid: null, exitCode: running ? null : exitCode ?? 1, signal: null, heapOom: oom, restartCount };
  }

  async readContainerLogs(): Promise<string> {
    if (this.removed) return this.logs;
    this.logs = this.image.runtime.logs(this.containerName);
    this.telemetry = new VaultTelemetryCollector();
    for (const line of this.logs.split(/\r?\n/)) this.telemetry.record(line);
    this.telemetryFetchedAt = Date.now();
    return this.logs;
  }

  async stop(): Promise<void> {
    const errors: unknown[] = [];
    if (this.containerMayExist) {
      try { this.image.runtime.stop(this.containerName); } catch { /* it may already have exited */ }
      try { this.finalStatus = await this.status(); } catch { this.finalStatus = { pid: null, exitCode: 1, signal: null, heapOom: null }; }
      try { this.logs = await this.readContainerLogs(); } catch { /* caller may already have captured logs */ }
    }
    if (this.derivedImageMayExist) {
      try { this.cleanupState = this.image.runtime.cleanupOwnedResources(this.derivedImageRef); } catch (error) { errors.push(error); }
    } else {
      if (this.containerMayExist) await this.removeOwnedContainer(this.containerName, errors);
      if (this.databaseMayExist) await this.removeOwnedContainer(this.image.database.name, errors);
    }
    await this.setupApi?.close().catch(error => errors.push(error));
    this.setupApi = undefined;
    await this.adminAgent.close().catch(error => errors.push(error));
    this.removed = errors.length === 0;
    if (!this.removed) throw new Error('T1 cleanup failed: a job-prefixed test container, network, volume, or derived image remains');
  }

  private async writeVaultEnvironment(processIdentity: { uid: number; gid: number }): Promise<void> {
    const certificateDir = '/run/sulla-load-certificates';
    const identities = this.options.identities;
    const values: Record<string, string> = {
      ...this.image.vaultEnv,
      // Match the owner of the host-generated 0600 TLS key on the read-only bind mount.
      // The release image entrypoint drops privileges to this numeric UID:GID before Node starts.
      SULLA_VAULT_UID: String(processIdentity.uid),
      SULLA_VAULT_GID: String(processIdentity.gid),
      SULLA_VAULT_MODE: 'desktop',
      SULLA_VAULT_PORT: String(TEST_VAULT_PORT),
      SULLA_VAULT_DATABASE_URL: this.image.database.url,
      SULLA_VAULT_ADMIN_DATABASE_URL: '',
      SULLA_VAULT_LEGACY_DATABASE_URL: '',
      SULLA_VAULT_EXTENSION_ORIGINS: '',
      SULLA_VAULT_BROKER_SERVICE_ID: 'sulla-tools',
      SULLA_VAULT_BROKER_TOKEN: identities.broker,
      SULLA_VAULT_DESKTOP_CONTROL_SERVICE_ID: 'sulla-desktop-control',
      SULLA_VAULT_DESKTOP_CONTROL_TOKEN: identities.control,
      SULLA_VAULT_APPROVAL_SERVICE_ID: 'sulla-desktop-approval',
      SULLA_VAULT_APPROVAL_TOKEN: identities.approval,
      SULLA_VAULT_FILES_SERVICE_ID: 'sulla-files',
      SULLA_VAULT_FILES_TOKEN: identities.files,
      SULLA_VAULT_BOOTSTRAP_SERVICE_ID: 'sulla-desktop-bootstrap',
      SULLA_VAULT_BOOTSTRAP_TOKEN: identities.bootstrap,
      SULLA_VAULT_TLS_CERTIFICATE_PATH: `${ certificateDir }/vault.crt`,
      SULLA_VAULT_TLS_PRIVATE_KEY_PATH: `${ certificateDir }/vault.key`,
      SULLA_VAULT_HUMAN_UI_ORIGIN: `https://127.0.0.1:${ TEST_VAULT_PORT }`,
      SULLA_VAULT_PROFILE_PROVISIONING: 'disabled',
      SULLA_VAULT_AUDIT_SPOOL_DIR: '/tmp/sulla-load-audit',
      NODE_EXTRA_CA_CERTS: `${ certificateDir }/synthetic-upstream.crt`,
      LOADTEST_SYNTHETIC_UPSTREAM: new URL(this.options.upstreamOrigin).host,
      UV_THREADPOOL_SIZE: '16',
    };
    const content = `${ Object.entries(values).map(([key, value]) => `${ key }=${ value }`).join('\n') }\n`;
    await writeFile(resolve(this.options.tempDir, 'vault.env'), content, { mode: 0o600, flag: 'wx' });
    await chmod(resolve(this.options.tempDir, 'vault.env'), 0o600);
  }

  private async assertScratchAndCertificateFiles(): Promise<void> {
    const expectedScratch = resolve('/mnt/worktrees/_scratch', this.image.namePrefix, 'runtime');
    if (resolve(this.options.tempDir) !== expectedScratch) throw new Error('T1 refused: scratch directory is not isolated under this load job ID');
    await chmod(this.options.vaultCertificatePath, 0o644);
    await chmod(this.options.upstreamCertificatePath, 0o644);
    await chmod(this.options.vaultPrivateKeyPath, 0o600);
  }

  private testProcessIdentity(): { uid: number; gid: number } {
    if (typeof process.getuid !== 'function' || typeof process.getgid !== 'function') {
      throw new Error('T1 refused: owner-only TLS key access requires a POSIX test-process identity');
    }
    const uid = process.getuid();
    const gid = process.getgid();
    if (!Number.isSafeInteger(uid) || uid < 1 || !Number.isSafeInteger(gid) || gid < 1) {
      throw new Error('T1 refused: test-process UID:GID is not a non-root numeric identity');
    }
    return { uid, gid };
  }

  private async assertPortsAvailable(): Promise<void> {
    await this.assertPortAvailable(TEST_VAULT_PORT);
    await this.assertPortAvailable(POSTGRES_PORT);
  }

  private async assertPortAvailable(port: number): Promise<void> {
    await new Promise<void>((resolvePort, rejectPort) => {
      const probe = createServer();
      probe.once('error', () => rejectPort(new Error('T1 refused: required loopback port is already occupied')));
      probe.listen(port, '127.0.0.1', () => probe.close(error => error ? rejectPort(error) : resolvePort()));
    });
  }

  private async waitForReady(): Promise<void> {
    for (let attempt = 0; attempt < 60; attempt++) {
      try {
        const state = String(this.image.runtime.tool('ps', { all: true, format: '{{.Names}} {{.State}}' }));
        const containerState = state.split('\n').find(line => line.startsWith(`${ this.containerName } `))?.slice(this.containerName.length + 1);
        if (containerState && !['running', 'created'].includes(containerState.trim())) {
          throw new Error('T1 test container exited before it became ready');
        }
        const logs = await this.readContainerLogs();
        const preload = /\[sulla-vault-loadtest\] active upstream=([^ ]+) node=(v\d+\.\d+\.\d+) memoryLimitBytes=(\d+)/.exec(logs);
        const build = /\[VaultBuildIdentity\] \{"commitSha":"([0-9a-f]{40})"\}/.exec(logs);
        if (!preload || !build || !logs.includes(`sulla-vault listening on :${ TEST_VAULT_PORT } (desktop mode)`)) {
          throw new Error('T1 shipped Vault startup markers are not ready');
        }
        if (preload[1] !== new URL(this.options.upstreamOrigin).host) {
          throw new Error('T1 test-only preload did not report the configured synthetic host:port');
        }
        VaultImagePreflight.validateArtifact({
          imageRef: this.image.imageRef,
          expectedCommitSha: this.image.expectedCommitSha,
          bakedCommitSha: build[1],
        });
        VaultImagePreflight.validateRuntime({
          nodeVersion: preload[2],
          nodeOptions: TEST_IMAGE_NODE_OPTIONS,
          uvThreadpoolSize: '16',
          cgroupMemoryLimitBytes: Number(preload[3]),
        });
        const health = await undiciFetch(`${ this.origin }/healthz`, {
          dispatcher: this.adminAgent as never,
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(5_000),
        });
        if (!health.ok) throw new Error('T1 shipped Vault health endpoint did not become ready');
        await health.arrayBuffer();
        return;
      } catch {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 1_000));
      }
    }
    throw new Error('T1 shipped Vault entrypoint did not pass its image, preload, Node, and enforced-cgroup checks before becoming healthy');
  }

  private async containerNames(): Promise<Set<string>> {
    return new Set(String(this.image.runtime.tool('ps', { all: true, format: '{{.Names}}' })).split(/\s+/).filter(Boolean));
  }

  private async containerExists(name: string): Promise<boolean> {
    return (await this.containerNames()).has(name);
  }

  private async removeOwnedContainer(name: string, errors: unknown[]): Promise<void> {
    try {
      if (!(await this.containerExists(name))) return;
      try { this.image.runtime.stop(name); } catch { /* it may already have exited; force-remove only this exact job-owned name */ }
      this.image.runtime.remove(name);
    } catch (error) { errors.push(error); }
  }

  private numberFrom(value: string, expression: RegExp): number | null {
    const parsed = Number(expression.exec(value)?.[1] ?? NaN);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  private preloadNodeVersion(): string {
    return /\[sulla-vault-loadtest\] active upstream=[^ ]+ node=(v\d+\.\d+\.\d+) memoryLimitBytes=/.exec(this.logs)?.[1] ?? '';
  }

  private requireSetupApi(): TestVaultSetupApi {
    if (!this.setupApi) throw new Error('Synthetic test Vault has not been provisioned');
    return this.setupApi;
  }
}
