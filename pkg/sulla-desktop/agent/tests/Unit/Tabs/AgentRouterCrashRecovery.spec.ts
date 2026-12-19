// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { EventEmitter } from 'node:events';

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

const ipc = vi.hoisted(() => ({
  send:   vi.fn(),
  invoke: vi.fn(async() => []),
  events: undefined as EventEmitter | undefined,
}));

vi.mock('electron', () => ({
  ipcRenderer: {
    send:           vi.fn(),
    invoke:         vi.fn(async() => undefined),
    on:             vi.fn(),
    once:           vi.fn(),
    removeListener: vi.fn(),
  },
}));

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

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: { get: async() => null, set: async() => undefined },
}));
vi.mock('@pkg/composables/useTypography', () => ({ startTypography: () => {} }));
vi.mock('@pkg/composables/usePrimaryColor', () => ({
  setPrimaryColorMode: () => {},
  startPrimaryColor:   () => {},
}));
vi.mock('@pkg/composables/useVaultUnlock', () => ({
  shouldShowVaultUnlockOverlay: () => false,
  useVaultUnlock:               () => ({
    tryAutoLogin:     vi.fn(async() => undefined),
    invalidateStatus: vi.fn(),
    statusResolved:   ref(true),
    loggedIn:         ref(true),
    waitingOnUnlock:  ref(false),
  }),
}));
vi.mock('@pkg/pages/agent/useStartupProgress', () => ({
  useStartupProgress: () => ({
    systemReady: ref(true),
    showOverlay: ref(false),
  }),
}));
vi.mock('@pkg/agent/services/HumanPresenceTracker', () => ({
  getHumanPresenceTracker: () => ({
    setCurrentView:   vi.fn(),
    setActiveChannel: vi.fn(),
    start:            vi.fn(),
    stop:             vi.fn(),
  }),
}));
vi.mock('@pkg/composables/useRemoteChatTabsSync', () => ({
  useRemoteChatTabsSync: vi.fn(),
}));
vi.mock('@pkg/agent', () => ({
  getExtensionService: () => ({ getHeaderMenuItems: () => [] }),
}));

import { useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { ThemeStore } from '@pkg/composables/useTheme';
import AgentRouter from '@pkg/pages/AgentRouter.vue';

const store = useBrowserTabs();

describe('AgentRouter internal tab crash recovery (N12)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    ipc.send.mockClear();
    ipc.invoke.mockClear();
    localStorage.removeItem('tabs.processPerTab');
  });

  afterEach(() => {
    for (const tab of [...store.tabs]) store.releaseTab(tab.id);
    ThemeStore.shared().setTheme('default-light');
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  // Story: When a crashed internal Paper tab finishes reloading (e.g. via Cmd+R or context-menu Reload Tab), AgentRouter clears the crashed overlay on internal-tab-view:loaded
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12; PR #4261)
  // Catches: crashedInternalTabIds staying set after Cmd+R/context-menu recovery so the recovered Paper tab remains covered by the crash banner
  it('clears the crashed tab overlay when internal-tab-view:loaded arrives after a crash', async() => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes:  [
        { path: '/Chat', component: { render: () => null } },
        { path: '/Browser/:id', component: { render: () => null } },
      ],
    });

    const paper = store.createTab('about:blank', {
      mode:         'paper',
      title:        'report.html',
      documentFile: { fileId: 'file-crash-1', path: 'Reports/report.html', collectionId: 'col-1', reloadNonce: 1 },
    });

    await router.push(`/Browser/${ paper.id }`);
    await router.isReady();

    const wrapper = mount(AgentRouter, {
      global: {
        plugins: [router],
        stubs:   {
          ModeRail:           true,
          BookmarksPane:      true,
          AgentHeader:        true,
          NoAiConnectedBanner: true,
          StartupOverlay:     true,
          VaultUnlockScreen:  true,
          BrowserTab:         true,
          RouterView:         true,
        },
      },
    });

    try {
      await flushPromises();
      await nextTick();

      expect(wrapper.find('[role="alert"]').exists()).toBe(false);

      // Renderer crashes -> crash overlay appears.
      ipc.events!.emit('internal-tab-view:crashed', undefined, paper.id);
      await nextTick();
      expect(wrapper.find('[role="alert"]').exists()).toBe(true);

      // Recovery reload finishes and main emits internal-tab-view:loaded -> crash overlay clears automatically.
      ipc.events!.emit('internal-tab-view:loaded', undefined, paper.id);
      await nextTick();
      expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});
