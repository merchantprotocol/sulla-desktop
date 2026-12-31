// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { SullaNetdControlClient, type SullaNetdState } from './SullaNetdControlClient';
import { allowlistedDaemonEnv } from './TailscaleProcess';

import type { ChildProcess, SpawnOptions } from 'node:child_process';

export interface SullaNetdConfig {
  stateDir: string;
  cloudURL: string;
  deviceName: string;
  deviceType: string;
  deviceId: string;
  socketPath: string;
  proofSocketPath: string;
}

export interface SullaNetdProcessDeps {
  spawn?: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  makeDirectory?: (candidate: string) => Promise<void>;
  chmod?: (candidate: string, mode: number) => Promise<void>;
  writeFile?: (candidate: string, contents: string, options: { mode: number }) => Promise<void>;
  lstat?: (candidate: string) => Promise<Awaited<ReturnType<typeof fs.lstat>>>;
  unlink?: (candidate: string) => Promise<void>;
  delay?: (milliseconds: number) => Promise<void>;
}

/** Owns the local netd process and its secret-free, mode-0600 JSON configuration. */
export class SullaNetdProcess {
  readonly stateDirectory: string;
  readonly configPath: string;
  readonly socketPath: string;
  readonly proofSocketPath: string;

  private readonly spawn: (binary: string, args: string[], options: SpawnOptions) => ChildProcess;
  private readonly makeDirectory: (candidate: string) => Promise<void>;
  private readonly chmod: (candidate: string, mode: number) => Promise<void>;
  private readonly writeFile: (candidate: string, contents: string, options: { mode: number }) => Promise<void>;
  private readonly lstat: (candidate: string) => Promise<Awaited<ReturnType<typeof fs.lstat>>>;
  private readonly unlink: (candidate: string) => Promise<void>;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private child: ChildProcess | null = null;
  private client: SullaNetdControlClient | null = null;
  private startPromise: Promise<SullaNetdState> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(private readonly binaryPath: string | (() => Promise<string> | string), userDataPath: string, deps: SullaNetdProcessDeps = {}) {
    this.stateDirectory = path.join(userDataPath, 'tailscale');
    this.configPath = path.join(this.stateDirectory, 'netd-config.json');
    this.socketPath = path.join(this.stateDirectory, 'netd.sock');
    this.proofSocketPath = path.join(this.stateDirectory, 'proof.sock');
    this.spawn = deps.spawn ?? ((binary, args, options) => nodeSpawn(binary, args, options));
    this.makeDirectory = deps.makeDirectory ?? (async(candidate) => { await fs.mkdir(candidate, { recursive: true, mode: 0o700 }) });
    this.chmod = deps.chmod ?? ((candidate, mode) => fs.chmod(candidate, mode));
    this.writeFile = deps.writeFile ?? ((candidate, contents, options) => fs.writeFile(candidate, contents, options));
    this.lstat = deps.lstat ?? (candidate => fs.lstat(candidate));
    this.unlink = deps.unlink ?? (candidate => fs.unlink(candidate));
    this.delay = deps.delay ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)));
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  get control(): SullaNetdControlClient {
    if (!this.client) throw new Error('sulla-netd control client is not running');
    return this.client;
  }

  async start(config: SullaNetdConfig): Promise<SullaNetdState> {
    if (this.startPromise) return this.startPromise;
    if (this.isRunning && this.client) return this.client.status();
    const starting = this.startProcess(config);
    this.startPromise = starting;
    try { return await starting } finally { if (this.startPromise === starting) this.startPromise = null }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const starting = this.startPromise;
    const stopping = (async() => {
      if (starting) await starting.catch(() => undefined);
      await this.stopProcess();
    })();
    this.stopPromise = stopping;
    try { await stopping } finally { if (this.stopPromise === stopping) this.stopPromise = null }
  }

  async status(): Promise<SullaNetdState> {
    const state = await this.control.status();
    let control: URL;
    try { control = new URL(state.controlUrl ?? '') } catch { throw new Error('sulla-netd returned an invalid control URL') }
    const port = Number(control.port);
    if (control.protocol !== 'http:' || control.hostname !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65_535 || control.pathname !== '/') {
      throw new Error('sulla-netd control URL must use its loopback listener');
    }
    return state;
  }

  private async startProcess(config: SullaNetdConfig): Promise<SullaNetdState> {
    await this.makeDirectory(this.stateDirectory);
    await this.chmod(this.stateDirectory, 0o700);
    await this.removeStaleSocket();
    // Never serialize the access token here; credentials only travel through update-auth on the private socket.
    const safeConfig = JSON.stringify(config);
    await this.writeFile(this.configPath, safeConfig, { mode: 0o600 });
    await this.chmod(this.configPath, 0o600);
    this.client = new SullaNetdControlClient(this.socketPath);
    const binaryPath = typeof this.binaryPath === 'string' ? this.binaryPath : await this.binaryPath();
    const child = this.spawn(binaryPath, ['-config', this.configPath], {
      stdio: 'ignore',
      windowsHide: true,
      env: allowlistedDaemonEnv(),
    });
    this.child = child;
    child.once('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.client = null;
      }
    });
    child.once('error', () => {
      if (this.child === child) {
        this.child = null;
        this.client = null;
      }
    });
    try {
      const deadline = Date.now() + 8_000;
      let lastError: unknown;
      while (Date.now() < deadline) {
        if (!this.isRunning) throw new Error('sulla-netd exited before its control socket became ready');
        try {
          const state = await this.status();
          if (typeof state.controlUrl === 'string' && state.controlUrl) return state;
        } catch (error) { lastError = error }
        await this.delay(Math.min(100, Math.max(0, deadline - Date.now())));
      }
      throw new Error(`sulla-netd control socket did not become ready${ lastError instanceof Error ? `: ${ lastError.message }` : '' }`);
    } catch (error) {
      await this.stopProcess().catch(() => undefined);
      throw error;
    }
  }

  private async stopProcess(): Promise<void> {
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { await this.client?.stop() } catch { /* terminate below when the socket is already unavailable */ }
      if (child.exitCode === null && child.signalCode === null) {
        await this.waitForExit(child, 2_000);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await this.waitForExit(child, 1_500);
      }
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await this.waitForExit(child, 1_000);
      }
      if (child.exitCode === null && child.signalCode === null) throw new Error('sulla-netd did not stop after SIGKILL');
    }
    if (this.child === child) this.child = null;
    this.client = null;
    await this.removeStaleSocket();
    try {
      const details = await this.lstat(this.configPath);
      if (details.isFile()) await this.unlink(this.configPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        child.off('exit', onExit);
        resolve();
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();
      const onExit = (): void => {
        clearTimeout(timer);
        resolve();
      };
      child.once('exit', onExit);
    });
  }

  private async removeStaleSocket(): Promise<void> {
    try {
      const details = await this.lstat(this.socketPath);
      if (details.isSocket()) await this.unlink(this.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
