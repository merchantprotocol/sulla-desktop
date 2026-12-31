// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';

import { TailscaledRuntimeFiles } from './TailscaledRuntimeFiles';

import type { ChildProcess, SpawnOptions } from 'node:child_process';
import type { TailscaledProcessRecord } from './TailscaledRuntimeFiles';

export interface CommandResult {
  stdout: string;
  stderr: string;
}

/** Injectable bounded command runner used by CLI and hostname operations. */
export interface CommandExecutor {
  run(binary: string, args: string[], timeoutMs: number): Promise<CommandResult>;
}

export type ExecFileCall = typeof nodeExecFile;

const DAEMON_ENV_ALLOWLIST = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'PATH', 'TS_PANIC_IF_HIT_MAIN_CONTROL'] as const;

/** Builds a minimal non-secret environment for bundled network child daemons. */
export function allowlistedDaemonEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of DAEMON_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return { ...environment, ...extra };
}

/** Executes a command without a shell and caps both runtime and captured output. */
export class NodeCommandExecutor implements CommandExecutor {
  constructor(private readonly execFile: ExecFileCall = nodeExecFile) {}

  run(binary: string, args: string[], timeoutMs: number): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      this.execFile(binary, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error) {
          const failure = new Error(String(stderr || error.message || 'Tailscale command failed'));
          Object.assign(failure, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          reject(failure);
          return;
        }
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  }
}

/** Acquires a short-lived loopback port reservation and returns the assigned port. */
export class LoopbackPortAllocator {
  constructor(private readonly createServer: () => net.Server = () => net.createServer()) {}

  async allocate(): Promise<number> {
    const server = this.createServer();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          server.close();
          reject(new Error('Could not allocate a loopback proxy port'));
          return;
        }
        const port = address.port;
        server.close(error => error ? reject(error) : resolve(port));
      });
    });
  }
}

export interface BuiltInTailscaledDeps {
  spawn?: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  pathExists?: (candidate: string) => Promise<boolean>;
  makeDirectory?: (candidate: string) => Promise<void>;
  setDirectoryMode?: (candidate: string, mode: number) => Promise<void>;
  removePath?: (candidate: string) => Promise<void>;
  allocatePort?: () => Promise<number>;
  delay?: (milliseconds: number) => Promise<void>;
  processCommand?: (pid: number) => Promise<string | null>;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
}

/** Owns one user-mode tailscaled process, its Unix socket, and its private loopback proxy ports. */
export class BuiltInTailscaled {
  readonly stateDirectory: string;
  readonly logsDirectory: string;

  private readonly files: TailscaledRuntimeFiles;
  private readonly spawn: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  private readonly pathExists: (candidate: string) => Promise<boolean>;
  private readonly allocatePort: () => Promise<number>;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private readonly processCommand: (pid: number) => Promise<string | null>;
  private readonly signalProcess: (pid: number, signal: NodeJS.Signals) => void;
  private lifecyclePromise: Promise<void> = Promise.resolve();
  private startPromise: Promise<void> | null = null;
  private child: ChildProcess | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private desiredRunning = false;
  private restartCount = 0;
  private socks5PortValue: number | null = null;
  private httpProxyPortValue: number | null = null;

  constructor(
    private readonly binaryPath: string,
    userDataPath: string,
    deps: BuiltInTailscaledDeps = {},
  ) {
    this.files = new TailscaledRuntimeFiles(userDataPath, {
      makeDirectory: deps.makeDirectory,
      setDirectoryMode: deps.setDirectoryMode,
      removePath: deps.removePath,
    });
    this.stateDirectory = this.files.stateDirectory;
    this.logsDirectory = this.files.logsDirectory;
    this.spawn = deps.spawn ?? ((binary, args, options) => nodeSpawn(binary, args, options));
    this.pathExists = deps.pathExists ?? (async(candidate) => {
      try { await fs.access(candidate); return true } catch { return false }
    });
    this.allocatePort = deps.allocatePort ?? (() => new LoopbackPortAllocator().allocate());
    this.delay = deps.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
    this.processCommand = deps.processCommand ?? (pid => this.readProcessCommand(pid));
    this.signalProcess = deps.signalProcess ?? ((pid, signal) => process.kill(pid, signal));
  }

