// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

const busFactory = vi.hoisted(() => vi.fn(() => ({ send: vi.fn() })));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: busFactory }));
const db = vi.hoisted(() => ({ query: vi.fn((sql: string, _params?: unknown[]) => Promise.resolve(sql.includes('RETURNING id') ? [{ id: 'x' }] : [])) }));
vi.mock('../../../database/PostgresClient', () => ({ postgresClient: db }));

import { DecisionService } from '../../../services/DecisionService';
import { PublishApprovalCoordinator } from '../../../tools/files/PublishApprovalCoordinator';
import { LateDecisionAnswerHandler } from '../../../services/LateDecisionAnswerHandler';

describe('DecisionService', () => {
  const activeInboxAnswer = async(task?: any) => {
    let stored: any;
    const decisions = {
      insert: vi.fn(async(record: any) => { stored = record }),
      settle: vi.fn(async(_id: string, status: string, record: any) => { stored = { ...record, status }; return true }),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => []),
      findById: vi.fn(async() => stored),
      taskForThread: vi.fn(async() => task ?? null),
      queueLateAnswer: vi.fn(async(record: any, answers: any[], _body: string) => {
        if (stored?.status === 'answered' && stored.answerDelivery) return undefined;
        stored = { ...record, status: 'answered', attention: 'answered',
          answerDelivery: 'queued', answeredBy: record.answeredBy ?? { kind: 'human' }, answers };
        return stored;
      }),
      recordJobAnswer: vi.fn(async(record: any, answers: any[]) => {
        if (stored?.status === 'answered' && stored.answerDelivery) return undefined;
        stored = { ...record, status: 'answered', attention: 'answered', answerDelivery: 'queued',
          answeredBy: record.answeredBy ?? { kind: 'human' }, answers };
        return stored;
      }),
      markJobAnswerUnavailable: vi.fn(async(id: string) => {
        if (stored?.id === id && stored.answerDelivery === 'queued') stored = { ...stored, answerDelivery: 'unavailable' };
      }),
      expireOpenDecisions: vi.fn(async() => [] as any[]),
      answeredRoutedQuestionsWithoutDelivery: vi.fn(async() => [] as any[]),
      recoverInterruptedAnswers: vi.fn(async() => [] as any[]),
      markJobAnswerDelivered: vi.fn(async(id: string) => {
        if (stored?.id !== id || stored.answerDelivery !== 'queued') return false;
        stored = { ...stored, answerDelivery: 'delivered' };
        return true;
      }),
    };
    const wake = vi.fn(async() => true);
    const handler = new LateDecisionAnswerHandler(pendingDecisions as any, { send: wake });
    const service = new DecisionService(handler, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      cardTargets: { resolve: vi.fn(async(record: any) => ({ threadId: record.conversationId, channel: record.channel })) } as any,
      cardWriter: { deliver: vi.fn(async() => true), backfill: vi.fn(async() => []), replay: vi.fn(async() => []) } as any,
      escalation: { start: vi.fn(async() => undefined), reconcile: vi.fn(async() => undefined) } as any,
    });
    const { record, result } = await service.request({
      kind: 'question', title: 'Pick one?', conversationId: 'origin-chat', channel: 'chat',
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }], payload: { answerRoute: 'inbox' },
    } as any, 60_000);
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const,
      answers: [{ question: 'Which?', selected: ['A'] }] };
    return { service, decisions, pendingDecisions, wake, record, result, response, get stored() { return stored } };
  };

  it('constructs without touching the renderer WebSocket client', () => {
    // risk: availability — decision handling must not depend on the renderer; constructing it outside the renderer must not crash or load the bus.
    expect(() => new DecisionService()).not.toThrow();
    expect(busFactory).not.toHaveBeenCalled();
  });

  // Story: Approving or denying an asker-ended approval returns the plain expiry reason and records nothing
  // Asked: 2026-12-10 · Source: ACCEPTANCE-decide-expire-with-agent.md
  // Catches: stale consent being persisted after the agent that requested it has ended
  it('refuses approve and deny actions for asker-ended approvals without settlement', async() => {
    const record = { id: 'ended-approval', conversationId: 'worker-thread', kind: 'approval', status: 'expired', expiredReason: 'asker_ended' } as any;
    const settle = vi.fn();
    const service = new DecisionService(undefined, {
      decisions: { settle } as any,
      pendingDecisions: { findById: vi.fn(async() => record) } as any,
    });

    for (const action of ['approved', 'denied'] as const) {
      await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action }, { kind: 'human' }))
        .resolves.toEqual({ settled: false, reason: 'This request expired because the agent that asked it has ended.' });
    }
    expect(settle).not.toHaveBeenCalled();
  });

  // Story: Sweeping an asker-ended item updates subscribers and releases a live approval waiter as expired
  // Asked: 2026-12-10 · Source: ACCEPTANCE-decide-expire-with-agent.md
  // Catches: Decide/chat cards staying stale or an in-process approval promise hanging after its asker ends
  it('announces asker-ended sweep expiry and releases its waiter', async() => {
    const h = await activeInboxAnswer();
    const expired = { ...h.record, status: 'expired' as const, expiredReason: 'asker_ended' };
    h.pendingDecisions.expireOpenDecisions.mockResolvedValueOnce([expired]);
    const changed: any[] = [];
    h.service.subscribe(next => changed.push(next));

    await h.service.reconcileExpired();

    await expect(h.result).resolves.toMatchObject({ status: 'expired', answers: [] });
    expect(changed).toEqual([expired]);
  });

  it('commits an active inbox answer before resolving its waiter', async() => {
    // risk: user communication — a crash between a normal decision settle and mailbox insertion must not lose the answer turn.
    const h = await activeInboxAnswer();

    await expect(h.service.resolveAs({ kind: 'human' }, h.response)).resolves.toMatchObject({ settled: true });
    await expect(h.result).resolves.toMatchObject({ status: 'answered', answers: h.response.answers, answeredBy: { kind: 'human' } });
    expect(h.pendingDecisions.queueLateAnswer).toHaveBeenCalledOnce();
    expect(h.decisions.settle).not.toHaveBeenCalled();
    expect(h.stored).toMatchObject({ status: 'answered', answerDelivery: 'queued', answers: h.response.answers });
    expect(h.wake).toHaveBeenCalledOnce();
  });

  it('accepts an identical Chat/Decide retry without emitting a second durable wake', async() => {
    // risk: duplicate user input — a retried card submit must resolve to the saved answer without a second wake.
    const h = await activeInboxAnswer();

    await expect(h.service.resolveAs({ kind: 'human' }, h.response)).resolves.toMatchObject({ settled: true });
    await expect(h.service.resolveAs({ kind: 'human' }, h.response)).resolves.toMatchObject({ settled: true });

    expect(h.pendingDecisions.queueLateAnswer).toHaveBeenCalledTimes(2);
    expect(h.wake).toHaveBeenCalledOnce();
    await expect(h.result).resolves.toMatchObject({ status: 'answered', answers: h.response.answers, answeredBy: { kind: 'human' } });
  });

  it('routes a pre-inbox pending question after restart through durable chat persistence before answering it', async() => {
    // risk: availability — a valid old question with no process waiter or route metadata must not fail with a changed-request message.
    let stored: any = {
      id: 'restarted-legacy-question', conversationId: 'restarted-origin', channel: 'chat', title: 'Pick?', kind: 'question',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: 2,
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
    };
    const pendingDecisions = {
      findById: vi.fn(async() => stored),
      taskForThread: vi.fn(async() => null),
      queueLateAnswer: vi.fn(async(record: any, answers: any[]) => {
        stored = { ...record, status: 'answered', attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers };
        return stored;
      }),
    };
    const send = vi.fn(async() => true);
    const handler = new LateDecisionAnswerHandler(pendingDecisions as any, { send });
    const settle = vi.fn(async() => true);
    const service = new DecisionService(handler, { decisions: { settle } as any, pendingDecisions: pendingDecisions as any });
    const response = { id: stored.id, conversationId: stored.conversationId, action: 'answered' as const,
      answers: [{ question: 'Which?', selected: ['A'] }] };

    await expect(service.resolveAs({ kind: 'human' }, response)).resolves.toMatchObject({ settled: true, conversationId: stored.conversationId });
    expect(pendingDecisions.queueLateAnswer).toHaveBeenCalledOnce();
    expect(pendingDecisions.queueLateAnswer).toHaveBeenCalledWith(expect.objectContaining({ id: stored.id }), response.answers, expect.stringContaining('Answer: A'));
    expect(settle).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(stored).toMatchObject({ status: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers: response.answers });
  });

  it('never sends an approval through the ordinary question-answer handler', async() => {
    // risk: irreversible side effects/authorization — a failed approval cannot be downgraded into a user-message answer.
    const approval = { id: 'approval-answer-attempt', conversationId: 'approval-origin', channel: 'chat', title: 'Publish?', kind: 'approval',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: 2, payload: { toolName: 'publish_preview' } } as any;
    const queueLateAnswer = vi.fn();
    const lateAnswer = new LateDecisionAnswerHandler({ queueLateAnswer } as any, { send: vi.fn() });
    const expirePending = vi.fn(async() => undefined);
    const service = new DecisionService(lateAnswer, {
      decisions: { expirePending } as any, pendingDecisions: { findById: vi.fn(async() => approval) } as any,
    });

    await expect(service.resolveAs({ kind: 'human' }, {
      id: approval.id, conversationId: approval.conversationId, action: 'answered', answers: [{ question: 'Publish?', selected: ['yes'] }],
    })).resolves.toMatchObject({ settled: false });
    expect(expirePending).toHaveBeenCalledWith(approval.id);
    expect(queueLateAnswer).not.toHaveBeenCalled();
  });

  it('retains a stopped-origin answer without waking its live waiter', async() => {
    // risk: permissions and task isolation — a stopped delegated task must not be resurrected by its saved answer.
    const h = await activeInboxAnswer({ jobId: 'stopped-job', taskIndex: 0, jobStatus: 'stopped', taskStatus: 'stopped' });
    let waiterResumed = false;
    void h.result.then(() => { waiterResumed = true });

    await expect(h.service.resolveAs({ kind: 'human' }, h.response)).resolves.toMatchObject({ settled: true });
    await Promise.resolve();

    expect(h.pendingDecisions.recordJobAnswer).toHaveBeenCalledWith(expect.anything(), h.response.answers);
    expect(h.pendingDecisions.markJobAnswerUnavailable).toHaveBeenCalledExactlyOnceWith(h.record.id);
    expect(h.stored).toMatchObject({ status: 'answered', answerDelivery: 'unavailable', answers: h.response.answers });
    expect(h.wake).not.toHaveBeenCalled();
    expect(h.decisions.settle).not.toHaveBeenCalled();
    expect(waiterResumed).toBe(false);
  });

  // risk: data loss. Only the status was stored, so answers could not be recovered.
  it('saves the chosen answers with the decision', async() => {
    const h = await activeInboxAnswer();

    await expect(h.service.resolveAs({ kind: 'human' }, h.response)).resolves.toMatchObject({ settled: true });

    expect(h.pendingDecisions.queueLateAnswer).toHaveBeenCalledOnce();
    expect(h.stored).toMatchObject({ status: 'answered', answerDelivery: 'queued', answers: h.response.answers });
    expect(h.stored.route).toBeUndefined();
    expect(h.decisions.settle).not.toHaveBeenCalled();
  });

  it('settles a Files publish approval as the recorded agent actor', async() => {
    // risk: irreversible side effects — the persisted approval actor must flow into the durable Files settlement.
    const record = {
      id: 'agent-publish', conversationId: 'child-thread', channel: 'chat-channel',
      kind: 'approval', status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      route: { authority: 'any', chain: [
        { threadId: 'parent-thread', channel: 'parent-channel', agentId: 'agent-1', jobId: 'parent-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'chat-channel', agentId: 'human', kind: 'human' },
      ], holderIndex: 0, holderSince: Date.now(), history: [] },
      payload: { filesPublishRequestId: 'request-1', fileId: 'file-1', versionId: 'version-1', publishApprovalStatus: 'pending' },
    } as any;
    let stored = record;
    const settleDurablePublish = vi.fn(async(_id: string, _action: string, next: any) => { stored = next; return true });
    const findById = vi.fn(async() => stored);
    const service = new DecisionService(undefined, {
      decisions: { findById, settleDurablePublish } as any,
      pendingDecisions: { findById } as any,
    });

    await expect(service.resolveAs({ kind: 'agent', agentId: 'agent-1', threadId: 'parent-thread' }, {
      id: record.id, conversationId: record.conversationId, action: 'approved',
    })).resolves.toMatchObject({ settled: true, conversationId: record.conversationId });
    expect(settleDurablePublish).toHaveBeenCalledWith(record.id, 'approved', expect.objectContaining({
      status: 'approved', answeredBy: { kind: 'agent', agentId: 'agent-1', threadId: 'parent-thread' }, settledBy: 'agent-1',
      payload: expect.objectContaining({ publishApprovalStatus: 'pending' }),
    }), expect.any(Number));
    expect(stored).toMatchObject({ status: 'approved', answeredBy: { kind: 'agent', agentId: 'agent-1', threadId: 'parent-thread' }, settledBy: 'agent-1' });
  });

  it('resolves an approval from its persisted record after restart without a waiter', async() => {
    // risk: irreversible side effects — Decide and the inline card must still settle the publish gate after the app process restarts.
    const record = {
      id: 'approval-after-restart', conversationId: 'child-thread', channel: 'chat-channel',
      kind: 'approval', status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 60 * 60_000,
      payload: { filesPublishRequestId: 'publish-7' },
    } as any;
    let stored = record;
    const decisions = {
      settle: vi.fn(async() => true),
      settleDurablePublish: vi.fn(async(_id: string, action: string, next: any, now: number) => {
        if (stored.status !== 'pending' || now >= stored.expiresAt) return false;
        stored = next;
        return action === 'approved';
      }),
    };
    const pendingDecisions = { findById: vi.fn(async(id: string) => id === stored.id ? stored : undefined) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const changed: any[] = [];
    service.subscribe(next => changed.push(next));

    await expect(service.resolve({ id: record.id, conversationId: 'child-thread', action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    // The session-free write is the publish-only one; the general settle keeps its session owner.
    expect(decisions.settleDurablePublish).toHaveBeenCalledWith(record.id, 'approved', expect.objectContaining({ status: 'approved' }), expect.any(Number));
    expect(decisions.settle).not.toHaveBeenCalled();
    expect(stored.status).toBe('approved');
    expect(changed).toEqual([expect.objectContaining({ id: record.id, status: 'approved' })]);
  });

  it('keeps a generic approval live across a renderer refresh while its original waiter remains', async() => {
    // risk: irreversible side effects — a normal renderer reload must not invalidate the still-running operation or drop its live approval.
    let stored: any;
    const decisions = {
      insert: vi.fn(async(record: any) => { stored = record }),
      settle: vi.fn(async(_id: string, _status: string, next: any) => { stored = next; return true }),
      expireUnavailableApprovals: vi.fn(async() => []),
      expirePending: vi.fn(async() => undefined),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => ['root-thread']),
      expireOpenDecisions: vi.fn(async() => []),
      preserveAncestry: vi.fn(async() => undefined),
      listForConversation: vi.fn(async() => stored ? [stored] : []),
      findById: vi.fn(async() => stored),
      answeredRoutedQuestionsWithoutDelivery: vi.fn(async() => []),
    };
    const escalation = { reconcile: vi.fn(async() => undefined) };
    const cardWriter = { deliver: vi.fn(async() => true), replay: vi.fn(async() => []) };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      escalation: escalation as any,
      cardWriter: cardWriter as any,
    });
    const { record, result } = await service.request({
      kind: 'approval', title: 'Run the migration?', toolName: 'run_migration', conversationId: 'root-thread', channel: 'chat',
    } as any, 60_000);

    await expect(service.listForConversation('root-thread')).resolves.toEqual([record]);
    await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'approved' });
    expect(pendingDecisions.expireOpenDecisions).toHaveBeenCalledWith(expect.any(String), expect.any(Number), { conversationId: 'root-thread' });
    expect(decisions.expirePending).not.toHaveBeenCalled();
    expect(cardWriter.replay).toHaveBeenCalledExactlyOnceWith('root-thread');
    expect(pendingDecisions.answeredRoutedQuestionsWithoutDelivery).not.toHaveBeenCalled();
    expect(escalation.reconcile).not.toHaveBeenCalled();
  });

  it('expires a generic approval from a previous backend session before projecting it as history', async() => {
    // risk: irreversible side effects — an approval from a dead backend cannot authorize work after restart.
    let stored: any;
    let ownerSession = '';
    const decisions = {
      insert: vi.fn(async(record: any, session: string) => { stored = record; ownerSession = session }),
      listRecent: vi.fn(async() => stored ? [stored] : []),
      settle: vi.fn(async() => true),
      expirePending: vi.fn(async() => undefined),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => ['root-thread']),
      expireOpenDecisions: vi.fn(async(session: string) => {
        if (stored && ownerSession !== session && ['pending', 'deferred'].includes(stored.status)) {
          stored = { ...stored, status: 'expired' };
          return [stored];
        }
        return [];
      }),
      preserveAncestry: vi.fn(async() => undefined),
      listForConversation: vi.fn(async() => stored ? [stored] : []),
      findById: vi.fn(async() => stored),
    };
    const dependencies = {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      escalation: { reconcile: vi.fn(async() => undefined) } as any,
    };
    const originalBackend = new DecisionService(undefined, dependencies);
    const { record } = await originalBackend.request({
      kind: 'approval', title: 'Run the migration?', toolName: 'run_migration', conversationId: 'root-thread', channel: 'chat',
    } as any, 60_000);
    const restartedBackend = new DecisionService(undefined, dependencies);
    const changed: any[] = [];
    restartedBackend.subscribe(next => changed.push(next));

    await expect(restartedBackend.listForConversation('root-thread')).resolves.toEqual([{ ...record, status: 'expired' }]);
    await expect(restartedBackend.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: false });
    expect(changed).toEqual([expect.objectContaining({ id: record.id, status: 'expired' })]);
    expect(decisions.settle).not.toHaveBeenCalled();
  });

  it('allows any routed ancestor to approve a durable generic approval without a live waiter; first answer wins', async() => {
    // risk: authorization and idempotency — an ancestor must not be blocked by the vanished waiter, and a later answer cannot replace the winner.
    const record = {
      id: 'approval-without-waiter', conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000, payload: { operation: 'publish' },
      route: { authority: 'any', holderIndex: 0, holderSince: 1, history: [], chain: [
        { threadId: 'manager-thread', channel: 'codex', agentId: 'manager', jobId: 'manager-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-agent-thread', channel: 'sulla-desktop', agentId: 'root-agent', jobId: 'root-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'human-root', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
      ] },
    } as any;
    let stored = record;
    const decisions = {
      settleAs: vi.fn(async(id: string, _holder: number, _actor: any, status: string, patch: any, history: any[]) => {
        if (id !== stored.id || !['pending', 'deferred'].includes(stored.status)) return false;
        stored = { ...stored, ...patch, status, route: { ...stored.route, history: [...stored.route.history, ...history] } };
        return true;
      }),
      settle: vi.fn(),
      expirePending: vi.fn(),
    };
    const pendingDecisions = { findById: vi.fn(async() => stored) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const ancestor = { kind: 'agent' as const, agentId: 'root-agent', threadId: 'root-agent-thread' };

    await expect(service.resolveAs(ancestor, { id: record.id, conversationId: record.conversationId, action: 'approved' }))
      .resolves.toMatchObject({ settled: true });
    expect(stored).toMatchObject({ status: 'approved', answeredBy: ancestor });
    expect(decisions.settleAs).toHaveBeenCalledTimes(1);
    expect(decisions.settleAs.mock.calls[0].slice(0, 4)).toEqual([record.id, 0, ancestor, 'approved']);
    await expect(service.resolveAs({ kind: 'agent', agentId: 'manager', threadId: 'manager-thread' }, {
      id: record.id, conversationId: record.conversationId, action: 'denied',
    })).resolves.toMatchObject({ settled: false });
    expect(stored.status).toBe('approved');
    expect(decisions.settleAs).toHaveBeenCalledOnce();
    expect(decisions.expirePending).not.toHaveBeenCalled();
  });

  it('loads a child approval into the root transcript and resolves the child record using its stored owner', async() => {
    // risk: authorization — a root-chat card must settle the exact persisted child decision without changing its conversation owner.
    const record = {
      id: 'child-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      channel: 'child-channel', kind: 'approval', status: 'pending', createdAt: 100,
      expiresAt: Date.now() + 60_000, payload: { filesPublishRequestId: 'files-request' },
    } as any;
    let stored = record;
    // Stands in for Postgres, which returns untyped rows; the repository names the row shape it reads.
    const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      const rows: unknown[] = sql.includes("COALESCE(record->'relatedConversationIds'") && params[0] === 'root-thread' && Array.isArray(params[1]) && params[1].includes(record.id)
        ? [{ record }] : [];
      return rows as T[];
    };
    const pendingRepository = new (await import('../../../repositories/PendingDecisionRepository')).PendingDecisionRepository({ query });
    const pendingDecisions = {
      findById: async(id: string) => id === stored.id ? stored : undefined,
      listTranscriptDecisions: (...args: [string, string[]]) => pendingRepository.listTranscriptDecisions(...args),
    };
    const decisions = {
      settleDurablePublish: vi.fn(async(_id: string, action: string, next: any) => { stored = next; return action === 'approved' }),
    };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });

    const cards = await service.listTranscriptDecisions('root-thread', [record.id]);
    expect(cards).toEqual([record]);
    await expect(service.resolve({ id: cards[0].id, conversationId: cards[0].conversationId, action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    expect(decisions.settleDurablePublish).toHaveBeenCalledWith(record.id, 'approved', expect.objectContaining({ conversationId: 'child-thread', status: 'approved' }), expect.any(Number));
    expect(stored.status).toBe('approved');
  });

  it.each(['listTranscriptDecisions', 'listForConversation'] as const)('expires a waiter-less approval before returning %s', async(method) => {
    // risk: irreversible side effects — a projected action without its original operation must be non-actionable before the human can click it.
    const record = {
      id: 'approval-without-waiter', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      kind: 'approval', status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      payload: { operation: 'run' },
    } as any;
    let stored = record;
    const decisions = {
      expireUnavailableApprovals: vi.fn(async(_session: string, ids: string[], waiterIds: string[]) => {
        expect(ids).toEqual([record.id]);
        expect(waiterIds).not.toContain(record.id);
        stored = { ...stored, status: 'expired' };
        return [stored];
      }),
      settle: vi.fn(),
    };
    const pendingDecisions = { listTranscriptDecisions: vi.fn(async() => [stored]), listForConversation: vi.fn(async() => [stored]), preserveAncestry: vi.fn(), expireOpenDecisions: vi.fn(async() => []) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const changed: any[] = [];
    service.subscribe(next => changed.push(next));

    await expect(method === 'listForConversation' ? service.listForConversation('root-thread') : service.listTranscriptDecisions('root-thread', [record.id])).resolves.toEqual([{ ...record, status: 'expired' }]);
    expect(decisions.expireUnavailableApprovals).toHaveBeenCalledOnce();
    expect(decisions.settle).not.toHaveBeenCalled();
    expect(changed).toEqual([expect.objectContaining({ id: record.id, status: 'expired' })]);
  });

  it('expires a visible durable approval, emits the Files event, and fetches the new top 500', async() => {
    // risk: irreversible side effects and data accuracy — expiry must reach Files, and a pending
    // row promoted across the limit must not be lost by patching the old array in place.
    const expired = { id: 'expired-publish', conversationId: 'child-thread', kind: 'approval', status: 'expired',
      expiresAt: Date.now() - 1_000, payload: { filesPublishRequestId: 'request-1' } } as any;
    const inbox = Array.from({ length: 500 }, (_, i) => ({
      id: `inbox-${ i }`, kind: 'question', status: 'pending', payload: { answerRoute: 'inbox' },
    }));
    let ranked = [{ ...expired, status: 'pending' }, ...inbox.slice(0, 499)];
    const pendingDecisions = {
      expireOpenDecisions: vi.fn(async() => { ranked = inbox; return [expired] }),
      answeredRoutedQuestionsWithoutDelivery: vi.fn(async() => []),
    };
    const decisions = { listRecent: vi.fn(async() => ranked) };
    const escalation = { reconcile: vi.fn(async() => undefined) };
    const cardWriter = { replay: vi.fn(async() => []) };
    const service = new DecisionService(undefined, {
      decisions: decisions as any, pendingDecisions: pendingDecisions as any, escalation: escalation as any, cardWriter: cardWriter as any,
    });
    const changed: any[] = [];
    service.subscribe(record => changed.push(record));

    await expect(service.list()).resolves.toEqual(inbox);
    expect(pendingDecisions.expireOpenDecisions).toHaveBeenCalledExactlyOnceWith(
      expect.any(String), expect.any(Number), { ids: [expired.id] },
    );
    expect(changed).toEqual([expired]);
    expect(pendingDecisions.answeredRoutedQuestionsWithoutDelivery).not.toHaveBeenCalled();
    expect(escalation.reconcile).not.toHaveBeenCalled();
    expect(cardWriter.replay).not.toHaveBeenCalled();
  });

  it('requeues a routed human answer whose settlement crashed before mailbox delivery', async() => {
    // risk: user communication — a process crash between answer settlement and durable mailbox insertion must not strand the asker.
    let stored: any = {
      id: 'crash-window-answer', conversationId: 'child-thread', channel: 'sulla-desktop', title: 'Choose?', kind: 'question',
      status: 'answered', attention: 'answered', createdAt: 1, expiresAt: 10,
      answeredBy: { kind: 'human' }, answers: [{ question: 'Which?', selected: ['A'] }],
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }],
      payload: { answerRoute: 'inbox', askerJobId: 'asker-job', askerTaskIndex: '0' },
      route: { authority: 'any', holderIndex: 0, chain: [{ threadId: 'parent-thread', channel: 'sulla-desktop', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' }, { threadId: 'root', channel: 'sulla-desktop', agentId: 'human', kind: 'human' }], history: [] },
    };
    const asker = { jobId: 'asker-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'parked', threadId: 'child-thread' };
    const wake = { send: vi.fn(async() => true) };
    const jobMessages = { send: vi.fn(async() => true) };
    const pendingDecisions = {
      expireOpenDecisions: vi.fn(async() => []),
      answeredRoutedQuestionsWithoutDelivery: vi.fn(async() => [stored]),
      recordJobAnswer: vi.fn(async(record: any, answers: any[]) => {
        stored = { ...record, status: 'answered', attention: 'answered', answerDelivery: 'queued', answers };
        return stored;
      }),
      taskForThread: vi.fn(async(threadId: string) => threadId === asker.threadId ? asker : null),
      findById: vi.fn(async() => stored),
      openRoutedQuestions: vi.fn(async() => []),
      markJobAnswerDelivered: vi.fn(async(id: string) => {
        if (stored.id !== id || stored.answerDelivery !== 'queued') return false;
        stored = { ...stored, answerDelivery: 'delivered' };
        return true;
      }),
    };
    const handler = new LateDecisionAnswerHandler(pendingDecisions as any, wake, jobMessages);
    const service = new DecisionService(handler, { pendingDecisions: pendingDecisions as any, decisions: { listRecent: vi.fn() } as any });
    const changed: any[] = [];
    service.subscribe(record => changed.push(record));

    await service.reconcileExpired();

    expect(pendingDecisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).toHaveBeenCalledExactlyOnceWith('asker-job', 0, expect.stringContaining('Answer: A'));
    expect(wake.send).not.toHaveBeenCalled();
    expect(changed).toContainEqual(expect.objectContaining({ id: 'crash-window-answer', answerDelivery: 'delivered' }));
  });

  it('requires an actor and resolveAs settles the same waiting outcome with attribution', async() => {
    // risk: authorization — an implicit human actor would let a future agent answer be misattributed or bypass the caller path.
    let release!: () => void;
    const settling = new Promise<void>(resolve => { release = resolve });
    const decisions = { insert: vi.fn(async() => undefined), settle: vi.fn(async() => { await settling; return true }) };
    const pendingDecisions = { ancestry: vi.fn(async() => []), taskForThread: vi.fn(async() => null), findById: vi.fn(async() => undefined) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const { record, result } = await service.request({ kind: 'approval', title: 'Run?', toolName: 'write', conversationId: 'asker', channel: 'chat' }, 60_000);
    const response = { id: record.id, conversationId: record.conversationId, action: 'denied' as const };
    const actor = { kind: 'human' as const };

    await expect((service.resolve as any)({ ...response, id: 'missing' })).rejects.toThrow('decision actor is required');
    const first = service.resolveAs(actor, response);
    await vi.waitFor(() => expect(decisions.settle).toHaveBeenCalledOnce());
    await expect(service.resolveAs({ kind: 'human' }, response)).resolves.toMatchObject({ settled: false });
    release();
    await expect(first).resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'denied', answeredBy: actor });
    expect(decisions.settle).toHaveBeenCalledOnce();
  });

  it('does not announce an expiry when a durable publish approval already settled', async() => {
    // risk: irreversible side effects — a stale container timer must not tell an asker that an approved publish expired.
    let status = 'pending';
    const decisions = {
      insert: vi.fn(async() => undefined),
      expirePending: vi.fn(async() => {
        if (status !== 'pending') return undefined;
        status = 'expired';
        return { id: 'publish-decision', kind: 'approval', status: 'expired', payload: { filesPublishRequestId: 'publish-1' } } as any;
      }),
      settleDurablePublish: vi.fn(async() => { status = 'approved'; return true; }),
    };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: { ancestry: vi.fn(async() => []), openPublishApprovalsForFile: vi.fn(async() => []) } as any });
    const deliver = vi.fn(async() => true);
    const coordinator = new PublishApprovalCoordinator(service, { deliver }, { for: async() => 'Publish approved.' });
    coordinator.start();
    const { record } = await service.request({
      kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'thread-1', channel: 'channel-1',
      payload: { filesPublishRequestId: 'publish-1', fileId: 'file-1', versionId: 'version-1' },
    } as any, 60_000);
    const changed: any[] = [];
    service.subscribe(record => changed.push(record));

    await decisions.settleDurablePublish();
    await service.expire(record.id);

    expect(changed).toEqual([]);
    expect(deliver).not.toHaveBeenCalled();
    coordinator.dispose();
  });

  it('announces a normal pending-decision expiry exactly once', async() => {
    // risk: irreversible side effects — a genuinely expired publish must reach Files and its asker exactly once.
    const expired = { id: 'publish-decision', kind: 'approval', status: 'expired', payload: { filesPublishRequestId: 'publish-1' } } as any;
    const decisions = {
      insert: vi.fn(async() => undefined),
      expirePending: vi.fn(async() => expired),
    };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: { ancestry: vi.fn(async() => []), openPublishApprovalsForFile: vi.fn(async() => []) } as any });
    const deliver = vi.fn(async() => true);
    const coordinator = new PublishApprovalCoordinator(service, { deliver }, { for: async() => 'Publish expired.' });
    coordinator.start();
    const { record } = await service.request({
      kind: 'approval', title: 'Publish?', toolName: 'files_request_publish', conversationId: 'thread-1', channel: 'channel-1',
      payload: { filesPublishRequestId: 'publish-1', fileId: 'file-1', versionId: 'version-1' },
    } as any, 60_000);
    const changed: any[] = [];
    service.subscribe(next => changed.push(next));

    await service.expire(record.id);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledOnce());

    expect(changed).toEqual([expired]);
    expect(deliver).toHaveBeenCalledWith(expired, 'Publish expired.');
    coordinator.dispose();
  });
});

