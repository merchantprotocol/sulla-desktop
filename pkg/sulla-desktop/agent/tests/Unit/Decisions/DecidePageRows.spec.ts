// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
/// <reference path="../../../../typings/shims-vue.d.ts" />

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { OWNER_CHAT_OPEN_CHANNEL } from '@pkg/shared/ownerChatNavigation';

const invoke = vi.hoisted(() => vi.fn());
const routerPush = vi.hoisted(() => vi.fn());

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: routerPush }), useRoute: () => ({ params: {}, query: {} }) }));

import DecidePage from '@pkg/pages/DecidePage.vue';

const NOW = 1_800_000_000_000;
const routeLessQuestion: DecisionRecord = {
  id: 'legacy-question', conversationId: 'root-chat', channel: 'sulla-desktop', kind: 'question', status: 'pending',
  title: 'Synthetic: pick a colour', createdAt: NOW - 1_000, expiresAt: NOW + 3_600_000, attention: 'active',
  questions: [{ question: 'Which colour?', options: [{ label: 'Blue' }, { label: 'Green' }] }],
};
const expiredApproval: DecisionRecord = {
  id: 'legacy-expired-approval', conversationId: 'root-chat', channel: 'sulla-desktop', kind: 'approval', status: 'pending',
  title: 'Synthetic: run a command', createdAt: NOW - 10_000, expiresAt: NOW - 1, attention: 'active',
  approvalPresentation: { reason: 'Synthetic approval', command: 'echo synthetic', origin: { kind: 'tool' } },
};

class DecidePageFixture {
  resolveCalls: unknown[] = [];

  constructor(private records: DecisionRecord[], private ownerResult: unknown = { ok: true }) {
    invoke.mockImplementation(async(channel: string, payload: unknown) => {
      if (channel === 'decisions:list') return this.records;
      if (channel === 'decisions:resolve') {
        this.resolveCalls.push(payload);
        const id = (payload as { id: string }).id;
        this.records = this.records.map(record => record.id === id ? { ...record, status: 'answered', attention: 'answered' } : record);
        return { settled: true };
      }
      if (channel === OWNER_CHAT_OPEN_CHANNEL) return this.ownerResult;
      throw new Error(`unexpected channel ${ channel }`);
    });
  }

  async mount(): Promise<VueWrapper> {
    const wrapper = mount(DecidePage, { attachTo: document.body });
    await flushPromises();
    return wrapper;
  }
}

function rowFor(wrapper: VueWrapper, title: string) {
  const row = wrapper.findAll('article').find(article => article.text().includes(title));
  if (!row) throw new Error(`row ${ title } not rendered`);
  return row;
}

describe('DecidePage route-less rows', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    invoke.mockReset();
    routerPush.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('opens the shared answer panel for a route-less question and resolves it once, even after a double-click', async() => {
    // risk: answer routing — the most common Decide rows (top-level asks) must be answerable on Decide with one resolve.
    const fixture = new DecidePageFixture([routeLessQuestion]);
    const wrapper = await fixture.mount();
    const row = rowFor(wrapper, routeLessQuestion.title);
    const answer = row.findAll('button').find(button => button.text() === 'Answer')!;

    await answer.trigger('click');
    await answer.trigger('click');
    expect(wrapper.find(`[data-decision-panel="${ routeLessQuestion.id }"]`).exists()).toBe(true);

    await wrapper.find('input[type="radio"]').setValue(true);
    const send = wrapper.findAll('button').find(button => button.text() === 'Send answer')!;
    await send.trigger('click');
    await send.trigger('click');
    await flushPromises();

    expect(fixture.resolveCalls).toEqual([{
      id: routeLessQuestion.id, conversationId: routeLessQuestion.conversationId, action: 'answered',
      answers: [{ question: 'Which colour?', selected: ['Blue'] }],
    }]);
    wrapper.unmount();
  });

  it('shows an expired route-less approval as View with no live Approve button', async() => {
    // risk: permissions — an approval past its deadline must not offer a live Approve on Decide.
    const fixture = new DecidePageFixture([expiredApproval]);
    const wrapper = await fixture.mount();
    const row = rowFor(wrapper, expiredApproval.title);

    expect(row.findAll('button').some(button => ['Review', 'Answer'].includes(button.text()))).toBe(false);
    await row.findAll('button').find(button => button.text() === 'View')!.trigger('click');

    expect(row.find(`[data-decision-panel="${ expiredApproval.id }"]`).text()).toContain('Expired');
    expect(row.findAll('button').some(button => button.text() === 'Approve')).toBe(false);
    wrapper.unmount();
  });

  it('opens the original chat through the owner window and shows why when it is missing, never a local route push', async() => {
    // risk: navigation — the Decide renderer's local router cannot move the owner window; a failure must be visible.
    const fixture = new DecidePageFixture([routeLessQuestion], { ok: false, reason: 'missing' });
    const wrapper = await fixture.mount();
    const row = rowFor(wrapper, routeLessQuestion.title);
    await row.findAll('button').find(button => button.text() === 'Answer')!.trigger('click');

    await row.findAll('button').find(button => button.text() === 'Open original conversation')!.trigger('click');
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith(OWNER_CHAT_OPEN_CHANNEL, { conversationId: 'root-chat', title: routeLessQuestion.title });
    expect(routerPush).not.toHaveBeenCalled();
    expect(row.find('[role="alert"]').text()).toMatch(/deleted or is missing.*You can still answer it here/);
    expect(row.findAll('button').some(button => button.text() === 'Send answer')).toBe(true);
    wrapper.unmount();
  });
});
