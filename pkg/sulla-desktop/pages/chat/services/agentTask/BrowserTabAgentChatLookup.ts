// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { shallowRef } from 'vue';

import type { AgentTaskTabMetadata } from './AgentTaskTabContext';

interface TabStore { getTab(tabId: string): { agentChat?: object } | undefined }

/**
 * Reads a tab's `agentChat` metadata from the tab store, reactively. The store module is
 * loaded on demand so chats that are not agent tabs never pull it in.
 */
export class BrowserTabAgentChatLookup {
  private readonly store = shallowRef<TabStore | null>(null);
  readonly ready: Promise<void>;

  constructor(load: () => Promise<TabStore> = () => import('@pkg/composables/useBrowserTabs').then(module => module.useBrowserTabs())) {
    this.ready = load().then(store => { this.store.value = store }, error => {
      console.warn('[BrowserTabAgentChatLookup] tab store unavailable:', error);
    });
  }

  get(tabId: string): AgentTaskTabMetadata | undefined {
    return this.store.value?.getTab(tabId)?.agentChat as AgentTaskTabMetadata | undefined;
  }
}
