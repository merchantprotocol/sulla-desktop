// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { HumanDecisionRepository } from '../../../app/Repositories/HumanDecisionRepository';
import { DecisionRouteTransitionSqlBuilder, type DecisionSettlementStatus, type DecisionTransitionActor } from '../../../repositories/DecisionRouteTransitionSqlBuilder';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../../Support/TestDatabase';
import type { DecisionRecord, DecisionRouteHistoryEntry } from '@pkg/shared/decisions';

const postgresSuite = TestDatabase.available() ? describe : describe.skip;
const database = new TestDatabase();

postgresSuite('DecisionRouteTransition CAS with real Postgres', () => {
  let repository: PendingDecisionRepository;
  let approvals: HumanDecisionRepository;

  beforeAll(async() => {
    await database.initialize();
    repository = new PendingDecisionRepository(database as any);
    approvals = new HumanDecisionRepository(database as any);
  }, 60_000);

  afterAll(async() => database.dispose());

  const routedRecord = (id: string, kind: DecisionRecord['kind']): DecisionRecord => ({
    id, conversationId: 'asker-thread', channel: 'chat', title: 'Route this decision', kind,
    status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
    ...(kind === 'question' ? { questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] } : {}),
    route: {
      authority: 'any', holderIndex: 0, holderSince: 1, history: [],
      chain: [
        { threadId: 'parent-thread', channel: 'chat', agentId: 'parent', kind: 'agent' },
        { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' },
      ],
    },
  } as DecisionRecord);

  const insertRecord = async(kind: DecisionRecord['kind'], suffix: string): Promise<string> => {
    const id = `route-transition-${ suffix }-${ randomUUID() }`;
    const record = routedRecord(id, kind);
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [id, 'route-transition-test', record.status, JSON.stringify(record)]);
    return id;
  };

  const storedRecord = async(id: string): Promise<DecisionRecord> =>
    (await database.query<{ record: DecisionRecord }>('SELECT record FROM human_decisions WHERE id=$1', [id]))[0].record;

  // Story: Routed Decide items can be claimed by a verified ancestor, but never by an unrelated agent
  // Asked: 2026-12-10 · Source: Coding Manager brief for #3690
  // Catches: malformed or over-permissive claim SQL leaving routed questions and approvals unusable or unauthorized
  it('claims question and approval holders for an ancestor agent and refuses a non-ancestor', async() => {
    for (const [kind, transitions] of [['question', repository], ['approval', approvals]] as const) {
      const refusedId = await insertRecord(kind, `${ kind }-claim-refused`);
      await expect(transitions.claimHolder(refusedId, 0, { kind: 'agent', threadId: 'outsider-thread' },
        { deliveredAt: 2 })).resolves.toBe(false);
      expect((await storedRecord(refusedId)).route?.deliveredAt).toBeUndefined();

      const claimedId = await insertRecord(kind, `${ kind }-claim`);
      await expect(transitions.claimHolder(claimedId, 0, { kind: 'agent', threadId: 'parent-thread' },
        { deliveredAt: 3, holderSince: 3 })).resolves.toBe(true);
      expect((await storedRecord(claimedId)).route).toMatchObject({ deliveredAt: 3, holderSince: 3 });
    }
  });

  // Story: A routed question becomes terminal when its asking agent ends, so no ancestor can claim or advance it afterward
  // Asked: 2026-12-10 · Source: Coding Manager follow-up for #3706
  // Catches: route transitions reviving or moving an asker-ended question after expiry
  it('refuses claim and advance transitions for an asker-ended question', async() => {
    const id = await insertRecord('question', 'asker-ended-transition');
    await database.query(`UPDATE human_decisions SET status='expired',
      record=record || '{"status":"expired","expiredReason":"asker_ended"}'::jsonb WHERE id=$1`, [id]);

    await expect(repository.claimHolder(id, 0, { kind: 'agent', threadId: 'parent-thread' },
      { deliveredAt: 2 })).resolves.toBe(false);
    await expect(repository.advanceHolder(id, 0, { kind: 'agent', threadId: 'parent-thread' },
      { holderIndex: 1 }, { threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: 2 }))
      .resolves.toBe(false);
    expect((await storedRecord(id)).route).toMatchObject({ holderIndex: 0, history: [] });
  });

  // Story: A verified ancestor can pass a routed Decide item to the next holder without losing route history
  // Asked: 2026-12-10 · Source: Coding Manager brief for #3690
  // Catches: malformed advance SQL preventing question or approval escalation
  it('advances question and approval holders and appends the pass to route history', async() => {
    for (const [kind, transitions] of [['question', repository], ['approval', approvals]] as const) {
      const id = await insertRecord(kind, `${ kind }-advance`);
      await expect(transitions.advanceHolder(id, 0, { kind: 'agent', threadId: 'parent-thread' },
        { holderIndex: 1, holderSince: 4 }, { threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: 4 }))
        .resolves.toBe(true);
      expect((await storedRecord(id)).route).toMatchObject({ holderIndex: 1, holderSince: 4,
        history: [{ threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: 4 }] });
    }
  });

  // Story: Routed Decide items can be answered or approved by ancestors, expired by the system, or settled by the human
  // Asked: 2026-12-10 · Source: Coding Manager brief for #3690
  // Catches: malformed settlement SQL breaking agent answers/approvals, timer expiry, human settlement, or ancestor authorization
  it('settles both record kinds for their authorized actors and refuses an unrelated agent', async() => {
    const questionAgent = await insertRecord('question', 'question-agent-answer');
    await expect(repository.settleAs(questionAgent, 0, { kind: 'agent', threadId: 'parent-thread' }, 'answered',
      { attention: 'answered', answeredBy: { kind: 'agent', threadId: 'parent-thread' } })).resolves.toBe(true);
    expect(await storedRecord(questionAgent)).toMatchObject({ status: 'answered', attention: 'answered' });

    const approvalAgent = await insertRecord('approval', 'approval-agent-approve');
    await expect(approvals.settleAs(approvalAgent, 0, { kind: 'agent', threadId: 'parent-thread' }, 'approved',
      { answeredBy: { kind: 'agent', threadId: 'parent-thread' } })).resolves.toBe(true);
    expect(await storedRecord(approvalAgent)).toMatchObject({ status: 'approved' });

    for (const [kind, transitions] of [['question', repository], ['approval', approvals]] as const) {
      const systemId = await insertRecord(kind, `${ kind }-system-expire`);
      await expect(transitions.settleAs(systemId, 0, { kind: 'system', threadId: 'timer' }, 'expired',
        kind === 'question' ? { attention: 'dismissed' } : {})).resolves.toBe(true);
      expect(await storedRecord(systemId)).toMatchObject({ status: 'expired' });

      const humanId = await insertRecord(kind, `${ kind }-human-settle`);
      const humanStatus = kind === 'question' ? 'answered' : 'denied';
      await expect(transitions.settleAs(humanId, 0, { kind: 'human' }, humanStatus,
        kind === 'question' ? { attention: 'answered' } : {})).resolves.toBe(true);
      expect(await storedRecord(humanId)).toMatchObject({ status: humanStatus });

      const refusedId = await insertRecord(kind, `${ kind }-settle-refused`);
      const refusedStatus = kind === 'question' ? 'answered' : 'approved';
      await expect(transitions.settleAs(refusedId, 0, { kind: 'agent', threadId: 'outsider-thread' }, refusedStatus, {}))
        .resolves.toBe(false);
      expect(await storedRecord(refusedId)).toMatchObject({ status: 'pending' });
    }
  });

  // Story: Every route-transition SQL variant is valid PostgreSQL so a bracket typo cannot disable Decide
  // Asked: 2026-12-10 · Source: Coding Manager brief for #3690
  // Catches: syntax errors in any claim, advance, or settlement SQL generated for either record kind and actor
  it('executes every generated route-transition SQL variant against real Postgres', async() => {
    const builder = new DecisionRouteTransitionSqlBuilder();
    const actors: DecisionTransitionActor[] = [
      { kind: 'human' }, { kind: 'system', threadId: 'timer' }, { kind: 'agent', threadId: 'parent-thread' },
    ];
    const statuses: DecisionSettlementStatus[] = ['approved', 'denied', 'answered', 'deferred', 'expired'];
    const ids: string[] = [];

    try {
      for (const kind of ['question', 'approval'] as const) {
        for (const actor of actors) {
          for (const method of ['claimHolder', 'advanceHolder'] as const) {
            const id = await insertRecord(kind, `${ kind }-${ method }-${ actor.kind }`);
            ids.push(id);
            const query = method === 'claimHolder'
              ? builder.claimHolder(kind, id, 0, actor, { holderSince: 2 })
              : builder.advanceHolder(kind, id, 0, actor, { holderIndex: 1 },
                { threadId: 'parent-thread', agentId: 'parent', action: 'passed', at: 2 });
            await expect(database.query(query.sql, query.params)).resolves.toBeDefined();
          }
          for (const status of statuses) {
            const id = await insertRecord(kind, `${ kind }-settle-${ actor.kind }-${ status }`);
            ids.push(id);
            const query = builder.settleAs(kind, id, 0, actor, status, { status }, []);
            await expect(database.query(query.sql, query.params)).resolves.toBeDefined();
          }
        }
      }
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [ids]);
    }
  });

  it('lets exactly one human, holder, or expired-deadline transition win and retains prior history', async() => {
    // risk: authorization — a concurrent human click, current-parent answer and deadline sweep cannot double-settle one question.
    const id = `decision-cas-${ randomUUID() }`;
    const history: DecisionRouteHistoryEntry[] = [{ threadId: 'previous-thread', agentId: 'previous', action: 'passed', at: 2 }];
    const record: DecisionRecord = {
      id, conversationId: 'asker-thread', channel: 'chat', title: 'Pick one', kind: 'question',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: 9999,
      route: {
        authority: 'any',
        chain: [
          { threadId: 'parent-thread', channel: 'chat', agentId: 'parent', jobId: 'job-1', taskIndex: 0, kind: 'agent' },
          { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' },
        ],
        holderIndex: 0, holderSince: 1, holderDeadline: 100, history,
      },
    };

    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [id, 'decision-cas-test', record.status, JSON.stringify(record)]);

    const outcomes = await Promise.all([
      repository.settleAs(id, 0, { kind: 'human' }, 'answered', { attention: 'answered', answeredBy: { kind: 'human' } }),
      repository.settleAs(id, 0, { kind: 'agent', threadId: 'parent-thread' }, 'answered',
        { attention: 'answered', answeredBy: { kind: 'agent', threadId: 'parent-thread' } }, [
          { threadId: 'parent-thread', agentId: 'parent', action: 'answered', at: 3 },
        ]),
      repository.settleAs(id, 0, { kind: 'system', threadId: 'expiry-sweeper' }, 'expired', { attention: 'dismissed' }, [
        { threadId: 'parent-thread', agentId: 'parent', action: 'timeout', at: 4 },
      ]),
    ]);

    const [stored] = await database.query<{ record: DecisionRecord }>('SELECT record FROM human_decisions WHERE id=$1', [id]);
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(stored.record.route?.history[0]).toEqual(history[0]);
    expect(stored.record.route?.history.length).toBe(outcomes[0] ? 1 : 2);
  });

  it('accepts an ancestor agent approval on a human-only legacy route while preserving route-chain integrity', async() => {
    // risk: permissions — any persisted ancestor may approve a legacy human-labeled decision; an outsider cannot.
    const approvalId = `decision-agent-grant-${ randomUUID() }`;
    const route = () => ({
      authority: 'human' as const,
      chain: [
        { threadId: 'parent-thread', channel: 'chat', agentId: 'parent', jobId: 'parent-job', taskIndex: 0, kind: 'agent' as const },
        { threadId: 'grandparent-thread', channel: 'chat', agentId: 'grandparent', jobId: 'root-job', taskIndex: 0, kind: 'agent' as const },
        { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' as const },
      ],
      holderIndex: 0, holderSince: Date.now(), history: [],
    });
    const makeRecord = (id: string): DecisionRecord => ({
      id, conversationId: 'asker-thread', channel: 'chat', title: 'Publish this version?', kind: 'approval',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      route: route(),
    });
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb)',
      [approvalId, 'decision-cas-test', 'pending', JSON.stringify(makeRecord(approvalId))]);

    await expect(repository.settleAs(approvalId, 0, { kind: 'agent', threadId: 'outsider-thread' }, 'denied',
      { status: 'denied' } as any)).resolves.toBe(false);
    await expect(repository.settleAs(approvalId, 0, { kind: 'agent', threadId: 'grandparent-thread' }, 'approved',
      { status: 'approved', answeredBy: { kind: 'agent', threadId: 'grandparent-thread', agentId: 'grandparent' } } as any, [
        { threadId: 'grandparent-thread', agentId: 'grandparent', action: 'approved', at: Date.now() },
      ])).resolves.toBe(true);
    await expect(repository.settleAs(approvalId, 0, { kind: 'agent', threadId: 'parent-thread' }, 'denied',
      { status: 'denied' } as any)).resolves.toBe(false);
  });

  it('rejects agent answers through both late-delivery SQL paths when a legacy question has no route', async() => {
    // risk: authorization — an agent cannot answer a legacy or human-only question by bypassing the service through durable delivery.
    const chatId = `decision-late-chat-${ randomUUID() }`;
    const jobId = `decision-late-job-${ randomUUID() }`;
    const makeLegacyRecord = (id: string, conversationId: string): DecisionRecord => ({
      id, conversationId, channel: 'chat', title: 'Pick one', kind: 'question', status: 'expired', attention: 'active',
      createdAt: 1, expiresAt: 2, payload: { answerRoute: 'inbox' },
      questions: [{ question: 'Color?', options: [{ label: 'Blue' }] }],
      answeredBy: { kind: 'agent', threadId: 'parent-thread', agentId: 'parent' },
    });
    const chatRecord = makeLegacyRecord(chatId, 'late-chat-thread');
    const jobRecord = makeLegacyRecord(jobId, 'late-job-thread');
    await database.query('INSERT INTO human_decisions (id, session_id, status, record) VALUES ($1, $2, $3, $4::jsonb), ($5, $2, $3, $6::jsonb)',
      [chatId, 'decision-late-test', 'expired', JSON.stringify(chatRecord), jobId, JSON.stringify(jobRecord)]);
    await database.query('INSERT INTO conversation_history (id, thread_id, agent_id, type) VALUES ($1, $2, $3, $4)',
      [`history-${ chatId }`, chatRecord.conversationId, 'requester-agent', 'chat']);

    const answers = [{ question: 'Color?', selected: ['Blue'] }];
    await expect(repository.queueLateAnswer(chatRecord, answers, 'Parent answer')).resolves.toBeUndefined();
    await expect(repository.recordJobAnswer(jobRecord, answers)).resolves.toBeUndefined();
    const stored = await database.query<{ id: string; record: DecisionRecord }>(
      'SELECT id, record FROM human_decisions WHERE id IN ($1, $2) ORDER BY id', [chatId, jobId]);
    expect(stored).toHaveLength(2);
    expect(stored.every(row => row.record.attention === 'active' && row.record.answeredBy?.kind === 'agent')).toBe(true);
  });
});
