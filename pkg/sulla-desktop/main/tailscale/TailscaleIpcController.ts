// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { TAILSCALE_IPC } from '@pkg/shared/tailscale';

import type { TailnetEvent, TailnetStatus } from '@pkg/shared/tailscale';
import type { IpcController, IpcRegistrar } from '@pkg/main/ipc/IpcController';
import type { SullaTailscale } from './SullaTailscale';

export interface TailscaleIpcControllerDeps {
  broadcast?: (channel: string, status: TailnetStatus) => void;
}

/** Registers the no-UI renderer contract and fans status changes out to live windows. */
export class TailscaleIpcController implements IpcController {
  private readonly broadcast: (channel: string, status: TailnetStatus) => void;

  constructor(
    private readonly ipc: IpcRegistrar,
    private readonly tailscale: Pick<SullaTailscale, 'status' | 'startLogin' | 'logout' | 'setEnabled' | 'on'>,
    deps: TailscaleIpcControllerDeps = {},
  ) {
    this.broadcast = deps.broadcast ?? ((channel, status) => {
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, status);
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
    this.tailscale.on((event: TailnetEvent) => {
      if (event.type === 'status-changed') this.broadcast(TAILSCALE_IPC.statusChanged, event.status);
    });
  }
}
