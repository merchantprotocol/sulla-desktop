// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';

import HistoryRail from '@pkg/pages/chat/components/history/HistoryRail.vue';
import type { Thread } from '@pkg/pages/chat/models/Thread';

const historyThread = (id: string): Thread => ({
  id: id as Thread['id'], title: 'Agent run', createdAt: 1, updatedAt: 1, messages: [],
});

describe('HistoryRail agent-thread activation', () => {
  it('opens a spawn-agent history row through the shared tab opener instead of activating an empty chat', async() => {
    // risk: a sub-agent selected from History must not reopen as an empty ordinary chat.
    const openAgent = vi.fn().mockResolvedValue(true);
    const rail = mount(HistoryRail, {
      props: { open: true, threads: [historyThread('worker-thread')], activeId: null },
      global: { provide: { 'chat:open-subagent-conversation': openAgent } },
    });

    await rail.find('.history-item:not(.pinned)').trigger('click');
    await flushPromises();

    expect(openAgent).toHaveBeenCalledWith({ agentId: 'agent', label: 'Agent', conversationId: 'worker-thread' });
    expect(rail.emitted('activate')).toBeUndefined();
    rail.unmount();
  });

  it('falls back to normal thread activation when the row is not an agent task', async() => {
    // risk: regular history rows must still rehydrate through the existing chat path.
    const openAgent = vi.fn().mockResolvedValue(false);
    const rail = mount(HistoryRail, {
      props: { open: true, threads: [historyThread('regular-chat')], activeId: null },
      global: { provide: { 'chat:open-subagent-conversation': openAgent } },
    });

    await rail.find('.history-item:not(.pinned)').trigger('click');
    await flushPromises();

    expect(openAgent).toHaveBeenCalledOnce();
    expect(rail.emitted('activate')?.[0]).toEqual(['regular-chat']);
    rail.unmount();
  });
});
