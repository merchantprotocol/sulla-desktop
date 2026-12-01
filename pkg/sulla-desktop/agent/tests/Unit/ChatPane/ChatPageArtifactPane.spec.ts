// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { CHAT_PANE_SHOW_CHANNEL, type ChatPaneShowEvent } from '@pkg/shared/chatPane';

// The real ChatPage and pane; only the Electron bridge, the backend persona and the model list are faked.
const fixture = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: unknown, payload: unknown) => void>>(),
  backendThreadId: { value: undefined as string | undefined },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn(async() => null),
    send: vi.fn(),
    sendSync: vi.fn(),
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (!fixture.listeners.has(channel)) fixture.listeners.set(channel, new Set());
      fixture.listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => fixture.listeners.get(channel)?.delete(listener),
  },
}));
vi.mock('electron', () => ({ webUtils: { getPathForFile: () => '' } }));
vi.mock('@pkg/pages/chat/composables/useChatDrawerSetting', async() => {
  const { ref } = await import('vue');
  return { useChatDrawerSetting: () => ref(false) };
});
vi.mock('@pkg/pages/chat/components/sidedock/SideDock.vue', () => ({ default: { name: 'SideDock', render: () => null } }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({
  useBrowserTabs: () => ({ createTab: vi.fn(() => ({ id: 'files-tab' })), tabs: [], updateTab: vi.fn() }),
  openWorkspaceTab: vi.fn(),
  openDocumentTab: vi.fn(),
  shouldPersistTabList: () => true,
}));
vi.mock('@pkg/pages/chat/services/PersonaAdapter', async() => {
  const { customRef, ref } = await import('vue');
  // The adapter's backend thread id is reactive in production (ChatInterface.threadId).
  const threadId = customRef((track, trigger) => ({
    get: () => { track(); return fixture.backendThreadId.value },
    set: (value: string | undefined) => { fixture.backendThreadId.value = value; trigger() },
  }));
  (fixture as any).threadRef = threadId;
  class PersonaAdapter {
    hasSentMessage = ref(true);
    get backendThreadId() { return threadId.value }
    setSupportSessionContext = vi.fn();
    send = vi.fn();
    newChat = vi.fn();
    dispose = vi.fn();
  }
  return { PersonaAdapter };
});
vi.mock('@pkg/pages/agent/AgentModelSelectorController', async() => {
  const { ref } = await import('vue');
  class AgentModelSelectorController {
    agentOptions = ref([]);
    chatDefaultAgentName = ref('');
    activePrimaryProvider = ref('');
    activeModelId = ref('');
    activeModelLabel = ref('');
    restoreForChat = vi.fn();
    start = vi.fn(async() => undefined);
    dispose = vi.fn();
  }
  return { AgentModelSelectorController };
});
vi.mock('@pkg/pages/chat/composables/useChatDecisions', async() => {
  const { ref } = await import('vue');
  return { ChatDecisions: { provide: () => ({ decisions: ref([]) }) } };
});
vi.mock('@pkg/pages/chat/composables/useThreadAgentActivity', async() => {
  const { ref } = await import('vue');
  return {
    THREAD_AGENT_ACTIVITY_KEY: Symbol('thread-agent-activity'),
    useThreadAgentActivity: () => ({ chartRoot: ref(null), snippetTick: ref(0), actionBlips: ref([]), clock: ref(0), projection: ref({ agents: [] }) }),
  };
});

// Template-only decoration the test SFC compiler can't load; it has no behaviour.
vi.mock('@pkg/pages/chat/components/chrome/Canvas.vue', () => ({ default: { name: 'Canvas', render: () => null } }));

import ChatPage from '@pkg/pages/chat/ChatPage.vue';

function setThread(id: string | undefined): void {
  (fixture as any).threadRef.value = id;
}

function agentShows(threadId: string, requestId: string): void {
  const event: ChatPaneShowEvent = {
    requestId,
    threadId,
    origin:  'agent',
    shownAt: '2026-11-29T18:40:00.000Z',
    item:    { kind: 'url', url: 'https://example.com/report', title: 'Report' },
  };
  for (const listener of fixture.listeners.get(CHAT_PANE_SHOW_CHANNEL) ?? []) listener({}, event);
}

describe('ChatPage with the artifact pane', () => {
  let wrapper: VueWrapper | undefined;

  beforeEach(() => {
    localStorage.clear();
    fixture.listeners.clear();
    fixture.backendThreadId.value = 'thread-1';
  });
  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  function mountPage(): VueWrapper {
    wrapper = shallowMount(ChatPage, {
      props:  { tabId: 'tab-1', isActive: true },
      global: {
        provide: { [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ version: 1, generatedAt: '', rows: [] }) } },
        // Render the real pane shell and header; everything else in the chat stays a stub.
        stubs:   { ChatArtifactPane: false, ChatPaneHeader: false, ChatPaneDivider: false },
      },
    });
    return wrapper;
  }

  it('puts an agent-shown item beside the chat column, and Close gives the chat its full width back', async() => {
    // risk: the chat's own item must land in its pane next to the message column, and the user can always dismiss it.
    const page = mountPage();
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(false);
    expect(page.find('.cpane-chat .chat-column').exists()).toBe(true);

    agentShows('thread-1', 'req-1');
    await flushPromises();

    expect(page.find('.cpane').classes()).toContain('cpane--open');
    expect(page.find('.cpane-main').exists()).toBe(true);
    expect(page.find('.cpane-chat .chat-column').exists()).toBe(true);
    expect(page.find('[role="separator"][aria-label="Resize chat"]').exists()).toBe(true);
    // The old right-hand drawer is gone: nothing else sits beside the chat and the pane.
    expect(page.find('.sdk').exists()).toBe(false);
    expect(page.find('.sd-artifact-panel').exists()).toBe(false);

    await page.get('.cpane-header button[aria-label="Close"]').trigger('click');
    await flushPromises();

    expect(page.find('.cpane').classes()).not.toContain('cpane--open');
    expect(page.find('.cpane-main').exists()).toBe(false);
    expect(page.find('[role="separator"][aria-label="Resize chat"]').exists()).toBe(false);
    expect(page.find('.cpane-chat .chat-column').exists()).toBe(true);

    // A later agent update for the same chat does not reopen the pane the user closed.
    agentShows('thread-1', 'req-2');
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(false);
  });

  it('only listens for its own backend thread, and a brand-new chat keeps its pane hidden until the thread exists', async() => {
    // risk: isolation — another chat's item must never appear here, and a chat without a thread has no pane to show.
    fixture.backendThreadId.value = undefined;
    const page = mountPage();
    await flushPromises();

    agentShows('thread-new', 'req-early');
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(false);

    setThread('thread-new');
    await flushPromises();
    agentShows('thread-other', 'req-other');
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(false);

    agentShows('thread-new', 'req-mine');
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(true);
  });
});
