// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const controller = vi.hoisted(() => ({ thread: { value: { id: 'ui-root', backendThreadId: 'thread-root' } } }));
vi.mock('@pkg/pages/chat/controller/useChatController', () => ({ useChatController: () => controller }));
vi.mock('@pkg/pages/chat/composables/useChatDecisions', () => ({ ChatDecisions: { useChatDecisions: () => ({}) } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { on: vi.fn(), once: vi.fn(), send: vi.fn(), invoke: vi.fn(async() => undefined), removeListener: vi.fn() } }));

import PaneReferenceChip from '@pkg/pages/chat/components/transcript/PaneReferenceChip.vue';
import MessageRouter from '@pkg/pages/chat/components/transcript/MessageRouter.vue';
import { CHAT_PANE_OPENER_KEY, type ChatPaneOpener } from '@pkg/pages/chat/services/ChatPaneOpener';
import { ChatPaneReferenceFactory } from '@pkg/shared/chatPaneReference';
import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

const factory = new ChatPaneReferenceFactory();
const fileChip = factory.create({
  threadId: 'thread-root', toolCallId: 'call-1', status: 'shown', createdAt: Date.parse('2026-11-29T18:00:00.000Z'),
  item: { kind: 'file', fileId: 'file-1', path: 'Projects/p/plan.html', name: 'plan.html' },
});
const urlChip = factory.create({
  threadId: 'thread-root', toolCallId: 'call-2', status: 'recorded_not_visible', createdAt: Date.parse('2026-11-29T18:01:00.000Z'),
  item: { kind: 'url', url: 'https://example.com/pr/47' },
});

function mountChip(msg: any, opener?: ChatPaneOpener) {
  return mount(PaneReferenceChip, { props: { msg }, global: { provide: opener ? { [CHAT_PANE_OPENER_KEY as symbol]: opener } : {} } });
}

describe('clicking a "Showing in pane" chip', () => {
  it('asks the pane to show that chip\'s item again as a user request for the current chat', async() => {
    // risk: data accuracy — a click must reopen exactly this item, as the human (so a closed pane reopens).
    const sent: ChatPaneShowEvent[] = [];
    const wrapper = mountChip(urlChip, { show: event => { sent.push(event) } });

    await wrapper.get('button').trigger('click');
    await wrapper.get('button').trigger('click');

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ origin: 'user', threadId: 'thread-root', item: { kind: 'url', url: 'https://example.com/pr/47' } });
    expect(sent[0].toolCallId).toBeUndefined();
    expect(typeof sent[0].requestId).toBe('string');
    expect(sent[0].requestId).not.toBe(sent[1].requestId);
    expect(Number.isNaN(Date.parse(sent[0].shownAt))).toBe(false);
  });

  it('does nothing (and does not throw) when no pane opener is provided', async() => {
    // risk: reliability — chips render before the pane exists; a click must not break the transcript.
    const wrapper = mountChip(fileChip);
    await expect(wrapper.get('button').trigger('click')).resolves.toBeUndefined();
  });

  it('marks only the chip whose item the pane is showing as pressed', async() => {
    // risk: state accuracy — aria-pressed tells assistive tech which item is open.
    const activeItemKey = ref<string | null>('file:file-1');
    const opener: ChatPaneOpener = { show: vi.fn(), activeItemKey };
    const file = mountChip(fileChip, opener);
    const url = mountChip(urlChip, opener);

    expect(file.get('button').attributes('aria-pressed')).toBe('true');
    expect(url.get('button').attributes('aria-pressed')).toBe('false');

    activeItemKey.value = 'url:https://example.com/pr/47';
    await file.vm.$nextTick();
    expect(file.get('button').attributes('aria-pressed')).toBe('false');
    expect(url.get('button').attributes('aria-pressed')).toBe('true');
  });
});

describe('transcript routing keeps inline file cards unchanged', () => {
  it('routes pane_reference to the chip and inline_file_reference to the inline file card', () => {
    // risk: regression — adding chips must not change how inline file references render.
    const stubs = { InlineFileMessage: { props: ['reference'], template: '<div data-test="inline-card">{{ reference.fileId }}</div>' } };
    const inline = mount(MessageRouter, {
      props: { msg: { id: 'inline-1', kind: 'inline_file_reference', createdAt: 0, fileId: 'file-1', collectionId: 'c-1', toolCallId: 'call-1', threadId: 'thread-root' } as any },
      global: { stubs },
    });
    const pane = mount(MessageRouter, { props: { msg: fileChip as any }, global: { stubs } });

    expect(inline.find('[data-test="inline-card"]').text()).toBe('file-1');
    expect(inline.find('.pane-chip').exists()).toBe(false);
    expect(pane.find('.pane-chip').exists()).toBe(true);
    expect(pane.find('[data-test="inline-card"]').exists()).toBe(false);
  });
});
