// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron from 'electron';

import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { InlineBrowserChannels, type InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import { inlineBrowserSessionService, type InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import type { InlineBrowserChatHostSource } from '@pkg/main/browserTabs/InlineBrowserOwnerWindowResolver';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';
import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';

export interface InlineBrowserSessionChatHistorySource {
  getByIds(ids: string[]): Promise<Map<string, { thread_id?: string | null }>>;
}

export type InlineBrowserSessionSenderWindow = (sender: Electron.WebContents) => Electron.BrowserWindow | null;

export interface InlineBrowserSessionWindowLookup {
  fromId(id: number): Electron.BrowserWindow | null;
}

/** Chat-owned controls for inline agent browser sessions. No handler changes window or tab focus. */
export class InlineBrowserSessionIpc implements MainProcessIpcStep {
  readonly name = 'inline-browser-sessions';

  constructor(
    private readonly sessions: InlineBrowserSessionServicePort = inlineBrowserSessionService,
    private readonly hosts: InlineBrowserChatHostSource = { chatTabHosts: () => InternalTabViewManager.getInstance().chatTabHosts() },
    private readonly history: InlineBrowserSessionChatHistorySource = { getByIds: ids => ConversationHistoryModel.getByIds(ids) },
    private readonly senderWindow: InlineBrowserSessionSenderWindow = sender => agentWindowFromSender(sender),
    private readonly windows: InlineBrowserSessionWindowLookup = Electron.BrowserWindow,
  ) {}

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const ownerWindow = (event: Electron.IpcMainInvokeEvent): Electron.BrowserWindow => {
      const owner = this.senderWindow(event.sender);
      if (!owner || owner.isDestroyed()) throw new Error('Untrusted inline browser caller');
      return owner;
    };
    const senderChatHost = (sender: Electron.WebContents) => this.hosts.chatTabHosts()
      .find(host => host.contents === sender && !host.contents.isDestroyed());
    const assertSessionOwner = async(event: Electron.IpcMainInvokeEvent, sessionId: string): Promise<Electron.BrowserWindow> => {
      const owner = ownerWindow(event);
      if (this.sessions.ownerWindowId(sessionId) !== owner.id) throw new Error('Inline browser session is not owned by this window');
      const host = senderChatHost(event.sender);
      if (host) {
        const threadId = await this.rootThreadIdForHost(host);
        const snapshot = this.sessions.snapshot(sessionId);
        if (!threadId || snapshot?.rootThreadId !== threadId) throw new Error('Inline browser session is not owned by this chat');
      } else if (owner.webContents !== event.sender) {
        throw new Error('Untrusted inline browser caller');
      }
      return owner;
    };

    ctx.ipc.handle(InlineBrowserChannels.list, async(event: Electron.IpcMainInvokeEvent, rootThreadId: string) => {
      const owner = ownerWindow(event);
      if (typeof rootThreadId !== 'string' || !rootThreadId.trim()) return [];
      const host = senderChatHost(event.sender);
      if (host && await this.rootThreadIdForHost(host) !== rootThreadId.trim()) return [];
      if (!host && owner.webContents !== event.sender) return [];
      return this.sessions.listForThread(rootThreadId.trim())
        .filter(snapshot => this.sessions.ownerWindowId(snapshot.sessionId) === owner.id);
    });
    ctx.ipc.handle(InlineBrowserChannels.takeControl, async(event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      await assertSessionOwner(event, sessionId);
      return this.sessions.takeControl(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.handBack, async(event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      await assertSessionOwner(event, sessionId);
      return this.sessions.handBack(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.close, async(event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      await assertSessionOwner(event, sessionId);
      return this.sessions.close(sessionId, true);
    });
    ctx.ipc.handle(InlineBrowserChannels.openInTab, async(event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      await assertSessionOwner(event, sessionId);
      const opened = await this.sessions.openInTab(sessionId);
      if (!opened) throw new Error('Inline browser session is closed');
      return opened;
    });
    ctx.ipc.handle(InlineBrowserChannels.setPlacement,
      async(event: Electron.IpcMainInvokeEvent, sessionId: string, placement: 'chat' | 'pane') => {
        await assertSessionOwner(event, sessionId);
        if (placement !== 'chat' && placement !== 'pane') throw new Error('Invalid inline browser placement');
        return this.sessions.setPlacement(sessionId, placement);
      });

    const unsubscribe = this.sessions.onUpdated(snapshot => {
      const ownerId = this.sessions.ownerWindowId(snapshot.sessionId);
      if (ownerId === null) return;
      const owner = this.windows.fromId(ownerId);
      if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return;
      owner.webContents.send(InlineBrowserChannels.sessionUpdated, snapshot);
      void this.broadcastToChatHosts(snapshot, ownerId);
    });
    Electron.app.once('will-quit', unsubscribe);
  }

  private async broadcastToChatHosts(snapshot: InlineBrowserSessionSnapshot, ownerWindowId: number): Promise<void> {
    for (const host of this.hosts.chatTabHosts()) {
      if (host.contents.isDestroyed() || this.senderWindow(host.contents)?.id !== ownerWindowId) continue;
      if (await this.rootThreadIdForHost(host) !== snapshot.rootThreadId || host.contents.isDestroyed()) continue;
      host.contents.send(InlineBrowserChannels.sessionUpdated, snapshot);
    }
  }

  private async rootThreadIdForHost(host: { tabId: string; descriptor: unknown }): Promise<string> {
    if (host.descriptor && typeof host.descriptor === 'object') {
      const threadId = (host.descriptor as { agentChat?: { threadId?: unknown } }).agentChat?.threadId;
      if (typeof threadId === 'string' && threadId.trim()) return threadId.trim();
    }
    try {
      const rows = await this.history.getByIds([host.tabId]);
      return rows.get(host.tabId)?.thread_id?.trim() ?? '';
    } catch {
      return '';
    }
  }
}