  get socketPath(): string {
    return this.files.socketPath;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Unauthenticated loopback endpoint; any local process can use this SOCKS5 proxy. */
  get socks5Port(): number {
    if (this.socks5PortValue === null) throw new Error('Built-in Tailscale SOCKS5 proxy is not running');
    return this.socks5PortValue;
  }

  /** Unauthenticated loopback endpoint; any local process can use this HTTP proxy. */
  get httpProxyPort(): number {
    if (this.httpProxyPortValue === null) throw new Error('Built-in Tailscale HTTP proxy is not running');
    return this.httpProxyPortValue;
  }

  /** Starts the daemon and waits a bounded interval for its private socket. */
  start(resetRestartBudget = false): Promise<void> {
    if (this.startPromise) return this.startPromise;
    const startPromise = this.enqueueLifecycle(() => this.startProcess(resetRestartBudget));
    this.startPromise = startPromise;
    void startPromise.then(
      () => { if (this.startPromise === startPromise) this.startPromise = null },
      () => { if (this.startPromise === startPromise) this.startPromise = null },
    );
    return startPromise;
  }

  private async startProcess(resetRestartBudget: boolean): Promise<void> {
    if (resetRestartBudget) this.restartCount = 0;
    if (this.isRunning) return;
    else if (this.restartCount >= 3 && !this.desiredRunning) throw new Error('tailscaled exceeded its bounded restart budget');
    this.desiredRunning = true;
    try {
      if (!(await this.pathExists(this.binaryPath))) throw new Error('Bundled tailscaled executable is missing');
      await this.files.ensureDirectories();
      const previousRecord = await this.files.readProcessRecord();
      await this.reapProcess(previousRecord);
      await this.files.prepareSocketPath(previousRecord);
      if (Buffer.byteLength(this.socketPath) >= 104) throw new Error('Tailscale LocalAPI socket path exceeds the macOS limit');
      this.socks5PortValue = await this.allocatePort();
      this.httpProxyPortValue = await this.allocatePort();
      const args = [
        '--tun=userspace-networking',
        `--statedir=${ this.stateDirectory }`,
        `--socket=${ this.socketPath }`,
        '--port=0',
        `--socks5-server=127.0.0.1:${ this.socks5PortValue }`,
        `--outbound-http-proxy-listen=127.0.0.1:${ this.httpProxyPortValue }`,
        '--no-logs-no-support',
      ];
      const child = this.spawn(this.binaryPath, args, { stdio: 'ignore', windowsHide: true, env: this.childEnvironment() });
      this.child = child;
      let spawnError: Error | null = null;
      child.on('error', error => {
        spawnError = error;
        if (this.child === child) this.child = null;
        if (this.desiredRunning) this.scheduleRestart();
      });
      child.once('exit', () => {
        if (this.child === child) this.child = null;
        if (this.desiredRunning) this.scheduleRestart();
      });
      if (!child.pid) throw new Error('tailscaled did not return a process id');
      await this.files.writeProcessRecord(child.pid);
      await this.waitForSocket(child, () => spawnError);
    } catch (error) {
      await this.stopProcess().catch(() => undefined);
      throw error;
    }
  }

  /** Stops supervision and the child process; no daemon, socket, or proxy remains. */
  async stop(): Promise<void> {
    this.desiredRunning = false;
    this.cancelRestartTimer();
    await this.enqueueLifecycle(() => this.stopProcess());
  }

  private async stopProcess(): Promise<void> {
    this.desiredRunning = false;
    this.cancelRestartTimer();
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await this.waitForExit(child, 2_500);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await this.waitForExit(child, 1_000);
      }
    }
    if (this.child === child) this.child = null;
    const record = await this.files.readProcessRecord();
    await this.reapProcess(record);
    await this.files.clearProcessRecord(record?.pid);
    if (record && !this.files.ownsSocketPath(record.socketPath)) await this.files.removeRecordedSocket(record.socketPath);
    this.socks5PortValue = null;
    this.httpProxyPortValue = null;
    await this.files.releaseSocketPath();
  }

  /** Permanently removes only Sulla's private built-in Tailscale state directory. */
  async clearState(): Promise<void> {
    this.desiredRunning = false;
    this.cancelRestartTimer();
    await this.enqueueLifecycle(async() => {
      await this.stopProcess();
      await this.files.clearState();
    });
  }

  /** Removes Tailscale support logs without clearing the user's signed-in node state. */
  async clearLogs(): Promise<void> {
    await this.files.clearLogs();
  }

  /** Reaps a bundled daemon left behind by a crash, force-quit, or update handoff. */
  async reapOrphan(): Promise<void> {
    await this.enqueueLifecycle(() => this.reapOrphanProcess());
  }

  private async reapOrphanProcess(): Promise<void> {
    const record = await this.files.readProcessRecord();
    await this.reapProcess(record);
    await this.files.clearProcessRecord(record?.pid);
    if (record && !this.files.ownsSocketPath(record.socketPath)) await this.files.removeRecordedSocket(record.socketPath);
  }

  private enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
    const next = this.lifecyclePromise.catch(() => undefined).then(operation);
    this.lifecyclePromise = next.catch(() => undefined);
    return next;
  }

  private cancelRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  /** Allows an explicit user re-enable or backend change to start a fresh supervision window. */
  resetRestartBudget(): void {
    this.restartCount = 0;
  }

  private async waitForSocket(child: ChildProcess, spawnError: () => Error | null): Promise<void> {
    for (let attempt = 0; attempt < 50; attempt++) {
      if (spawnError()) throw new Error('tailscaled process could not start', { cause: spawnError() });
      if (child.exitCode !== null || child.signalCode !== null) throw new Error('tailscaled exited before its socket became ready');
      if (await this.pathExists(this.socketPath)) return;
      await this.delay(100);
    }
    throw new Error('tailscaled did not create its LocalAPI socket in time');
  }

  private async waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve();
      }, timeoutMs);
      const onExit = (): void => { clearTimeout(timer); resolve() };
      child.once('exit', onExit);
    });
  }

  private scheduleRestart(): void {
    if (!this.desiredRunning || this.restartTimer) return;
    if (this.restartCount >= 3) {
      this.desiredRunning = false;
      return;
    }
    const delayMs = Math.min(750 * (2 ** this.restartCount), 3_000);
    this.restartCount++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start().catch(() => { /* bounded restart budget prevents a crash loop */ });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private async reapProcess(record: TailscaledProcessRecord | null): Promise<void> {
    if (!record) return;
    const command = await this.processCommand(record.pid);
    if (!command || !this.isBundledProcessCommand(command)) return;

    this.sendSignalIfAlive(record.pid, 'SIGTERM');
    if (await this.waitForProcessExit(record.pid, 2_500)) return;
    this.sendSignalIfAlive(record.pid, 'SIGKILL');
    if (!await this.waitForProcessExit(record.pid, 1_000)) {
      throw new Error('The previous bundled tailscaled process did not stop');
    }
  }

  private isBundledProcessCommand(command: string): boolean {
    const value = command.trim();
    return value === this.binaryPath
      || value.startsWith(`${ this.binaryPath } `)
      || value === `"${ this.binaryPath }"`
      || value.startsWith(`"${ this.binaryPath }" `);
  }

  private sendSignalIfAlive(pid: number, signal: NodeJS.Signals): void {
    try { this.signalProcess(pid, signal) } catch { /* a concurrent process exit is confirmed by the next ps check */ }
  }

  private async waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const command = await this.processCommand(pid);
      if (!command || !this.isBundledProcessCommand(command)) return true;
      await this.delay(100);
    }
    const command = await this.processCommand(pid);
    return !command || !this.isBundledProcessCommand(command);
  }

  private childEnvironment(): NodeJS.ProcessEnv {
    return allowlistedDaemonEnv({
      TS_LOGS_DIR: this.logsDirectory,
      TS_NO_LOGS_NO_SUPPORT: 'true',
    });
  }

  private readProcessCommand(pid: number): Promise<string | null> {
    return new Promise((resolve, reject) => {
      nodeExecFile('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true }, (error, stdout) => {
        if (error) {
          if ((error as { code?: unknown }).code === 1) { resolve(null); return }
          reject(error);
          return;
        }
        resolve(String(stdout ?? '').trim() || null);
      });
    });
  }
}

export interface HostNameProviderDeps {
  platform?: NodeJS.Platform;
  hostname?: () => string;
  executor?: CommandExecutor;
}

/** Uses macOS ComputerName when available and a safe OS hostname fallback elsewhere. */
export class TailscaleHostNameProvider {
  private readonly platform: NodeJS.Platform;
  private readonly hostname: () => string;
  private readonly executor: CommandExecutor;

  constructor(deps: HostNameProviderDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.hostname = deps.hostname ?? os.hostname;
    this.executor = deps.executor ?? new NodeCommandExecutor();
  }

  async get(): Promise<string> {
    if (this.platform === 'darwin') {
      try {
        const result = await this.executor.run('/usr/sbin/scutil', ['--get', 'ComputerName'], 1_500);
        const computerName = result.stdout.trim();
        if (computerName) return this.normalize(computerName);
      } catch { /* os.hostname is the fallback when scutil is unavailable */ }
    }
    return this.normalize(this.hostname());
  }

  private normalize(value: string): string {
    return value.trim().replace(/[^a-zA-Z0-9-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 63) || 'sulla-mac';
  }
}

