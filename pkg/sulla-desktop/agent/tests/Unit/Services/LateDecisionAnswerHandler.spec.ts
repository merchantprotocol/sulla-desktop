// SPDX-License-Identifier: GPL-2.0-or-later
import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';
import type { DecisionRecord } from '@pkg/shared/decisions';
const jobSender = vi.hoisted(() => ({ sendJobMessage: vi.fn() }));
vi.mock('../../../tools/agents/send_job_message', () => ({ sendJobMessage: jobSender.sendJobMessage }));
vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});

const record: DecisionRecord = { id: 'question-1', conversationId: 'thread-1', channel: 'sulla-desktop', title: 'Pick a color', kind: 'question', status: 'expired', attention: 'active', createdAt: 1, expiresAt: 2, questions: [{ question: 'Color?', options: [{ label: 'Blue' }] }] };
const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const, answers: [{ question: 'Color?', selected: ['Blue'] }] };
function fixture() {
  const decisions = { queueLateAnswer: vi.fn().mockResolvedValue({ ...record, status: 'answered', attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers: response.answers }), findById: vi.fn(), taskForThread: vi.fn(),
    recordJobAnswer: vi.fn(), markJobAnswerUnavailable: vi.fn(), markQuestionAnswerUnavailable: vi.fn(),
    markQuestionAnswerDelivered: vi.fn().mockResolvedValue(true), markJobAnswerDelivered: vi.fn().mockResolvedValue(true) };
  const send = vi.fn().mockResolvedValue(true);
  return { decisions, send, handler: new LateDecisionAnswerHandler(decisions, { send }) };
}
describe('durable late answers', () => {
  // Story: An asker-ended question refuses every answer without recording or delivering it, while ordinary time-expired questions still accept late answers
  // Asked: 2026-12-10 · Source: ACCEPTANCE-decide-expire-with-agent.md
  // Catches: a stale answer being delivered to nobody, or deadline expiry incorrectly disabling the existing late-answer path
  it('refuses an asker-ended answer without writes or delivery but keeps deadline-expired late answers working', async() => {
    const ended = { ...record, expiredReason: 'asker_ended' } as DecisionRecord;
    const refused = fixture();

    await expect(refused.handler.handle(ended, response)).resolves.toEqual({
      settled: false, conversationId: ended.conversationId, late: true,
      reason: 'This request expired because the agent that asked it has ended.',
    });
    expect(refused.decisions.queueLateAnswer).not.toHaveBeenCalled();
    expect(refused.decisions.findById).not.toHaveBeenCalled();
    expect(refused.send).not.toHaveBeenCalled();

    const timedOut = fixture();
    await expect(timedOut.handler.handle(record, response)).resolves.toMatchObject({ settled: true, late: true });
    expect(timedOut.decisions.queueLateAnswer).toHaveBeenCalledOnce();
    expect(timedOut.send).toHaveBeenCalledOnce();
  });

  it('persists one exact-thread transcript input before waking the durable claim path', async() => {
    // risk: user communication — the accepted choice must be durable, attributable and visible in the asking chat.
    const f = fixture(); await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: true, late: true });
    expect(f.decisions.queueLateAnswer).toHaveBeenCalledWith(record, response.answers,
      '[Decision answered by your human]\n\nPick a color\n\nColor?\nOptions:\n1. Blue\nAnswer: Blue');
    const event = f.send.mock.calls[0][1];
    expect(event).toMatchObject({ type: 'decision_answer_queued', id: 'decision-follow-up:question-1', data: { decisionId: 'question-1' } });
    expect(f.decisions.queueLateAnswer.mock.invocationCallOrder[0]).toBeLessThan(f.send.mock.invocationCallOrder[0]);
    expect(f.decisions.markQuestionAnswerDelivered).not.toHaveBeenCalled();
  });
  it('routes a synthetic top-level chat asker through the chat answer path, not a delegated task mailbox', async() => {
    // risk: user communication — a chat-* id is not a real agent task and must not divert a valid answer into a nonexistent job mailbox.
    const root = { ...record, payload: { askerJobId: 'chat-thread-1', askerTaskIndex: '0' },
      requestedBy: { agentId: 'sulla-desktop', jobId: 'chat-thread-1', taskIndex: 0 } };
    const f = fixture();

    await expect(f.handler.handle(root, response)).resolves.toMatchObject({ settled: true, late: true });

    expect(f.decisions.queueLateAnswer).toHaveBeenCalledOnce();
    expect(f.decisions.recordJobAnswer).not.toHaveBeenCalled();
    expect(f.send).toHaveBeenCalledOnce();
  });
  it('does not emit another wake when the same durable answer is retried', async() => {
    // risk: duplicate input — retries must return the saved answer without waking the original thread twice.
    const f = fixture();
    const saved = { ...record, status: 'answered' as const, attention: 'answered' as const, answerDelivery: 'queued' as const,
      answeredBy: { kind: 'human' as const }, answers: response.answers };
    f.decisions.queueLateAnswer.mockResolvedValueOnce(saved).mockResolvedValueOnce(undefined);
    f.decisions.findById.mockResolvedValue(saved);

    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: true });
    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: true });

    expect(f.decisions.queueLateAnswer).toHaveBeenCalledTimes(2);
    expect(f.send).toHaveBeenCalledExactlyOnceWith(record.channel, expect.objectContaining({ type: 'decision_answer_queued' }));
  });
  it('includes a free-text response in the ordinary user message', async() => {
    // risk: user communication — typed answers must reach the asker without being mistaken for an option label.
    const freeTextRecord: DecisionRecord = { ...record, title: 'Add context', questions: [{ question: 'What should I know?', freeText: true, options: [] }] };
    const freeTextResponse = { ...response, id: freeTextRecord.id, conversationId: freeTextRecord.conversationId,
      answers: [{ question: 'What should I know?', selected: ['Keep the legacy route'] }] };
    const f = fixture();

    await f.handler.handle(freeTextRecord, freeTextResponse);

    expect(f.decisions.queueLateAnswer).toHaveBeenCalledWith(freeTextRecord, freeTextResponse.answers,
      expect.stringContaining('What should I know?\nOptions: Free text\nAnswer: Keep the legacy route'));
    expect(f.decisions.queueLateAnswer.mock.calls[0][2]).toContain('Answer: Keep the legacy route');
  });
  it('wakes the exact root asker thread after an ancestor agent answer is durably queued', async() => {
    const f = fixture();
    const answered = { ...record, answeredBy: { kind: 'agent' as const, agentId: 'worker', label: 'Jonathon' } };
    await f.handler.handle(answered, response);
    expect(f.decisions.queueLateAnswer).toHaveBeenCalledWith(answered, response.answers, '[Decision answered by agent Jonathon]\nPick a color\nColor?: Blue');
    expect(f.send).toHaveBeenCalledExactlyOnceWith(record.channel, {
      type: 'decision_answer_queued', id: 'decision-follow-up:question-1', data: { decisionId: record.id },
    });
  });
  it('keeps a committed answer on the durable mailbox when immediate chat delivery fails', async() => {
    const f = fixture(); f.send.mockResolvedValueOnce(false);
    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: true, reason: expect.stringContaining('queued') });
    expect(f.decisions.queueLateAnswer).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls.map(call => call[1].type)).toEqual(['decision_answer_queued']);
    expect(f.decisions.markQuestionAnswerDelivered).not.toHaveBeenCalled();
  });
  it('does not wake again when the no-row fallback finds an already queued identical answer', async() => {
    // risk: duplicate input — a no-row idempotency receipt must not emit a second wake for the same durable answer.
    const f = fixture(); f.decisions.queueLateAnswer.mockResolvedValue(undefined); f.decisions.findById.mockResolvedValue({ ...record, attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers: response.answers });
    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: true });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('does not wake or close an interrupted retry unless its durable retry write wins', async() => {
    // risk: delivery correctness — a retry whose CAS returns no row cannot wake an unclaimed interrupted answer or close its card.
    const f = fixture(); f.decisions.queueLateAnswer.mockResolvedValue(undefined); f.decisions.findById.mockResolvedValue({ ...record, status: 'answered', attention: 'active', answerDelivery: 'interrupted', answeredBy: { kind: 'human' }, answers: response.answers });
    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: false, reason: expect.stringContaining('changed') });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('wakes once after an interrupted retry wins the durable write', async() => {
    // risk: delivery correctness — a won explicit retry must resume normal inbox delivery exactly once.
    const f = fixture();
    const interrupted = { ...record, status: 'answered' as const, attention: 'active' as const, answerDelivery: 'interrupted' as const,
      answeredBy: { kind: 'human' as const }, answers: response.answers };
    f.decisions.queueLateAnswer.mockResolvedValue({ ...interrupted, attention: 'answered' as const, answerDelivery: 'queued' as const });

    await expect(f.handler.handle(interrupted, response)).resolves.toMatchObject({ settled: true });

    expect(f.send).toHaveBeenCalledExactlyOnceWith(record.channel, expect.objectContaining({ type: 'decision_answer_queued' }));
  });
  it('does not report a conflicting or dismissed request as answered', async() => {
    const f = fixture(); f.decisions.queueLateAnswer.mockResolvedValue(undefined); f.decisions.findById.mockResolvedValue({ ...record, attention: 'dismissed' });
    await expect(f.handler.handle(record, response)).resolves.toMatchObject({ settled: false }); expect(f.send).not.toHaveBeenCalled();
  });
  it('rejects a competing answer after another actor won the compare-and-set', async() => {
    // risk: concurrency — a later parent answer must not report success after the human already answered this question.
    const f = fixture();
    const attempt = { ...record, answeredBy: { kind: 'agent' as const, agentId: 'parent', threadId: 'parent-thread' } };
    f.decisions.queueLateAnswer.mockResolvedValue(undefined);
    f.decisions.findById.mockResolvedValue({ ...record, attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers: [{ question: 'Color?', selected: ['Red'] }] });

    await expect(f.handler.handle(attempt, response)).resolves.toMatchObject({ settled: false, reason: expect.stringContaining('changed') });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('treats an identical same-agent retry as idempotent', async() => {
    // risk: user communication — retrying an already-committed parent answer does not create a duplicate inbox message.
    const f = fixture();
    const attempt = { ...record, answeredBy: { kind: 'agent' as const, agentId: 'parent', threadId: 'parent-thread' } };
    f.decisions.queueLateAnswer.mockResolvedValue(undefined);
    f.decisions.findById.mockResolvedValue({ ...attempt, attention: 'answered', answerDelivery: 'queued', answers: response.answers });

    await expect(f.handler.handle(attempt, response)).resolves.toMatchObject({ settled: true });
    expect(f.send).not.toHaveBeenCalled();
  });
  it('sends an ancestor answer to the exact asker task without a chat-header preflight', async() => {
    // risk: liveness and routing — a missing chat header must not block a verified ancestor answer from reaching the live asker task.
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' },
      answeredBy: { kind: 'agent' as const, agentId: 'root-agent', threadId: 'root-thread', label: 'Product Owner' } };
    const decisions = {
      recordJobAnswer: vi.fn(async() => ({ ...delegated, status: 'answered' as const, answerDelivery: 'queued' as const, answers: response.answers })),
      findById: vi.fn(), taskForThread: vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'running', taskStatus: 'parked' })),
      markJobAnswerDelivered: vi.fn(async() => true),
    };
    const jobMessages = { send: vi.fn(async() => true) };
    const sender = { send: vi.fn() };
    const handler = new LateDecisionAnswerHandler(decisions as any, sender, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true });

    expect(decisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).toHaveBeenCalledExactlyOnceWith('job-1', 2, expect.stringContaining('Color?: Blue'));
    expect(sender.send).not.toHaveBeenCalled();
  });
  it('rejects a mismatched decision id or an approval before it can enter the question-answer path', async() => {
    // risk: authorization — a response for another request or a real approval cannot be persisted as an ordinary question answer.
    const f = fixture();
    await expect(f.handler.handle(record, { ...response, id: 'another-question' })).rejects.toThrow('Answer is not for this question');
    await expect(f.handler.handle({ ...record, kind: 'approval' }, response)).rejects.toThrow('Answer is not for this question');
    expect(f.decisions.queueLateAnswer).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
  it('propagates a durable-store failure without a false send receipt', async() => {
    const f = fixture(); f.decisions.queueLateAnswer.mockRejectedValue(new Error('store unavailable'));
    await expect(f.handler.handle(record, response)).rejects.toThrow('store unavailable'); expect(f.send).not.toHaveBeenCalled();
  });
  it('records and sends a delegated answer through the job mailbox with the answerer named', async() => {
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'agent' as const, agentId: 'coding-manager', label: 'Coding Manager' } };
    const decisions = {
      recordJobAnswer: vi.fn(async() => ({ ...delegated, status: 'answered' as const, answerDelivery: 'queued' as const })),
      findById: vi.fn(),
      taskForThread: vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'running', taskStatus: 'parked' })),
      markJobAnswerDelivered: vi.fn(async() => true),
    };
    const jobMessages = { send: vi.fn(async() => true) };
    const sender = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(decisions as any, sender, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true, reason: 'Answer queued in the delegated task mailbox.' });
    expect(decisions.recordJobAnswer).toHaveBeenCalledWith(delegated, response.answers);
    expect(jobMessages.send).toHaveBeenCalledWith('job-1', 2, '[Decision answered by agent Coding Manager]\nPick a color\nColor?: Blue');
    expect(decisions.markJobAnswerDelivered).toHaveBeenCalledExactlyOnceWith(record.id);
    expect(jobMessages.send.mock.invocationCallOrder[0]).toBeLessThan(decisions.markJobAnswerDelivered.mock.invocationCallOrder[0]);
    expect(sender.send).not.toHaveBeenCalled();
  });
  it('retains the answer for a stopped asker without requiring a chat or trying to wake it', async() => {
    // risk: data accuracy — a stopped task answer remains recorded without a chat-header preflight or false wake receipt.
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'human' as const } };
    const decisions = {
      recordJobAnswer: vi.fn(async(_record: any, answers: any[]) => ({ ...delegated, status: 'answered' as const, attention: 'answered' as const, answerDelivery: 'queued' as const, answers })),
      findById: vi.fn(), taskForThread: vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'stopped', taskStatus: 'stopped' })),
      markJobAnswerUnavailable: vi.fn(async() => undefined), markJobAnswerDelivered: vi.fn(async() => true),
    };
    const jobMessages = { send: vi.fn(async() => true) };
    const sender = { send: vi.fn() };
    const handler = new LateDecisionAnswerHandler(decisions as any, sender, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true, reason: expect.stringContaining('finished or stopped') });
    expect(decisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(decisions.markJobAnswerUnavailable).toHaveBeenCalledOnce();
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it('never delivers a saved answer to a different or unverified task', async() => {
    // risk: data accuracy — stale task custody must not send one worker's answer into another task mailbox.
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'human' as const } };
    const f = fixture();
    f.decisions.recordJobAnswer = vi.fn().mockResolvedValue({ ...delegated, status: 'answered', answerDelivery: 'queued', answers: response.answers });
    f.decisions.taskForThread = vi.fn(async() => ({ jobId: 'job-other', taskIndex: 0, threadId: 'other-thread', jobStatus: 'running', taskStatus: 'running' }));
    f.decisions.markJobAnswerUnavailable = vi.fn(async() => undefined);
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(f.decisions as any, { send: f.send }, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({
      settled: true, reason: expect.stringContaining('exact asker task could not be verified'),
    });

    expect(f.decisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(f.decisions.markJobAnswerUnavailable).toHaveBeenCalledExactlyOnceWith(record.id);
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('never falls back to a chat when a stored delegated task target is malformed', async() => {
    // risk: data accuracy — a corrupt asker index must not route a worker answer into the root chat instead.
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: 'not-an-index' }, answeredBy: { kind: 'human' as const } };
    const f = fixture();
    f.decisions.recordJobAnswer = vi.fn().mockResolvedValue({ ...delegated, status: 'answered', answerDelivery: 'queued', answers: response.answers });
    f.decisions.taskForThread = vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'running', taskStatus: 'parked' }));
    f.decisions.markJobAnswerUnavailable = vi.fn(async() => undefined);
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(f.decisions as any, { send: f.send }, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({
      settled: true, reason: expect.stringContaining('exact asker task could not be verified'),
    });

    expect(f.decisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(f.decisions.markJobAnswerUnavailable).toHaveBeenCalledOnce();
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(f.decisions.queueLateAnswer).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });

  it('delivers a delegated human answer from Decide to the exact worker mailbox without a chat lookup', async() => {
    // risk: delegated answer delivery — a hidden live worker receives its parent's answer even when no chat header exists.
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'human' as const } };
    const f = fixture();
    f.decisions.recordJobAnswer = vi.fn().mockResolvedValue({ ...delegated, status: 'answered', attention: 'answered', answerDelivery: 'queued', answers: response.answers });
    f.decisions.taskForThread = vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'running', taskStatus: 'parked' }));
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(f.decisions as any, f.send as any, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true });
    expect(f.decisions.recordJobAnswer).toHaveBeenCalledWith(delegated, response.answers);
    expect(jobMessages.send).toHaveBeenCalledWith('job-1', 2, expect.stringContaining('Answer: Blue'));
    expect(f.decisions.markJobAnswerDelivered).toHaveBeenCalledExactlyOnceWith(record.id);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('queues delegated answers as decision messages and triggers wake without waiting for the task turn', async() => {
    // risk: liveness — answering a card must wake a parked asker promptly, not wait for its next full turn to finish.
    jobSender.sendJobMessage.mockResolvedValue({ successBoolean: true, responseString: '' });
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'human' as const } };
    const decisions = {
      recordJobAnswer: vi.fn(async() => ({ ...delegated, status: 'answered' as const, attention: 'answered' as const,
        answerDelivery: 'queued' as const, answers: response.answers })),
      findById: vi.fn(), taskForThread: vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'running', taskStatus: 'parked' })),
      markJobAnswerDelivered: vi.fn(async() => true),
    };
    const handler = new LateDecisionAnswerHandler(decisions as any, { send: vi.fn(async() => true) });

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true });

    expect(jobSender.sendJobMessage).toHaveBeenCalledWith({
      jobId: 'job-1', taskIndex: 2, message: expect.stringContaining('Answer: Blue'), messageKind: 'decision', waitForWake: false,
    });
    expect(decisions.markJobAnswerDelivered).toHaveBeenCalledExactlyOnceWith(record.id);
  });

  it('saves an answer for a completed asker and reports it cannot be woken', async() => {
    const delegated = { ...record, payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, answeredBy: { kind: 'human' as const } };
    const f = fixture();
    f.decisions.recordJobAnswer = vi.fn().mockResolvedValue({ ...delegated, status: 'answered', attention: 'answered', answerDelivery: 'queued', answers: response.answers });
    f.decisions.taskForThread = vi.fn(async() => ({ jobId: 'job-1', taskIndex: 2, threadId: 'thread-1', jobStatus: 'completed', taskStatus: 'completed' }));
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(f.decisions as any, f.send as any, jobMessages);

    await expect(handler.handle(delegated, response)).resolves.toMatchObject({ settled: true, reason: expect.stringContaining('finished or stopped') });
    expect(f.decisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
  });
});
