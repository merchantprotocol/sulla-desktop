// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';
import type { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import {
  InitialPromptHandoff,
  type InitialPromptHandoffPorts,
} from '@pkg/pages/chat/services/InitialPromptHandoff';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import type { WorkspaceTabRequest } from '@pkg/shared/workspaceTabRequest';

const harness = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let bookmarkListResponse: unknown = [];
  const openWorkspaceTab = vi.fn(async(_request: WorkspaceTabRequest) => undefined);
  const updateTab = vi.fn();
  const tabMap = new Map<string, Record<string, unknown>>();

  function emit(channel: string, ...args: unknown[]): void {
    for (const fn of listeners.get(channel) ?? []) fn({}, ...args);
  }

  const ipcRenderer = {
    invoke: vi.fn(async(channel: string, ...args: unknown[]) => {
      switch (channel) {
      case 'bookmarks:list':
        return Array.isArray(bookmarkListResponse)
          ? bookmarkListResponse.map(item => ({ ...item }))
          : bookmarkListResponse;
      case 'agent-definitions:list':
        return [];
      case 'model-provider:get-providers':
        return [];
      case 'conversation-history:get-recent':
        return [];
      case 'files-ui:open-file':
        return args[0];
      default:
        return undefined;
      }
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    }),
    removeAllListeners: vi.fn(),
    send:               vi.fn(),
    sendSync:           vi.fn(),
  };

  return {
    ipcRenderer,
    openWorkspaceTab,
    updateTab,
    tabMap,
    emit,
    setBookmarksResponse(value: unknown) {
      bookmarkListResponse = value;
    },
    reset() {
      bookmarkListResponse = [];
      openWorkspaceTab.mockClear();
      updateTab.mockClear();
      tabMap.clear();
      ipcRenderer.invoke.mockClear();
      ipcRenderer.send.mockClear();
    },
  };
});

vi.mock('../../../../pages/chat/components/sidedock/SideDock.vue', () => ({ default: { name: 'SideDock', render: () => null } }));
vi.mock('@pkg/main/cloud/byoUsageSync', () => ({ ByoUsageSync: { enqueue: vi.fn(), flush: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('electron', () => ({
  webUtils:    { getPathForFile: () => '' },
  ipcRenderer: harness.ipcRenderer,
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: harness.ipcRenderer }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => {
  const inert: unknown = new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : () => () => undefined) });

  return { getWebSocketClientService: () => inert };
});
vi.mock('@pkg/pages/chat/components/chrome/Canvas.vue', () => ({ default: { name: 'Canvas', template: '<div><slot /></div>' } }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({
  openWorkspaceTab:            harness.openWorkspaceTab,
  isBrowserTabTransferPending: () => false,
  useBrowserTabs:              () => ({
    tabs:         reactive([]),
    activeTabId:  ref<string | null>(null),
    getTab:       (id: string) => harness.tabMap.get(id),
    updateTab:    (id: string, patch: Record<string, unknown>) => {
      harness.updateTab(id, patch);
      const existing = harness.tabMap.get(id);
      if (existing) harness.tabMap.set(id, { ...existing, ...patch });
    },
    createTab:    vi.fn(() => ({ id: 'new-tab' })),
    promoteTab:   vi.fn(),
  }),
}));
vi.mock('@pkg/composables/useFocusGuard', () => ({ useFocusGuard: () => undefined }));
vi.mock('@pkg/composables/useTheme', () => ({ useTheme: () => ({ isDark: ref(false), toggleTheme: vi.fn() }) }));
vi.mock('@pkg/composables/useVaultUnlock', () => ({
  useVaultUnlock: () => ({
    loggedIn:      ref(true),
    vaultUnlocked: ref(true),
    unlockVault:   vi.fn(),
  }),
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({
  getIntegrationService: () => ({}),
}));
vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute:  () => ({ params: {}, query: {} }),
}));

import { useBookmarks } from '@pkg/composables/useBookmarks';
import BrowserTab from '@pkg/pages/BrowserTab.vue';
import ChatPage from '@pkg/pages/chat/ChatPage.vue';
import EmptyState from '@pkg/pages/chat/components/empty/EmptyState.vue';

function bookmark(overrides: Partial<BookmarkRecord> = {}): BookmarkRecord {
  return {
    id:             'bm-1',
    parent_id:      null,
    kind:           'bookmark',
    title:          'Morning Dashboard',
    url:            'sulla-file://file_dash1?path=Dashboards%2Fmorning.html&name=morning.html',
    favicon:        null,
    position:       0,
    pinned:         true,
    pinnedPosition: 0,
    created_at:     '2026-12-17T10:00:00.000Z',
    updated_at:     '2026-12-17T10:00:00.000Z',
    ...overrides,
  };
}

const mounted: VueWrapper[] = [];

function mountChat(props: Record<string, unknown>) {
  const wrapper = shallowMount(ChatPage, {
    props,
    global: {
      provide: {
        [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ version: 1, generatedAt: '', rows: [] }) },
      },
      stubs: {
        ChatArtifactPane: { template: '<div><slot name="chat" /></div>' },
        EmptyState:       false,
      },
    },
  }) as VueWrapper;
  mounted.push(wrapper);
  const provides = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$.provides;
  const controller = provides[ChatControllerKey as symbol] as ChatController;

  return { wrapper, controller };
}

