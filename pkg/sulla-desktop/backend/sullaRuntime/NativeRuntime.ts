// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChildProcess, spawn } from 'child_process';
import type { SpawnOptions } from 'child_process';
import fs from 'fs';
import path from 'path';
import readline from 'readline';

import { SullaRuntimeArtifacts, sullaRuntimeDirectory, sullaRuntimeSockets } from './artifacts';

import { spawnFile } from '@pkg/utils/childProcess';
import Logging from '@pkg/utils/logging';

const console = Logging.sullaRuntime;

/**
 * Docker-ready is bounded by progress, not one fixed timer: each boot line
 * (hello, event) restarts the quiet window, and the whole boot is capped. The
 * guest says nothing until it has mounted (and possibly repaired) its data
 * disk, and the host keeps trying to reach it for five minutes, so the first
 * line may take as long as the cap.
 */
const DEFAULT_READY_TIMEOUT_MS = 5 * 60_000;
const QUIET_TIMEOUT_MS = 120_000;
// The runtime daemon allows the guest 75 s to stop containers, sync, and
// unmount. Keep this outer watchdog below Desktop's 90 s quit deadline.
const STOP_TIMEOUT_MS = 82_000;
// Darwin 23 is macOS 14, the first release that can save and restore a VM.
// The host accepts only sulla.<name>=<value> with this value alphabet.
let activeRuntime: NativeRuntime | undefined;

/** Force down the runtime process Desktop owns before a hard-deadline relaunch. */
export function forceStopOwnedSullaRuntime(): void {
  activeRuntime?.forceStopImmediately();
}

/** PID of the foreground runtime child that owns the guest VM, when running. */
export function getOwnedRuntimePid(): number | null {
  return activeRuntime?.processId ?? null;
}

export interface RuntimeProcessSpawner {
  spawn(binary: string, args: string[], options: RuntimeProcessOptions): ChildProcess;
  spawnFile(binary: string, args: string[], options: RuntimeProcessOptions): Promise<{ stdout: string }>;
}

type RuntimeProcessOptions = SpawnOptions & { stdio: ['ignore', 'pipe', 'pipe'] };

class ChildProcessRuntimeSpawner implements RuntimeProcessSpawner {
  spawn(binary: string, args: string[], options: RuntimeProcessOptions): ChildProcess {
    return spawn(binary, args, options);
  }

  spawnFile(binary: string, args: string[], options: RuntimeProcessOptions): Promise<{ stdout: string }> {
    return spawnFile(binary, args, options);
  }
}

const KERNEL_ARG_VALUE = /^[A-Za-z0-9._-]+$/;

export interface SullaRuntimeShare {
  /** virtio-fs tag; the guest mounts it at hostPath. */
  tag:      string;
  hostPath: string;
  readOnly: boolean;
}

export interface SullaRuntimeStartOptions {
  dataDisk:        string;
  cpus:            number;
  memoryMiB:       number;
  shares:          SullaRuntimeShare[];
  /** From guestUserFor(); the guest creates this account . */
  guestUser?:      { name: string; uid: number };
  /** Overall cap on reaching Docker-ready. */
  readyTimeoutMs?: number;
  /** Boot milestones, in milliseconds since spawn: hello, restored, docker-ready and agent events. */
  onMilestone?:    (name: string, elapsedMs: number) => void;
  /** The VM stopped without Desktop asking it to. */
  onUnexpectedExit?: (reason: string) => void;
}

/**
 * The guest account matching this Mac user, as the host passes it on the
 * kernel command line; undefined when the login name cannot be passed.
 */
export function guestUserFor(username: string, uid: number): { name: string; uid: number } | undefined {
  return KERNEL_ARG_VALUE.test(username) && Number.isSafeInteger(uid) && uid >= 0 ? { name: username, uid } : undefined;
}

/** Why the VM did not reach Docker-ready; 'data-disk' is not worth retrying. */
export type SullaRuntimeStartFailure = 'spawn' | 'exited' | 'timeout' | 'data-disk' | 'orphan';

export class SullaRuntimeStartError extends Error {
  constructor(message: string, readonly reason: SullaRuntimeStartFailure = 'exited') {
    super(message);
    this.name = 'SullaRuntimeStartError';
  }
}

