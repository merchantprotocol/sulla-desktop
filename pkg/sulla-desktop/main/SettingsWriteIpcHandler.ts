// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Merchant Protocol LLC, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Settings } from '@pkg/config/settings';
import type { RecursivePartial, RecursiveReadonly } from '@pkg/utils/typeUtils';

export type SettingsWritePatch = RecursivePartial<RecursiveReadonly<Settings>>;

export interface SettingsWriteIpcEvent {
  frameId: number;
  sender: {
    sendToFrame(frameId: number, channel: string, ...args: unknown[]): void;
  };
}

export interface SettingsWriteIpcRegistrar {
  handle(channel: 'settings-write', listener: (event: SettingsWriteIpcEvent, arg: SettingsWritePatch) => void): unknown;
}

export interface SettingsWriteEventBus {
  on(event: 'settings-write', listener: (settings: SettingsWritePatch) => void): unknown;
  emit(event: 'settings-update', settings: Settings): unknown;
}

export interface SettingsWriteStore {
  merge(settings: Settings, changes: SettingsWritePatch): Settings;
  save(settings: Settings): void;
}

interface SettingsWriteLogger {
  log(...args: any[]): void;
  error(...args: any[]): void;
}

/** Registers the renderer IPC and internal event path for persistent settings writes. */
export class SettingsWriteIpcHandler {
  constructor(
    private readonly getCurrentSettings: () => Settings,
    private readonly store: SettingsWriteStore,
    private readonly mainEvents: SettingsWriteEventBus,
    private readonly logger: SettingsWriteLogger,
  ) {}

  register(ipcMain: SettingsWriteIpcRegistrar): void {
    this.mainEvents.on('settings-write', this.writeSettings);
    ipcMain.handle('settings-write', (event, arg) => this.handleSettingsWrite(event, arg));
  }

  private readonly writeSettings = (arg: SettingsWritePatch): void => {
    try {
      this.logger.log('[Background] Writing settings:', JSON.stringify(arg, null, 2));
      this.store.save(this.store.merge(this.getCurrentSettings(), arg));
      this.mainEvents.emit('settings-update', this.getCurrentSettings());
    } catch (err) {
      this.logger.error('[Background] Error writing settings:', err);
      throw err;
    }
  };

  private readonly handleSettingsWrite = (event: SettingsWriteIpcEvent, arg: SettingsWritePatch): void => {
    try {
      this.writeSettings(arg);
      event.sender.sendToFrame(event.frameId, 'settings-update', this.getCurrentSettings());
    } catch (err) {
      this.logger.error('[Background] Error in settings-write handler:', err);
      event.sender.sendToFrame(event.frameId, 'settings-write-error', err);
      throw err;
    }
  };
}
