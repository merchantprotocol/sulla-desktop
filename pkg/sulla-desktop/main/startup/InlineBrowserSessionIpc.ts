// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { InlineBrowserChannels } from '@pkg/shared/inlineBrowser';
import { inlineBrowserSessionService, type InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';

/** Chat-owned controls for inline agent browser sessions. No handler changes window or tab focus. */
export class InlineBrowserSessionIpc implements MainProcessIpcStep {
  readonly name = 'inline-browser-sessions';

  constructor(private readonly sessions: InlineBrowserSessionServicePort = inlineBrowserSessionService) {}

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const ownerWindow = (event: Electron.IpcMainInvokeEvent): Electron.BrowserWindow => {
      const owner = agentWindowFromSender(event.sender);
      if (!owner || owner.isDestroyed()) throw new Error('Untrusted inline browser caller');
      return owner;
    };
    const assertSessionOwner = (event: Electron.IpcMainInvokeEvent, sessionId: string): Electron.BrowserWindow => {
      const owner = ownerWindow(event);
      if (this.sessions.ownerWindowId(sessionId) !== owner.id) throw new Error('Inline browser session is not owned by this window');
      return owner;
    };

    ctx.ipc.handle(InlineBrowserChannels.list, async(event: Electron.IpcMainInvokeEvent, rootThreadId: string) => {
      const owner = ownerWindow(event);
      if (typeof rootThreadId !== 'string' || !rootThreadId.trim()) return [];
      return this.sessions.listForThread(rootThreadId.trim())
        .filter(snapshot => this.sessions.ownerWindowId(snapshot.sessionId) === owner.id);
    });
    ctx.ipc.handle(InlineBrowserChannels.takeControl, (event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionOwner(event, sessionId);
      return this.sessions.takeControl(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.handBack, (event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionOwner(event, sessionId);
      return this.sessions.handBack(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.close, (event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionOwner(event, sessionId);
      return this.sessions.close(sessionId, true);
    });
    ctx.ipc.handle(InlineBrowserChannels.openInTab, async(event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionOwner(event, sessionId);
      const opened = await this.sessions.openInTab(sessionId);
      if (!opened) throw new Error('Inline browser session is closed');
      return opened;
    });
    ctx.ipc.handle(InlineBrowserChannels.setPlacement,
      (event: Electron.IpcMainInvokeEvent, sessionId: string, placement: 'chat' | 'pane') => {
        assertSessionOwner(event, sessionId);
        if (placement !== 'chat' && placement !== 'pane') throw new Error('Invalid inline browser placement');
        return this.sessions.setPlacement(sessionId, placement);
      });

    const unsubscribe = this.sessions.onUpdated(snapshot => {
      const ownerId = this.sessions.ownerWindowId(snapshot.sessionId);
      if (ownerId === null) return;
      const owner = Electron.BrowserWindow.fromId(ownerId);
      if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return;
      owner.webContents.send(InlineBrowserChannels.sessionUpdated, snapshot);
    });
    Electron.app.once('will-quit', unsubscribe);
  }
}
