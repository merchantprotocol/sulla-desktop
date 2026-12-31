// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, ipcMain, powerMonitor, type IpcMainInvokeEvent, type WebContents } from 'electron';

import { RemoteChatViewer } from './RemoteChatViewer';
import { RemoteChatTransportRouter, type RemoteChatRouterDependencies } from './RemoteChatTransportRouter';
import { MacLinkRegistry } from '@pkg/main/macLink/MacLinkRegistry';
import { getDesktopRelayClient } from '@pkg/main/desktopRelay';

/** Main-process owner for remote-chat IPC and its startup-managed MacLink host. */
export class RemoteChatViewerIpc {
  private readonly windows = new Set<WebContents>();
  private router?: RemoteChatTransportRouter;
  private initialized = false;

  constructor(private readonly dependencies: RemoteChatRouterDependencies) {}

  initialize(): void {
    if (this.initialized) return;
    this.initialized = true;
    const cloud = new RemoteChatViewer(frame => this.router?.emitCloudFrame(frame));
    this.router = new RemoteChatTransportRouter(cloud, frame => this.emit(frame), this.dependencies);
    ipcMain.handle('remote-chat:connect', async event => {
      if (!this.trusted(event)) return null;
      if (!this.windows.has(event.sender)) {
        const sender = event.sender;
        this.windows.add(sender);
        sender.once('destroyed', () => {
          this.windows.delete(sender);
          if (!this.windows.size) this.router?.reset(true);
        });
      }
      return this.router?.connect() ?? null;
    });
    ipcMain.handle('remote-chat:send', (event, command: unknown) =>
      this.trusted(event) && this.windows.has(event.sender) && this.isRecord(command)
        ? this.router?.send(command) ?? false
        : false);
    ipcMain.handle('remote-chat:history', (event, thread: unknown, cursor: unknown, ids: unknown, reconcileOnly: unknown) =>
      this.trusted(event) && this.windows.has(event.sender)
        ? this.router?.history(thread, cursor, ids, reconcileOnly) ?? { status: 503 }
        : { status: 403 });
    ipcMain.handle('remote-chat:check-identity', event =>
      this.trusted(event) && this.windows.has(event.sender) ? this.router?.checkIdentity().then(() => undefined) : undefined);
    ipcMain.handle('remote-chat:metrics', event =>
      this.trusted(event) && this.windows.has(event.sender) ? this.router?.metrics() : undefined);
    powerMonitor.on('suspend', () => this.router?.reset());
    powerMonitor.on('resume', () => {
      if (this.windows.size) void this.router?.connect().catch(() => undefined);
    });
  }

  startMacLinkHost(): void { this.router?.startMacLinkHost() }
  stopMacLinkHost(): void { this.router?.stopMacLinkHost() }

  private emit(frame: Record<string, unknown>): void {
    for (const window of this.windows) {
      if (!window.isDestroyed() && /^(file:|app:)/.test(window.getURL())) window.send('remote-chat:frame', frame);
    }
  }

  private trusted(event: IpcMainInvokeEvent): boolean {
    return !!BrowserWindow.fromWebContents(event.sender)
      && event.senderFrame === event.sender.mainFrame && /^(file:|app:)/.test(event.senderFrame?.url ?? '');
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }
}

const remoteChatViewerIpc = new RemoteChatViewerIpc({
  // Both dependencies are resolved per call so Cloud-only startup uses the
  // loopback fallback, while later MacLink installation is picked up cleanly.
  resolveLink: () => MacLinkRegistry.instance(),
  resolveRelay: () => getDesktopRelayClient(),
});

export function initRemoteChatViewerIpc(): void { remoteChatViewerIpc.initialize() }

/** Startup calls this only after the MacLink provider has installed its live link. */
export function startRemoteChatMacLinkHost(): void { remoteChatViewerIpc.startMacLinkHost() }

export function stopRemoteChatMacLinkHost(): void { remoteChatViewerIpc.stopMacLinkHost() }
