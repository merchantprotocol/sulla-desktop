// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';

import { State } from '@pkg/backend/backend';

export interface GuestMemoryScalars {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
  swapUsedBytes: number;
}

export type GuestMemoryReadResult = ({ status: 'available'; ageMs: number } & GuestMemoryScalars) | {
  status: 'unavailable';
  reason: string;
};

export interface HostProcessMemoryMetric {
  pid: number;
  rssBytes: number;
  executable: string;
}

export type HostProcessMemoryReadResult = { status: 'available'; processes: HostProcessMemoryMetric[] } | {
  status: 'unavailable';
  reason: string;
  processes: [];
};

/**
 * One bounded wake-memory observation. `guestMemory` is an explicit unavailable
 * result unless the backend is running and Desktop owns a live runtime PID;
 * `hostTopProcesses` is independently available on Darwin.
 */
export interface WakeMemorySnapshot {
  guestMemory: GuestMemoryReadResult;
  hostTopProcesses: HostProcessMemoryReadResult;
}

export interface GuestMemoryReaderOptions {
  /** Absolute path to the bundled `sulla-runtime` executable. */
  runtimeBinary: string;
  /** Current backend state; see `RUNNING_STATES` for the ones that can be probed. */
  backendState: () => State;
  /** Returns the PID of the foreground runtime process owned by Desktop. */
  runtimePid: () => number | null;
  platform?: NodeJS.Platform;
  now?: () => number;
  spawnProcess?: typeof spawn;
}

type CommandResult = { status: 'available'; output: string } | { status: 'unavailable'; reason: string };

interface CachedGuestMemory {
  runtimePid: number;
  sampledAt: number;
  memory: GuestMemoryScalars;
}

/**
 * Shared integration API for wake memory sampling. Construct one instance and
 * pass it to ResourceRecorder through a late-bound getter. `read(signal)` is
 * single-flight, runs guest `/proc/meminfo` and Darwin `ps` concurrently, and
 * reuses the scalar flight also exposed by `readGuestMemory(signal)`. Successful
 * guest values are cached for two seconds. Aborting the caller signal SIGKILLs
 * the bounded subprocess and settles the read without depending on a `close` event.
 */
export class GuestMemoryReader {
  /**
   * The Sulla runtime reports a healthy, running VM as DISABLED (Kubernetes is
   * off) and never as STARTED. Requiring STARTED alone makes every reading
   * unavailable.
   */
  private static readonly RUNNING_STATES: readonly State[] = [State.STARTED, State.DISABLED];

  private readonly cacheDurationMs = 2_000;
  private readonly guestTimeoutMs = 1_500;
  private readonly hostTimeoutMs = 2_000;
  private readonly maxGuestOutputBytes = 16 * 1024;
  private readonly maxHostOutputBytes = 256 * 1024;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;
  private readonly spawnProcess: typeof spawn;
  private successfulMemory: CachedGuestMemory | null = null;
  private snapshotInFlight: {
    generation: number;
    promise: Promise<WakeMemorySnapshot>;
  } | null = null;
  private guestMemoryGeneration = 0;
  private guestMemoryInFlight: {
    generation: number;
    controller: AbortController;
    promise: Promise<GuestMemoryReadResult>;
  } | null = null;

  constructor(private readonly options: GuestMemoryReaderOptions) {
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? Date.now;
    this.spawnProcess = options.spawnProcess ?? spawn;
  }

  /**
   * Return both sources for one wake sample. Callers should pass an AbortSignal
   * tied to suspend/stop so probes cannot outlive the wake window or recorder.
   */
  read(signal?: AbortSignal): Promise<WakeMemorySnapshot> {
    const generation = this.guestMemoryGeneration;
    const active = this.snapshotInFlight;
    if (active) {
      if (active.generation === generation) return active.promise;
      return active.promise.then(() => this.read(signal));
    }
    const request = Promise.resolve().then(() => this.readBoth(signal, generation)).finally(() => {
      if (this.snapshotInFlight?.promise === request) this.snapshotInFlight = null;
    });
    this.snapshotInFlight = { generation, promise: request };
    return request;
  }

