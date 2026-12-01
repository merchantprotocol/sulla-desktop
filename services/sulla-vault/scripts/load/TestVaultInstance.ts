// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { access } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { Agent, fetch as undiciFetch } from 'undici';
import { ProcessHandleReader, type ProcessHandles } from './TestAssets.js';
import { TestVaultSetupApi } from './TestVaultSetupApi.js';

export { TestVaultSetupApi };

export interface SyntheticServiceIdentities {
  broker: string;
  control: string;
  approval: string;
  files: string;
  bootstrap: string;
}

export interface TestVaultOptions {
  tempDir: string;
  vaultCertificatePath: string;
  vaultPrivateKeyPath: string;
  vaultCertificatePem: Buffer;
  upstreamCertificatePath: string;
  upstreamOrigin: string;
  identities: SyntheticServiceIdentities;
}

export interface TestVaultProcessStatus {
  pid: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  heapOom: boolean | null;
  restartCount?: number | null;
}

export interface LoadTestVaultInstance {
  readonly origin: string;
  readonly pid: number | undefined;
  start(): Promise<void>;
  provisionSyntheticCredential(value?: string): Promise<{ principalId: string }>;
  rotateCredential(value: string): Promise<void>;
  revokeCredential(): Promise<void>;
  changeCredentialPolicy(allowed: boolean): Promise<void>;
  lock(): Promise<void>;
  unlock(): Promise<void>;
  readMetrics(): Promise<Record<string, unknown>>;
  readProcessHandles(): Promise<ProcessHandles>;
  readRequestTimings(): Promise<Record<string, string>>;
  readTelemetryRecords(): Promise<Record<string, unknown>>;
  readContainerLogs(): Promise<string>;
  status(): Promise<TestVaultProcessStatus>;
  stop(): Promise<void>;
}

const TEST_VAULT_PORT = 40_135;

/** The spawned service: stdin ignored, stdout/stderr piped for readiness and diagnostics. */
type VaultChildProcess = ChildProcessByStdio<null, Readable, Readable>;

/** Owns the child service process, its empty PGlite store, synthetic setup API and shutdown. */
export class TestVaultInstance implements LoadTestVaultInstance {
  private child?: VaultChildProcess;
  private processId?: number;
  private output = '';
  private errorOutput = '';
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private adminAgent?: Agent;
  private setupApi?: TestVaultSetupApi;
  private readonly processHandles = new ProcessHandleReader();
  readonly identities: SyntheticServiceIdentities;
  readonly origin = `https://127.0.0.1:${ TEST_VAULT_PORT }`;
  private readonly repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  private readonly scriptDir = dirname(fileURLToPath(import.meta.url));

  constructor(private readonly options: TestVaultOptions) {
    this.identities = options.identities;
    this.adminAgent = new Agent({ connect: { ca: options.vaultCertificatePem } });
  }

  get pid(): number | undefined { return this.child?.pid ?? this.processId; }

