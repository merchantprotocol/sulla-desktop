// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IpcController, IpcMainRegistrar } from '@pkg/main/ipc/IpcController';
import type { RemoteAccessConfig, RemoteChatTabsSnapshot, RemoteTabCommandResult } from '@pkg/shared/remoteAccess';

import type { RemoteAccessCoordinator } from './RemoteAccessCoordinator';
import type { RemoteTabRegistry } from './RemoteTabRegistry';

export interface RemoteAccessIpcDeps {
  coordinator: RemoteAccessCoordinator;
  tabs:        RemoteTabRegistry;
  broadcast:   (channel: string, payload: unknown) => void;
}

/**
 * Registers main-process IPC handlers for Settings → Tailscale Remote Access
 * and the renderer ↔ main open chat tab mirror.
 */
export class RemoteAccessIpcController implements IpcController {
  private registered = false;

  constructor(
    private readonly ipc: IpcMainRegistrar,
    private readonly deps: RemoteAccessIpcDeps,
  ) {}

  register(): void {
    if (this.registered) return;
    this.registered = true;

    this.deps.coordinator.onStatusChange((status) => {
      this.deps.broadcast('remote-web:status-changed', status);
    });

    this.ipc.handle('remote-web:status', (_event, options?: { probe?: boolean }) =>
      this.deps.coordinator.getStatus(Boolean(options?.probe)),
    );
    this.ipc.handle('remote-web:enable', () => this.deps.coordinator.enable());
    this.ipc.handle('remote-web:disable', () => this.deps.coordinator.disable());
    this.ipc.handle('remote-web:recheck', () => this.deps.coordinator.recheckTailscale());
    this.ipc.handle('remote-web:update-config', (_event, patch: Partial<RemoteAccessConfig>) =>
      this.deps.coordinator.updateConfig(patch ?? {}),
    );
    this.ipc.handle('remote-web:rotate-token', () => this.deps.coordinator.rotatePairingToken());
    this.ipc.handle('remote-web:start-pairing', () => this.deps.coordinator.startPairing());
    this.ipc.handle('remote-web:cancel-pairing', () => this.deps.coordinator.cancelPairing());
    this.ipc.handle('remote-web:revoke-session', (_event, sessionId: string) =>
      this.deps.coordinator.revokeSession(String(sessionId ?? '')),
    );
    this.ipc.handle('remote-web:revoke-all', () => this.deps.coordinator.revokeAllSessions());

    this.ipc.on('remote-tabs:snapshot', (_event, snapshot: RemoteChatTabsSnapshot) => {
      if (snapshot && typeof snapshot === 'object') this.deps.tabs.updateSnapshot(snapshot);
    });
    this.ipc.on('remote-tabs:command-result', (_event, result: RemoteTabCommandResult) => {
      if (result && typeof result === 'object') this.deps.tabs.handleCommandResult(result);
    });
    this.ipc.on('internal-tab-view:chat-running', (_event, tabId: string, running: boolean, activity?: unknown) => {
      if (typeof tabId === 'string' && typeof running === 'boolean') {
        this.deps.tabs.updateTabActivity(tabId, running, activity);
      }
    });
  }
}