  /** Read only guest memory for admission without starting the host `ps` probe. */
  readGuestMemory(signal?: AbortSignal): Promise<GuestMemoryReadResult> {
    if (signal?.aborted) return Promise.resolve(this.unavailableGuest('aborted'));

    const generation = this.guestMemoryGeneration;
    const active = this.guestMemoryInFlight;
    if (active) {
      if (active.generation === generation) return active.promise;
      // An invalidated probe is being killed and reaped. Do not overlap it with
      // a new wake generation; retry only after its close event has settled.
      return active.promise.then(() => this.readGuestMemory(signal));
    }

    const controller = new AbortController();
    const abortFromCaller = (): void => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    const request = Promise.resolve().then(() => this.readGuestMemoryForGeneration(controller.signal, generation)).finally(() => {
      signal?.removeEventListener('abort', abortFromCaller);
      if (this.guestMemoryInFlight?.promise === request) this.guestMemoryInFlight = null;
    });
    this.guestMemoryInFlight = { generation, controller, promise: request };
    return request;
  }

  /** Invalidate cached values and abort any old-generation guest probe. */
  invalidateGuestMemory(): void {
    this.guestMemoryGeneration++;
    this.successfulMemory = null;
    this.guestMemoryInFlight?.controller.abort();
  }

  private async readBoth(signal: AbortSignal | undefined, generation: number): Promise<WakeMemorySnapshot> {
    const [guestMemory, hostTopProcesses] = await Promise.all([
      this.readGuestMemory(signal).catch(() => this.unavailableGuest('probe_failed')),
      this.readHostTopProcesses(signal).catch(() => this.unavailableHost('probe_failed')),
    ]);
    if (signal?.aborted || generation !== this.guestMemoryGeneration) {
      return {
        guestMemory: this.unavailableGuest(signal?.aborted ? 'aborted' : 'stale_generation'),
        hostTopProcesses: this.unavailableHost(signal?.aborted ? 'aborted' : 'stale_generation'),
      };
    }
    return { guestMemory, hostTopProcesses };
  }

  private async readGuestMemoryForGeneration(signal: AbortSignal, generation: number): Promise<GuestMemoryReadResult> {
    if (signal?.aborted) return this.unavailableGuest('aborted');
    if (generation !== this.guestMemoryGeneration) return this.unavailableGuest('stale_generation');

    let backendStarted = false;
    try {
      backendStarted = this.backendRunning();
    } catch {
      return this.unavailableGuest('backend_state_unavailable');
    }
    if (!backendStarted) return this.unavailableGuest('backend_not_started');

    let runtimePid: number | null = null;
    try {
      runtimePid = this.options.runtimePid();
    } catch {
      return this.unavailableGuest('runtime_pid_unavailable');
    }
    if (typeof runtimePid !== 'number' || !Number.isSafeInteger(runtimePid) || runtimePid <= 0) {
      return this.unavailableGuest('runtime_pid_unavailable');
    }

    const cached = this.successfulMemory;
    if (cached?.runtimePid === runtimePid) {
      const ageMs = this.now() - cached.sampledAt;
      if (ageMs >= 0 && ageMs < this.cacheDurationMs) {
        return { status: 'available', ...cached.memory, ageMs };
      }
    }
    this.successfulMemory = null;

    const result = await this.runBoundedCommand(
      this.options.runtimeBinary,
      ['exec', '--', '/bin/cat', '/proc/meminfo'],
      this.guestTimeoutMs,
      this.maxGuestOutputBytes,
      signal,
    );
    if (result.status === 'unavailable') return this.unavailableGuest(result.reason);
    if (signal?.aborted) return this.unavailableGuest('aborted');
    if (generation !== this.guestMemoryGeneration) return this.unavailableGuest('stale_generation');

    const memory = this.parseGuestMemory(result.output);
    if (!memory) return this.unavailableGuest('invalid_meminfo');

    // Do not retain measurements for a backend/runtime that stopped or changed
    // while the bounded subprocess was running.
    try {
      if (generation !== this.guestMemoryGeneration) return this.unavailableGuest('stale_generation');
      if (!this.backendRunning()) return this.unavailableGuest('backend_not_started');
      if (this.options.runtimePid() !== runtimePid) return this.unavailableGuest('runtime_changed');
    } catch {
      return this.unavailableGuest('runtime_state_unavailable');
    }

    const sampledAt = this.now();
    this.successfulMemory = { runtimePid, sampledAt, memory };
    return { status: 'available', ...memory, ageMs: 0 };
  }

  private backendRunning(): boolean {
    return GuestMemoryReader.RUNNING_STATES.includes(this.options.backendState());
  }