describe('generic approval waiters during worker shutdown', () => {
  it('expires the approval when its operation is aborted and rejects any later answer', async() => {
    // risk: irreversible side effects — a stopped operation must not be resumed by a stale approval after its waiter was cancelled.
    let stored: any;
    const decisions = {
      insert: vi.fn(async(record: any) => { stored = record }),
      expirePending: vi.fn(async(id: string) => {
        if (id !== stored?.id || !['pending', 'deferred'].includes(stored.status)) return undefined;
        stored = { ...stored, status: 'expired' };
        return stored;
      }),
      settle: vi.fn(async() => true),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => ['child-thread', 'root-thread']),
      findById: vi.fn(async() => stored),
    };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
    });
    const stopped = new AbortController();
    const { record, result } = await service.request({
      kind: 'approval', title: 'Run the task?', toolName: 'write', conversationId: 'child-thread', channel: 'worker',
    } as any, 60_000, stopped.signal);

    stopped.abort();
    await expect(result).resolves.toMatchObject({ status: 'expired' });
    await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: false });
    expect(stored.status).toBe('expired');
    expect(decisions.expirePending).toHaveBeenCalledOnce();
    expect(decisions.settle).not.toHaveBeenCalled();
  });
});

describe('a question whose asker stops waiting', () => {
  const question = {
    kind: 'question' as const, title: 'Color?', conversationId: 'thread-1', channel: 'sulla-desktop',
    questions: [{ question: 'Color?', options: [{ label: 'Blue' }] }],
  };

  // risk: user communication. Claude Code drops a silent tool call after 300 s; the
  // question stayed open, so a later answer settled a wait nobody read and was lost.
  it('expires when the waiting call is aborted, so a later answer is not swallowed', async() => {
    db.query.mockClear();
    const service = new DecisionService();
    const caller = new AbortController();
    const { record, result } = await service.request(question, 30 * 60_000, caller.signal);

    caller.abort();

    await expect(result).resolves.toMatchObject({ status: 'expired' });
    expect(db.query.mock.calls.some(([sql, params]) => /SET status = 'expired'/.test(sql) && params?.[0] === record.id)).toBe(true);
  });

});