  async start(): Promise<void> {
    const tsx = await this.findExecutable('tsx');
    const dbDir = resolve(this.options.tempDir, 'pglite-test-vault');
    const auditDir = resolve(this.options.tempDir, 'audit');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_OPTIONS: '--max-old-space-size=256 --max-semi-space-size=2',
      UV_THREADPOOL_SIZE: '16',
      SULLA_LOAD_DB_DIR: dbDir,
      SULLA_LOAD_AUDIT_DIR: auditDir,
      SULLA_LOAD_VAULT_CERT: this.options.vaultCertificatePath,
      SULLA_LOAD_VAULT_KEY: this.options.vaultPrivateKeyPath,
      SULLA_LOAD_UPSTREAM_CA: this.options.upstreamCertificatePath,
      SULLA_LOAD_UPSTREAM_ORIGIN: this.options.upstreamOrigin,
      SULLA_LOAD_BROKER_TOKEN: this.identities.broker,
      SULLA_LOAD_CONTROL_TOKEN: this.identities.control,
      SULLA_LOAD_APPROVAL_TOKEN: this.identities.approval,
      SULLA_LOAD_FILES_TOKEN: this.identities.files,
      SULLA_LOAD_BOOTSTRAP_TOKEN: this.identities.bootstrap,
    };
    const child = spawn(tsx, [
      '--tsconfig', resolve(this.scriptDir, 'tsconfig.load.json'),
      resolve(this.scriptDir, 'test-vault.ts'),
    ], { cwd: this.repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.child = child;
    this.processId = child.pid;
    child.stdout.on('data', chunk => { this.output = (this.output + chunk.toString()).slice(-64_000); });
    child.stderr.on('data', chunk => { this.errorOutput = (this.errorOutput + chunk.toString()).slice(-64_000); });
    child.once('exit', (code, signal) => { this.exitCode = code; this.exitSignal = signal; });
    await this.waitForReady(child);
  }

  async provisionSyntheticCredential(value?: string): Promise<{ principalId: string }> {
    this.setupApi = new TestVaultSetupApi(this.origin, this.options.vaultCertificatePem);
    const principalId = await this.setupApi.createUserAndCredential(this.identities, value);
    return { principalId };
  }

  async rotateCredential(value: string): Promise<void> { await this.requireSetupApi().rotateCredential(value); }
  async revokeCredential(): Promise<void> { await this.requireSetupApi().revokeCredential(); }
  async changeCredentialPolicy(allowed: boolean): Promise<void> { await this.requireSetupApi().changeCredentialPolicy(allowed); }
  async lock(): Promise<void> { await this.requireSetupApi().lock(); }
  async unlock(): Promise<void> { await this.requireSetupApi().unlock(); }

  async readMetrics(): Promise<Record<string, unknown>> {
    return this.readTestRoute('/_load/metrics');
  }

  async readRequestTimings(): Promise<Record<string, string>> {
    try {
      const response = await this.readTestRoute('/_load/timings');
      return response.receivedAtNs as Record<string, string>;
    } catch (error) {
      if (this.child?.exitCode !== null && this.child?.exitCode !== undefined) return {};
      throw error;
    }
  }

  async readProcessHandles(): Promise<ProcessHandles> {
    return this.pid ? this.processHandles.read(this.pid) : { fdCount: null, socketCount: null };
  }

  async readTelemetryRecords(): Promise<Record<string, unknown>> { return {}; }

  async readContainerLogs(): Promise<string> { return `${ this.output }\n${ this.errorOutput }`; }

  async status(): Promise<TestVaultProcessStatus> {
    return {
      pid: this.pid ?? null,
      exitCode: this.exitCode,
      signal: this.exitSignal,
      heapOom: /heap out of memory|allocation failed - javascript heap out of memory/i.test(this.errorOutput),
      restartCount: 0,
    };
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = undefined;
    await this.setupApi?.close().catch(() => undefined);
    this.setupApi = undefined;
    if (this.adminAgent) {
      await this.adminAgent.close().catch(() => undefined);
      this.adminAgent = undefined;
    }
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const stopped = await this.waitForExit(child, 5_000);
    if (!stopped) {
      child.kill('SIGKILL');
      await this.waitForExit(child, 2_000);
    }
  }

  private async readTestRoute(pathname: string): Promise<Record<string, unknown>> {
    const response = await undiciFetch(`${ this.origin }${ pathname }`, {
      dispatcher: this.adminAgent as never,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Synthetic vault telemetry returned HTTP ${ response.status }`);
    return await response.json() as Record<string, unknown>;
  }

  private async waitForReady(child: VaultChildProcess): Promise<void> {
    await new Promise<void>((resolveReady, reject) => {
      let seen = this.output;
      const timeout = setTimeout(() => reject(new Error(`Synthetic vault did not become ready. ${ this.safeDiagnostics() }`)), 30_000);
      timeout.unref?.();
      const inspect = () => {
        const lines = this.output.slice(seen.length);
        seen = this.output;
        for (const line of lines.split('\n')) {
          if (!line.includes('"event":"ready"')) continue;
          clearTimeout(timeout);
          resolveReady();
          return;
        }
      };
      child.stdout.on('data', inspect);
      child.once('error', error => { clearTimeout(timeout); reject(error); });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        if (code === 0) reject(new Error('Synthetic vault exited before readiness'));
        else reject(new Error(`Synthetic vault exited before readiness (${ code ?? signal }). ${ this.safeDiagnostics() }`));
      });
      inspect();
    });
  }

  private async waitForExit(child: VaultChildProcess, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return new Promise(resolveExit => {
      const timer = setTimeout(() => { child.removeListener('exit', finish); resolveExit(false); }, timeoutMs);
      timer.unref?.();
      const finish = () => { clearTimeout(timer); resolveExit(true); };
      child.once('exit', finish);
    });
  }

  private async findExecutable(name: string): Promise<string> {
    const candidates = [
      resolve(this.repoRoot, 'node_modules/.bin', name),
      resolve(this.repoRoot, 'services/sulla-vault/node_modules/.bin', name),
    ];
    for (const candidate of candidates) {
      try { await access(candidate); return candidate; } catch { /* try next location */ }
    }
    throw new Error(`Missing ${ name }; install the repository dependencies before running the vault load harness`);
  }

  private safeDiagnostics(): string {
    const tail = `${ this.output }\n${ this.errorOutput }`.slice(-2_000);
    return tail.replaceAll(this.identities.broker, '[synthetic token]').replaceAll(this.identities.control, '[synthetic token]')
      .replaceAll(this.identities.approval, '[synthetic token]').replaceAll(this.identities.files, '[synthetic token]')
      .replaceAll(this.identities.bootstrap, '[synthetic token]');
  }

  private requireSetupApi(): TestVaultSetupApi {
    if (!this.setupApi) throw new Error('Synthetic test Vault has not been provisioned');
    return this.setupApi;
  }
}
