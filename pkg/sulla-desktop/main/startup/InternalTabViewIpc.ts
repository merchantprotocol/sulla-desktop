// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import type { MainProcessIpcContext, MainProcessIpcStep } from './MainProcessIpcContext';
import { OwnerChatNavigationService } from './OwnerChatNavigationService';

/** IPC boundary for isolated internal-tab renderers. */
export class InternalTabViewIpc implements MainProcessIpcStep {
  readonly name = 'internal-tab-views';

  async register({ ipc }: MainProcessIpcContext): Promise<void> {
    const manager = InternalTabViewManager.getInstance();
    new OwnerChatNavigationService(manager, ConversationHistoryModel, ipc).register();
    const owner = (event: Electron.IpcMainInvokeEvent): Electron.BrowserWindow => {
      const win = agentWindowFromSender(event.sender);
      if (!win || win.isDestroyed()) throw new Error('Untrusted internal tab caller');
      return win;
    };
    const surfaceTargetAllowed = (sender: Electron.WebContents, tabId: string): boolean =>
      !manager.isAgentFilesSurface(sender) || manager.isAgentFilesSurfaceTab(sender, tabId);
    ipc.handle('internal-tab-view:activate', (event: Electron.IpcMainInvokeEvent, tabId: string, windowKey: string, bounds: Electron.Rectangle, descriptor?: unknown, shellStart?: number) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.activate(owner(event), tabId, windowKey, bounds, descriptor, shellStart);
      return true;
    });
    ipc.handle('internal-tab-view:chrome-ready', (event: Electron.IpcMainInvokeEvent) => {
      if (manager.isAgentFilesSurface(event.sender)) return false;
      manager.markChromeReady(owner(event));
      return true;
    });
    ipc.handle('internal-tab-view:bounds', (event: Electron.IpcMainInvokeEvent, tabId: string, bounds: Electron.Rectangle) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.setBounds(owner(event), tabId, bounds);
      return true;
    });
    ipc.handle('internal-tab-view:visible', (event: Electron.IpcMainInvokeEvent, tabId: string, visible: boolean) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.setVisible(owner(event), tabId, visible);
      return true;
    });
    ipc.handle('internal-tab-view:close', (event: Electron.IpcMainInvokeEvent, tabId: string) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.destroy(owner(event), tabId);
      return true;
    });
    ipc.handle('internal-tab-view:reload', (event: Electron.IpcMainInvokeEvent, tabId: string) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.reload(owner(event), tabId);
      return true;
    });
    ipc.handle('internal-tab-view:reload-document', (event: Electron.IpcMainInvokeEvent, tabId: string, documentFile: unknown) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      manager.reloadDocument(owner(event), tabId, documentFile);
      return true;
    });
    ipc.handle('internal-tab-view:rename', (event: Electron.IpcMainInvokeEvent, tabId: string, title: string, conversationId?: unknown) => {
      if (!surfaceTargetAllowed(event.sender, tabId)) return false;
      const result = manager.renameTab(owner(event), tabId, title, conversationId);

      if (!result) return false;
      if (!result.delivered && result.isChat) {
        const ids = result.historyIds?.length
          ? result.historyIds
          : (result.conversationId ? [result.conversationId] : []);

        for (const id of new Set(ids)) {
          void ConversationHistoryModel.updateTitle(id, result.sanitized).catch((err: unknown) => {
            console.warn('[InternalTabViewIpc] Failed to persist renamed background chat title:', err);
          });
        }
      }
      return true;
    });
    ipc.handle('internal-tab-view:open-workspace-tab', (event: Electron.IpcMainInvokeEvent, request: unknown) => {
      manager.openWorkspaceTab(event.sender, request);
    });
    Electron.ipcMain.on('internal-tab-view:chat-running', (event: Electron.IpcMainEvent, tabId: string, running: boolean, activity?: unknown) => {
      if (typeof running === 'boolean') manager.notifyChatRunning(event.sender, tabId, running, activity);
    });
    Electron.ipcMain.on('internal-tab-view:chat-page-activity', (event: Electron.IpcMainEvent, tabId: string, input: unknown) => {
      if (!input || typeof input !== 'object') return;
      const activity = input as { pageMounted?: unknown; turnActive?: unknown; microphoneActive?: unknown; draftDirty?: unknown };
      if (typeof activity.pageMounted !== 'boolean' || typeof activity.turnActive !== 'boolean' || typeof activity.microphoneActive !== 'boolean') return;
      manager.notifyChatPageActivity(event.sender, tabId, {
        pageMounted:      activity.pageMounted,
        turnActive:       activity.turnActive,
        microphoneActive: activity.microphoneActive,
        // A renderer that cannot say whether it holds a draft is treated as holding one.
        draftDirty:       activity.draftDirty !== false,
      });
    });
    Electron.ipcMain.on('internal-tab-view:open-timing', (event: Electron.IpcMainEvent, tabId: string, mark: unknown, timestamp: unknown) => {
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return;
      manager.recordOpenTiming(event.sender, tabId, mark, timestamp);
    });
    // One-way renderer updates need ipcMain.on; the proxy registrar only guarantees handle().
    // A host renderer reads its own tab synchronously at boot, before it builds its tab list.
    Electron.ipcMain.on('internal-tab-view:descriptor', (event: Electron.IpcMainEvent, tabId: string) => {
      event.returnValue = manager.descriptorFor(event.sender, tabId);
    });
    Electron.ipcMain.on('internal-tab-view:update', (event: Electron.IpcMainEvent, tabId: string, descriptor: unknown) => manager.notifyTabUpdate(event.sender, tabId, descriptor));
  }
}
