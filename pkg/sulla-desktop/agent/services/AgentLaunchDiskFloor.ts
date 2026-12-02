// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DATA_DISK_MOUNT_PATH, DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

export const AGENT_LAUNCH_DISK_FLOOR_BYTES = 3_000_000_000;
const DISK_PROBE_TIMEOUT_MS = 10_000;
const MIN_RETRY_MS = 10_000;
const MAX_RETRY_MS = 60_000;

export interface AgentLaunchDiskFloorOptions {
  execGuest: (args: string[], signal: AbortSignal) => Promise<string>;
  parser?:   Pick<DataDiskHealthParser, 'parseDfOutput'>;
  sleep?:    (ms: number, signal?: AbortSignal) => Promise<void>;
  random?:   () => number;
  warn?:     (message: string) => void;
}

/** Waits for room on the VM data disk before allocating launch resources. */
export class AgentLaunchDiskFloor {
  private readonly parser: Pick<DataDiskHealthParser, 'parseDfOutput'>;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly random: () => number;
  private readonly warn: (message: string) => void;

  constructor(private readonly options: AgentLaunchDiskFloorOptions) {
    this.parser = options.parser ?? new DataDiskHealthParser();
    this.sleep = options.sleep ?? AgentLaunchDiskFloor.abortableSleep;
    this.random = options.random ?? Math.random;
    this.warn = options.warn ?? (message => console.warn(`[AgentContainer] ${ message }`));
  }

  async waitForDiskFloor(signal: AbortSignal | undefined, onWaiting: (reason: string) => void): Promise<void> {
    let attempt = 0;
    while (!signal?.aborted) {
      const freeBytes = await this.readFreeBytes(signal);
      if (signal?.aborted || freeBytes === undefined || freeBytes >= AGENT_LAUNCH_DISK_FLOOR_BYTES) return;

      const freeGb = Math.floor(freeBytes / 100_000_000) / 10;
      onWaiting(`waiting: low disk, ${ freeGb.toFixed(1) } GB free, need 3 GB`);
      const ceiling = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** (attempt + 1));
      const jitter = Math.max(0, Math.min(0.999999, this.random()));
      await this.sleep(MIN_RETRY_MS + Math.floor(jitter * (ceiling - MIN_RETRY_MS)), signal);
      attempt = Math.min(attempt + 1, 2);
    }
  }

  private async readFreeBytes(signal?: AbortSignal): Promise<number | undefined> {
    const timeout = AbortSignal.timeout(DISK_PROBE_TIMEOUT_MS);
    const probeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const output = await this.options.execGuest(['df', '-P', '-k', DATA_DISK_MOUNT_PATH], probeSignal);
      const freeBytes = this.parser.parseDfOutput(output).freeBytes;
      if (freeBytes === null) throw new Error('guest data-disk df output was invalid');
      return freeBytes;
    } catch (error) {
      if (signal?.aborted) return undefined;
      this.warn(`Data disk probe failed; allowing agent launch: ${ (error as Error)?.message ?? String(error) }`);
      return undefined;
    }
  }

  private static abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      if (signal?.aborted) { resolve(); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => { if (timer) clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
      timer = setTimeout(finish, ms);
      signal?.addEventListener('abort', finish, { once: true });
    });
  }
}

/** Thin composition boundary so launcher and tests can supply the guest executor. */
export function waitForDiskFloor(
  signal: AbortSignal | undefined,
  onWaiting: (reason: string) => void,
  options: AgentLaunchDiskFloorOptions,
): Promise<void> {
  return new AgentLaunchDiskFloor(options).waitForDiskFloor(signal, onWaiting);
}
