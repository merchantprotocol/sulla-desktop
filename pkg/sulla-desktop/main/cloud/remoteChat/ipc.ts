// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BrowserWindow, ipcMain, powerMonitor, type IpcMainInvokeEvent, type WebContents } from 'electron';

import { RemoteChatViewer } from './RemoteChatViewer';
import { RemoteChatTransportRouter } from './RemoteChatTransportRouter';
import { MacLinkRegistry } from '@pkg/main/macLink/MacLinkRegistry';
import { getDesktopRelayClient } from '@pkg/main/desktopRelay';

export function initRemoteChatViewerIpc(): void {
  const trusted = (event: IpcMainInvokeEvent) => !!BrowserWindow.fromWebContents(event.sender)
    && event.senderFrame === event.sender.mainFrame && /^(file:|app:)/.test(event.senderFrame?.url ?? '');
  const windows = new Set<WebContents>();
  const emit = (frame: Record<string, unknown>) => {
    for (const window of windows) {
      if (!window.isDestroyed() && /^(file:|app:)/.test(window.getURL())) window.send('remote-chat:frame', frame);
    }
  };
  let viewer!: RemoteChatTransportRouter;
  const cloud = new RemoteChatViewer(frame => {
    viewer.emitCloudFrame(frame);
  });
  // Resolve these only after the main-process providers have installed their
  // live instances; the router itself must not capture the loopback stub.
  viewer = new RemoteChatTransportRouter(cloud, emit, {
    resolveLink: () => MacLinkRegistry.instance(),
    resolveRelay: () => getDesktopRelayClient(),
  });
  ipcMain.handle('remote-chat:connect', async (event) => {
    if (!trusted(event)) return null;
    if (!windows.has(event.sender)) {
      const sender = event.sender;
      windows.add(sender);
      sender.once('destroyed', () => {
        windows.delete(sender);
        if (!windows.size) viewer.reset(true);
      });
    }
    return viewer.connect();
  });
  ipcMain.handle('remote-chat:send', (event, command: unknown) =>
    trusted(event) && windows.has(event.sender) ? viewer.send(command) : false);
  ipcMain.handle('remote-chat:history', (event, thread: unknown, cursor: unknown, ids: unknown, reconcileOnly: unknown) =>
    trusted(event) && windows.has(event.sender) ? viewer.history(thread, cursor, ids, reconcileOnly) : { status: 403 });
  ipcMain.handle('remote-chat:check-identity', event =>
    trusted(event) && windows.has(event.sender) ? viewer.checkIdentity().then(() => undefined) : undefined);
  ipcMain.handle('remote-chat:metrics', event =>
    trusted(event) && windows.has(event.sender) ? viewer.metrics() : undefined);
  powerMonitor.on('suspend', () => viewer.reset());
  powerMonitor.on('resume', () => { if (windows.size) void viewer.connect().catch(() => undefined) });
}
