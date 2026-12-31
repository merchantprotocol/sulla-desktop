// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { TAILSCALE_IPC } from '@pkg/shared/tailscale';

import type { TailnetStatus } from '@pkg/shared/tailscale';
import type { IpcController, IpcRegistrar } from '@pkg/main/ipc/IpcController';
import type { SullaTailscale, SullaTailscaleEvent } from './SullaTailscale';

export interface TailscaleIpcControllerDeps {
  broadcast?: (channel: string, payload: any) => void;
}

/** Registers the no-UI renderer contract and fans status changes out to live windows. */
export class TailscaleIpcController implements IpcController {
  private readonly broadcast: (channel: string, payload: any) => void;

  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly tailscale: Pick<SullaTailscale, 'status' | 'startLogin' | 'logout' | 'setEnabled' | 'devices' | 'approveDevice' | 'denyDevice' | 'revokeDevice' | 'on'>,
    deps: TailscaleIpcControllerDeps = {},
  ) {
    this.broadcast = deps.broadcast ?? ((channel, payload) => {
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
      }
    });
  }

  register(): void {
    this.ipc.handle(TAILSCALE_IPC.status, () => this.tailscale.status());
    this.ipc.handle(TAILSCALE_IPC.login, () => this.tailscale.startLogin());
    this.ipc.handle(TAILSCALE_IPC.logout, () => this.tailscale.logout());
    this.ipc.handle(TAILSCALE_IPC.setEnabled, (_event, enabled: unknown) => {
      if (typeof enabled !== 'boolean') throw new Error('Tailscale enabled must be a boolean');
      return this.tailscale.setEnabled(enabled);
    });
    this.ipc.handle(TAILSCALE_IPC.devices, () => this.tailscale.devices());
    this.ipc.handle(TAILSCALE_IPC.approveDevice, (_event, deviceId: unknown) => this.withDeviceId(deviceId, id => this.tailscale.approveDevice(id)));
    this.ipc.handle(TAILSCALE_IPC.denyDevice, (_event, deviceId: unknown) => this.withDeviceId(deviceId, id => this.tailscale.denyDevice(id)));
    this.ipc.handle(TAILSCALE_IPC.revokeDevice, (_event, deviceId: unknown) => this.withDeviceId(deviceId, id => this.tailscale.revokeDevice(id)));
    this.tailscale.on((event: SullaTailscaleEvent) => {
      if (event.type === 'status-changed') this.broadcast(TAILSCALE_IPC.statusChanged, event.status);
      else if (event.type === 'devices-changed') this.broadcast(TAILSCALE_IPC.devicesChanged, event.devices);
      else if (event.type === 'approval-requested') this.broadcast(TAILSCALE_IPC.approvalRequested, event.device);
    });
  }

  private async withDeviceId(deviceId: unknown, action: (value: string) => Promise<void>): Promise<void> {
    if (typeof deviceId !== 'string' || !deviceId.trim() || deviceId.length > 256) throw new TypeError('A valid network device id is required');
    return action(deviceId.trim());
  }
}
