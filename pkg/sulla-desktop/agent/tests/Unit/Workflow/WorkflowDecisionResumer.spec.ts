// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { WorkflowDecisionResumer, type WorkflowResumeAnswers, type WorkflowResumeThread } from '../../../workflow/WorkflowDecisionResumer';

import type { DecisionRecord } from '@pkg/shared/decisions';

/** The mailbox's compare-and-set: one queued answer can be claimed once. */
class FakeAnswers implements WorkflowResumeAnswers {
  readonly claimed = new Set<string>();
  readonly finished: { id: string; completed: boolean }[] = [];
  async startAnswers(inputs: { id: string; attempt: string }[]): Promise<string[]> {
    return inputs.filter(input => !this.claimed.has(input.id) && (this.claimed.add(input.id), true)).map(input => input.id);
  }

  async finishAnswers(inputs: { id: string; attempt: string }[], _conversationId: string, completed: boolean): Promise<void> {
    for (const input of inputs) this.finished.push({ id: input.id, completed });
  }
}

/** A loaded workflow paused on one decision; resuming consumes the wait, like the real walker. */
class FakeWorkflowThread implements WorkflowResumeThread {
  resumes = 0;
  constructor(private waitingOn: string | undefined, private readonly executionId = 'exec-1') {}
  waitsOn(executionId: string, decisionId: string): boolean { return executionId === this.executionId && decisionId === this.waitingOn }
  resume(executionId: string, decisionId: string): boolean {
    if (!this.waitsOn(executionId, decisionId)) return false;
    this.resumes++;
    this.waitingOn = undefined;
    return true;
  }
}

const answered = (over: Partial<DecisionRecord> = {}): DecisionRecord => ({
  id: 'd-1', kind: 'question', conversationId: 'wf-thread', channel: 'sulla-desktop', title: 'Which region?',
  status: 'pending', attention: 'answered', createdAt: 1, expiresAt: 2,
  questions: [{ question: 'Which region?', freeText: true, options: [] }],
  answers: [{ question: 'Which region?', selected: ['EU'] }],
  answerDelivery: 'queued', answerAttempt: 'attempt-1',
  payload: { workflowHumanInput: 'user-input', workflowNodeId: 'n', workflowExecutionId: 'exec-1', answerRoute: 'inbox' },
  ...over,
} as DecisionRecord);

describe('WorkflowDecisionResumer', () => {
  it('resumes the paused workflow once when its decision is answered from chat or from Decide', async() => {
    // risk: data accuracy — chat and Decide settle the same record; the duplicate change event must not resume twice.
    const thread = new FakeWorkflowThread('d-1');
    const answers = new FakeAnswers();
    const resumer = new WorkflowDecisionResumer({ find: id => id === 'wf-thread' ? thread : undefined }, answers);

    const fromChat = answered({ answeredBy: { kind: 'human' } });
    const fromDecideEcho = answered({ answeredBy: { kind: 'human' } });
    const results = await Promise.all([resumer.handle(fromChat), resumer.handle(fromDecideEcho)]);
    await resumer.handle(answered({ answerDelivery: 'delivered' }));

    expect(results).toEqual([true, true]);
    expect(thread.resumes).toBe(1);
    // The queued answer is claimed and closed, so the chat mailbox never also posts it as a message.
    expect(answers.finished).toEqual([{ id: 'decision-answer:d-1', completed: true }]);
  });

  it('leaves the answer to the chat mailbox when the workflow is not loaded here', async() => {
    // risk: data accuracy — an answer must never be claimed and dropped; the mailbox wakes the conversation instead.
    const answers = new FakeAnswers();
    const resumer = new WorkflowDecisionResumer({ find: () => undefined }, answers);
    await expect(resumer.handle(answered())).resolves.toBe(false);
    expect(answers.claimed.size).toBe(0);
  });

  it('does not resume twice when the mailbox already took the answer', async() => {
    // risk: data accuracy — the mailbox turn re-enters the walker itself; a second direct resume would race it.
    const thread = new FakeWorkflowThread('d-1');
    const answers = new FakeAnswers();
    answers.claimed.add('decision-answer:d-1');
    const resumer = new WorkflowDecisionResumer({ find: () => thread }, answers);
    await expect(resumer.handle(answered())).resolves.toBe(true);
    expect(thread.resumes).toBe(0);
  });

  it('ignores decisions that are not answered or not linked to this paused execution', async() => {
    // risk: data accuracy — an open question, another execution's decision, or a plain question must not move the workflow.
    const thread = new FakeWorkflowThread('d-1');
    const answers = new FakeAnswers();
    const resumer = new WorkflowDecisionResumer({ find: () => thread }, answers);
    await resumer.handle(answered({ attention: 'active', answers: undefined }));
    await resumer.handle(answered({ payload: { workflowHumanInput: 'user-input', workflowExecutionId: 'exec-2', answerRoute: 'inbox' } }));
    await resumer.handle(answered({ payload: { answerRoute: 'inbox' } }));
    expect(thread.resumes).toBe(0);
    expect(answers.claimed.size).toBe(0);
  });
});
