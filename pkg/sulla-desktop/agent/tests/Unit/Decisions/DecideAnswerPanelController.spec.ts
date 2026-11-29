// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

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

function controller(ipc: DecisionResolveIpc, refresh = vi.fn(async() => {})): DecideAnswerPanelController {
  return new DecideAnswerPanelController(ipc, refresh);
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

  it('refuses answer controls for an expired record even if a route still presents it as actionable', async() => {
    // risk: consent — expired records must never accept a late human decision from a stale row.
    const ipc = successfulIpc();
    const panel = controller(ipc);

    expect(panel.canAnswer({ ...question, status: 'expired' })).toBe(false);
    await panel.submit({ ...question, status: 'expired' }, 'answered');
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});