beforeEach(() => {
  localStorage.clear();
  harness.reset();
});

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
});

describe('InitialPromptHandoff one-shot behavior (A9)', () => {
  function createHandoffPorts(
    overrides: Partial<Pick<InitialPromptHandoffPorts, 'startedNewThread' | 'getMessageCount' | 'getThreadId' | 'isUnmounted'>> = {},
  ) {
    let resolveRestore!: () => void;
    const restorePromise = new Promise<void>((resolve) => { resolveRestore = resolve });
    const ports: InitialPromptHandoffPorts & {
      onConsumed:        ReturnType<typeof vi.fn<InitialPromptHandoffPorts['onConsumed']>>;
      sendPrompt:        ReturnType<typeof vi.fn<InitialPromptHandoffPorts['sendPrompt']>>;
      dispatchDraft:     ReturnType<typeof vi.fn<InitialPromptHandoffPorts['dispatchDraft']>>;
      awaitRestoreReady: ReturnType<typeof vi.fn<InitialPromptHandoffPorts['awaitRestoreReady']>>;
    } = {
      startedNewThread:  overrides.startedNewThread ?? true,
      getMessageCount:   overrides.getMessageCount ?? (() => 0),
      getThreadId:       overrides.getThreadId ?? (() => 'thread-1'),
      isUnmounted:       overrides.isUnmounted ?? (() => false),
      awaitRestoreReady: vi.fn<InitialPromptHandoffPorts['awaitRestoreReady']>(async() => restorePromise),
      nextTick:          async() => undefined,
      onConsumed:        vi.fn<InitialPromptHandoffPorts['onConsumed']>(),
      sendPrompt:        vi.fn<InitialPromptHandoffPorts['sendPrompt']>(),
      dispatchDraft:     vi.fn<InitialPromptHandoffPorts['dispatchDraft']>(),
    };

    return { ports, resolveRestore };
  }

  // Story: Opening a chat with initialPrompt in new-chat mode sends it exactly once, even under concurrent mount/watch calls
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A9)
  // Catches: duplicate prompt sends when watch and onMounted race before restore resolves
  it('consumes synchronously once for new-chat mode and blocks concurrent or repeat sends', async() => {
    const { ports, resolveRestore } = createHandoffPorts();
    const handoff = new InitialPromptHandoff(ports);

    const first = handoff.tryConsume('  Summarize Q4 pipeline  ', 'new-chat');
    const duplicate = handoff.tryConsume('Summarize Q4 pipeline', 'new-chat');

    // Consumed synchronously before restore resolves
    expect(handoff.isConsumed).toBe(true);
    expect(ports.onConsumed).toHaveBeenCalledTimes(1);
    expect(await duplicate).toBe(false);

    resolveRestore();
    expect(await first).toBe(true);
    expect(ports.sendPrompt).toHaveBeenCalledTimes(1);
    expect(ports.sendPrompt).toHaveBeenCalledWith('Summarize Q4 pipeline');
    expect(ports.dispatchDraft).not.toHaveBeenCalled();

    // Any later call after resolution is also ignored
    expect(await handoff.tryConsume('Another prompt', 'new-chat')).toBe(false);
    expect(ports.sendPrompt).toHaveBeenCalledTimes(1);
  });

  // Story: Opening a chat with initialPromptMode=prefill drafts the prompt in the composer without sending it
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A9)
  // Catches: prefill mode auto-sending instead of drafting or needlessly blocking new threads on restore
  it('dispatches a composer draft in prefill mode without sending or waiting on restore for new threads', async() => {
    const { ports } = createHandoffPorts({ startedNewThread: true });
    const handoff = new InitialPromptHandoff(ports);

    expect(await handoff.tryConsume('  Draft investor update  ', 'prefill')).toBe(true);
    expect(ports.awaitRestoreReady).not.toHaveBeenCalled();
    expect(ports.onConsumed).toHaveBeenCalledTimes(1);
    expect(ports.dispatchDraft).toHaveBeenCalledWith('thread-1', 'Draft investor update');
    expect(ports.sendPrompt).not.toHaveBeenCalled();
  });

  // Story: Empty/whitespace prompts are ignored without consuming the handoff, and unmounted or populated restored threads are never clobbered
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A9)
  // Catches: whitespace consuming the one-shot slot, sending after unmount, or injecting into a restored thread with history
  it('ignores whitespace without consuming, and aborts on unmount or restored threads with existing messages', async() => {
    const { ports, resolveRestore } = createHandoffPorts();
    const handoff = new InitialPromptHandoff(ports);

    expect(await handoff.tryConsume('   \t\n ')).toBe(false);
    expect(handoff.isConsumed).toBe(false);
    expect(ports.onConsumed).not.toHaveBeenCalled();

    // Still accepts a real prompt afterward
    const pending = handoff.tryConsume('Real prompt');
    resolveRestore();
    expect(await pending).toBe(true);
    expect(ports.sendPrompt).toHaveBeenCalledWith('Real prompt');

    // Unmounted mid-restore aborts send
    let unmounted = false;
    const unmounting = createHandoffPorts({ isUnmounted: () => unmounted });
    const handoffUnmount = new InitialPromptHandoff(unmounting.ports);
    const unmountRun = handoffUnmount.tryConsume('Late prompt');
    unmounted = true;
    unmounting.resolveRestore();
    expect(await unmountRun).toBe(false);
    expect(unmounting.ports.sendPrompt).not.toHaveBeenCalled();

    // Restored thread with existing messages aborts send
    const restored = createHandoffPorts({ startedNewThread: false, getMessageCount: () => 2 });
    const handoffRestored = new InitialPromptHandoff(restored.ports);
    const restoredRun = handoffRestored.tryConsume('Do not replay');
    restored.resolveRestore();
    expect(await restoredRun).toBe(false);
    expect(restored.ports.sendPrompt).not.toHaveBeenCalled();
  });
});

