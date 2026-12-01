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
      answers: [{ question: 'Where?', selected: ['Staging (after the smoke test)'], selection: { choices: ['Staging'], freeText: 'after the smoke test' } }],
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
    if (record.kind === 'question') panel.select(record, 0, 'Staging', false);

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

    panel.select(question, 0, 'Staging', false);
    const first = panel.submit(question, 'answered');
    const second = await panel.submit(question, 'answered');
    expect(second).toBe(false);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(panel.errorFor(question)).toBe('This answer is already being saved.');
    settle({ settled: true });
    await first;
    expect(panel.errorFor(question)).toBeUndefined();
    expect(panel.confirmationFor(question)).toBe('Decision recorded.');
  });

  it('keeps a non-settled reason beside the row and refreshes the list', async() => {
    // risk: data accuracy — a stale or expired decision must explain why it could not be recorded.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: false, reason: 'Already answered on mobile.' })) };
    const refresh = vi.fn(async() => {});
    const panel = controller(ipc, refresh);

    panel.select(question, 0, 'Staging', false);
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
    panel.select(expiredQuestion, 0, 'Staging', false);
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
    expect(await panel.submit(record, action)).toBe(false);
    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(panel.errorFor(record)).toBeTruthy();
  });

  it('shows a closed late-answer reason as an error even when settled is true', async() => {
    // risk: consent — a closed request must not be presented as an accepted answer.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: true, late: true, closed: true, reason: 'The original chat is no longer available.' })) };
    const panel = controller(ipc);

    panel.select(question, 0, 'Staging', false);
    expect(await panel.submit(question, 'answered')).toBe(false);

    expect(panel.errorFor(question)).toBe('The original chat is no longer available.');
    expect(panel.confirmationFor(question)).toBeUndefined();
  });

  it('shows a settled late-answer reason instead of the generic confirmation', async() => {
    // risk: data accuracy — the user needs to know a late answer was queued rather than merely recorded.
    const ipc: DecisionResolveIpc = { invoke: vi.fn(async() => ({ settled: true, late: true, reason: 'Answer queued in the original chat.' })) };
    const panel = controller(ipc);

    panel.select(question, 0, 'Staging', false);
    expect(await panel.submit(question, 'answered')).toBe(true);

    expect(panel.confirmationFor(question)).toBe('Answer queued in the original chat.');
  });

  it('keeps the settled confirmation and reports a refresh rejection', async() => {
    // risk: data accuracy — a successful answer stays confirmed even if refreshing the list fails.
    const ipc = successfulIpc();
    const refresh = vi.fn(async() => { throw new Error('renderer disconnected'); });
    const panel = controller(ipc, refresh);

    panel.select(question, 0, 'Staging', false);
    expect(await panel.submit(question, 'answered')).toBe(true);

    expect(panel.confirmationFor(question)).toBe('Decision recorded.');
    expect(panel.errorFor(question)).toBe('Decision recorded, but the list could not be refreshed: renderer disconnected');
  });
});

