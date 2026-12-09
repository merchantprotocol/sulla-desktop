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
  private readonly threadByChatHost = new WeakMap<Electron.WebContents, string>();

  constructor(
    private readonly sessions: InlineBrowserSessionServicePort = inlineBrowserSessionService,
    private readonly hosts: InlineBrowserChatHostSource = { chatTabHosts: () => InternalTabViewManager.getInstance().chatTabHosts() },
    private readonly history: InlineBrowserSessionChatHistorySource = { getByIds: ids => ConversationHistoryModel.getByIds(ids) },
    private readonly senderWindow: InlineBrowserSessionSenderWindow = sender => agentWindowFromSender(sender),
    private readonly windows: InlineBrowserSessionWindowLookup = Electron.BrowserWindow,
  ) {}

  async register(ctx: MainProcessIpcContext): Promise<void> {
    const assertSessionAvailable = (sessionId: string): void => {
      const snapshot = this.sessions.snapshot(sessionId);
      if (!snapshot) throw new Error('Inline browser session not found');
      if (snapshot.status === 'closed') throw new Error('Inline browser session is closed');
      const ownerWindowId = this.sessions.ownerWindowId(sessionId);
      const owner = ownerWindowId === null ? null : this.windows.fromId(ownerWindowId);
      if (!owner || owner.isDestroyed()) throw new Error('Inline browser session owner window is closed');
    };

    ctx.ipc.handle(InlineBrowserChannels.list, async(event: Electron.IpcMainInvokeEvent, rootThreadId: string) => {
      if (typeof rootThreadId !== 'string' || !rootThreadId.trim()) return [];
      const threadId = rootThreadId.trim();
      const chatHost = this.hosts.chatTabHosts().find(host => host.contents === event.sender && !host.contents.isDestroyed());
      if (chatHost) {
        // The transcript knows its live thread before the shell descriptor or history row
        // necessarily does (notably for a new chat). Use that exact renderer registration
        // instead of broadcasting a session update to every unindexed chat in the window.
        this.threadByChatHost.set(chatHost.contents, threadId);
      }
      return this.sessions.listForThread(threadId);
    });
    ctx.ipc.handle(InlineBrowserChannels.takeControl, async(_event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionAvailable(sessionId);
      return this.sessions.takeControl(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.handBack, async(_event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionAvailable(sessionId);
      return this.sessions.handBack(sessionId);
    });
    ctx.ipc.handle(InlineBrowserChannels.close, async(_event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionAvailable(sessionId);
      return this.sessions.close(sessionId, true);
    });
    ctx.ipc.handle(InlineBrowserChannels.openInTab, async(_event: Electron.IpcMainInvokeEvent, sessionId: string) => {
      assertSessionAvailable(sessionId);
      const opened = await this.sessions.openInTab(sessionId);
      if (!opened) throw new Error('Inline browser session is closed');
      return opened;
    });
    ctx.ipc.handle(InlineBrowserChannels.setPlacement,
      async(_event: Electron.IpcMainInvokeEvent, sessionId: string, placement: 'chat' | 'pane') => {
        assertSessionAvailable(sessionId);
        if (placement !== 'chat' && placement !== 'pane') throw new Error('Invalid inline browser placement');
        return this.sessions.setPlacement(sessionId, placement);
      });

    const unsubscribe = this.sessions.onUpdated(snapshot => {
      const ownerId = this.sessions.ownerWindowId(snapshot.sessionId);
      if (ownerId === null) {
        console.debug(`[InlineBrowserSessionIpc] dropped session update without owner window session=${ snapshot.sessionId } root=${ snapshot.rootThreadId }`);
        return;
      }
      const owner = this.windows.fromId(ownerId);
      if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) {
        console.debug(`[InlineBrowserSessionIpc] dropped session update for unavailable owner window=${ ownerId } session=${ snapshot.sessionId } root=${ snapshot.rootThreadId }`);
        return;
      }
      owner.webContents.send(InlineBrowserChannels.sessionUpdated, snapshot);
      void this.broadcastToChatHosts(snapshot, ownerId);
    });
    Electron.app.once('will-quit', unsubscribe);
  }

  private async broadcastToChatHosts(snapshot: InlineBrowserSessionSnapshot, ownerWindowId: number): Promise<void> {
    for (const host of this.hosts.chatTabHosts()) {
      if (host.contents.isDestroyed()) continue;
      const hostOwner = this.senderWindow(host.contents);
      if (hostOwner?.id !== ownerWindowId) {
        console.debug(`[InlineBrowserSessionIpc] skipped host outside owner window session=${ snapshot.sessionId } root=${ snapshot.rootThreadId } tab=${ host.tabId } hostWindow=${ hostOwner?.id ?? 'unknown' } ownerWindow=${ ownerWindowId }`);
        continue;
      }
      const hostThreadId = await this.rootThreadIdForHost(host);
      if (!hostThreadId) {
        console.debug(`[InlineBrowserSessionIpc] dropped session update for unindexed chat host session=${ snapshot.sessionId } root=${ snapshot.rootThreadId } tab=${ host.tabId }`);
        continue;
      }
      if (hostThreadId !== snapshot.rootThreadId) {
        console.debug(`[InlineBrowserSessionIpc] dropped session update for thread mismatch session=${ snapshot.sessionId } root=${ snapshot.rootThreadId } tab=${ host.tabId } hostThread=${ hostThreadId }`);
        continue;
      }
      if (host.contents.isDestroyed()) continue;
      host.contents.send(InlineBrowserChannels.sessionUpdated, snapshot);
    }
  }

  private async rootThreadIdForHost(host: { tabId: string; contents: Electron.WebContents; descriptor: unknown }): Promise<string> {
    const registeredThreadId = this.threadByChatHost.get(host.contents);
    if (registeredThreadId) return registeredThreadId;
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