describe('ChatPage start-page pills, live bookmark sync, and initialPrompt handoff', () => {
  // Story: ChatPage falls back to 4 default pills when no bookmarks are pinned or records are malformed, updates live on bookmarks:changed, routes every pill kind accurately, and restores defaults when the last pin is removed
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A1, A2, A3, A4, A5, A7)
  // Catches: ChatPage crashing on non-array bookmarks, missing live updates, or routing file/url/artifact pills into chat
  it('handles zero-pin fallback, live bookmarks:changed sync, per-kind click routing, and last-pin removal', async() => {
    // Non-array response in stubbed/degraded environment still falls back cleanly to 4 defaults (A1)
    harness.setBookmarksResponse(null);
    await useBookmarks().refresh();

    const { wrapper, controller } = mountChat({ tabId: 'tab-pills-live' });
    await flushPromises();
    const sendSpy = vi.spyOn(controller, 'send');

    const emptyState = wrapper.findComponent(EmptyState);
    expect(emptyState.exists()).toBe(true);
    expect(emptyState.findAll('button')).toHaveLength(4);
    expect(emptyState.findAll('button').every(b => b.attributes('data-fallback') === 'true')).toBe(true);

    // Live update via bookmarks:changed (A2)
    harness.setBookmarksResponse([
      bookmark({
        id:             'bm-prompt',
        title:          'Standup',
        url:            'sulla-prompt://Run%20standup%20check',
        pinnedPosition: 3,
      }),
      bookmark({
        id:             'bm-file',
        title:          'Ops HTML',
        url:            'sulla-file://file_ops1?path=Dashboards%2Fops.html&name=ops.html',
        pinnedPosition: 0,
      }),
      bookmark({
        id:             'bm-web',
        title:          'Docs',
        url:            'https://sulladesktop.com/docs',
        pinnedPosition: 1,
      }),
      bookmark({
        id:             'bm-art',
        title:          'Spec Artifact',
        url:            'sulla-artifact://art_spec_9',
        pinnedPosition: 2,
      }),
    ]);
    harness.emit('bookmarks:changed');
    await flushPromises();

    const liveButtons = wrapper.findComponent(EmptyState).findAll('button');
    expect(liveButtons.map(b => b.attributes('data-kind'))).toEqual(['file', 'url', 'artifact', 'prompt']);

    // A3: file pill opens full-width paper tab and leaves chat untouched
    await liveButtons[0].trigger('click');
    await flushPromises();
    expect(harness.openWorkspaceTab).toHaveBeenNthCalledWith(1, expect.objectContaining({
      mode:         'paper',
      documentFile: expect.objectContaining({ fileId: 'file_ops1', path: 'Dashboards/ops.html' }),
    }));
    expect(sendSpy).not.toHaveBeenCalled();

    // A4: web pill opens browser tab and artifact pill opens artifact tab without sending chat
    await liveButtons[1].trigger('click');
    await liveButtons[2].trigger('click');
    await flushPromises();
    expect(harness.openWorkspaceTab).toHaveBeenNthCalledWith(2, {
      mode:  'browser',
      url:   'https://sulladesktop.com/docs',
      title: 'Docs',
    });
    expect(harness.openWorkspaceTab).toHaveBeenNthCalledWith(3, {
      mode:       'artifact',
      artifactId: 'art_spec_9',
      title:      'Spec Artifact',
    });
    expect(sendSpy).not.toHaveBeenCalled();

    // A7: removing all pinned items via bookmarks:changed restores the 4 default prompt pills immediately
    harness.setBookmarksResponse([]);
    harness.emit('bookmarks:changed');
    await flushPromises();
    expect(wrapper.findComponent(EmptyState).findAll('button')).toHaveLength(4);
    expect(wrapper.findComponent(EmptyState).findAll('button').every(b => b.attributes('data-fallback') === 'true')).toBe(true);

    // A5: clicking a pinned prompt pill sends directly into current chat
    harness.setBookmarksResponse([
      bookmark({
        id:             'bm-prompt-only',
        title:          'Standup',
        url:            'sulla-prompt://Run%20standup%20check',
        pinnedPosition: 0,
      }),
    ]);
    harness.emit('bookmarks:changed');
    await flushPromises();

    await wrapper.findComponent(EmptyState).find('button').trigger('click');
    await flushPromises();
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('Run standup check');
    expect(harness.openWorkspaceTab).toHaveBeenCalledTimes(3);
  });

  // Story: ChatPage consumes initialPrompt once in new-chat mode and emits initial-prompt-consumed
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A9)
  // Catches: initialPrompt not firing on mount or firing twice when props update
  it('consumes initialPrompt once in new-chat mode and never double-fires on prop updates', async() => {
    await useBookmarks().refresh();
    const { wrapper, controller } = mountChat({
      tabId:             'tab-init-send',
      initialPrompt:     'Analyze dashboard metrics',
      initialPromptMode: 'new-chat',
    });
    const sendSpy = vi.spyOn(controller, 'send');
    await flushPromises();

    expect(wrapper.emitted('initial-prompt-consumed')).toHaveLength(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy).toHaveBeenCalledWith('Analyze dashboard metrics');

    await wrapper.setProps({ initialPrompt: 'Second prompt ignored' });
    await flushPromises();
    expect(wrapper.emitted('initial-prompt-consumed')).toHaveLength(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  // Story: ChatPage consumes initialPrompt in prefill mode by dispatching chat:draft without auto-sending
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A9)
  // Catches: prefill mode sending immediately instead of populating the composer draft
  it('dispatches chat:draft in prefill mode without sending a chat message', async() => {
    await useBookmarks().refresh();
    const drafts: Array<{ threadId: string; text: string }> = [];
    const onDraft = (event: Event) => {
      drafts.push((event as CustomEvent<{ threadId: string; text: string }>).detail);
    };
    window.addEventListener('chat:draft', onDraft);

    try {
      const { wrapper, controller } = mountChat({
        tabId:             'tab-init-prefill',
        initialPrompt:     'Review today’s numbers',
        initialPromptMode: 'prefill',
      });
      const sendSpy = vi.spyOn(controller, 'send');
      await flushPromises();

      expect(wrapper.emitted('initial-prompt-consumed')).toHaveLength(1);
      expect(sendSpy).not.toHaveBeenCalled();
      expect(drafts).toEqual([
        { threadId: controller.thread.value.id, text: 'Review today’s numbers' },
      ]);
    } finally {
      window.removeEventListener('chat:draft', onDraft);
    }
  });

  // Story: BrowserTab forwards initialPrompt/initialPromptMode to chat and clears both on initial-prompt-consumed so remounts never replay
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A9)
  // Catches: BrowserTab failing to forward initialPrompt props or failing to clear them from tab state after consumption
  it('forwards initialPrompt props in BrowserTab and clears both tab fields when consumed', async() => {
    harness.tabMap.set('tab-bridge-1', {
      id:                'tab-bridge-1',
      mode:              'chat',
      url:               '',
      title:             'Chat',
      initialPrompt:     'Investigate spike in dashboard',
      initialPromptMode: 'new-chat',
    });

    const wrapper = shallowMount(BrowserTab, {
      props: {
        tabId:     'tab-bridge-1',
        isVisible: true,
      },
    }) as VueWrapper;
    mounted.push(wrapper);
    await flushPromises();

    const chatStub = wrapper.findComponent(ChatPage);
    expect(chatStub.exists()).toBe(true);
    expect(chatStub.props('initialPrompt')).toBe('Investigate spike in dashboard');
    expect(chatStub.props('initialPromptMode')).toBe('new-chat');

    chatStub.vm.$emit('initial-prompt-consumed');
    await flushPromises();

    expect(harness.updateTab).toHaveBeenCalledWith('tab-bridge-1', {
      initialPrompt:     undefined,
      initialPromptMode: undefined,
    });
  });
});
