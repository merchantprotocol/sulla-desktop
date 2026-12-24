// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { resourceRecorderHolder } from '@pkg/main/diagnostics/installEarlyWriteMonitor';
import { eventLoopLagMonitor } from '@pkg/main/eventLoopLagMonitor';
import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionMemoryProbe, WakeAdmissionMemoryReadResult } from './WakeAdmissionTypes';
import type { ClassifiedMainStall } from './SystemSleepStallClassifier';

type PowerMonitorPort = Pick<Electron.PowerMonitor, 'on'>;
type GuestMemoryReaderHolderPort = Pick<typeof resourceRecorderHolder, 'getGuestMemoryReader'>;

interface WakeAdmissionRuntimeDependencies {
  powerMonitor: PowerMonitorPort;
  guestMemoryReaderHolder: GuestMemoryReaderHolderPort;
  now: () => number;
}

/** Bridges the existing VM-only reader API to WakeAdmission's memory port. */
class GuestMemoryReaderWakeAdmissionProbe implements WakeAdmissionMemoryProbe {
  private missingReaderLogged = false;
  private runtimePidUnavailableLogged = false;
  private notApplicableLogged = false;

  constructor(private readonly holder: GuestMemoryReaderHolderPort) {}

  async read(signal?: AbortSignal): Promise<WakeAdmissionMemoryReadResult> {
    const reader = this.holder.getGuestMemoryReader();
    if (!reader) {
      if (!this.missingReaderLogged) {
        this.missingReaderLogged = true;
        console.warn('[WakeAdmission] Guest memory reader is not available yet; admitting until the runtime starts.');
      }
      return { status: 'unavailable', reason: 'backend_not_started' };
    }

    const result = await reader.readGuestMemory(signal);
    if (result.status === 'available') {
      return { status: 'available', availableBytes: result.availableBytes, ageMs: result.ageMs };
    }
    if (result.reason === 'runtime_pid_unavailable') {
      const reason = process.platform === 'darwin' ? 'backend_not_started' : 'not_applicable';
      if (reason === 'backend_not_started' && !this.runtimePidUnavailableLogged) {
        this.runtimePidUnavailableLogged = true;
        console.warn('[WakeAdmission] Guest memory sampling is unavailable without an owned native runtime PID; admitting until it starts.');
      } else if (reason === 'not_applicable' && !this.notApplicableLogged) {
        this.notApplicableLogged = true;
        console.warn('[WakeAdmission] Guest memory sampling is not applicable without an owned native runtime PID; admitting starts for this backend.');
      }
      return { status: 'unavailable', reason };
    }
    return result;
  }
}

/** Composes the one main-process admission gate with authoritative runtime inputs. */
export class WakeAdmissionRuntime {
  private readonly admission: WakeAdmission;
  private started = false;
  private lastAuthoritativeWakeAtMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly dependencies: WakeAdmissionRuntimeDependencies) {
    const memoryProbe = new GuestMemoryReaderWakeAdmissionProbe(dependencies.guestMemoryReaderHolder);
    this.admission = new WakeAdmission({}, undefined, undefined, undefined, memoryProbe);
  }

  /** Attach power hooks once and return the same gate to every caller in Electron main. */
  getAdmission(): WakeAdmission {
    this.start();

    return this.admission;
  }

  /** The gate without attaching power hooks; used only before Electron is ready. */
  peekAdmission(): WakeAdmission {
    return this.admission;
  }

  private start(): void {
    if (this.started) return;
    this.dependencies.powerMonitor.on('suspend', this.onSuspend);
    this.dependencies.powerMonitor.on('resume', this.onResume);
    this.dependencies.powerMonitor.on('unlock-screen', this.onUnlock);
    eventLoopLagMonitor.onSystemSleep(this.onObservedSystemSleep);
    this.started = true;
  }

  dispose(): void {
    this.admission.dispose();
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
      // Diagnostics only: a missing or changing backend must not affect power handling.
    }
  }
}

/**
 * Builds the one gate on first use, even before Electron is ready, so a start that races
 * app startup waits in the gate instead of failing a chat. Power hooks need a ready app,
 * so they attach on app.whenReady(); until then the gate is awake (the app just started)
 * and the memory probe reports backend_not_started.
 */
class ElectronMainWakeAdmissionProvider {
  private runtime: WakeAdmissionRuntime | null = null;
  private powerHooksPending = false;

  getAdmission(): WakeAdmission {
    if (!this.runtime) {
      this.runtime = new WakeAdmissionRuntime({
        // Lazy: Electron.powerMonitor is only touched once hooks attach after app ready.
        powerMonitor: { on: (event: any, listener: any) => Electron.powerMonitor.on(event, listener) },
        guestMemoryReaderHolder: resourceRecorderHolder,
        now: () => Date.now(),
      });
    }
    const runtime = this.runtime;
    if (Electron.app.isReady()) return runtime.getAdmission();
    if (!this.powerHooksPending) {
      this.powerHooksPending = true;
      void Electron.app.whenReady().then(() => runtime.getAdmission()).catch((error: unknown) => {
        console.warn('[WakeAdmission] Could not attach power hooks after app ready.', error);
      });
    }

    return runtime.peekAdmission();
  }
}

const electronMainWakeAdmissionProvider = new ElectronMainWakeAdmissionProvider();

/** The single admission instance shared by physical-launch and provider adapters. */
export function getWakeAdmission(): WakeAdmission {
  return electronMainWakeAdmissionProvider.getAdmission();
}