  private async readHostTopProcesses(signal?: AbortSignal): Promise<HostProcessMemoryReadResult> {
    if (this.platform !== 'darwin') return this.unavailableHost('unsupported_platform');
    if (signal?.aborted) return this.unavailableHost('aborted');

    const result = await this.runBoundedCommand(
      'ps',
      ['-axco', 'pid=,rss=,comm='],
      this.hostTimeoutMs,
      this.maxHostOutputBytes,
      signal,
    );
    if (result.status === 'unavailable') return this.unavailableHost(result.reason);

    const processes = result.output.split(/\r?\n/).flatMap(line => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+?)\s*$/);
      if (!match) return [];
      const pid = Number(match[1]);
      const rssKb = Number(match[2]);
      const rssBytes = rssKb * 1024;
      const executable = path.basename(match[3].trim()).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 128);
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(rssKb) || rssKb < 0 ||
          !Number.isSafeInteger(rssBytes) || !executable) return [];
      return [{ pid, rssBytes, executable }];
    }).sort((left, right) => right.rssBytes - left.rssBytes || left.pid - right.pid).slice(0, 10);

    return processes.length
      ? { status: 'available', processes }
      : this.unavailableHost('no_process_data');
  }

  private parseGuestMemory(output: string): GuestMemoryScalars | null {
    const bytesFor = (field: 'MemTotal' | 'MemAvailable' | 'SwapTotal' | 'SwapFree'): number | null => {
      const match = output.match(new RegExp(`^${ field }:\\s*(\\d+)\\s+kB\\s*$`, 'm'));
      if (!match) return null;
      const kibibytes = Number(match[1]);
      const bytes = kibibytes * 1024;
      return Number.isSafeInteger(kibibytes) && kibibytes >= 0 && Number.isSafeInteger(bytes) ? bytes : null;
    };
    const totalBytes = bytesFor('MemTotal');
    const availableBytes = bytesFor('MemAvailable');
    const swapTotalBytes = bytesFor('SwapTotal');
    const swapFreeBytes = bytesFor('SwapFree');
    if (totalBytes === null || totalBytes <= 0 || availableBytes === null || availableBytes > totalBytes ||
        swapTotalBytes === null || swapFreeBytes === null || swapFreeBytes > swapTotalBytes) return null;

    return {
      totalBytes,
      availableBytes,
      usedBytes: totalBytes - availableBytes,
      swapTotalBytes,
      swapFreeBytes,
      swapUsedBytes: swapTotalBytes - swapFreeBytes,
    };
  }

  private runBoundedCommand(
    command: string,
    args: string[],
    timeoutMs: number,
    maxOutputBytes: number,
    signal?: AbortSignal,
  ): Promise<CommandResult> {
    if (signal?.aborted) return Promise.resolve({ status: 'unavailable', reason: 'aborted' });

    return new Promise(resolve => {
      let child: ChildProcess;
      try {
        const options: SpawnOptions = { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true };
        child = this.spawnProcess(command, args, options);
      } catch {
        resolve({ status: 'unavailable', reason: 'spawn_failed' });
        return;
      }

      const chunks: Buffer[] = [];
      let outputBytes = 0;
      let failureReason: string | null = null;
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let terminate: (reason: string) => void = () => undefined;
      const onAbort = (): void => terminate('aborted');
      const finish = (result: CommandResult): void => {
        if (settled) return;
        settled = true;
        if (timeout !== undefined) clearTimeout(timeout);
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };
      terminate = (reason: string): void => {
        if (settled || failureReason) return;
        failureReason = reason;
        try { child.kill('SIGKILL'); } catch { /* the bounded probe has already settled */ }
        finish({ status: 'unavailable', reason });
      };
      timeout = setTimeout(() => terminate('timeout'), timeoutMs);

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (settled || failureReason) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (outputBytes + buffer.length > maxOutputBytes) {
          terminate('output_limit');
          return;
        }
        outputBytes += buffer.length;
        chunks.push(buffer);
      });
      child.stdout?.on('error', () => terminate('stdout_unavailable'));
      child.once('error', () => terminate('spawn_failed'));
      child.once('close', (code, childSignal) => {
        if (failureReason) {
          finish({ status: 'unavailable', reason: failureReason });
        } else if (code !== 0 || childSignal) {
          finish({ status: 'unavailable', reason: 'command_failed' });
        } else {
          finish({ status: 'available', output: Buffer.concat(chunks, outputBytes).toString('utf8') });
        }
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private unavailableGuest(reason: string): GuestMemoryReadResult {
    return { status: 'unavailable', reason };
  }

  private unavailableHost(reason: string): HostProcessMemoryReadResult {
    return { status: 'unavailable', reason, processes: [] };
  }
}
