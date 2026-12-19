// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import { sanitizeTabTitle } from '@pkg/shared/TabStripPopup';
import type { IpcRendererSubscriber } from '@pkg/utils/ipcRenderer';

export interface HostedTabRenameTarget {
  getCurrentTitle(): string;
  renameByHuman(title: string): void;
  syncTabTitle(title: string): void;
}

/**
 * Receives owner-initiated `internal-tab-view:rename` IPC inside an isolated chat tab host,
 * updates the chat thread via `controller.renameByHuman()`, and syncs the cleared `customTitle`
 * back to the owner window.
 */
export class HostedTabRenameBridge {
  private connected = false;

  constructor(
    private readonly tabId: string | undefined,
    private readonly ipc: IpcRendererSubscriber,
    private readonly target: HostedTabRenameTarget,
  ) {}

  connect(): void {
    if (this.connected || !this.tabId) return;
    this.connected = true;
    this.ipc.on('internal-tab-view:rename', this.onRename);
  }

  dispose(): void {
    if (!this.connected) return;
    this.connected = false;
    this.ipc.removeListener('internal-tab-view:rename', this.onRename);
  }

  private readonly onRename = (_event: unknown, tabId: string, rawTitle: unknown): void => {
    if (!this.tabId || tabId !== this.tabId) return;
    const clean = sanitizeTabTitle(rawTitle);

    if (!clean) return;
    if (clean !== this.target.getCurrentTitle()) {
      this.target.renameByHuman(clean);
    }
    this.target.syncTabTitle(clean);
  };

  /**
   * Build the owner-window `updateTab` patch for an incoming `internal-tab-view:updated`
   * descriptor, clearing a temporary `customTitle` once a hosted chat tab reports back its
   * authoritative thread title and clearing consumed one-shot tab fields (`initialAgentId`,
   * `initialPrompt`, `initialPromptMode`, `filesNavigation`, `section`) omitted by
   * `InternalTabIpcSerializer`.
   */
  static ownerPatchForHostedUpdate(descriptor: BrowserTab): Partial<Omit<BrowserTab, 'id'>> {
    const patch: Partial<Omit<BrowserTab, 'id'>> = { ...descriptor };

    if (descriptor.customTitle === undefined && (descriptor.mode === 'chat' || 'customTitle' in descriptor)) {
      patch.customTitle = undefined;
    }
    if (descriptor.mode === 'chat') {
      if (descriptor.initialAgentId === undefined) {
        patch.initialAgentId = undefined;
      }
      if (descriptor.initialPrompt === undefined) {
        patch.initialPrompt = undefined;
      }
      if (descriptor.initialPromptMode === undefined) {
        patch.initialPromptMode = undefined;
      }
    }
    if (descriptor.mode === 'files' && descriptor.filesNavigation === undefined) {
      patch.filesNavigation = undefined;
    }
    if ((descriptor.mode === 'preferences' || descriptor.mode === 'docker') && descriptor.section === undefined) {
      patch.section = undefined;
    }
    return patch;
  }
}
