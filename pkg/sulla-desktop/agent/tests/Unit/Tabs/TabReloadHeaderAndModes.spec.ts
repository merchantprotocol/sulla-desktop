// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, onUnmounted, provide } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

import { WindowTabStripState, windowTabStripKey } from '@pkg/composables/WindowTabStripState';
import { useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { ThemeStore } from '@pkg/composables/useTheme';
import AgentHeader from '@pkg/pages/agent/AgentHeader.vue';
import TabStripTab from '@pkg/pages/agent/TabStripTab.vue';

const ipc = vi.hoisted(() => ({
  send:   vi.fn(),
  invoke: vi.fn(() => Promise.resolve([])),
  events: undefined as EventEmitter | undefined,
}));

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: { get: async() => null, set: async() => undefined },
}));
vi.mock('@pkg/composables/useTypography', () => ({ startTypography: () => {} }));
vi.mock('@pkg/composables/usePrimaryColor', () => ({
  setPrimaryColorMode: () => {},
  startPrimaryColor:   () => {},
}));
vi.mock('@pkg/agent', () => ({ getExtensionService: () => ({ getHeaderMenuItems: () => [] }) }));
vi.mock('@pkg/utils/ipcRenderer', async() => {
  const { EventEmitter: EE } = await import('node:events');
  const events = new EE();

  ipc.events = events;
  return {
    ipcRenderer: {
      send:           ipc.send,
      invoke:         ipc.invoke,
      on:             events.on.bind(events),
      once:           events.once.bind(events),
      removeListener: events.removeListener.bind(events),
    },
  };
});

const store = useBrowserTabs();
const cleanups: (() => void)[] = [];

async function mountHeader() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes:  [
      { path: '/Chat', component: { render: () => null } },
      { path: '/Browser/:id', component: { render: () => null } },
    ],
  });

  const chat = store.createTab('about:blank', { mode: 'chat', title: 'Chat' });
  const paper = store.createTab('about:blank', {
    mode:         'paper',
    title:        'report.html',
    documentFile: { fileId: 'file-1', path: 'Reports/report.html', collectionId: 'col-1', reloadNonce: 2 },
  });
  const browser = store.createTab('https://example.com', { mode: 'browser', title: 'Example' });

  await router.push(`/Browser/${ paper.id }`);

  const tabElements = new Map<string, HTMLElement>();
  const state = new WindowTabStripState(window, ipc.events!);
  const app = createApp({
    setup: () => {
      provide(windowTabStripKey, state);
      state.connect();
      onUnmounted(() => state.dispose());
      return () => h(AgentHeader, { isDark: true, toggleTheme: () => {} });
    },
  });
  app.mixin({
    mounted() {
      if (this.$.type !== TabStripTab) return;
      const tab = (this.$props as { tab?: { id?: string; browserId?: string } }).tab;
      const key = tab?.browserId ?? tab?.id;
      if (key && this.$el instanceof HTMLElement) {
        tabElements.set(key, this.$el);
      }
    },
  });
  const root = document.body.appendChild(document.createElement('div'));
  app.use(router).mount(root);
  cleanups.push(() => { app.unmount(); root.remove() });
  await nextTick();
  return { chat, paper, browser, router, tabElements };
}

function triggerTabReloadContextMenu(tabEl: HTMLElement): void {
  ipc.send.mockClear();
  tabEl.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, screenX: 100, screenY: 50 }));
  const showCall = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show');
  expect(showCall).toBeDefined();
  const payload = showCall![1] as { requestId: string; items: string[] };
  expect(payload.items).toContain('reload');
  ipc.events!.emit('tab-context-menu:selected', undefined, payload.requestId, 'reload');
}

describe('AgentHeader Tab Reload context-menu routing (N12)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    ipc.send.mockClear();
    ipc.invoke.mockClear();
    localStorage.removeItem('tabs.processPerTab');
  });

  afterEach(() => {
    cleanups.splice(0).forEach(fn => fn());
    for (const tab of [...store.tabs]) store.releaseTab(tab.id);
    ThemeStore.shared().setTheme('default-light');
    localStorage.clear();
  });

  // Story: Triggering Tab Reload from the tab context menu reloads Paper tabs via reloadNonce + internal-tab-view:reload-document, browser tabs via browser-tab-view:reload, and internal tabs via internal-tab-view:reload
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12)
  // Catches: context-menu Reload Tab falling back to a no-op /Chat router bounce instead of actively reloading Paper, Browser, or Internal tabs
  it('routes context-menu reload action to the right reload mechanism for paper, browser, and internal tabs', async() => {
    const { chat, paper, browser, tabElements } = await mountHeader();

    // 1. Paper tab reload increments reloadNonce on the store and invokes internal-tab-view:reload-document.
    ipc.invoke.mockClear();
    const paperEl = tabElements.get(paper.id);
    expect(paperEl).toBeDefined();
    triggerTabReloadContextMenu(paperEl!);
    await nextTick();

    expect(paper.documentFile?.reloadNonce).toBe(3);
    expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:reload-document', paper.id, {
      fileId:       'file-1',
      path:         'Reports/report.html',
      collectionId: 'col-1',
      reloadNonce:  3,
    });

    // 2. Browser tab reload invokes browser-tab-view:reload.
    ipc.invoke.mockClear();
    const browserEl = tabElements.get(browser.id);
    expect(browserEl).toBeDefined();
    triggerTabReloadContextMenu(browserEl!);
    await nextTick();

    expect(ipc.invoke).toHaveBeenCalledWith('browser-tab-view:reload', browser.id);

    // 3. Internal chat tab reload invokes internal-tab-view:reload when processPerTab is enabled.
    ipc.invoke.mockClear();
    const chatEl = tabElements.get(chat.id);
    expect(chatEl).toBeDefined();
    triggerTabReloadContextMenu(chatEl!);
    await nextTick();

    expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:reload', chat.id);
  });
});
