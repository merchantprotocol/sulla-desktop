// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile } from 'node:child_process';
import os from 'os';

import Electron from 'electron';

import { resourceRecorderHolder } from '@pkg/main/diagnostics/installEarlyWriteMonitor';
import { eventLoopLagMonitor } from '@pkg/main/eventLoopLagMonitor';
import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionMemoryPolicy, WakeAdmissionMemoryReading } from './WakeAdmissionTypes';
import type { ClassifiedMainStall } from './SystemSleepStallClassifier';

const MEBIBYTE = 1024 * 1024;

type PowerMonitorPort = Pick<Electron.PowerMonitor, 'on'>;
type GuestMemoryReaderHolderPort = Pick<typeof resourceRecorderHolder, 'getGuestMemoryReader'>;

/** Bytes the host can hand to a new process without swapping hard; undefined when unknown. */
export interface HostMemoryPort {
  availableBytes(): Promise<number | undefined>;
}

/** Non-macOS hosts: the kernel's free-memory counter is the available figure. */
export class NodeHostMemory implements HostMemoryPort {
  constructor(private readonly freemem: () => number = () => os.freemem()) {}

  async availableBytes(): Promise<number | undefined> {
    try {
      const value = this.freemem();

      return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    } catch {
      return undefined;
    }
  }
}

type VmStatRunner = (file: string, args: string[], options: { timeout: number }) => Promise<string>;

/**
 * macOS: os.freemem() counts only free pages, so a healthy Mac sits far below the
 * floor. Reclaimable pages (inactive, speculative, purgeable) are available too.
 */
export class DarwinVmStatHostMemory implements HostMemoryPort {
  static readonly VM_STAT_PATH = '/usr/bin/vm_stat';
  static readonly TIMEOUT_MS = 2_000;
  private static readonly AVAILABLE_COUNTERS = ['Pages free', 'Pages inactive', 'Pages speculative', 'Pages purgeable'];

  constructor(private readonly run: VmStatRunner = DarwinVmStatHostMemory.execFileRunner) {}

  async availableBytes(): Promise<number | undefined> {
    try {
      return this.parse(await this.run(DarwinVmStatHostMemory.VM_STAT_PATH, [], { timeout: DarwinVmStatHostMemory.TIMEOUT_MS }));
    } catch {
      return undefined;
    }
  }

  parse(output: string): number | undefined {
    const pageSize = Number(/page size of (\d+) bytes/.exec(output)?.[1]);
    if (!Number.isSafeInteger(pageSize) || pageSize <= 0) return undefined;

    const counters = new Map<string, number>();
    for (const line of output.split('\n')) {
      const match = /^([^:]+):\s+(\d+)\.?\s*$/.exec(line.trim());
      if (match) counters.set(match[1].trim(), Number(match[2]));
    }
    let pages = 0;
    for (const name of DarwinVmStatHostMemory.AVAILABLE_COUNTERS) {
      const value = counters.get(name);
      if (value === undefined || !Number.isSafeInteger(value)) return undefined;
      pages += value;
    }
    const bytes = pages * pageSize;

    return Number.isSafeInteger(bytes) ? bytes : undefined;
  }

  private static execFileRunner(file: string, args: string[], options: { timeout: number }): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: options.timeout, encoding: 'utf8' }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
  }
}

interface WakeAdmissionRuntimeDependencies {
  powerMonitor: PowerMonitorPort;
  guestMemoryReaderHolder: GuestMemoryReaderHolderPort;
  hostMemory: HostMemoryPort;
  platform: NodeJS.Platform;
  now: () => number;
}

/** Composes the one main-process admission gate with authoritative runtime inputs. */
export class WakeAdmissionRuntime implements WakeAdmissionMemoryPolicy {
  static readonly MEMORY_FLOOR_BYTES = 500 * MEBIBYTE;

