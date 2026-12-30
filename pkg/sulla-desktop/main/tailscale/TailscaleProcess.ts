// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile as nodeExecFile, spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import type { ChildProcess, SpawnOptions } from 'node:child_process';

export interface CommandResult {
  stdout: string;
  stderr: string;
}

/** Injectable bounded command runner used by CLI and hostname operations. */
export interface CommandExecutor {
  run(binary: string, args: string[], timeoutMs: number): Promise<CommandResult>;
}

export type ExecFileCall = typeof nodeExecFile;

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
}

/** Owns one user-mode tailscaled process, its Unix socket, and its private loopback proxy ports. */
export class BuiltInTailscaled {
  readonly stateDirectory: string;
  readonly socketPath: string;

  private readonly spawn: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  private readonly pathExists: (candidate: string) => Promise<boolean>;
  private readonly makeDirectory: (candidate: string) => Promise<void>;
  private readonly setDirectoryMode: (candidate: string, mode: number) => Promise<void>;
  private readonly removePath: (candidate: string) => Promise<void>;
  private readonly allocatePort: () => Promise<number>;
  private readonly delay: (milliseconds: number) => Promise<void>;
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
    this.stateDirectory = path.join(userDataPath, 'tailscale');
    this.socketPath = path.join(this.stateDirectory, 'tailscaled.sock');
    this.spawn = deps.spawn ?? ((binary, args, options) => nodeSpawn(binary, args, options));
    this.pathExists = deps.pathExists ?? (async(candidate) => {
      try { await fs.access(candidate); return true } catch { return false }
    });
    this.makeDirectory = deps.makeDirectory ?? (async(candidate) => { await fs.mkdir(candidate, { recursive: true, mode: 0o700 }) });
    this.setDirectoryMode = deps.setDirectoryMode ?? (async(candidate, mode) => { await fs.chmod(candidate, mode) });
    this.removePath = deps.removePath ?? (async(candidate) => { await fs.rm(candidate, { force: true, recursive: true }) });
    this.allocatePort = deps.allocatePort ?? (() => new LoopbackPortAllocator().allocate());
    this.delay = deps.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get socks5Port(): number {
    if (this.socks5PortValue === null) throw new Error('Built-in Tailscale SOCKS5 proxy is not running');
    return this.socks5PortValue;
  }

  get httpProxyPort(): number {
    if (this.httpProxyPortValue === null) throw new Error('Built-in Tailscale HTTP proxy is not running');
    return this.httpProxyPortValue;
  }

  /** Starts the daemon and waits a bounded interval for its private socket. */
  async start(resetRestartBudget = false): Promise<void> {
    if (resetRestartBudget) this.restartCount = 0;
    if (this.isRunning) return;
    else if (this.restartCount >= 3 && !this.desiredRunning) throw new Error('tailscaled exceeded its bounded restart budget');
    this.desiredRunning = true;
    try {
      if (!(await this.pathExists(this.binaryPath))) throw new Error('Bundled tailscaled executable is missing');
      await this.makeDirectory(this.stateDirectory);
      await this.setDirectoryMode(this.stateDirectory, 0o700);
      await this.removePath(this.socketPath);
      this.socks5PortValue = await this.allocatePort();
      this.httpProxyPortValue = await this.allocatePort();
      const args = [
        '--tun=userspace-networking',
        `--statedir=${ this.stateDirectory }`,
        `--socket=${ this.socketPath }`,
        '--port=0',
        `--socks5-server=127.0.0.1:${ this.socks5PortValue }`,
        `--outbound-http-proxy-listen=127.0.0.1:${ this.httpProxyPortValue }`,
      ];
      const child = this.spawn(this.binaryPath, args, { stdio: 'ignore', windowsHide: true });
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
      await this.waitForSocket(child, () => spawnError);
    } catch (error) {
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  /** Stops supervision and the child process; no daemon, socket, or proxy remains. */
  async stop(): Promise<void> {
    this.desiredRunning = false;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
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
    this.socks5PortValue = null;
    this.httpProxyPortValue = null;
    await this.removePath(this.socketPath);
  }

  /** Permanently removes only Sulla's private built-in Tailscale state directory. */
  async clearState(): Promise<void> {
    await this.stop();
    await this.removePath(this.stateDirectory);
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
    this.restartCount++;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.start().catch(() => { /* bounded restart budget prevents a crash loop */ });
    }, 750);
    this.restartTimer.unref?.();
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