/**
 * Owns one `sulla-runtime start` process: the VM runs in the foreground of
 * that process, which prints `hello`, `event` and `docker-ready` lines as the
 * guest boots and exits when the VM stops.
 */
export class NativeRuntime {
  #child: ChildProcess | undefined;
  #exited: Promise<void> | undefined;
  #stopping = false;
  // Last resort if Desktop exits without stopping the VM. A stop already in
  // progress is left to finish so the guest can unmount its disk.
  #killOnExit = () => {
    if (!this.#stopping) this.#child?.kill('SIGKILL');
  };

  constructor(
    private readonly artifacts: SullaRuntimeArtifacts,
    private readonly processSpawner: RuntimeProcessSpawner = new ChildProcessRuntimeSpawner(),
  ) {}

  private runtimeProcessOptions(): RuntimeProcessOptions {
    return {
      env: { ...process.env, SULLA_RUNTIME_DIR: sullaRuntimeDirectory() },
      stdio: ['ignore', 'pipe', 'pipe'],
    };
  }

  get running(): boolean {
    return !!this.#child?.pid && this.#child.exitCode === null && this.#child.signalCode === null;
  }

  get processId(): number | null {
    return this.running ? this.#child?.pid ?? null : null;
  }

  /**
   * Spawn the VM and resolve once Docker is up (a cold boot every time: a saved
   * VM state took ~40 s to restore, several times a cold boot). Rejects (after
   * stopping it) on exit, error or timeout.
   */
  async start(options: SullaRuntimeStartOptions): Promise<void> {
    await this.stopOrphan();
    await fs.promises.mkdir(sullaRuntimeDirectory(), { recursive: true, mode: 0o700 });

    const args = [
      'start',
      '--kernel', this.artifacts.kernel,
      '--initrd', this.artifacts.initrd,
      '--usr-image', this.artifacts.usrImage,
      '--data-disk', options.dataDisk,
      '--cpus', String(Math.max(1, Math.round(options.cpus))),
      '--memory-mib', String(Math.max(512, Math.round(options.memoryMiB))),
    ];

    for (const share of options.shares) {
      args.push('--share', `${ share.tag }=${ share.hostPath }${ share.readOnly ? ':ro' : '' }`);
    }
    if (options.guestUser) {
      args.push('--kernel-arg', `sulla.user=${ options.guestUser.name }`, '--kernel-arg', `sulla.uid=${ options.guestUser.uid }`);
    }

    const spawnedAt = Date.now();
    const child = this.processSpawner.spawn(this.artifacts.binary, args, this.runtimeProcessOptions());

    this.#child = child;
    activeRuntime = this;
    this.#stopping = false;
    let dockerReady = false;
    this.#exited = new Promise(resolve => child.once('exit', () => resolve()));
    child.once('exit', (code, signal) => {
      if (dockerReady && !this.#stopping) options.onUnexpectedExit?.(signal ?? `code ${ code }`);
    });
    process.once('exit', this.#killOnExit);
    readline.createInterface({ input: child.stderr! }).on('line', line => console.warn(`[sulla-runtime] ${ line }`));

    const timeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    let capTimer: NodeJS.Timeout | undefined;
    let quietTimer: NodeJS.Timeout | undefined;
    let lastMilestone = 'spawn';
    const ready = new Promise<void>((resolve, reject) => {
      const armQuietTimer = () => {
        clearTimeout(quietTimer);
        quietTimer = setTimeout(() => reject(new SullaRuntimeStartError(
          `Docker was not ready: no progress for ${ QUIET_TIMEOUT_MS / 1000 }s after ${ lastMilestone }`, 'timeout')), QUIET_TIMEOUT_MS);
      };

      capTimer = setTimeout(() => reject(new SullaRuntimeStartError(
        `Docker was not ready after ${ timeoutMs / 1000 }s (last step: ${ lastMilestone })`, 'timeout')), timeoutMs);
      readline.createInterface({ input: child.stdout! }).on('line', (line) => {
        const [kind, ...rest] = line.trim().split(/\s+/);
        const name = kind === 'event' ? `event:${ rest[0] }` : kind;

        if (!name) return;
        lastMilestone = name;
        options.onMilestone?.(name, Date.now() - spawnedAt);
        if (kind === 'docker-ready' || kind === 'restored') {
          dockerReady = true;
          resolve();

          return;
        }
        // The guest refuses to start Docker without its data disk (it would
        // run on RAM and lose everything); the reason is in the guest log.
        if (name === 'event:data-disk-failed') {
          reject(new SullaRuntimeStartError('Sulla\'s disk could not be mounted', 'data-disk'));

          return;
        }
        // Before hello only the overall cap applies (see DEFAULT_READY_TIMEOUT_MS).
        if (kind === 'hello' || kind === 'event') armQuietTimer();
      });
      child.once('error', error => reject(new SullaRuntimeStartError(`could not start ${ this.artifacts.binary }: ${ error.message }`, 'spawn')));
      child.once('exit', (code, signal) => reject(new SullaRuntimeStartError(`the runtime exited before Docker was ready (${ signal ?? `code ${ code }` })`)));
    });

    try {
      await ready;
    } catch (error) {
      await this.stop().catch(stopError => console.error('[sulla-runtime] stop after a failed start failed:', stopError));
      throw error;
    } finally {
      clearTimeout(capTimer);
      clearTimeout(quietTimer);
    }
  }

  /**
   * Ask the guest to shut down cleanly, then force the process down after 70 s.
   * `suspend` is accepted for old callers and ignored: the VM is never saved.
   */
  async stop(_options: { suspend?: boolean } = {}): Promise<void> {
    const child = this.#child;

    if (!child || !this.running) {
      this.#release();

      return;
    }
    this.#stopping = true;
    try {
      await this.processSpawner.spawnFile(this.artifacts.binary, ['stop'], this.runtimeProcessOptions());
    } catch (error) {
      console.warn('[sulla-runtime] stop request failed; terminating the runtime process:', error);
      child.kill('SIGTERM');
    }

    let timer: NodeJS.Timeout | undefined;
    const exitedInTime = await Promise.race([
      this.#exited!.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), STOP_TIMEOUT_MS);
      }),
    ]);

    clearTimeout(timer);
    if (!exitedInTime) {
      console.error(`[sulla-runtime] runtime did not exit within ${ STOP_TIMEOUT_MS / 1000 }s; killing it`);
      child.kill('SIGKILL');
      await this.#exited;
    }
    this.#release();
  }


