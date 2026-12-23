// SPDX-License-Identifier: GPL-2.0-or-later
import { mount } from '@vue/test-utils';
import { computed, nextTick, ref } from 'vue';
import { describe, expect, it, vi } from 'vitest';

import { MemoryWaitNoticeStatus } from '@pkg/shared/agentReadinessStatus';

vi.mock('./agent/ChatInterface', () => {
  class ChatInterface {
    static latest: ChatInterface;
    query = ref('');
    messages = ref<any[]>([]);
    hasMessages = computed(() => this.messages.value.length > 0);
    graphRunning = ref(false);
    loading = ref(false);
    threadId = ref('side-thread');
    constructor() { ChatInterface.latest = this }
    newChat() {}
    send() {}
    stop() {}
  }
  return { ChatInterface };
});
vi.mock('@pkg/composables/useTheme', () => ({ useTheme: () => ({ isDark: ref(false) }) }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeAllListeners: vi.fn() } }));

// Story: Jonathon's side-panel chat shows the memory hold and removes it completely after release instead of leaving an empty bubble
// Asked: 2026-12-22 · Source: wake-safeguards/ACCEPTANCE.md (W7)
// Catches: SidePanelChat rendering a cleared transient assistant row as a blank message container
describe('SidePanelChat memory admission notice', () => {
  it('renders the waiting notice, then has no message row after its keyed clear', async() => {
    const { ChatInterface } = await import('./agent/ChatInterface') as any;
    const SidePanelChat = (await import('./SidePanelChat.vue')).default;
    const wrapper = mount(SidePanelChat, {
      global: {
        stubs: {
          AgentComposer: true,
          ChatToolCard: true,
          InlineReplyBody: { props: ['text'], template: '<div>{{ text }}</div>' },
        },
      },
    });
    const chat = ChatInterface.latest;
    const id = 'memory-wait:sulla-desktop:side-thread:00000000-0000-4000-8000-000000000003';

    MemoryWaitNoticeStatus.apply(chat.messages.value, 'sulla-desktop', 'side-thread', {
      memoryWaitNoticeId: id, memoryWaitNoticeState: 'waiting', content: 'Waiting for memory', timestamp: 123,
    });
    await nextTick();
    expect(wrapper.text()).toContain('Waiting for memory');

    MemoryWaitNoticeStatus.apply(chat.messages.value, 'sulla-desktop', 'side-thread', {
      memoryWaitNoticeId: id, memoryWaitNoticeState: 'cleared', content: '', timestamp: 124,
    });
    chat.messages.value = [...chat.messages.value];
    await nextTick();
    expect(wrapper.text()).not.toContain('Waiting for memory');
    expect(wrapper.findAll('.mb-4')).toHaveLength(0);
    wrapper.unmount();
  });
});
