// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: vi.fn(() => Promise.resolve([])) } }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: () => Promise.resolve(true) }) }));

import { DecisionService } from '@pkg/agent/services/DecisionService';
import { DecisionAskerWaiter } from '@pkg/agent/services/DecisionAskerWaiter';
import { LateDecisionAnswerHandler } from '@pkg/agent/services/LateDecisionAnswerHandler';

const custody = { jobId: 'job-1', taskIndex: 2, threadId: 'thread-a', generation: 1 };
const input = { conversationId: 'thread-a', channel: 'sulla-desktop', title: 'Choose a scope', questions: [{ question: 'Which scope?', options: [{ label: 'A' }, { label: 'B' }] }] };
function fixture() {
  const records: any[] = [];
  const pending = {
    ancestry: vi.fn(() => Promise.resolve(['thread-a'])),
    findOpenQuestion: vi.fn(async(value: any) => {
      await Promise.resolve();
      return records.find(record => record.conversationId === value.conversationId && record.channel === value.channel && record.title === value.title && JSON.stringify(record.askerCustody) === JSON.stringify(value.askerCustody) && JSON.stringify(record.questions) === JSON.stringify(value.questions) && record.attention !== 'dismissed' && (record.attention === 'active' || ['queued', 'processing'].includes(record.answerDelivery)));
    }),
    findById: vi.fn((id: string) => Promise.resolve(records.find(record => record.id === id))),
    taskForCustody: vi.fn(async(_custody: typeof custody): Promise<any> => null),
    taskForThread: vi.fn(async(_threadId: string): Promise<any> => null),
  };
  const decisions = { insert: vi.fn(async(record: any) => { await Promise.resolve(); records.push(structuredClone(record)) }) };
  const late = { handle: vi.fn(() => Promise.resolve({ settled: true, late: true, conversationId: 'thread-a' })) };
  const make = (askerWaiter?: DecisionAskerWaiter) => new DecisionService(late as any, { decisions, pendingDecisions: pending, askerWaiter } as any);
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
  it('serializes concurrent exact repeats into one card', async() => {
    const f = fixture();
    const receipts = await Promise.all(Array.from({ length: 10 }, () => f.service.requestQuestion(input)));
    expect(new Set(receipts.map(receipt => receipt.record.id)).size).toBe(1);
    expect(f.decisions.insert).toHaveBeenCalledOnce();
  });
  it('does not hold the global question write queue while a parent turn is running', async() => {
    // risk: liveness — one parent's long wake turn must not serialize every other agent's question request.
    const f = fixture();
    f.pending.taskForCustody.mockImplementation(async stamp => ({ ...stamp, jobStatus: 'running', taskStatus: 'running' }));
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
      askerWaiter: { park: async() => undefined, parkQuestionAsker: async() => false } as any,
      parentFyiNotifier: { notify: async() => undefined } as any,
      escalation: escalation as any,
    });

    const slow = service.requestQuestion({ ...input, conversationId: 'first-agent', askerCustody: { ...custody, threadId: 'first-agent' }, title: 'slow parent turn' });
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
    f.pending.taskForCustody.mockImplementation(async stamp => ({ ...stamp, jobStatus: 'running', taskStatus: 'running' }));
    const chain = [
      { threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
      { threadId: 'root-thread', channel: 'sulla-desktop', agentId: 'human', kind: 'human' as const },
    ];
    let service!: DecisionService;
    let parentQuestionId = '';
    const escalation = { start: vi.fn(async(record: any) => {
      if (record.title !== 'child question') return;
      parentQuestionId = (await service.requestQuestion({ ...input, conversationId: 'parent-thread', askerCustody: { ...custody, threadId: 'parent-thread' }, title: 'parent follow-up' })).record.id;
    }) };
    service = new DecisionService(f.late as any, {
      decisions: f.decisions as any, pendingDecisions: f.pending as any,
      routeResolver: { resolve: async() => chain } as any,
      askerWaiter: { park: async() => undefined, parkQuestionAsker: async() => false } as any,
      parentFyiNotifier: { notify: async() => undefined } as any,
      escalation: escalation as any,
    });

    const child = service.requestQuestion({ ...input, conversationId: 'child-thread', askerCustody: { ...custody, threadId: 'child-thread' }, title: 'child question' });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      child.then(() => true),
      new Promise<boolean>(resolve => { timeout = setTimeout(() => resolve(false), 250) }),
    ]);
    if (timeout) clearTimeout(timeout);

    expect(finished).toBe(true);
    expect(parentQuestionId).toBeTruthy();
    await child;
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
    expect(await f.service.resolve({ id: first.record.id, conversationId: 'thread-a', action: 'answered', answers: [{ question: 'Which scope?', selected: ['A'] }] }, { kind: 'human' })).toMatchObject({ settled: true, late: true });
    expect(f.late.handle).toHaveBeenCalledOnce();
  });
  it('keeps identical asks independent across two generations and an ordinary caller', async() => {
    // risk: custody — identical questions in a shared thread cannot park or reuse on behalf of a different caller.
    const f = fixture();
    const park = vi.fn(async(..._args: any[]) => true);
    const asker = { jobId: custody.jobId, taskIndex: custody.taskIndex, threadId: custody.threadId, jobStatus: 'running', taskStatus: 'running' };
    f.pending.taskForThread.mockResolvedValue(asker);
    f.pending.taskForCustody.mockResolvedValue(asker);
    const service = f.make(new DecisionAskerWaiter({ parkVerified: park } as any));
    const first = await service.requestQuestion({ ...input, askerCustody: custody });
    const next = { ...custody, generation: 2 };
    const second = await service.requestQuestion({ ...input, askerCustody: next });
    const ordinary = await service.requestQuestion(input);
    expect(first.record.askerCustody).toEqual(custody);
    expect(second.record.askerCustody).toEqual(next);
    expect(new Set([first.record.id, second.record.id, ordinary.record.id]).size).toBe(3);
    expect(ordinary.record.askerCustody).toBeUndefined();
    expect(ordinary.record.requestedBy).toBeUndefined();
    expect(ordinary.record.payload).toEqual({ answerRoute: 'inbox' });
    expect(ordinary.record.route).toBeUndefined();
    expect(ordinary.parked).toBeUndefined();
    expect(f.pending.taskForThread).not.toHaveBeenCalled();
    expect(park).toHaveBeenCalledTimes(2);
    expect((await service.requestQuestion({ ...input, askerCustody: next })).record.id).toBe(second.record.id);
    expect((await service.requestQuestion(input)).record.id).toBe(ordinary.record.id);

    f.pending.taskForCustody.mockImplementation(async stamp => stamp.generation === next.generation ? asker : null);
    const stale = await service.requestQuestion({ ...input, askerCustody: custody });
    expect(stale.record.id).toBe(first.record.id);
    expect(stale.parked).toBeUndefined();
    expect(park).toHaveBeenCalledTimes(3);
  });
  it('parks a delegated asker on a durable wait tied to its decision id', async() => {
    const f = fixture(); const park = vi.fn(async(..._args: any[]) => true);
    f.pending.taskForCustody.mockImplementation(async({ threadId }) => threadId === 'thread-a' ? {
      jobId: 'job-1', taskIndex: 2, jobStatus: 'running', taskStatus: 'running', threadId: 'thread-a', parentThreadId: 'root', parentChannel: 'sulla-desktop',
    } : null);
    const service = f.make(new DecisionAskerWaiter({ parkVerified: park } as any));
    const receipt = await service.requestQuestion({ ...input, askerCustody: custody });
    expect(receipt.parked).toBe(true);
    expect(receipt.record.route).toBeUndefined();
    expect(f.pending.findById).not.toHaveBeenCalled();
    expect(receipt.record.payload).toMatchObject({ askerJobId: 'job-1', askerTaskIndex: '2' });
    expect(park).toHaveBeenCalledOnce();
    expect(park.mock.calls[0][0]).toEqual(custody);
    expect(park.mock.calls[0][1].reason).toContain(receipt.record.id);
    expect(park.mock.calls[0][2]).toBe(receipt.record.id);
  });
  it('wakes a parked ask_user_question task through its durable job mailbox after an answer', async() => {
    const f = fixture(); let taskStatus = 'running'; let waitReason = '';
    f.pending.taskForCustody.mockImplementation(async({ threadId }) => threadId === 'thread-a' ? {
      jobId: 'job-1', taskIndex: 2, jobStatus: taskStatus, taskStatus, threadId: 'thread-a', parentThreadId: 'root', parentChannel: 'sulla-desktop',
    } : null);
    const parking = vi.fn(async(_custody: typeof custody, request: { reason: string }) => { waitReason = request.reason; taskStatus = 'parked'; return true });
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
    const handler = new LateDecisionAnswerHandler(repository as any, { send: vi.fn() }, jobMessages);
    const service = new DecisionService(handler, { decisions: f.decisions as any, pendingDecisions: repository as any,
      askerWaiter: new DecisionAskerWaiter({ parkVerified: parking } as any) });
    const request = await service.requestQuestion({ ...input, askerCustody: custody });

    expect(request.record.route).toBeUndefined();
    expect(waitReason).toContain(request.record.id);
    await expect(service.resolveAs({ kind: 'human' }, { id: request.record.id, conversationId: 'thread-a', action: 'answered', answers: [{ question: 'Which scope?', selected: ['A'] }] }))
      .resolves.toMatchObject({ settled: true, reason: 'Answer queued in the delegated task mailbox.' });
    expect(repository.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).toHaveBeenCalledWith('job-1', 2, expect.stringContaining('"answeredBy":{"kind":"human"}'));
    expect(repository.markJobAnswerDelivered).toHaveBeenCalledWith(request.record.id);
  });
  it('keeps a saved question and emits changes when parking fails for new and reused asks', async() => {
    // risk: user communication — a task ending between question persistence and parking must not lose the saved question or its UI update.
    const f = fixture();
    f.pending.taskForCustody.mockResolvedValue({
      jobId: 'job-1', taskIndex: 2, jobStatus: 'running', taskStatus: 'running', threadId: 'thread-a', parentThreadId: 'root', parentChannel: 'sulla-desktop',
    } as any);
    const park = vi.fn(async() => { throw new Error('task already ended') });
    const service = f.make(new DecisionAskerWaiter({ parkVerified: park } as any));
    const changed: any[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    service.subscribe(record => changed.push(record));
    try {
      const first = await service.requestQuestion({ ...input, askerCustody: custody });
      const reused = await service.requestQuestion({ ...input, askerCustody: custody });
      expect(first).toMatchObject({ reused: false });
      expect(first.parked).toBeUndefined();
      expect(reused).toMatchObject({ reused: true, record: { id: first.record.id } });
      expect(reused.parked).toBeUndefined();
      expect(changed.map(record => record.id)).toEqual([first.record.id, first.record.id]);
      expect(park).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally { warn.mockRestore() }
  });
  it('does not create a question for an already-cancelled request', async() => {
    const f = fixture(); const stop = new AbortController(); stop.abort();
    await expect(f.service.requestQuestion(input, stop.signal)).rejects.toThrow('cancelled');
    expect(f.decisions.insert).not.toHaveBeenCalled();
  });
});
