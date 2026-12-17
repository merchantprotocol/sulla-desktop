// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { onMounted, onUnmounted, watch, type Ref } from 'vue';
import type { RouteLocationNormalizedLoaded, Router } from 'vue-router';

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { RemoteChatTabsSnapshot, RemoteTabCommand, RemoteTabCommandResult } from '@pkg/shared/remoteAccess';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

export interface RemoteChatTabsSyncDeps {
  tabs:          BrowserTab[];
  tabOrder:      Ref<string[]>;
  pinnedTabIds:  Ref<string[]>;
  route:         RouteLocationNormalizedLoaded;
  router:        Router;
  createTab:     (url: string, options?: Record<string, any>) => BrowserTab;
  closeTab:      (id: string) => void;
  updateTab:     (id: string, patch: Partial<BrowserTab>) => void;
  orderVisual:   () => string[];
}

/**
 * Mirrors open Desktop chat tabs to the main-process RemoteTabRegistry and
 * applies incoming remote tab commands (focus, open-chat, close, rename).
 */
export class RemoteChatTabsSync {
  private readonly windowKey: string;
  private readonly commandHandler: (_event: unknown, command: RemoteTabCommand) => void;
  private refreshTimer: ReturnType<typeof setInterval> | null = null;
  private lastSnapshotKey = '';

  constructor(private readonly deps: RemoteChatTabsSyncDeps) {
    this.windowKey = new URLSearchParams(window.location.search).get('windowKey') || 'main';
    this.commandHandler = (_event, command) => this.handleCommand(command);
  }

  start(): void {
    ipcRenderer.on('remote-tabs:command' as any, this.commandHandler as any);
    this.pushSnapshot();
    // Periodically refresh threadId bindings written to localStorage after mount.
    this.refreshTimer = setInterval(() => this.pushSnapshot(), 2_500);
  }

  stop(): void {
    ipcRenderer.removeListener('remote-tabs:command' as any, this.commandHandler as any);
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  pushSnapshot(): void {
    const activeMatch = /^\/Browser\/(.+)$/.exec(this.deps.route.path);
    const activeTabId = activeMatch?.[1] ?? null;
    const order = this.deps.orderVisual();
    const orderIndex = new Map(order.map((id, index) => [id, index]));

    const chatTabs = this.deps.tabs
      .filter(tab => tab.mode === 'chat')
      .slice()
      .sort((a, b) => (orderIndex.get(a.id) ?? 9999) - (orderIndex.get(b.id) ?? 9999))
      .map((tab) => {
        const backendThreadId = this.readStorage(`chat_threadId_sulla-desktop_${ tab.id }`) || tab.agentChat?.threadId || '';
        const chatThreadId = this.readStorage(`chat:tab:${ tab.id }`) || '';
        return {
          tabId:           tab.id,
          title:           tab.customTitle || tab.title || 'New chat',
          backendThreadId,
          chatThreadId,
          active:          tab.id === activeTabId,
          pinned:          this.deps.pinnedTabIds.value.includes(tab.id),
          agentId:         tab.agentChat?.agentId || tab.initialAgentId || 'sulla-desktop',
          running:         false,
          lastAccessedAt:  tab.lastAccessedAt ?? Date.now(),
        };
      });

    const snapshot: RemoteChatTabsSnapshot = {
      windowKey:   this.windowKey,
      activeTabId: chatTabs.some(t => t.tabId === activeTabId) ? activeTabId : null,
      tabs:        chatTabs,
      updatedAt:   Date.now(),
    };

    const snapshotKey = JSON.stringify({ windowKey: snapshot.windowKey, activeTabId: snapshot.activeTabId, tabs: snapshot.tabs });
    if (snapshotKey === this.lastSnapshotKey) return;
    this.lastSnapshotKey = snapshotKey;

    try {
      ipcRenderer.send('remote-tabs:snapshot' as any, snapshot);
    } catch { /* IPC unavailable in non-Electron preview */ }
  }

  private handleCommand(command: RemoteTabCommand): void {
    const reply = (result: Omit<RemoteTabCommandResult, 'commandId'>) => {
      try {
        ipcRenderer.send('remote-tabs:command-result' as any, { commandId: command.commandId, ...result });
      } catch { /* ignore */ }
    };

    try {
      switch (command.action) {
      case 'focus': {
        const exists = this.deps.tabs.some(t => t.id === command.tabId && t.mode === 'chat');
        if (!exists) { reply({ ok: false, error: 'Chat tab not found' }); return; }
        void this.deps.router.push(`/Browser/${ command.tabId }`);
        this.pushSnapshot();
        reply({ ok: true, tabId: command.tabId });
        return;
      }
      case 'close': {
        const exists = this.deps.tabs.some(t => t.id === command.tabId && t.mode === 'chat');
        if (!exists) { reply({ ok: false, error: 'Chat tab not found' }); return; }
        this.deps.closeTab(command.tabId);
        this.pushSnapshot();
        reply({ ok: true, tabId: command.tabId });
        return;
      }
      case 'rename': {
        const exists = this.deps.tabs.some(t => t.id === command.tabId && t.mode === 'chat');
        if (!exists) { reply({ ok: false, error: 'Chat tab not found' }); return; }
        this.deps.updateTab(command.tabId, { customTitle: command.title, title: command.title });
        this.pushSnapshot();
        reply({ ok: true, tabId: command.tabId });
        return;
      }
      case 'open-chat': {
        const tab = this.deps.createTab('about:blank', {
          mode:           'chat',
          title:          command.title || 'New chat',
          initialAgentId: command.agentId && command.agentId !== 'sulla-desktop' ? command.agentId : undefined,
        });
        // Seed the backend thread id before navigating so ChatInterface binds to the exact same thread.
        try {
          localStorage.setItem(`chat_threadId_sulla-desktop_${ tab.id }`, command.threadId);
        } catch { /* ignore storage quota errors */ }
        void this.deps.router.push(`/Browser/${ tab.id }`);
        this.pushSnapshot();
        reply({ ok: true, tabId: tab.id, threadId: command.threadId });
        return;
      }
      }
    } catch (error) {
      reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private readStorage(key: string): string {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }
}

export function useRemoteChatTabsSync(deps: RemoteChatTabsSyncDeps): RemoteChatTabsSync {
  const sync = new RemoteChatTabsSync(deps);
  watch(
    [
      () => deps.tabs.map(t => `${ t.id }:${ t.mode }:${ t.customTitle || t.title }`).join('|'),
      () => deps.tabOrder.value.join(','),
      () => deps.pinnedTabIds.value.join(','),
      () => deps.route.path,
    ],
    () => sync.pushSnapshot(),
  );
  onMounted(() => sync.start());
  onUnmounted(() => sync.stop());
  return sync;
}
