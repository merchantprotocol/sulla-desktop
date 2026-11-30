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
  it('constructs without touching the renderer WebSocket client', () => {
    // risk: availability — decision handling must not depend on the renderer; constructing it outside the renderer must not crash or load the bus.
    expect(() => new DecisionService()).not.toThrow();
    expect(busFactory).not.toHaveBeenCalled();
  });

  it('refuses an agent actor settling a Files publish approval', async() => {
    // risk: permissions — an agent or tool must never activate a Use Case without a human decision.
    const record = {
      id: 'human-only-publish', conversationId: 'child-thread', channel: 'chat-channel',
      kind: 'approval', status: 'pending', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      payload: { filesPublishRequestId: 'request-1', fileId: 'file-1', versionId: 'version-1' },
    } as any;
    const settleDurablePublish = vi.fn(async() => true);
    const service = new DecisionService(undefined, {
      decisions: { settleDurablePublish } as any,
      pendingDecisions: { findById: vi.fn(async() => record) } as any,
    });

    await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'agent', agentId: 'agent-1' }))
      .resolves.toMatchObject({ settled: false, reason: 'Only a human can settle a Files publish approval.' });
    expect(settleDurablePublish).not.toHaveBeenCalled();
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

  it('binds chat-card resolution to its persisted card chat while leaving Decide unscoped', async() => {
    // risk: permissions — a chat tab must not answer a decision whose card belongs to another chat; Decide remains the cross-chat inbox.
    const record = {
      id: 'chat-bound-publish', conversationId: 'hidden-agent', cardConversationId: 'owner-tab',
      relatedConversationIds: ['hidden-agent', 'owner-tab', 'root-chat'], channel: 'agent',
      kind: 'approval', status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      payload: { filesPublishRequestId: 'publish-bound' },
    } as any;
    let stored = record;
    const decisions = {
      settleDurablePublish: vi.fn(async(_id: string, _action: string, next: any) => { stored = next; return true }),
    };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: { findById: vi.fn(async(id: string) => id === stored.id ? stored : undefined) } as any,
    });
    const response = { id: record.id, conversationId: record.conversationId, action: 'approved' as const };

    await expect(service.resolve({ ...response, entryPoint: { kind: 'chat-card', chatConversationId: 'root-chat' } }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: false, reason: 'This request is not shown in this chat.' });
    expect(decisions.settleDurablePublish).not.toHaveBeenCalled();

    await expect(service.resolve({ ...response, entryPoint: { kind: 'chat-card', chatConversationId: 'owner-tab' } }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: true });
    expect(decisions.settleDurablePublish).toHaveBeenCalledOnce();

    const inboxRecord = { ...record, id: 'decide-anywhere', cardConversationId: 'owner-tab', status: 'pending' };
    stored = inboxRecord;
    await expect(service.resolve({ ...response, id: inboxRecord.id }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    expect(decisions.settleDurablePublish).toHaveBeenCalledTimes(2);
  });

  it('uses the documented root-most ancestry owner for a legacy chat-card resolve', async() => {
    // risk: permissions — old rows without cardConversationId remain answerable only from one reproducible owner chat.
    const record = {
      id: 'legacy-publish', conversationId: 'hidden-agent',
      relatedConversationIds: ['hidden-agent', 'visible-tab', 'root-chat'], channel: 'agent',
      kind: 'approval', status: 'pending', attention: 'active', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
      payload: { filesPublishRequestId: 'legacy-publish-request' },
    } as any;
    let stored = record;
    const decisions = {
      settleDurablePublish: vi.fn(async(_id: string, _action: string, next: any) => { stored = next; return true }),
    };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: { findById: vi.fn(async(id: string) => id === stored.id ? stored : undefined) } as any,
    });
    const response = { id: record.id, conversationId: record.conversationId, action: 'approved' as const };

    await expect(service.resolve({ ...response, entryPoint: { kind: 'chat-card', chatConversationId: 'visible-tab' } }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: false, reason: 'This request is not shown in this chat.' });
    await expect(service.resolve({ ...response, entryPoint: { kind: 'chat-card', chatConversationId: 'root-chat' } }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: true });
    expect(decisions.settleDurablePublish).toHaveBeenCalledOnce();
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
    };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
      escalation: { reconcile: vi.fn(async() => undefined) } as any,
    });
    const { record, result } = await service.request({
      kind: 'approval', title: 'Run the migration?', toolName: 'run_migration', conversationId: 'root-thread', channel: 'chat',
    } as any, 60_000);

    await expect(service.listForConversation('root-thread')).resolves.toEqual([record]);
    await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'approved' });
    expect(pendingDecisions.expireOpenDecisions).toHaveBeenCalledWith(expect.any(String), expect.any(Number));
    expect(decisions.expirePending).not.toHaveBeenCalled();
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
      parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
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

  it('marks a no-waiter generic approval unavailable instead of leaving a dead action', async() => {
    // risk: irreversible side effects — a stale projected button must never approve work after its specific operation has disappeared.
    const record = {
      id: 'approval-without-waiter', conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active',
      createdAt: Date.now(), expiresAt: Date.now() + 60_000, payload: { operation: 'publish' },
    } as any;
    let stored = record;
    const decisions = {
      expirePending: vi.fn(async(id: string) => {
        if (id !== stored.id || !['pending', 'deferred'].includes(stored.status)) return undefined;
        stored = { ...stored, status: 'expired' };
        return stored;
      }),
      settle: vi.fn(async() => true),
      settleDurablePublish: vi.fn(async() => true),
    };
    const pendingDecisions = { findById: vi.fn(async() => stored) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const changed: any[] = [];
    service.subscribe(next => changed.push(next));

    await expect(service.resolve({ id: record.id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: false, reason: 'Request is no longer waiting.' });
    expect(stored.status).toBe('expired');
    expect(decisions.expirePending).toHaveBeenCalledOnce();
    expect(decisions.settle).not.toHaveBeenCalled();
    expect(decisions.settleDurablePublish).not.toHaveBeenCalled();
    expect(changed).toEqual([expect.objectContaining({ id: record.id, status: 'expired' })]);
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

  it('keeps a live waiter through a concurrent transcript refresh while it is registering', async() => {
    // risk: irreversible side effects — an in-flight approval must not expire between persistence and waiter registration during renderer reload/concurrent read.
    let releaseNotify!: () => void;
    let notifyStarted!: () => void;
    const notifyGate = new Promise<void>(resolve => { releaseNotify = resolve });
    const notificationStarted = new Promise<void>(resolve => { notifyStarted = resolve });
    let stored: any;
    const decisions = {
      insert: vi.fn(async(record: any) => { stored = record; }),
      expireUnavailableApprovals: vi.fn(async(_session: string, ids: string[], waiterIds: string[]) => {
        if (stored && ids.includes(stored.id) && !waiterIds.includes(stored.id)) {
          stored = { ...stored, status: 'expired' };
          return [stored];
        }
        return [];
      }),
      settle: vi.fn(async(_id: string, _status: string, next: any) => { stored = next; return true; }),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => []),
      listTranscriptDecisions: vi.fn(async(_conversationId: string, ids: string[]) => stored && ids.includes(stored.id) ? [stored] : []),
    };
    const parentFyiNotifier = { notify: vi.fn(async() => { notifyStarted(); await notifyGate }) };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      parentFyiNotifier: parentFyiNotifier as any,
      escalation: { reconcile: vi.fn(async() => undefined) } as any,
    });
    const requesting = service.request({ kind: 'approval', title: 'Run?', toolName: 'write', conversationId: 'root-thread', channel: 'chat' }, 60_000);
    await notificationStarted;
    const id = stored.id;
    const listing = service.listTranscriptDecisions('root-thread', [id]);
    await Promise.resolve();
    expect(pendingDecisions.listTranscriptDecisions).toHaveBeenCalledOnce();
    expect(decisions.expireUnavailableApprovals).not.toHaveBeenCalled();

    releaseNotify();
    const { record, result } = await requesting;
    const rows = await listing;
    expect(rows).toEqual([record]);
    expect(decisions.expireUnavailableApprovals).toHaveBeenCalledWith(expect.any(String), [id], expect.arrayContaining([id]));
    await expect(service.resolve({ id, conversationId: record.conversationId, action: 'approved' }, { kind: 'human' })).resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'approved' });
  });

  it('emits expired persisted publish decisions during reconciliation', async() => {
    // risk: irreversible side effects — expiry discovered after restart must reach Files and the inline card as an event.
    const expired = { id: 'expired-publish', conversationId: 'child-thread', kind: 'approval', status: 'expired', payload: { filesPublishRequestId: 'request-1' } } as any;
    const pendingDecisions = { expireOpenDecisions: vi.fn(async() => [expired]) };
    const decisions = { listRecent: vi.fn(async() => [expired]) };
    const service = new DecisionService(undefined, { decisions: decisions as any, pendingDecisions: pendingDecisions as any });
    const changed: any[] = [];
    service.subscribe(record => changed.push(record));

    await expect(service.list()).resolves.toEqual([expired]);
    expect(pendingDecisions.expireOpenDecisions).toHaveBeenCalledWith(expect.any(String), expect.any(Number));
    expect(changed).toEqual([expired]);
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
    const jobMessages = { send: vi.fn(async() => true) };
    const pendingDecisions = {
      expireOpenDecisions: vi.fn(async() => []),
      answeredRoutedQuestionsWithoutDelivery: vi.fn(async() => [stored]),
      recordJobAnswer: vi.fn(async() => { stored = { ...stored, answerDelivery: 'queued' }; return stored }),
      taskForThread: vi.fn(async() => null),
      markJobAnswerDelivered: vi.fn(async() => { stored = { ...stored, answerDelivery: 'delivered' }; return true }),
      findById: vi.fn(async() => stored),
      openRoutedQuestions: vi.fn(async() => []),
    };
    const handler = new LateDecisionAnswerHandler(pendingDecisions as any, { find: vi.fn() }, { send: vi.fn() }, jobMessages);
    const service = new DecisionService(handler, { pendingDecisions: pendingDecisions as any, decisions: { listRecent: vi.fn() } as any });
    const changed: any[] = [];
    service.subscribe(record => changed.push(record));

    await service.reconcileExpired();

    expect(pendingDecisions.recordJobAnswer).toHaveBeenCalledOnce();
    expect(jobMessages.send).toHaveBeenCalledWith('asker-job', 0, expect.any(String));
    expect(pendingDecisions.markJobAnswerDelivered).toHaveBeenCalledWith('crash-window-answer');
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

  it('never lets a free-text answer settle an approval', async() => {
    // risk: permissions — answer text is valid only for questions and cannot authorize an approval action.
    let stored: any;
    const decisions = {
      insert: vi.fn(async(record: any) => { stored = record }),
      settle: vi.fn(async(_id: string, _status: string, next: any) => { stored = next; return true }),
    };
    const pendingDecisions = {
      ancestry: vi.fn(async() => ['root-chat']),
      findById: vi.fn(async(id: string) => id === stored?.id ? stored : undefined),
      taskForThread: vi.fn(async() => null),
    };
    const service = new DecisionService(undefined, {
      decisions: decisions as any,
      pendingDecisions: pendingDecisions as any,
      parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
      escalation: { reconcile: vi.fn(async() => undefined) } as any,
    });
    const { record, result } = await service.request({
      kind: 'approval', title: 'Allow write?', toolName: 'write', conversationId: 'root-chat', channel: 'chat',
    } as any, 60_000);

    await expect(service.resolveAs({ kind: 'human' }, {
      id: record.id, conversationId: record.conversationId, action: 'answered',
      answers: [{ question: 'Allow write?', selected: ['Yes, publish the secret'] }],
    })).rejects.toThrow('Choose approve or deny');
    expect(decisions.settle).not.toHaveBeenCalled();

    await expect(service.resolveAs({ kind: 'human' }, { id: record.id, conversationId: record.conversationId, action: 'denied' }))
      .resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'denied' });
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
      parentFyiNotifier: { notify: vi.fn(async() => undefined) } as any,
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

  // risk: data loss. Only the status was stored, so answers could not be recovered.
  it('saves the chosen answers with the decision', async() => {
    db.query.mockClear();
    const service = new DecisionService();
    const { record } = await service.request(question, 30 * 60_000);

    await service.resolve({ id: record.id, conversationId: 'thread-1', action: 'answered', answers: [{ question: 'Color?', selected: ['Blue'] }] }, { kind: 'human' });

    const update = db.query.mock.calls.find(([sql]) => /UPDATE human_decisions SET status = \$2, record = \$3::jsonb/.test(sql))!;
    const saved = JSON.parse(String(update[1]?.[2]));
    expect(saved.answers).toEqual([{ question: 'Color?', selected: ['Blue'] }]);
    expect(saved.route).toBeUndefined();
  });
});
