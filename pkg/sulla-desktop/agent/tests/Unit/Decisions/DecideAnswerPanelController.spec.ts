// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { DecisionActionability } from '@pkg/shared/DecisionActionability';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecideAnswerPanelController, type DecisionResolveIpc } from '@pkg/pages/chat/decisions/DecideAnswerPanelController';

const question: DecisionRecord = {
  id: 'hidden-question', conversationId: 'human-root', channel: 'codex-sol-worker', kind: 'question', status: 'pending',
  title: 'Choose a rollout', createdAt: 1, expiresAt: 10_000,
  questions: [{ question: 'Where?', multiSelect: false, options: [{ label: 'Staging' }, { label: 'Production' }] }],
  route: { authority: 'any', chain: [], holderIndex: 0, holderSince: 1, history: [] },
};
const approval: DecisionRecord = {
  ...question, id: 'hidden-approval', kind: 'approval', title: 'Run deployment', questions: undefined,
  approvalPresentation: { reason: 'Requested by a delegated worker', command: 'deploy --environment staging', origin: { kind: 'tool' } },
};

function controller(
  ipc: DecisionResolveIpc,
  refresh = vi.fn(async() => {}),
  actionability = new DecisionActionability({ now: () => 1 }),
): DecideAnswerPanelController {
  return new DecideAnswerPanelController(ipc, refresh, actionability);
}

function successfulIpc(): DecisionResolveIpc {
  return { invoke: vi.fn(async() => ({ settled: true })) };
}

describe('DecideAnswerPanelController', () => {
  it('combines a selected option and own-answer note in the human resolve IPC', async() => {
    // risk: data accuracy — the backend rejects single-choice answers if the user's note replaces the selected option.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.select(question, 0, 'Staging', false);
    panel.setNote(question, 0, 'after the smoke test');

    await panel.submit(question, 'answered');

    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', {
      id: question.id, conversationId: question.conversationId, action: 'answered',
      answers: [{ question: 'Where?', selected: ['Staging (after the smoke test)'] }],
    });
  });

  it.each([
    ['approval', approval, 'approved'],
    ['approval denial', approval, 'denied'],
    ['question', question, 'answered'],
  ] as const)('uses the human-only decisions:resolve IPC for %s', async(_name, record, action) => {
    // risk: permissions — approval actions must cross the first-party human IPC, never an agent-answer path.
    const ipc = successfulIpc();
    const panel = controller(ipc);

    await panel.submit(record, action);

    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', expect.objectContaining({
      id: record.id, conversationId: record.conversationId, action,
    }));
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
  });

  it('sends Defer without submitting an unfinished question draft', async() => {
    // risk: consent — deferring must not accidentally persist an unsubmitted answer.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.select(question, 0, 'Staging', false);

    await panel.submit(question, 'deferred');

    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', {
      id: question.id, conversationId: question.conversationId, action: 'deferred',
    });
  });

  it('sends exactly one resolve when the same question is submitted twice while busy', async() => {
    // risk: irreversible side effect — a double click must not submit a human answer twice.
    let settle!: (value: { settled: boolean }) => void;
    const ipc: DecisionResolveIpc = {
      invoke: vi.fn(() => new Promise(resolve => { settle = resolve; })),
    };
    const panel = controller(ipc);

    const first = panel.submit(question, 'answered');
    const second = await panel.submit(question, 'answered');
    expect(second).toBe(false);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    settle({ settled: true });
    await first;
  });

  it('keeps a non-settled reason beside the row and refreshes the list', async() => {
    // risk: data accuracy — a stale or expired decision must explain why it could not be recorded.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: false, reason: 'Already answered on mobile.' })) };
    const refresh = vi.fn(async() => {});
    const panel = controller(ipc, refresh);

    await panel.submit(question, 'answered');

    expect(panel.errorFor(question)).toBe('Already answered on mobile.');
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('submits exactly one late answer for an expired active question, but does not offer defer', async() => {
    // risk: answerability — an expired active question must reach the backend late-answer handler without permitting a defer.
    const expiredQuestion = { ...question, status: 'expired' as const, attention: 'active' as const, expiresAt: 10_000 };
    const ipc = successfulIpc();
    const panel = controller(ipc, vi.fn(async() => {}), new DecisionActionability({ now: () => 10_001 }));

    expect(panel.canAnswer(expiredQuestion)).toBe(true);
    expect(panel.canDefer(expiredQuestion)).toBe(false);
    await panel.submit(expiredQuestion, 'answered');
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', expect.objectContaining({
      id: expiredQuestion.id, conversationId: expiredQuestion.conversationId, action: 'answered',
    }));
    expect(await panel.submit(expiredQuestion, 'deferred')).toBe(false);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['expired approval', { ...approval, status: 'expired' as const, attention: 'active' as const, expiresAt: 10_000 }, 'approved'],
    ['already answered question', { ...question, attention: 'answered' as const }, 'answered'],
  ] as const)('refuses to submit an %s', async(_name, record, action) => {
    // risk: permissions — closed approvals and already answered questions cannot be changed from a stale Decide row.
    const ipc = successfulIpc();
    const panel = controller(ipc, vi.fn(async() => {}), new DecisionActionability({ now: () => 10_001 }));

    expect(panel.canAnswer(record)).toBe(false);
    await panel.submit(record, action);
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it('shows a closed late-answer reason as an error even when settled is true', async() => {
    // risk: consent — a closed request must not be presented as an accepted answer.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: true, late: true, closed: true, reason: 'The original chat is no longer available.' })) };
    const panel = controller(ipc);

    expect(await panel.submit(question, 'answered')).toBe(false);

    expect(panel.errorFor(question)).toBe('The original chat is no longer available.');
    expect(panel.confirmationFor(question)).toBeUndefined();
  });

  it('shows a settled late-answer reason instead of the generic confirmation', async() => {
    // risk: data accuracy — the user needs to know a late answer was queued rather than merely recorded.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: true, late: true, reason: 'Answer queued in the original chat.' })) };
    const panel = controller(ipc);

    expect(await panel.submit(question, 'answered')).toBe(true);

    expect(panel.confirmationFor(question)).toBe('Answer queued in the original chat.');
  });

  it('keeps the settled confirmation and reports a refresh rejection', async() => {
    // risk: data accuracy — a successful answer stays confirmed even if refreshing the list fails.
    const ipc = successfulIpc();
    const refresh = vi.fn(async() => { throw new Error('renderer disconnected'); });
    const panel = controller(ipc, refresh);

    expect(await panel.submit(question, 'answered')).toBe(true);

    expect(panel.confirmationFor(question)).toBe('Decision recorded.');
    expect(panel.errorFor(question)).toBe('Decision recorded, but the list could not be refreshed: renderer disconnected');
  });
});
