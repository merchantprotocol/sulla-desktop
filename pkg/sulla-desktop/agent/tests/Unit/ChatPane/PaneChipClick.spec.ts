// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { mount } from '@vue/test-utils';
import { describe, expect, it, vi } from 'vitest';
import { shallowRef } from 'vue';

const controller = vi.hoisted(() => ({ thread: { value: { id: 'ui-root', backendThreadId: 'thread-root' } } }));
vi.mock('@pkg/pages/chat/controller/useChatController', () => ({ useChatController: () => controller }));
vi.mock('@pkg/pages/chat/composables/useChatDecisions', () => ({ ChatDecisions: { useChatDecisions: () => ({}) } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { on: vi.fn(), once: vi.fn(), send: vi.fn(), invoke: vi.fn(async() => undefined), removeListener: vi.fn() } }));

import PaneReferenceChip from '@pkg/pages/chat/components/transcript/PaneReferenceChip.vue';
import MessageRouter from '@pkg/pages/chat/components/transcript/MessageRouter.vue';
import { ChatPaneController } from '@pkg/pages/chat/services/pane/ChatPaneController';
import { CHAT_PANE_CONTROLLER_KEY, type ChatPaneHandle } from '@pkg/pages/chat/services/pane/ChatPaneInjection';
import { ChatPaneStateStore } from '@pkg/pages/chat/services/pane/ChatPaneStateStore';
import { ChatPaneReferenceIntake } from '@pkg/pages/chat/services/ChatPaneReferenceIntake';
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

/** The real per-chat pane controller behind the handle ChatArtifactPane provides. */
class PaneHarness {
  readonly sent: ChatPaneShowEvent[] = [];
  readonly storage = new Map<string, string>();
  readonly controller = new ChatPaneController('thread-root', new ChatPaneStateStore({
    getItem: key => this.storage.get(key) ?? null, setItem: (key, value) => { this.storage.set(key, value) }, removeItem: key => { this.storage.delete(key) },
  }));

  readonly handle: ChatPaneHandle = {
    show: async(event) => {
      this.sent.push(event);
      return this.controller.apply(event);
    },
    controller: shallowRef(this.controller),
  };
}

function mountChip(msg: any, handle?: ChatPaneHandle) {
  return mount(PaneReferenceChip, { props: { msg }, global: { provide: handle ? { [CHAT_PANE_CONTROLLER_KEY as symbol]: handle } : {} } });
}

describe('clicking a "Showing in pane" chip', () => {
  it('asks the pane to show that chip\'s item again as a user request for the current chat', async() => {
    // risk: data accuracy — a click must reopen exactly this item, as the human, in this chat's pane.
    const pane = new PaneHarness();
    const wrapper = mountChip(urlChip, pane.handle);

    await wrapper.get('button').trigger('click');
    await wrapper.get('button').trigger('click');

    expect(pane.sent).toHaveLength(2);
    expect(pane.sent[0]).toMatchObject({ origin: 'user', threadId: 'thread-root', item: { kind: 'url', url: 'https://example.com/pr/47' } });
    expect(pane.sent[0].toolCallId).toBeUndefined();
    expect(pane.sent[0].requestId).not.toBe(pane.sent[1].requestId);
    expect(Number.isNaN(Date.parse(pane.sent[0].shownAt))).toBe(false);
    expect(pane.controller.snapshot()).toMatchObject({ open: true, item: { kind: 'url', url: 'https://example.com/pr/47' } });
  });

  it('reopens a pane the human closed (a chip click is the human asking)', async() => {
    // risk: focus policy — agent shows never reopen a closed pane, but a chip click must.
    const pane = new PaneHarness();
    pane.controller.apply({ requestId: 'agent-1', threadId: 'thread-root', origin: 'agent', item: fileChip.item, shownAt: new Date().toISOString() });
    pane.controller.close();
    const wrapper = mountChip(fileChip, pane.handle);

    await wrapper.get('button').trigger('click');

    expect(pane.controller.snapshot()).toMatchObject({ open: true, userClosed: false, item: { kind: 'file', fileId: 'file-1' } });
  });

  it('does nothing (and does not throw) when no pane is provided', async() => {
    // risk: reliability — chips render where no pane exists; a click must not break the transcript.
    const wrapper = mountChip(fileChip);
    await expect(wrapper.get('button').trigger('click')).resolves.toBeUndefined();
    expect(wrapper.get('button').attributes('aria-pressed')).toBe('false');
  });

  it('marks only the chip whose item the open pane is showing as pressed', async() => {
    // risk: state accuracy — aria-pressed tells assistive tech which item is open, and none when closed.
    const pane = new PaneHarness();
    const file = mountChip(fileChip, pane.handle);
    const url = mountChip(urlChip, pane.handle);
    const pressed = () => [file, url].map(wrapper => wrapper.get('button').attributes('aria-pressed'));
    expect(pressed()).toEqual(['false', 'false']);

    await file.get('button').trigger('click');
    expect(pressed()).toEqual(['true', 'false']);

    await url.get('button').trigger('click');
    expect(pressed()).toEqual(['false', 'true']);

    pane.controller.close();
    await url.vm.$nextTick();
    expect(pressed()).toEqual(['false', 'false']);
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
    expect(inline.find('.pane-ref-button').exists()).toBe(false);
    expect(pane.find('.pane-ref-button').exists()).toBe(true);
    expect(pane.find('[data-test="inline-card"]').exists()).toBe(false);
  });
});

describe('a chip never renders a URL token', () => {
  it('a pushed chip whose URL and title carry a token renders and saves without it (text, title, aria)', () => {
    // risk: secrets — the chip label is on screen and in the saved transcript; a query/fragment token must not reach either.
    const SECRET = 'SECRET-TOKEN-9184';
    const saved: unknown[] = [];
    const intake = new ChatPaneReferenceIntake({ backendThreadId: () => 'thread-root', has: () => false, appendAndPersist: message => { saved.push(message) } });
    const message = intake.accept({
      id: 'pane-ref:thread-root:call-9', kind: 'pane_reference', createdAt: 1, threadId: 'thread-root', toolCallId: 'call-9', status: 'shown',
      label: `access_token=${ SECRET }`,
      item: { kind: 'url', url: `https://example.com/share/doc?token=${ SECRET }#k=${ SECRET }`, title: `https://example.com/share/doc?token=${ SECRET }` },
    });

    expect(message).not.toBeNull();
    const wrapper = mount(MessageRouter, { props: { msg: message as any } });
    const button = wrapper.get('.pane-ref-button');
    expect(button.text()).toContain('example.com/share/doc');
    expect(button.attributes('title')).toBe('example.com/share/doc');
    expect(wrapper.html()).not.toContain(SECRET);
    expect(Object.values(button.attributes()).join(' ')).not.toContain(SECRET);
    expect(JSON.stringify(saved)).not.toContain(SECRET);
  });
});
