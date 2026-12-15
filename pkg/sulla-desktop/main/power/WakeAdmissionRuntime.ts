// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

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
type HostMemoryPort = Pick<typeof os, 'freemem'>;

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
    const hostAvailableBytes = this.readHostAvailableBytes();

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

  private readHostAvailableBytes(): number | undefined {
    try {
      const availableBytes = this.dependencies.hostMemory.freemem();

      return this.isValidMemoryValue(availableBytes) ? availableBytes : undefined;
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
        hostMemory: os,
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