  private readonly admission: WakeAdmission;
  private started = false;
  private lastAuthoritativeWakeAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly dependencies: WakeAdmissionRuntimeDependencies) {
    this.admission = new WakeAdmission(this, {
      hostMemoryFloorBytes: WakeAdmissionRuntime.MEMORY_FLOOR_BYTES,
      guestMemoryFloorBytes: WakeAdmissionRuntime.MEMORY_FLOOR_BYTES,
    });
  }

  /** Attach power hooks once and return the same gate to every caller in Electron main. */
  getAdmission(): WakeAdmission {
    this.start();

    return this.admission;
  }

  /** Host and guest counters only; this deliberately never enumerates host processes. */
  async probe(): Promise<WakeAdmissionMemoryReading> {
    const hostAvailableBytes = await this.readHostAvailableBytes();

    if (hostAvailableBytes === undefined) return {};

    // The repository's Linux backend is native rootless Docker, not a Sulla VM.
    // Its containers share the host kernel and memory pool, so the host scalar
    // is also the applicable guest-side bound there.
    if (this.dependencies.platform === 'linux') {
      return { hostAvailableBytes, guestAvailableBytes: hostAvailableBytes };
    }

    try {
      const guest = await this.dependencies.guestMemoryReaderHolder.getGuestMemoryReader()?.readGuestMemory();

      // GuestMemoryReader caches successful samples for two seconds. Do not let
      // that cache extend WakeAdmission's own one-second observation freshness.
      if (!guest || guest.status !== 'available' || guest.ageMs !== 0 || !this.isValidMemoryValue(guest.availableBytes)) {
        return { hostAvailableBytes };
      }

      return { hostAvailableBytes, guestAvailableBytes: guest.availableBytes };
    } catch {
      return { hostAvailableBytes };
    }
  }

  private start(): void {
    if (this.started) return;
    this.dependencies.powerMonitor.on('suspend', this.onSuspend);
    this.dependencies.powerMonitor.on('resume', this.onResume);
    this.dependencies.powerMonitor.on('unlock-screen', this.onUnlock);
    eventLoopLagMonitor.onSystemSleep(this.onObservedSystemSleep);
    this.started = true;
  }

  private readonly onSuspend = (): void => {
    this.invalidateGuestMemory();
    this.admission.onSuspend();
  };

  private readonly onResume = (): void => {
    this.recordAuthoritativeWake();
    this.invalidateGuestMemory();
    this.admission.onResume();
  };

  private readonly onUnlock = (): void => {
    this.recordAuthoritativeWake();
    this.invalidateGuestMemory();
    // Unlock is authoritative evidence that the interactive session is awake.
    // It may be the only full-wake signal Electron delivered after DarkWake.
    if (this.admission.status().powerState !== 'awake') this.admission.onResume();
    this.admission.onUnlock();
  };

  private readonly onObservedSystemSleep = (stall: ClassifiedMainStall): void => {
    if (stall.cause !== 'system-sleep') return;

    // The kernel-backed classifier proves sleep occurred, not that the Mac
    // completed a FullWake. Keep an unknown/missed-resume wake blocked until
    // Electron reports resume/unlock; if Electron never delivers either, this
    // hold intentionally remains fail-closed rather than timing out. Never use
    // this fallback to clear an explicit suspended or dark-wake state. A recent
    // authoritative wake in this event-loop gap already handles this boundary.
    this.invalidateGuestMemory();
    if (this.lastAuthoritativeWakeAtMs >= stall.startMs) return;
    if (this.admission.status().powerState === 'awake') this.admission.onDarkWake();
  };

  private recordAuthoritativeWake(): void {
    this.lastAuthoritativeWakeAtMs = this.dependencies.now();
  }

  private invalidateGuestMemory(): void {
    try {
      this.dependencies.guestMemoryReaderHolder.getGuestMemoryReader()?.invalidateGuestMemory();
    } catch {
      // A missing or changing backend is an unknown guest reading; the policy fails closed.
    }
  }

  private async readHostAvailableBytes(): Promise<number | undefined> {
    try {
      const availableBytes = await this.dependencies.hostMemory.availableBytes();

      return availableBytes !== undefined && this.isValidMemoryValue(availableBytes) ? availableBytes : undefined;
    } catch {
      return undefined;
    }
  }

  private isValidMemoryValue(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
  }
}

class ElectronMainWakeAdmissionProvider {
  private runtime: WakeAdmissionRuntime | null = null;

  getAdmission(): WakeAdmission {
    if (!Electron.app.isReady()) {
      throw new Error('Wake admission is unavailable before Electron app readiness.');
    }
    if (!this.runtime) {
      this.runtime = new WakeAdmissionRuntime({
        powerMonitor: Electron.powerMonitor,
        guestMemoryReaderHolder: resourceRecorderHolder,
        hostMemory: process.platform === 'darwin' ? new DarwinVmStatHostMemory() : new NodeHostMemory(),
        platform: process.platform,
        now: () => Date.now(),
      });
    }

    return this.runtime.getAdmission();
  }
}

const electronMainWakeAdmissionProvider = new ElectronMainWakeAdmissionProvider();

/** The single admission instance shared by physical-launch and provider adapters. */
export function getWakeAdmission(): WakeAdmission {
  return electronMainWakeAdmissionProvider.getAdmission();
}