  /** Deadline-only stop: TERM briefly, then KILL, and wait for disk ownership to clear. */
  async forceStop(): Promise<void> {
    const child = this.#child;

    if (!child || !this.running) {
      this.#release();

      return;
    }
    this.#stopping = true;
    child.kill('SIGTERM');
    const exited = await Promise.race([
      this.#exited!.then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
    ]);

    if (!exited) {
      child.kill('SIGKILL');
      await this.#exited!;
    }
    this.#release();
  }

  /** Last-resort synchronous stop used when Desktop must exit at its deadline. */
  forceStopImmediately(): void {
    const child = this.#child;

    if (!child || !this.running) {
      this.#release();

      return;
    }
    this.#stopping = true;
    child.kill('SIGKILL');
    this.#release();
  }


  /** The host's own status line, or undefined when no runtime answers. */
  async status(): Promise<{ state: string; hello: boolean; uptimeMs: number } | undefined> {
    try {
      const { stdout } = await this.processSpawner.spawnFile(this.artifacts.binary, ['status'], this.runtimeProcessOptions());

      return JSON.parse(stdout);
    } catch {
      return undefined;
    }
  }

  /**
   * A runtime left behind by a crashed Desktop still owns the data disk; a
   * second VM on the same disk would corrupt it. Stop it before starting.
   */
  protected async stopOrphan(): Promise<void> {
    if (this.running || !fs.existsSync(sullaRuntimeSockets.control) || !await this.status()) {
      return;
    }
    console.warn('[sulla-runtime] a runtime from an earlier session is still running; stopping it');
    await this.processSpawner.spawnFile(this.artifacts.binary, ['stop'], this.runtimeProcessOptions()).catch(() => undefined);
    const deadline = Date.now() + STOP_TIMEOUT_MS;

    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1_000));
      if (!await this.status()) return;
    }
    throw new SullaRuntimeStartError('a runtime from an earlier session did not stop', 'orphan');
  }

  #release() {
    if (activeRuntime === this) activeRuntime = undefined;
    process.removeListener('exit', this.#killOnExit);
    this.#child = undefined;
    this.#exited = undefined;
  }
}
