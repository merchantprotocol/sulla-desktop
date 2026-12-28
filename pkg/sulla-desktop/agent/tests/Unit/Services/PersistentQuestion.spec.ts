// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: vi.fn(() => Promise.resolve([])) } }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: () => Promise.resolve(true) }) }));

import { DecisionService } from '@pkg/agent/services/DecisionService';
import { LateDecisionAnswerHandler } from '@pkg/agent/services/LateDecisionAnswerHandler';

const input = { conversationId: 'thread-a', channel: 'sulla-desktop', title: 'Choose a scope', questions: [{ question: 'Which scope?', options: [{ label: 'A' }, { label: 'B' }] }] };
function fixture() {
  const records: any[] = [];
  const pending = {
    ancestry: vi.fn(() => Promise.resolve(['thread-a'])),
    findOpenQuestion: vi.fn(async(value: any) => {
      await Promise.resolve();
      return records.find(record => record.conversationId === value.conversationId && record.channel === value.channel && record.title === value.title && JSON.stringify(record.questions) === JSON.stringify(value.questions) && record.attention !== 'dismissed' && (record.attention === 'active' || ['queued', 'processing'].includes(record.answerDelivery)));
    }),
    findById: vi.fn((id: string) => Promise.resolve(records.find(record => record.id === id))),
    taskForThread: vi.fn(async(_threadId: string): Promise<any> => null),
  };
  const decisions = { insert: vi.fn(async(record: any) => { await Promise.resolve(); records.push(structuredClone(record)) }) };
  const late = { handle: vi.fn(() => Promise.resolve({ settled: true, late: true, conversationId: 'thread-a' })) };
  const make = () => new DecisionService(late as any, { decisions, pendingDecisions: pending } as any);
  return { records, pending, decisions, late, make, service: make() };
}
beforeEach(() => vi.useRealTimers());
describe('persistent questions', () => {
  it('returns a durable receipt without an execution waiter or expiring timer', async() => {
    const f = fixture(); const stop = new AbortController();
    const receipt = await f.service.requestQuestion(input, stop.signal);
    expect(receipt.record).toMatchObject({ kind: 'question', status: 'pending', attention: 'active', payload: { answerRoute: 'inbox' } });
    expect((f.service as any).waiting.size).toBe(0);
    stop.abort();
    expect(f.records[0].attention).toBe('active');
    const afterRestart = await f.make().requestQuestion(input);
    expect(afterRestart.record.id).toBe(receipt.record.id);
    expect(afterRestart.reused).toBe(true);
    expect(f.decisions.insert).toHaveBeenCalledOnce();
  });
  it('persists a verified worker asker even when thread lookup cannot resolve it', async() => {
    // risk: orphaned decisions — worker task identity must survive the task-thread lookup and remain available to expiry after retention.
    const f = fixture();
    const asker = { agentId: 'test-implementer', jobId: 'job-1', taskIndex: 2 };

    const { record } = await f.service.requestQuestion(input, undefined, { asker });

    expect(record).toMatchObject({
      requestedBy: asker,
      payload: { answerRoute: 'inbox', askerJobId: 'job-1', askerTaskIndex: '2' },
    });
    expect(f.decisions.insert).toHaveBeenCalledWith(expect.objectContaining({ requestedBy: asker, payload: expect.objectContaining({ askerJobId: 'job-1', askerTaskIndex: '2' }) }), expect.anything(), expect.anything());
  });
  it('serializes concurrent exact repeats into one card', async() => {
    const f = fixture();
    const receipts = await Promise.all(Array.from({ length: 10 }, () => f.service.requestQuestion(input)));
    expect(new Set(receipts.map(receipt => receipt.record.id)).size).toBe(1);
    expect(f.decisions.insert).toHaveBeenCalledOnce();
  });
  it('does not hold the global question write queue while a parent turn is running', async() => {
    // risk: liveness — one parent's long wake turn must not serialize every other agent's question request.
    const f = fixture();
    const chain = [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' as const },
    ];
    let releaseParentTurn!: () => void;
    const parentTurn = new Promise<void>(resolve => { releaseParentTurn = resolve });
    const escalation = { start: vi.fn(async(record: any) => { if (record.title === 'slow parent turn') await parentTurn }) };
    const service = new DecisionService(f.late as any, {
      decisions: f.decisions as any, pendingDecisions: f.pending as any,
      routeResolver: { resolve: async() => chain } as any,
      escalation: escalation as any,
    });

    const slow = service.requestQuestion({ ...input, conversationId: 'first-agent', title: 'slow parent turn' });
    await vi.waitFor(() => expect(escalation.start).toHaveBeenCalledOnce());
    const other = service.requestQuestion({ ...input, conversationId: 'second-agent', title: 'other question' });
    for (let tick = 0; tick < 30 && f.decisions.insert.mock.calls.length < 2; tick++) await Promise.resolve();
    const secondPersistedBeforeParentFinished = f.decisions.insert.mock.calls.length === 2;

    releaseParentTurn();
    await Promise.all([slow, other]);
    expect(secondPersistedBeforeParentFinished).toBe(true);
  });

  it('lets a woken parent ask a follow-up question without deadlocking the child request', async() => {
    // risk: liveness — a parent handling a delegated question can itself ask the human while the original request completes.
    const f = fixture();
    const chain = [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' as const },
    ];
    let service!: DecisionService;
    let parentQuestionId = '';
    const escalation = { start: vi.fn(async(record: any) => {
      if (record.title !== 'child question') return;
      parentQuestionId = (await service.requestQuestion({ ...input, conversationId: 'parent-thread', title: 'parent follow-up' })).record.id;
    }) };
    service = new DecisionService(f.late as any, {
      decisions: f.decisions as any, pendingDecisions: f.pending as any,
      routeResolver: { resolve: async() => chain } as any,
      escalation: escalation as any,
    });

    const child = service.requestQuestion({ ...input, conversationId: 'child-thread', title: 'child question' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      child.then(() => true),
      new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 250) }),
    ]);
    if (timeout) clearTimeout(timeout);

    expect(finished).toBe(true);
    await child;
    await vi.waitFor(() => expect(parentQuestionId).toBeTruthy());
    expect(f.decisions.insert).toHaveBeenCalledTimes(2);
  });
  it('keeps different questions and conversations separate and allows an intentionally fresh answered question', async() => {
    const f = fixture();
    await f.service.requestQuestion(input);
    await f.service.requestQuestion({ ...input, conversationId: 'thread-b' });
    await f.service.requestQuestion({ ...input, questions: [{ question: 'A different scope?', options: [{ label: 'A' }] }] });
    f.records[0].attention = 'answered'; f.records[0].answerDelivery = 'delivered';
    await f.service.requestQuestion(input);
    expect(f.records).toHaveLength(4);
  });
  it('reuses a saved answer awaiting delivery instead of asking for it again', async() => {
    const f = fixture(); const first = await f.service.requestQuestion(input);
    Object.assign(f.records[0], { attention: 'answered', answerDelivery: 'queued', answers: [{ question: 'Which scope?', selected: ['A'] }] });
    expect((await f.service.requestQuestion(input)).record.id).toBe(first.record.id);
    expect(f.decisions.insert).toHaveBeenCalledOnce();
  });
  it('routes the answer through the durable delivery path even without a live waiter', async() => {
    const f = fixture(); const first = await f.service.requestQuestion(input);
    (f.late.handle as any).mockImplementation(async(record: any, response: any) => {
      Object.assign(f.records[0], {
        status: 'answered', attention: 'answered', answerDelivery: 'queued',
        answers: response.answers, answeredBy: record.answeredBy,
      });
      return { settled: true, late: true, conversationId: record.conversationId };
    });
    expect(await f.service.resolve({ id: first.record.id, conversationId: 'thread-a', action: 'answered', answers: [{ question: 'Which scope?', selected: ['A'] }] }, { kind: 'human' })).toMatchObject({ settled: true, late: true });
    expect(f.late.handle).toHaveBeenCalledOnce();
  });
  it('returns the question receipt while parent delivery is still pending', async() => {
    // risk: liveness — a slow parent turn must not hold the asking task inside ask_user_question.
    const f = fixture();
    f.pending.taskForThread.mockResolvedValue({ jobId: 'job-1', taskIndex: 2, jobStatus: 'running', taskStatus: 'running', threadId: 'thread-a' } as any);
    const chain = [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' as const },
    ];
    let releaseParent!: () => void;
    const parentTurn = new Promise<void>(resolve => { releaseParent = resolve });
    const escalation = { start: vi.fn(() => parentTurn) };
    const service = new DecisionService(f.late as any, {
      decisions: f.decisions as any, pendingDecisions: f.pending as any,
      routeResolver: { resolve: async() => chain } as any, escalation: escalation as any,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const within100ms = async<T>(promise: Promise<T>): Promise<T | null> => {
      try { return await Promise.race([promise, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 100) })]) }
      finally { if (timer) clearTimeout(timer) }
    };
    const first = await within100ms(service.requestQuestion(input));
    expect(first).not.toBeNull();
    if (!first) throw new Error('The saved question receipt was delayed.');
    expect(first).toMatchObject({ reused: false, record: { status: 'pending', payload: { askerJobId: 'job-1', askerTaskIndex: '2' }, route: { authority: 'any' } } });
    expect(escalation.start).toHaveBeenCalledOnce();
    expect(f.records).toHaveLength(1);
    releaseParent();
  });
  it('delivers a human answer as a new message to the exact delegated asker without parking it', async() => {
    // risk: delegated task liveness — a human answer must be sent to the asking task, not only saved to a side mailbox.
    const f = fixture(); let taskStatus = 'running';
    f.pending.taskForThread.mockImplementation(async(threadId: string) => threadId === 'thread-a' ? {
      jobId: 'job-1', taskIndex: 2, jobStatus: taskStatus, taskStatus, threadId: 'thread-a', parentThreadId: 'root', parentChannel: 'sulla-desktop',
    } : null);
    const jobMessages = { send: vi.fn(async() => true) };
    const repository = {
      ...f.pending,
      recordJobAnswer: vi.fn(async(record: any, answers: any[]) => {
        const stored = f.records.find(item => item.id === record.id)!;
        Object.assign(stored, { status: 'answered', attention: 'answered', answerDelivery: 'queued', answers, answeredBy: record.answeredBy });
        return stored;
      }),
      markJobAnswerDelivered: vi.fn(async() => true),
      markJobAnswerUnavailable: vi.fn(async() => undefined),
    };
    const sender = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(repository as any, sender, jobMessages);
    const service = new DecisionService(handler, { decisions: f.decisions as any, pendingDecisions: repository as any,
      routeResolver: { resolve: async() => [] } as any, escalation: { start: async() => undefined } as any });
    const request = await service.requestQuestion(input);

    expect(request.record.route).toBeUndefined();
    expect(taskStatus).toBe('running');
    await expect(service.resolveAs({ kind: 'human' }, { id: request.record.id, conversationId: 'thread-a', action: 'answered', answers: [{ question: 'Which scope?', selected: ['A'] }] }))
      .resolves.toMatchObject({ settled: true, conversationId: 'thread-a' });
    expect(repository.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).toHaveBeenCalledWith('job-1', 2, expect.stringContaining('Answer: A'));
    expect(repository.markJobAnswerDelivered).toHaveBeenCalledExactlyOnceWith(request.record.id);
    expect(sender.send).not.toHaveBeenCalled();
  });
  it('does not create a question for an already-cancelled request', async() => {
    const f = fixture(); const stop = new AbortController(); stop.abort();
    await expect(f.service.requestQuestion(input, stop.signal)).rejects.toThrow('cancelled');
    expect(f.decisions.insert).not.toHaveBeenCalled();
  });
});
