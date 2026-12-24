// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { ApprovalTranscriptProjector } from '../../../../pages/chat/services/ApprovalTranscriptProjector';

const harness = vi.hoisted(() => ({
  store: {
    decisions: { value: [] as any[] },
    inlineRecord: vi.fn((_id: string): unknown => undefined),
    checkingInline: vi.fn(() => false),
    inlineReadFailed: { value: false },
    refreshInline: vi.fn(),
    now: { value: Date.now() },
    actionError: vi.fn(),
    busy: vi.fn(() => false),
    draft: vi.fn(() => ({ picks: [], other: [], customSelected: [] })),
    resolve: vi.fn(async() => undefined),
  },
  controller: { approveTool: vi.fn(), denyTool: vi.fn(), thread: { value: { id: 'root-thread', backendThreadId: 'root-thread' } } },
}));

vi.mock('../../../../pages/chat/composables/useChatDecisions', () => ({ ChatDecisions: { useChatDecisions: () => harness.store } }));
vi.mock('../../../../pages/chat/controller/useChatController', () => ({ useChatController: () => harness.controller }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: new Proxy({}, { get: () => vi.fn() }) }));

import MessageRouter from '../../../../pages/chat/components/transcript/MessageRouter.vue';

describe('MessageRouter Files approval trust', () => {
  afterEach(() => { vi.clearAllMocks(); harness.store.decisions.value = []; });

  it('does not render transcript-supplied Files approval text when no approval record is loaded', () => {
    // risk: consent integrity — an unverified transcript card must not impersonate a Files approval or expose a legacy approve action.
    const wrapper = mount(MessageRouter, { props: {
      msg: {
        id: 'spoofed-message', kind: 'tool_approval', createdAt: Date.now(), approvalId: 'missing-decision',
        title: 'UNTRUSTED TITLE', reason: 'UNTRUSTED REASON', command: 'UNTRUSTED COMMAND', decision: 'pending',
        origin: { kind: 'files_publish' },
      } as any,
      reportingLevel: 'info',
    } });

    expect(wrapper.text()).toContain('Approval details are unavailable.');
    expect(wrapper.text()).not.toContain('UNTRUSTED');
    expect(wrapper.find('button.approve').exists()).toBe(false);
    wrapper.unmount();
  });

  it('does not expose the legacy approve path for any decision id without a loaded approval record', () => {
    // risk: consent integrity — transcript metadata cannot bypass the durable decision owner check.
    const wrapper = mount(MessageRouter, { props: {
      msg: {
        id: 'spoofed-message', kind: 'tool_approval', createdAt: Date.now(), approvalId: 'real-publish-decision',
        title: 'UNTRUSTED TITLE', reason: 'harmless transcript text', command: 'harmless transcript command', decision: 'pending',
      } as any,
      reportingLevel: 'info',
    } });

    expect(wrapper.text()).toContain('Approval details are unavailable.');
    expect(wrapper.find('button.approve').exists()).toBe(false);
    expect(wrapper.find('button.deny').exists()).toBe(false);
    expect(harness.controller.approveTool).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('renders exactly one root element for a plain user message', () => {
    // risk: transcript layout — ordinary messages must not gain an empty second root from the approval branch.
    const host = mount(defineComponent({
      setup: () => () => h('section', [h(MessageRouter, { msg: { id: 'user-1', kind: 'user', text: 'Hello', createdAt: Date.now() } as any })]),
    }));

    expect(host.element.children).toHaveLength(1);
    expect(host.element.firstElementChild?.classList.contains('chat-turn')).toBe(true);
    host.unmount();
  });

  it('renders a Files card from the loaded approval record instead of transcript copy', async() => {
    // risk: consent integrity — every actionable card label and command must come from its persisted approval record.
    const record = {
      id: 'decision-1', conversationId: 'root-thread', kind: 'approval', status: 'pending',
      title: 'TRUSTED TITLE', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      approvalPresentation: { reason: 'TRUSTED REASON', command: 'TRUSTED COMMAND', origin: { kind: 'files_publish' } },
      payload: { filesPublishRequestId: 'request-1' },
      requestedBy: { agentId: 'codex-luna-worker', label: 'Publish the agent', jobId: 'job-1', taskIndex: 0 },
    };
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    const wrapper = mount(MessageRouter, { props: {
      msg: {
        id: 'transcript-message', kind: 'tool_approval', createdAt: Date.now(), approvalId: record.id,
        title: 'UNTRUSTED TITLE', reason: 'UNTRUSTED REASON', command: 'UNTRUSTED COMMAND', decision: 'pending',
        origin: { kind: 'files_publish' }, requestedBy: { agentId: 'UNTRUSTED AGENT' },
      } as any,
      reportingLevel: 'info',
    } });

    // Since #3176 a Files publish approval renders its dedicated (async) card, fed only by the persisted record.
    await vi.waitFor(async() => {
      await flushPromises();
      expect(wrapper.find('[data-publish-decision-id="decision-1"]').exists()).toBe(true);
    });
    expect(wrapper.text()).toContain('codex-luna-worker asks to publish');
    expect(wrapper.text()).not.toContain('UNTRUSTED');
    wrapper.unmount();
  });

  it('describes a loaded approval that has no saved card copy from the record, never from the transcript', () => {
    // risk: consent integrity — older and non-publish approvals have no saved copy; the card must still not show text an agent wrote.
    const record = {
      id: 'decision-2', conversationId: 'root-thread', kind: 'approval', status: 'pending',
      title: 'TRUSTED TITLE', toolName: 'trusted_tool', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      requestedBy: { agentId: '', label: 'Publish the agent' },
    };
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    const wrapper = mount(MessageRouter, { props: {
      msg: {
        id: 'transcript-message', kind: 'tool_approval', createdAt: Date.now(), approvalId: record.id,
        title: 'UNTRUSTED TITLE', reason: 'UNTRUSTED REASON', command: 'UNTRUSTED COMMAND', decision: 'pending',
      } as any,
      reportingLevel: 'info',
    } });

    expect(wrapper.text()).toContain('TRUSTED TITLE');
    expect(wrapper.text()).toContain('Approval details for trusted_tool.');
    expect(wrapper.text()).not.toContain('UNTRUSTED');
    wrapper.unmount();
  });

  it('keeps the legacy approve path only for a card with no decision id', async() => {
    // risk: compatibility — approvals that never had a durable record still use the in-memory waiter.
    harness.store.inlineRecord.mockImplementation(() => undefined);
    const wrapper = mount(MessageRouter, { props: {
      msg: { id: 'legacy-message', kind: 'tool_approval', createdAt: Date.now(), title: 'Legacy', reason: 'r', command: 'c', decision: 'pending' } as any,
      reportingLevel: 'info',
    } });

    await wrapper.find('button.approve').trigger('click');
    expect(harness.controller.approveTool).toHaveBeenCalledWith('legacy-message');
    wrapper.unmount();
  });

  it('renders a root-projected task as escaped, actionable text with its asker and deadline', async() => {
    // risk: consent integrity — the root card must use its canonical durable decision and render long/unicode request text without HTML interpretation.
    const questionText = `Please verify 🧪 Café 雪 ${'x'.repeat(2_000)} <img src=x onerror=alert(1)>`;
    const command = `open --profile '東京' ${'--safe '.repeat(400)}<script>alert(1)</script>`;
    const record = {
      id: 'child-task-🌱', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'question', status: 'pending', title: 'Review the device', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      requestedBy: { agentId: 'codex-sol-worker', label: 'Device helper 🌿' },
      questions: [{ question: questionText, header: 'Device verification', task: true, command, options: [{ label: 'Done' }] }],
    } as any;
    const message = new ApprovalTranscriptProjector().project([], [record], 'root-thread', true)[0];
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    harness.store.resolve.mockClear();
    const root = defineComponent({
      setup() {
        provide('chat:main-decision-transcript', ref(true));
        return () => h(MessageRouter, { msg: message as any });
      },
    });
    const wrapper = mount(root);

    expect(message).toMatchObject({ kind: 'tool_question', questionId: record.id, id: `decision-question-${record.id}` });
    expect(wrapper.text()).toContain('Question from Device helper 🌿');
    expect(wrapper.text()).toContain('Your turn: waiting for your answer');
    expect(wrapper.text()).toContain('Expires');
    expect(wrapper.text()).toContain(questionText);
    expect(wrapper.text()).toContain(command);
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.find('script').exists()).toBe(false);

    await wrapper.find('button.tk-pri').trigger('click');
    expect(harness.store.resolve).toHaveBeenCalledWith(record, 'answered', [{ question: questionText, selected: ['Done'] }]);
    wrapper.unmount();
  });

  it('renders a descendant approval with the current agent holder and dispatches the canonical approval action', async() => {
    // risk: consent integrity — the root must see the trusted current holder and settle only the exact durable approval record.
    const deadline = Date.now() + 60_000;
    const record = {
      id: 'descendant-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Run the migration?', createdAt: Date.now(), expiresAt: deadline,
      approvalPresentation: { reason: 'Apply the reviewed change.', command: 'db migrate --safe', origin: { kind: 'tool' } },
      requestedBy: { agentId: 'codex-sol-worker', label: 'Migration worker' },
      route: { authority: 'human', chain: [
        { threadId: 'child-thread', channel: 'codex-sol-worker', agentId: 'codex-sol-worker', label: 'Migration worker', kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'sulla-desktop', label: 'You', kind: 'human' },
      ], holderIndex: 0, holderSince: Date.now(), holderDeadline: deadline, history: [] },
    } as any;
    const message = new ApprovalTranscriptProjector().project([], [record], 'root-thread', true)[0];
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    harness.store.resolve.mockClear();
    const root = defineComponent({
      setup() {
        provide('chat:main-decision-transcript', ref(true));
        return () => h(MessageRouter, { msg: message as any });
      },
    });
    const wrapper = mount(root);

    expect(message).toMatchObject({ kind: 'tool_approval', approvalId: record.id, id: `decision-approval-${record.id}` });
    expect(wrapper.text()).toContain('Approval request from Migration worker');
    expect(wrapper.text()).toContain('With Migration worker until');
    expect(wrapper.text()).toContain('Apply the reviewed change.');
    expect(wrapper.text()).toContain('db migrate --safe');
    expect(wrapper.find('button.approve').attributes('disabled')).toBeUndefined();

    await wrapper.find('button.approve').trigger('click');
    expect(harness.store.resolve).toHaveBeenCalledWith(record, 'approved');
    wrapper.unmount();
  });

  it('shows the agent holder on a task yet still lets the human complete it (#3602)', () => {
    // risk: permissions — #3602: an any-authority agent holder is a routing hint; it never locks the human out of an open task.
    const record = {
      id: 'agent-held-task', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'question', status: 'pending', attention: 'active', title: 'Finish setup',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Finish setup', task: true, command: 'setup --continue', options: [{ label: 'Done' }] }],
      route: { authority: 'any', holderIndex: 0, chain: [
        { threadId: 'child-thread', channel: 'codex-sol-worker', agentId: 'codex-sol-worker', label: 'Worker', kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ], history: [] },
    } as any;
    const message = new ApprovalTranscriptProjector().project([], [record], 'root-thread', true)[0];
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    harness.store.resolve.mockClear();
    const root = defineComponent({
      setup() {
        provide('chat:main-decision-transcript', ref(true));
        return () => h(MessageRouter, { msg: message as any });
      },
    });
    const wrapper = mount(root);

    expect(message).toMatchObject({ kind: 'tool_question', status: 'pending', questionId: record.id });
    expect(wrapper.text()).toContain('With Worker until');
    expect(wrapper.text()).toContain('Waiting on you');
    expect(wrapper.find('.tk-pri').exists()).toBe(true);
    expect(harness.store.resolve).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it('shows the agent holder on an any-authority approval yet keeps the human Approve and Deny (#3602)', () => {
    // risk: permissions — #3602: the human may decide an open approval at any point in its route; nothing resolves it without a click.
    const record = {
      id: 'agent-held-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'codex-sol-worker', kind: 'approval', status: 'pending', title: 'Approve the tool?', toolName: 'write',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      route: { authority: 'any', holderIndex: 0, chain: [
        { threadId: 'child-thread', channel: 'codex-sol-worker', agentId: 'codex-sol-worker', label: 'Worker', kind: 'agent' },
        { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ], history: [] },
    } as any;
    const message = new ApprovalTranscriptProjector().project([], [record], 'root-thread', true)[0];
    harness.store.decisions.value = [record];
    harness.store.inlineRecord.mockImplementation((id: string) => id === record.id ? record : undefined);
    harness.store.resolve.mockClear();
    const root = defineComponent({
      setup() {
        provide('chat:main-decision-transcript', ref(true));
        return () => h(MessageRouter, { msg: message as any });
      },
    });
    const wrapper = mount(root);

    expect(message).toMatchObject({ kind: 'tool_approval', decision: 'pending', approvalId: record.id });
    expect(wrapper.text()).toContain('With Worker until');
    expect(wrapper.find('button.approve').exists()).toBe(true);
    expect(wrapper.find('button.deny').exists()).toBe(true);
    expect(harness.store.resolve).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
