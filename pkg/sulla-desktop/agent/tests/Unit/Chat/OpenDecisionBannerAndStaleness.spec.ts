/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';

import OpenDecisionBanner from '@pkg/pages/chat/components/composer/OpenDecisionBanner.vue';
import ForYouPanel from '@pkg/pages/chat/components/sidedock/ForYouPanel.vue';
import { ChatDecisions } from '@pkg/pages/chat/composables/useChatDecisions';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { ChatDecisionStaleness } from '@pkg/pages/chat/decisions/ChatDecisionStaleness';

const f = vi.hoisted(() => ({ records: [] as any[], listeners: new Map<string, any>(), invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         (...args: any[]) => f.invoke(...args),
    on:             (name: string, fn: any) => f.listeners.set(name, fn),
    removeListener: (name: string) => f.listeners.delete(name),
  },
}));

const makeQuestion = (id: string, createdAt: number, title: string, extra: Record<string, unknown> = {}): any => ({
  id,
  conversationId: 'conv-1',
  channel:        'sulla-desktop',
  title,
  kind:           'question',
  status:         'pending',
  attention:      'active',
  createdAt,
  expiresAt:      Date.now() + 600_000,
  questions:      [{ header: 'Choice', question: title, options: [{ label: 'Approve' }, { label: 'Wait' }] }],
  payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question' },
  ...extra,
});

const mounted: any[] = [];
afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
  vi.restoreAllMocks();
});

beforeEach(() => {
  f.records = [];
  f.listeners.clear();
  f.invoke.mockReset();
  f.invoke.mockImplementation(async(name: string, ...args: any[]) => {
    if (name === 'decisions:conversation') return structuredClone(f.records);
    if (name === 'decisions:dismiss') {
      f.records = f.records.map(r => r.id === args[0] ? { ...r, attention: 'dismissed' } : r);
      return { settled: true };
    }
    if (name === 'decisions:resolve') {
      const res = args[0];
      f.records = f.records.map(r => r.id === res.id ? { ...r, status: 'answered', attention: 'answered', answers: res.answers } : r);
      return { settled: true };
    }
    return [];
  });
});

function mountWith(comp: any, messages: any[]) {
  const owner = ref<string | undefined>('conv-1');
  const controller = { thread: ref({ id: 'ui-1' }), messages: ref(messages), isRunning: ref(false) };
  const wrapper = mount(defineComponent({
    setup() {
      ChatDecisions.provide(owner);
      return () => h(comp);
    },
  }), {
    global: {
      provide: {
        [ChatControllerKey as symbol]: controller,
        'chat:activity-context':       { backendThreadId: owner },
      },
    },
  });
  mounted.push(wrapper);
  return wrapper;
}

describe('ChatDecisionStaleness', () => {
  it('counts only genuine human user replies created after the decision', () => {
    const staleness = new ChatDecisionStaleness();
    const messages: any[] = [
      { id: 'user_before', kind: 'user', createdAt: 50 },
      { id: 'user_decision-answer:q1', kind: 'user', createdAt: 150 },
      { id: 'user_decision-follow-up:q1', kind: 'user', createdAt: 160 },
      { id: 'sulla_reply', kind: 'sulla', createdAt: 170 },
      { id: 'user_after_1', kind: 'user', createdAt: 200 },
      { id: 'user_after_2', kind: 'user', createdAt: 300 },
    ];
    expect(staleness.countHumanRepliesAfter({ createdAt: 100 }, messages)).toBe(2);
    expect(staleness.isStale({ createdAt: 100 }, messages)).toBe(true);
    expect(staleness.isStale({ createdAt: 350 }, messages)).toBe(false);
  });
});

describe('OpenDecisionBanner', () => {
  it('prefers the fresh open question, jumps to the inline card, and answers without opening the sidebar', async() => {
    f.records = [
      makeQuestion('q-stale', 100, 'Old task?'),
      makeQuestion('q-fresh', 300, 'Deploy Track B?'),
    ];
    const messages: any[] = [
      { id: 'm-stale', kind: 'tool_question', questionId: 'q-stale', createdAt: 100, status: 'pending', questions: [] },
      { id: 'u-mid', kind: 'user', createdAt: 200, text: 'Moving on' },
      { id: 'm-fresh', kind: 'tool_question', questionId: 'q-fresh', createdAt: 300, status: 'pending', questions: [] },
    ];
    const wrapper = mountWith(OpenDecisionBanner, messages);
    await flushPromises();

    expect(wrapper.text()).toContain('Deploy Track B?');
    expect(wrapper.text()).toContain('+1 more');
    expect(wrapper.text()).not.toContain('Earlier turn');

    const jumped: string[] = [];
    const onJump = (e: Event) => jumped.push((e as CustomEvent).detail.messageId);
    window.addEventListener('chat:jump-to-message', onJump);
    try {
      await wrapper.findAll('button').find(b => b.text() === 'Jump')!.trigger('click');
      expect(jumped).toEqual(['m-fresh']);
    } finally {
      window.removeEventListener('chat:jump-to-message', onJump);
    }

    await wrapper.findAll('button').find(b => b.text() === 'Answer')!.trigger('click');
    await wrapper.findAll('[role="radio"]')[0].trigger('click');
    await wrapper.find('.qc-submit').trigger('click');
    await flushPromises();

    expect(f.invoke).toHaveBeenCalledWith('decisions:resolve', expect.objectContaining({
      id:             'q-fresh',
      conversationId: 'conv-1',
      action:         'answered',
    }));
  });
});

describe('ForYouPanel stale cleanup', () => {
  it('labels stale cards and dismisses only stale/expired items in one click', async() => {
    f.records = [
      makeQuestion('q-stale-task', 100, 'Reload extension', {
        questions: [{ header: 'Task', question: 'Reload extension', task: true, options: [{ label: 'Done' }] }],
      }),
      makeQuestion('q-fresh', 300, 'Fresh choice?'),
    ];
    const messages: any[] = [
      { id: 'u-1', kind: 'user', createdAt: 200, text: 'Next step' },
      { id: 'u-2', kind: 'user', createdAt: 250, text: 'Another message' },
    ];
    const wrapper = mountWith(ForYouPanel, messages);
    await flushPromises();

    expect(wrapper.text()).toContain('Earlier turn (2 replies since)');
    const clearBtn = wrapper.find('.fy-clear-stale');
    expect(clearBtn.exists()).toBe(true);
    expect(clearBtn.text()).toBe('Dismiss stale (1)');

    await clearBtn.trigger('click');
    await flushPromises();

    expect(f.invoke).toHaveBeenCalledWith('decisions:dismiss', 'q-stale-task', 'conv-1');
    expect(f.invoke).not.toHaveBeenCalledWith('decisions:dismiss', 'q-fresh', 'conv-1');
    expect(wrapper.find('[data-decision-id="q-fresh"]').exists()).toBe(true);
  });
});
