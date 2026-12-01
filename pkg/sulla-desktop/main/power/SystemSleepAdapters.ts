// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { startCaffeinate, stopCaffeinate } from '@pkg/main/SleepPreventionService';

import type { KeepAwakePowerSource, PowerSourceEvent, SystemSleepAssertion } from './RemoteAccessKeepAwake';

/** Electron powerMonitor, loaded lazily so importing this file never needs Electron. */
export class ElectronKeepAwakePowerSource implements KeepAwakePowerSource {
  isOnBatteryPower(): boolean {
    return this.monitor().isOnBatteryPower();
  }

  on(event: PowerSourceEvent, listener: () => void): void {
    this.monitor().on(event as any, listener);
  }

  removeListener(event: PowerSourceEvent, listener: () => void): void {
    this.monitor().removeListener(event as any, listener);
  }

  private monitor(): Electron.PowerMonitor {
    return (require('electron') as typeof import('electron')).powerMonitor;
  }
}

/** caffeinate -i -s, shared and label-counted by SleepPreventionService. */
export class CaffeinateSystemSleepAssertion implements SystemSleepAssertion {
  acquire(label: string): void { startCaffeinate(label) }
  release(label: string): void { stopCaffeinate(label) }
}