describe('DecideAnswerPanelController for route-less and guarded rows', () => {
  const legacyQuestion: DecisionRecord = { ...question, id: 'legacy-question', route: undefined };
  const legacyApproval: DecisionRecord = { ...approval, id: 'legacy-approval', route: undefined };

  it('answers a legacy route-less question exactly once through decisions:resolve', async() => {
    // risk: answer routing — top-level ask_user_question rows carry no route and must still reach the human resolve IPC.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.open(legacyQuestion);
    panel.select(legacyQuestion, 0, 'Production', false);

    expect(await panel.submit(legacyQuestion, 'answered')).toBe(true);

    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', {
      id: legacyQuestion.id, conversationId: legacyQuestion.conversationId, action: 'answered',
      answers: [{ question: 'Where?', selected: ['Production'], selection: { choices: ['Production'] } }],
    });
  });

  it('refuses an approval whose deadline passed while the panel was open, with an explicit error and a refresh', async() => {
    // risk: permissions — a stale Approve click must never resume an expired tool call, and must not fail silently.
    let now = 1;
    const ipc = successfulIpc();
    const refresh = vi.fn(async() => {});
    const panel = controller(ipc, refresh, new DecisionActionability({ now: () => now }));
    panel.open(legacyApproval);
    expect(panel.canAnswer(legacyApproval)).toBe(true);

    now = legacyApproval.expiresAt + 1;
    expect(await panel.submit(legacyApproval, 'approved')).toBe(false);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(panel.errorFor(legacyApproval)).toBe('This request expired.');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(panel.canAnswer(legacyApproval)).toBe(false);
    expect(panel.isOpen(legacyApproval)).toBe(true);
  });

  it('keeps the panel open when the row action is clicked twice; only Close closes it', () => {
    // risk: dead click — a double-click on Answer/View must not toggle the panel shut.
    const panel = controller(successfulIpc());

    panel.open(legacyQuestion);
    panel.open(legacyQuestion);
    expect(panel.isOpen(legacyQuestion)).toBe(true);

    panel.close(legacyQuestion);
    expect(panel.isOpen(legacyQuestion)).toBe(false);
  });

  it('does not collapse another open panel when a second row is opened', () => {
    // risk: misclick on an approval — collapsing a panel above shifts the next row, so a double-click's second click could land on Approve.
    const panel = controller(successfulIpc());

    panel.open(legacyQuestion);
    panel.open(legacyApproval);

    expect(panel.isOpen(legacyQuestion)).toBe(true);
    expect(panel.isOpen(legacyApproval)).toBe(true);
  });

  it('never sends an agent pass for a human-only approval; only approve/deny reach the human IPC', async() => {
    // risk: permissions — a human-only approval must not be answerable through an agent action.
    const humanOnly: DecisionRecord = {
      ...approval, id: 'human-only-approval',
      route: { authority: 'human', chain: [
        { threadId: 'worker', channel: 'codex-sol-worker', agentId: 'codex-sol-worker', kind: 'agent' },
        { threadId: 'human-root', channel: 'sulla-desktop', agentId: 'sulla', kind: 'human' },
      ], holderIndex: 0, holderSince: 1, history: [] },
    };
    const ipc = successfulIpc();
    const panel = controller(ipc);

    expect(panel.agentHold(humanOnly)).toBeNull();
    expect(await panel.submit(humanOnly, 'passed')).toBe(false);
    expect(await panel.submit(humanOnly, 'answered')).toBe(false);
    expect(ipc.invoke).not.toHaveBeenCalled();

    expect(await panel.submit(humanOnly, 'denied')).toBe(true);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', { id: humanOnly.id, conversationId: humanOnly.conversationId, action: 'denied' });
  });

  it('shows the holding agent and refuses a direct answer while an any-authority request is with that agent', async() => {
    // risk: permissions — while an agent holds the request, Decide is read-only and says who has it.
    const held: DecisionRecord = {
      ...question, id: 'held-question',
      route: { authority: 'any', chain: [
        { threadId: 'manager', channel: 'coding-manager', agentId: 'coding-manager', label: 'Coding manager', kind: 'agent' },
        { threadId: 'human-root', channel: 'sulla-desktop', agentId: 'sulla', kind: 'human' },
      ], holderIndex: 0, holderSince: 1, holderDeadline: 5_000, history: [] },
    };
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.select(held, 0, 'Staging', false);

    expect(panel.agentHold(held)).toEqual({ agent: 'Coding manager', until: 5_000 });
    expect(await panel.submit(held, 'answered')).toBe(false);
    expect(panel.errorFor(held)).toBe('This request is with Coding manager right now.');
    expect(ipc.invoke).not.toHaveBeenCalled();
  });

  it.each([
    ['no answer', (panel: DecideAnswerPanelController) => {}, 'Answer "Where?" before sending.'],
    ['an over-long note', (panel: DecideAnswerPanelController) => panel.setNote(legacyQuestion, 0, 'x'.repeat(10_001)), 'The answer to "Where?" is too long (10,000 characters max).'],
  ] as const)('names the question and sends nothing when the draft has %s', async(_name, draft, message) => {
    // risk: data accuracy — an invalid answer must be fixed before the IPC, which would otherwise refuse it opaquely.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    draft(panel);

    expect(await panel.submit(legacyQuestion, 'answered')).toBe(false);

    expect(panel.errorFor(legacyQuestion)).toBe(message);
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});

describe('DecideAnswerPanelController free-text questions', () => {
  const freeText: DecisionRecord = {
    ...question, id: 'hidden-free-text', title: 'Workflow needs input',
    questions: [{ question: 'What should the release note say?', header: 'Release note', freeText: true, options: [] }],
  };
  const optionless: DecisionRecord = {
    ...freeText, id: 'hidden-optionless',
    questions: [{ question: 'Why is the worker blocked?', options: [] }],
  };

  it.each([
    ['a freeText question', freeText],
    ['a question with no options', optionless],
  ] as const)('answers %s from Decide with exactly one resolve carrying the typed text', async(_name, record) => {
    // risk: data accuracy — open-text decisions must be answerable from Decide with the human's own words, once.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.setNote(record, 0, '  Ship the Decide fixes  ');

    expect(await panel.submit(record, 'answered')).toBe(true);

    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', {
      id: record.id, conversationId: record.conversationId, action: 'answered',
      answers: [{ question: record.questions![0].question, selected: ['Ship the Decide fixes'], selection: { choices: [], freeText: 'Ship the Decide fixes' } }],
    });
  });

  it.each([
    ['an empty freeText answer', freeText, '', 'Release note'],
    ['a whitespace-only freeText answer', freeText, '   \n ', 'Release note'],
    ['an empty answer to a question with no options', optionless, '', 'Why is the worker blocked?'],
  ] as const)('refuses %s with an error naming the question', async(_name, record, text, name) => {
    // risk: data accuracy — a blank answer must never resolve a decision.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.setNote(record, 0, text);

    expect(await panel.submit(record, 'answered')).toBe(false);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(panel.errorFor(record)).toBe(`Write an answer to "${ name }" before sending.`);
  });

  it('refuses a free-text answer over 10,000 characters before calling the IPC', async() => {
    // risk: data accuracy — the main process would refuse it with a vague error and the typed answer would look lost.
    const ipc = successfulIpc();
    const panel = controller(ipc);
    panel.setNote(freeText, 0, 'x'.repeat(DecideAnswerPanelController.MAX_ANSWER_LENGTH + 1));

    expect(await panel.submit(freeText, 'answered')).toBe(false);

    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(panel.errorFor(freeText)).toContain('"Release note" is too long');
  });

  it('keeps choice controls for a question with options and sends the chosen option unchanged', async() => {
    // risk: data accuracy — adding free text must not turn an options question into a text-only one.
    const ipc = successfulIpc();
    const panel = controller(ipc);

    expect(panel.isFreeText(question.questions![0])).toBe(false);
    panel.select(question, 0, 'Production', false);
    expect(await panel.submit(question, 'answered')).toBe(true);

    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:resolve', expect.objectContaining({
      answers: [{ question: 'Where?', selected: ['Production'], selection: { choices: ['Production'] } }],
    }));
  });
});
