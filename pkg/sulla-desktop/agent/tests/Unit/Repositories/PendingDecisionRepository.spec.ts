// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PendingDecisionRepository } from '../../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../../Support/TestDatabase';

import type { DecisionRecord } from '@pkg/shared/decisions';

describe('PendingDecisionRepository', () => {
  it('selects spawn mode and parent job id for escalation route decisions', async() => {
    // risk: authorization — omitted persisted route fields can send a decision to a blocked sync-spawn parent or misclassify a pruned parent as a root chat.
    const task = { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', spawnMode: 'sync', parentJobId: 'missing-parent-job' };
    const query = vi.fn(async() => [task]);
    const repository = new PendingDecisionRepository({ query });

    await expect(repository.taskForThread('child-thread')).resolves.toMatchObject(task);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain(`task.value->>'spawnMode' AS "spawnMode"`);
    expect(sql).toContain('j.parent_job_id AS "parentJobId"');
    expect(params).toEqual(['child-thread']);
  });

  it('reuses the pending Decide approval for a Files publish request', async() => {
    // risk: irreversible side effects — retrying publication must not create duplicate human approvals.
    const record = { id:'decision-1', kind:'approval', status:'pending' } as any;
    const calls: unknown[][] = [];
    const repository = new PendingDecisionRepository({ query: async(_sql, params = []) => { calls.push(params); return [{ record }] } });
    await expect(repository.findApproval('session-1', 'filesPublishRequestId', 'request-1', 123)).resolves.toBe(record);
    expect(calls).toEqual([['session-1', 'filesPublishRequestId', 'request-1', 123]]);
  });

  it('loads a child-thread approval from the root transcript using persisted ancestry', async() => {
    // risk: authorization — a root-chat card must resolve the decision owned by its exact child, not drop it or title-match another thread.
    const record = {
      id: 'child-approval', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'],
      kind: 'approval', status: 'pending',
    } as any;
    const query = vi.fn(async(sql: string, params: unknown[] = []) =>
      sql.includes("COALESCE(record->'relatedConversationIds'") && params[0] === 'root-thread' && Array.isArray(params[1]) && params[1].includes('child-approval')
        ? [{ record }] : []);
    const repository = new PendingDecisionRepository({ query });

    await expect(repository.listTranscriptDecisions('root-thread', ['child-approval'])).resolves.toEqual([record]);
    expect(query).toHaveBeenCalledWith(expect.stringContaining("COALESCE(record->'relatedConversationIds'"), ['root-thread', ['child-approval']]);
  });

  it('loads bounded past descendant decisions by exact root ancestry without changing Files history', async() => {
    // risk: consent integrity — old descendant outcomes must return after reload without pulling unrelated chats or Files-publish history.
    const record = { id: 'old-child-decision', conversationId: 'child-thread', relatedConversationIds: ['child-thread', 'root-thread'], kind: 'approval', status: 'approved' } as any;
    const query = vi.fn(async() => [{ record }]);
    const repository = new PendingDecisionRepository({ query });

    await expect(repository.listDescendantTranscriptHistory('root-thread', 5_000)).resolves.toEqual([record]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("record->>'conversationId'<>$1");
    expect(sql).toContain("COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1");
    expect(sql).toContain("NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NULL");
    expect(sql).toContain('ORDER BY (record->>\'createdAt\')::bigint DESC,id DESC LIMIT $2');
    expect(params?.[0]).toBe('root-thread');
    expect(params?.[1]).toBe(1_000);
  });

  it('expires durable Files approvals and returns the changed decision for subscribers', async() => {
    // risk: irreversible side effects — a publish approval that expires after restart must transition to expired so Files rejects it.
    const expired = { id: 'files-expired', kind: 'approval', status: 'expired', payload: { filesPublishRequestId: 'request-1' } } as any;
    const query = vi.fn(async() => [{ record: expired }]);
    const repository = new PendingDecisionRepository({ query });

    await expect(repository.expireOpenDecisions('new-session', 500)).resolves.toEqual([expired]);
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NOT NULL");
    expect(sql).toContain('RETURNING record');
    expect(params).toEqual(['new-session', 500]);
  });

  it('includes system decision envelopes in every durable answer-mailbox claim and recovery filter', async() => {
    // risk: user communication — a parent answer must survive retries and process recovery without being treated as a human keyboard answer.
    const queries: string[] = [];
    const repository = new PendingDecisionRepository({ query: async(sql) => { queries.push(sql); return [] } });
    await repository.pendingAnswerTargets();
    await repository.startAnswers([{ id: 'decision-answer:q', attempt: 'attempt' }], 'asker');
    await repository.finishAnswers([{ id: 'decision-answer:q', attempt: 'attempt' }], 'asker', true);
    await repository.recoverInterruptedAnswers();
    expect(queries).toHaveLength(4);
    expect(queries.every(sql => sql.includes("kind IN ('human','decision')"))).toBe(true);
  });

  it('stores a non-human answer as a named system decision envelope, never as you/human', async() => {
    // risk: identity integrity — an agent's answer must not be laundered into human keyboard input.
    const record = { id: 'question-agent-answer', conversationId: 'chat', channel: 'sulla-desktop', kind: 'question', status: 'pending', answeredBy: { kind: 'agent', agentId: 'coding-manager', label: 'Coding Manager' } } as any;
    const query = vi.fn(async() => [{ record }]);
    const repository = new PendingDecisionRepository({ query });
    await repository.queueLateAnswer(record, [{ question: 'Color?', selected: ['Blue'] }], '[Decision answered by Coding Manager]\nPick a color\nColor?: Blue');
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("SELECT $4,record->>'channel',record->>'conversationId',$9,$10");
    expect(params?.[8]).toBe('system:decision');
    expect(params?.[9]).toBe('decision');
    expect(params?.[4]).toBe('[Decision answered by Coding Manager]\nPick a color\nColor?: Blue');
    expect(JSON.parse(String(params?.[7]))).toEqual(record.answeredBy);
    expect(sql).not.toContain("'you','human'");
  });

  it('requires persisted any-authority and the current holder for every agent late-answer write', async() => {
    // risk: authorization — route-less legacy questions remain human-only even if a caller reaches the repository directly.
    const record = { id: 'legacy-agent-answer', conversationId: 'chat', channel: 'sulla-desktop', kind: 'question', status: 'expired',
      answeredBy: { kind: 'agent', threadId: 'parent-thread' } } as any;
    const query = vi.fn(async() => []);
    const repository = new PendingDecisionRepository({ query });
    await repository.queueLateAnswer(record, [{ question: 'Color?', selected: ['Blue'] }], 'Parent answer');
    await repository.recordJobAnswer(record, [{ question: 'Color?', selected: ['Blue'] }]);

    expect(query).toHaveBeenCalledTimes(2);
    const [chatSql] = query.mock.calls[0];
    const [jobSql] = query.mock.calls[1];
    expect(chatSql).toContain("$8::jsonb->>'kind'='human'");
    expect(chatSql).toContain('$11::integer IS NOT NULL');
    expect(jobSql).toContain("$3::jsonb->>'kind'='human'");
    expect(jobSql).toContain('$5::integer IS NOT NULL');
  });

  it('admits one human retry of an answered row whose delivery was interrupted', async() => {
    // risk: data accuracy — the retry CAS matches only an active, interrupted, answered row and the same update closes it.
    const query = vi.fn(async() => []);
    await new PendingDecisionRepository({ query }).queueLateAnswer({ id: 'd', conversationId: 'c', status: 'answered', answeredBy: { kind: 'human' } } as any,
      [{ question: 'Q', selected: ['A'] }], 'retry');
    const [sql] = query.mock.calls[0] as unknown as [string];
    expect(sql).toContain("status='answered' AND record->>'answerDelivery'='interrupted' AND record->>'attention'='active' AND $8::jsonb->>'kind'='human'");
    expect(sql).toContain("jsonb_build_object('attention','answered','answerDelivery','queued'");
  });

  it('marks a successfully sent delegated answer delivered only while queued', async() => {
    // risk: user communication — a successful job-mailbox send must not leave a permanently queued decision receipt.
    const query = vi.fn(async() => [{ id: 'decision-1' }]);
    const repository = new PendingDecisionRepository({ query });
    await expect(repository.markJobAnswerDelivered('decision-1')).resolves.toBe(true);
    expect(query).toHaveBeenCalledOnce();
    const [sql, params] = query.mock.calls[0];
    expect(sql).toContain("jsonb_set(record,'{answerDelivery}','\"delivered\"')");
    expect(sql).toContain("record->>'answerDelivery'='queued'");
    expect(params).toEqual(['decision-1']);
  });
});

const databaseDescribe = TestDatabase.available() ? describe : describe.skip;
databaseDescribe('PendingDecisionRepository human override delivery against PostgreSQL', () => {
  const database = new TestDatabase();
  const repository = new PendingDecisionRepository({ query: (sql, params) => database.query(sql, params) as any });

  beforeAll(async() => { await database.initialize() });
  afterAll(async() => { await database.dispose() });

  it('reuses only the original generation or a genuinely ordinary question in the same thread', async() => {
    // risk: custody — a later generation or ordinary chat must not inherit another generation's queued answer.
    const threadId = randomUUID();
    const input = { conversationId: threadId, channel: 'chat', title: 'Pick one',
      questions: [{ question: 'Which?', options: [{ label: 'A' }] }] };
    const generationOne = { jobId: 'reuse-job', taskIndex: 0, threadId, generation: 1 };
    const generationTwo = { ...generationOne, generation: 2 };
    const insert = async(overrides: Partial<DecisionRecord>) => {
      const record: DecisionRecord = {
        ...input, id: randomUUID(), kind: 'question', status: 'pending', attention: 'active',
        createdAt: 1, expiresAt: 1_000_000, payload: { answerRoute: 'inbox' }, ...overrides,
      };
      await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
        [record.id, 'reuse-session', record.status, JSON.stringify(record)]);
      return record.id;
    };

    const first = await insert({ askerCustody: generationOne, status: 'answered', attention: 'answered', answerDelivery: 'queued' });
    await insert({ createdAt: 2, payload: { answerRoute: 'inbox', askerJobId: generationOne.jobId, askerTaskIndex: '0' } });
    expect(await repository.findOpenQuestion({ ...input, askerCustody: generationTwo })).toBeUndefined();
    expect(await repository.findOpenQuestion(input)).toBeUndefined();

    const second = await insert({ createdAt: 3, askerCustody: generationTwo });
    const ordinary = await insert({ createdAt: 4 });
    expect((await repository.findOpenQuestion({ ...input, askerCustody: generationOne }))?.id).toBe(first);
    expect((await repository.findOpenQuestion({ ...input, askerCustody: generationTwo }))?.id).toBe(second);
    expect((await repository.findOpenQuestion(input))?.id).toBe(ordinary);
  });

  it('queues the asker delivery after the human has settled the routed question', async() => {
    // risk: user communication — the PostgreSQL predicate must permit one durable delivery after the answer CAS already marked attention answered.
    const record: DecisionRecord = {
      id: 'human-override-postgres', conversationId: 'human-override-asker', channel: 'chat', title: 'Which option?',
      kind: 'question', status: 'pending', attention: 'active', createdAt: 1, expiresAt: 1_000_000,
      payload: { answerRoute: 'inbox', askerJobId: 'asker-job', askerTaskIndex: '2' },
      questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      route: { authority: 'any', chain: [
        { threadId: 'parent-thread', channel: 'chat', agentId: 'manager', jobId: 'parent-job', taskIndex: 0, kind: 'agent' },
        { threadId: 'root-thread', channel: 'chat', agentId: 'human', kind: 'human' },
      ], holderIndex: 0, holderSince: 1, history: [] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
      [record.id, 'human-override-session', record.status, JSON.stringify(record)]);
    const answers = [{ question: 'Which?', selected: ['A'] }];
    const history = [{ threadId: 'root-thread', agentId: 'human', action: 'answered' as const, at: 2 }];

    expect(await repository.settleAs(record.id, 0, { kind: 'human' }, 'answered', {
      status: 'answered', attention: 'answered', answeredBy: { kind: 'human' }, answers,
    }, history)).toBe(true);
    const settled = await repository.findById(record.id);
    expect(settled).toMatchObject({ status: 'answered', attention: 'answered', answeredBy: { kind: 'human' }, answers });
    expect(settled?.answerDelivery).toBeUndefined();

    await expect(repository.recordJobAnswer(settled!, answers)).resolves.toMatchObject({
      status: 'answered', attention: 'answered', answerDelivery: 'queued', answeredBy: { kind: 'human' }, answers,
    });
  });

  it('re-queues an interrupted answered row exactly once for a human retry', async() => {
    // risk: data accuracy — a recovered-as-interrupted answer can be retried once; a concurrent second retry must not double-deliver.
    const id = `interrupted-retry-${ randomUUID() }`;
    const record: DecisionRecord = {
      id, conversationId: `interrupted-chat-${ id }`, channel: 'chat', title: 'Which?', kind: 'question', status: 'answered', attention: 'active',
      answerDelivery: 'interrupted', createdAt: 1, expiresAt: 10, settledAt: 2, answeredBy: { kind: 'human' }, answers: [{ question: 'Which?', selected: ['A'] }],
      payload: { answerRoute: 'inbox' }, questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }],
      route: { authority: 'any', holderIndex: 0, holderSince: 1, chain: [
        { threadId: 'parent', channel: 'chat', agentId: 'manager', kind: 'agent' },
        { threadId: 'root', channel: 'chat', agentId: 'human', kind: 'human' },
      ], history: [{ threadId: 'root', agentId: 'human', action: 'answered', at: 2 }] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)', [id, 'retry-session', 'answered', JSON.stringify(record)]);
    const answers = record.answers!;
    await expect(repository.queueLateAnswer(record, [{ question: 'Which?', selected: ['B'] }], 'edited answer')).resolves.toBeUndefined();
    await expect(repository.findById(id)).resolves.toMatchObject(record);

    const [first, second] = await Promise.all([
      repository.queueLateAnswer(record, answers, 'retry one'),
      repository.queueLateAnswer(record, answers, 'retry two'),
    ]);

    expect([first, second].filter(Boolean)).toHaveLength(1);
    await expect(repository.findById(id)).resolves.toMatchObject({ ...record, attention: 'answered', answerDelivery: 'queued' });
    const inbox = await database.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1 AND delivered_at IS NULL', [`decision-answer:${ id }`]);
    expect(inbox).toHaveLength(1);
    await expect(repository.queueLateAnswer(record, answers, 'retry three')).resolves.toBeUndefined();
  });

  it('recovers only answered routed questions whose mailbox delivery was never queued', async() => {
    // risk: user communication — startup recovery must target the exact crash window and leave already-queued answers alone.
    const id = 'routed-answer-recovery';
    const record: DecisionRecord = {
      id, conversationId: 'recovery-asker', channel: 'chat', title: 'Which?', kind: 'question', status: 'answered', attention: 'answered',
      createdAt: 1, expiresAt: 10, answeredBy: { kind: 'human' }, answers: [{ question: 'Which?', selected: ['A'] }],
      route: { authority: 'any', holderIndex: 0, holderSince: 1, chain: [
        { threadId: 'parent', channel: 'chat', agentId: 'manager', kind: 'agent' },
        { threadId: 'root', channel: 'chat', agentId: 'human', kind: 'human' },
      ], history: [] },
    };
    await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
      [id, 'answer-recovery-session', 'answered', JSON.stringify(record)]);

    await expect(repository.answeredRoutedQuestionsWithoutDelivery()).resolves.toEqual([expect.objectContaining({ id })]);
    await database.query("UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','\"queued\"') WHERE id=$1", [id]);
    await expect(repository.answeredRoutedQuestionsWithoutDelivery()).resolves.toEqual([]);
  });

  it('returns only settled descendant history in stable order and preserves Files publish behavior', async() => {
    // risk: data accuracy — root history must use exact ancestry, omit live actions and Files-publish records, and preserve settled outcomes.
    const prefix = `descendant-history-${randomUUID()}`;
    const now = Date.now();
    const makeRecord = (suffix: string, input: Partial<DecisionRecord> & Pick<DecisionRecord, 'conversationId' | 'kind' | 'status' | 'createdAt'>): DecisionRecord => ({
      id: `${prefix}-${suffix}`, channel: 'worker', title: suffix, expiresAt: now + 60_000,
      relatedConversationIds: ['child-thread', 'root-history-thread'],
      ...input,
    } as DecisionRecord);
    const records = [
      makeRecord('latest-settled', { conversationId: 'child-thread', kind: 'approval', status: 'approved', attention: 'answered', createdAt: 30 }),
      makeRecord('dismissed-question', { conversationId: 'child-thread', kind: 'question', status: 'pending', attention: 'dismissed', createdAt: 25,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('task-true-question', { conversationId: 'child-thread', kind: 'question', status: 'answered', attention: 'answered', createdAt: 22,
        questions: [{ question: 'Finish sign-in?', task: true, command: 'example --sign-in', options: [{ label: 'Done' }] }],
        answers: [{ question: 'Finish sign-in?', selected: ['Done'] }] }),
      makeRecord('expired-approval', { conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active', createdAt: 20, expiresAt: now - 1 }),
      makeRecord('answered-question', { conversationId: 'child-thread', kind: 'question', status: 'answered', attention: 'answered', createdAt: 15,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('active-approval', { conversationId: 'child-thread', kind: 'approval', status: 'pending', attention: 'active', createdAt: 100 }),
      makeRecord('active-question', { conversationId: 'child-thread', kind: 'question', status: 'pending', attention: 'active', createdAt: 90,
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }] }),
      makeRecord('root-owned', { conversationId: 'root-history-thread', kind: 'approval', status: 'approved', createdAt: 40 }),
      makeRecord('unrelated', { conversationId: 'other-child', relatedConversationIds: ['other-child', 'other-root'], kind: 'approval', status: 'approved', createdAt: 80 }),
      makeRecord('files-publish', { conversationId: 'child-thread', kind: 'approval', status: 'approved', createdAt: 70,
        payload: { filesPublishRequestId: 'files-request' } }),
    ];
    const ids = records.map(record => record.id);

    try {
      for (const record of records) {
        await database.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
          [record.id, prefix, record.status, JSON.stringify(record)]);
      }

      const history = await repository.listDescendantTranscriptHistory('root-history-thread');
      expect(history.map(record => record.id)).toEqual([
        `${prefix}-latest-settled`, `${prefix}-dismissed-question`, `${prefix}-task-true-question`, `${prefix}-expired-approval`, `${prefix}-answered-question`,
      ]);
      expect(history.find(record => record.id === `${prefix}-task-true-question`)?.questions?.[0].task).toBe(true);
      const unrelatedRoot = await repository.listDescendantTranscriptHistory('other-root');
      expect(unrelatedRoot.map(record => record.id)).not.toContain(`${prefix}-task-true-question`);
    } finally {
      await database.query('DELETE FROM human_decisions WHERE id=ANY($1::text[])', [ids]);
    }
  });
});
