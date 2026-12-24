// SPDX-License-Identifier: GPL-2.0-or-later
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresAgentInboxRepository } from '../../app/Repositories/PostgresAgentInboxRepository';
import { HumanDecisionRepository } from '../../app/Repositories/HumanDecisionRepository';
import { AgentParentLifecycleWakePolicy } from '../../app/Services/AgentParentLifecycleWakePolicy';
import { up as createAgentInboxMigration } from '../../database/migrations/0150_create_agent_inbox';
import { up as addOrgInboxKindMigration } from '../../database/migrations/0161_add_org_agent_inbox_kind';
import { up as createConsumedInputsMigration } from '../../database/migrations/0190_create_consumed_input_registry';
import { AgentInbox } from '../../services/AgentInbox';
import { LateDecisionAnswerHandler } from '../../services/LateDecisionAnswerHandler';
import { PendingDecisionRepository } from '../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../Support/TestDatabase';

import type { DecisionRecord } from '@pkg/shared/decisions';
const dbDescribe = TestDatabase.available() ? describe : describe.skip;
dbDescribe('Human request durable records and exact-target answer delivery', () => {
  const db = new TestDatabase();
  const decisions = new PendingDecisionRepository({ query: (sql, params) => db.query(sql, params) as any });
  const inbox = new PostgresAgentInboxRepository({ select: (sql: string, params: any[]) => db.query(sql, params), run: (sql: string, params: any[]) => db.query(sql, params) } as any);
  const question = (id: string, conversationId: string, extra: any = {}): DecisionRecord => ({ id, conversationId, kind: 'question', title: 'Keep this request', channel: 'shared-channel', status: 'expired', attention: 'active', createdAt: 1, expiresAt: 2, questions: [{ question: 'Choose?', options: [{ label: 'A' }] }], ...extra });
  async function insert(record: DecisionRecord) { await db.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)', [record.id, 'fixture', record.status, JSON.stringify(record)]) }
  beforeAll(async() => { await db.initialize() });
  afterAll(async() => { await db.dispose() });
  it('loads every old active request plus a paged history, isolated from other chats', async() => {
    await insert(question('old-active', 'history-root'));
    for (let n = 0; n < 130; n++) await insert(question(`past-${ n }`, 'history-root', { status: 'answered', attention: 'answered', createdAt: n + 10 }));
    await insert(question('other', 'unrelated-root'));
    const first = await decisions.listForConversation('history-root');
    expect(first.some(record => record.id === 'old-active')).toBe(true); expect(first).toHaveLength(101); expect(first.some(record => record.id === 'other')).toBe(false);
    const oldest = first.filter(record => record.status === 'answered').sort((a, b) => a.createdAt - b.createdAt)[0];
    const next = await decisions.listForConversation('history-root', { at: oldest.createdAt, id: oldest.id });
    expect(next).toHaveLength(30); expect(new Set([...first, ...next].map(record => record.id)).size).toBe(131);
  });
  it('keeps proven child ancestry after completed jobs are pruned', async() => {
    await db.query(`INSERT INTO agent_jobs(job_id,status,task_count,parent_thread_id,tasks) VALUES('lineage','completed',1,'parent-root',$1::jsonb)`, [JSON.stringify([{ threadId: 'child-thread', status: 'completed' }])]);
    expect(await decisions.ancestry('child-thread')).toEqual(expect.arrayContaining(['child-thread', 'parent-root']));
    await insert(question('old-child', 'child-thread')); await decisions.preserveAncestry('parent-root');
    await db.query("DELETE FROM agent_jobs WHERE job_id='lineage'");
    expect((await decisions.listForConversation('parent-root')).map(record => record.id)).toContain('old-child');
    expect((await decisions.listForConversation('unrelated-root')).map(record => record.id)).not.toContain('old-child');
  });
  it('commits answer and one stable inbox entry together even with no legacy payload object', async() => {
    const record = question('late-a', 'answer-a'); await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES('identity-conversation','answer-a','codex-luna-worker','chat')");
    await db.query("INSERT INTO conversation_history(id,thread_id,agent_id,type,last_active_at) VALUES('obsolete-conversation','answer-a','obsolete-agent','chat','2000-01-01'),('unknown-conversation','answer-a',NULL,'chat',NOW()+interval '1 hour')");
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    expect(await decisions.queueLateAnswer(record, answers, 'Original answer')).toMatchObject({ attention: 'answered', answerDelivery: 'queued', answers });
    expect(await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['B'] }], 'Changed answer')).toBeUndefined();
    expect(await db.query("SELECT body,receiver_agent_id FROM agent_inbox_messages WHERE message_id='decision-answer:late-a'")).toEqual([{ body: 'Original answer', receiver_agent_id: 'codex-luna-worker' }]);
    const transcript = await db.query("SELECT id,conversation_id,role,content,kind,payload FROM conversation_messages WHERE id='answer-a:user_decision-answer:late-a'");
    const canonicalHeader = await db.query("SELECT id FROM conversation_history WHERE (thread_id='answer-a' OR id='answer-a') AND deleted_at IS NULL ORDER BY (type='chat') DESC,(source IS DISTINCT FROM 'thread-placeholder') DESC,last_active_at DESC NULLS LAST LIMIT 1");
    expect(transcript).toMatchObject([{ id: 'answer-a:user_decision-answer:late-a', conversation_id: canonicalHeader[0].id, role: 'user', content: 'Original answer', kind: 'user', payload: { id: 'user_decision-answer:late-a', kind: 'user', text: 'Original answer' } }]);
    expect(await db.query('SELECT message_count FROM conversation_history WHERE id=$1', [canonicalHeader[0].id])).toEqual([{ message_count: 1 }]);
    expect((await decisions.findById('late-a'))?.answers).toEqual(answers);
    const queued = (await decisions.findById('late-a'))!;
    const inputs = [{ id: 'decision-answer:late-a', attempt: queued.answerAttempt! }];
    expect(await decisions.startAnswers(inputs, 'wrong-thread')).toEqual([]);
    expect(await decisions.startAnswers(inputs, 'answer-a')).toEqual(['decision-answer:late-a']);
    expect((await decisions.findById('late-a'))?.answerDelivery).toBe('processing');
    await decisions.finishAnswers([{ ...inputs[0], attempt: 'forged' }], 'answer-a', true);
    expect((await decisions.findById('late-a'))?.answerDelivery).toBe('processing');
    await decisions.finishAnswers(inputs, 'answer-a', true);
    expect((await decisions.findById('late-a'))?.answerDelivery).toBe('delivered');
  });
  it('routes an ordinary human answer to the selected visible origin, not a newer hidden history row', async() => {
    // risk: durable user communication — a hidden history row for the same thread must not divert a human answer from its visible chat.
    const record = question('actor-specific-human-answer', 'actor-specific-origin-thread'); await insert(record);
    await db.query(`INSERT INTO conversation_history(id,thread_id,agent_id,type,hidden,last_active_at) VALUES
      ('actor-specific-origin-thread','actor-specific-origin-thread','origin-agent','chat',FALSE,'2000-01-01'),
      ('actor-specific-hidden-chat','actor-specific-origin-thread','hidden-agent','chat',TRUE,NOW()+interval '1 hour')`);
    const body = 'I choose the visible origin.';

    const saved = await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], body);

    expect(saved).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued' });
    expect(await db.query('SELECT receiver_agent_id,body FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([
      { receiver_agent_id: 'origin-agent', body },
    ]);
    expect(await db.query('SELECT id,conversation_id,role,content FROM conversation_messages WHERE id=$1', [
      `${ record.conversationId }:user_decision-answer:${ record.id }`,
    ])).toEqual([{
      id: `${ record.conversationId }:user_decision-answer:${ record.id }`,
      conversation_id: record.conversationId,
      role: 'user',
      content: body,
    }]);
    expect(await db.query('SELECT id,message_count FROM conversation_history WHERE id=ANY($1::text[]) ORDER BY id', [
      ['actor-specific-hidden-chat', 'actor-specific-origin-thread'],
    ])).toEqual([
      { id: 'actor-specific-hidden-chat', message_count: 0 },
      { id: 'actor-specific-origin-thread', message_count: 1 },
    ]);
  });
  it('uses only visible same-thread metadata when the selected transcript origin has no receiver', async() => {
    // risk: durable user communication — missing recipient metadata must not route to a hidden or unrelated agent.
    const record = question('actor-specific-human-fallback', 'actor-specific-fallback-thread'); await insert(record);
    await db.query(`INSERT INTO conversation_history(id,thread_id,agent_id,type,hidden,last_active_at) VALUES
      ('actor-specific-fallback-thread','actor-specific-fallback-thread',NULL,'chat',FALSE,NOW()+interval '3 hours'),
      ('actor-specific-fallback-visible','actor-specific-fallback-thread','fallback-agent','chat',FALSE,NOW()-interval '1 hour'),
      ('actor-specific-fallback-hidden','actor-specific-fallback-thread','hidden-agent','chat',TRUE,NOW()+interval '4 hours'),
      ('actor-specific-fallback-unrelated','another-thread','unrelated-agent','chat',FALSE,NOW()+interval '5 hours')`);
    const body = 'I choose the fallback recipient.';

    const saved = await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], body);

    expect(saved).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued' });
    expect(await db.query('SELECT receiver_agent_id,body FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([
      { receiver_agent_id: 'fallback-agent', body },
    ]);
    expect(await db.query('SELECT id,conversation_id,role,content FROM conversation_messages WHERE id=$1', [
      `${ record.conversationId }:user_decision-answer:${ record.id }`,
    ])).toEqual([{
      id: `${ record.conversationId }:user_decision-answer:${ record.id }`,
      conversation_id: record.conversationId,
      role: 'user',
      content: body,
    }]);
    expect(await db.query('SELECT id,message_count FROM conversation_history WHERE id=ANY($1::text[]) ORDER BY id', [[
      'actor-specific-fallback-hidden', 'actor-specific-fallback-thread', 'actor-specific-fallback-unrelated', 'actor-specific-fallback-visible',
    ]])).toEqual([
      { id: 'actor-specific-fallback-hidden', message_count: 0 },
      { id: 'actor-specific-fallback-thread', message_count: 1 },
      { id: 'actor-specific-fallback-unrelated', message_count: 0 },
      { id: 'actor-specific-fallback-visible', message_count: 0 },
    ]);
  });
  it('accepts a restarted legacy pending question through the real late-answer handler exactly once', async() => {
    // risk: durable user communication — old question cards without answerRoute metadata must survive restart and retries without duplicate transcript or wakes.
    const record = question('legacy-pending-answer', 'legacy-pending-thread', { status: 'pending', attention: 'active' });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES('legacy-pending-chat','legacy-pending-thread','legacy-agent','chat')");
    const send = vi.fn(async() => true);
    const handler = new LateDecisionAnswerHandler(decisions, { send });
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const,
      answers: [{ question: 'Choose?', selected: ['A'] }] };

    await expect(handler.handle(record, response)).resolves.toMatchObject({ settled: true, late: true });
    await expect(handler.handle(record, response)).resolves.toMatchObject({ settled: true, late: true });

    const saved = await decisions.findById(record.id);
    expect(saved).toMatchObject({ status: 'answered', answeredBy: { kind: 'human' }, answerDelivery: 'queued', answers: response.answers });
    expect(await db.query("SELECT id,conversation_id,role,content FROM conversation_messages WHERE id='legacy-pending-thread:user_decision-answer:legacy-pending-answer'")).toEqual([
      expect.objectContaining({ id: 'legacy-pending-thread:user_decision-answer:legacy-pending-answer', conversation_id: 'legacy-pending-chat', role: 'user',
        content: expect.stringContaining('Answer: A') }),
    ]);
    expect(await db.query("SELECT message_id,receiver_thread_id FROM agent_inbox_messages WHERE message_id='decision-answer:legacy-pending-answer'")).toEqual([
      { message_id: 'decision-answer:legacy-pending-answer', receiver_thread_id: 'legacy-pending-thread' },
    ]);
    expect(send).toHaveBeenCalledExactlyOnceWith('shared-channel', expect.objectContaining({
      type: 'decision_answer_queued', id: 'decision-follow-up:legacy-pending-answer',
    }));
  });
  it('saves and wakes an exact-thread answer even when the asking chat header is gone', async() => {
    // risk: liveness and data loss — answering cannot depend on a visible chat tab/header; the durable thread mailbox must still wake its asker.
    const record = question('missing-origin-answer', 'missing-origin-thread', { status: 'expired' });
    await insert(record);
    const send = vi.fn(async() => true);
    const queue = vi.spyOn(decisions, 'queueLateAnswer');
    const handler = new LateDecisionAnswerHandler(decisions, { send });

    await expect(handler.handle(record, { id: record.id, conversationId: record.conversationId, action: 'answered',
      answers: [{ question: 'Choose?', selected: ['A'] }] })).resolves.toMatchObject({ settled: true, late: true });

    expect(queue).toHaveBeenCalledExactlyOnceWith(record, [{ question: 'Choose?', selected: ['A'] }], expect.stringContaining('Answer: A'));
    expect(send).toHaveBeenCalledExactlyOnceWith(record.channel, {
      type: 'decision_answer_queued', id: `decision-follow-up:${ record.id }`, data: { decisionId: record.id },
    });
    expect(await decisions.findById(record.id)).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued' });
    expect(await db.query('SELECT message_id,receiver_thread_id,kind,body FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([
      expect.objectContaining({ message_id: `decision-answer:${ record.id }`, receiver_thread_id: record.conversationId, kind: 'human', body: expect.stringContaining('Answer: A') }),
    ]);
    expect(await db.query('SELECT id FROM conversation_history WHERE id=$1 OR thread_id=$1', [record.conversationId])).toEqual([]);
  });
  it('retains a stopped delegated answer without depending on a placeholder chat header', async() => {
    // risk: durable answer delivery — a stopped asker keeps its answer, but the job mailbox must not falsely report a wake.
    const record = question('closed-placeholder-answer', 'closed-placeholder-thread', {
      status: 'expired',
      payload: { askerJobId: 'closed-placeholder-job', askerTaskIndex: '0' },
      requestedBy: { agentId: 'worker', jobId: 'closed-placeholder-job', taskIndex: 0 },
    });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type,hidden,source) VALUES('closed-placeholder-thread','closed-placeholder-thread','chat',TRUE,'thread-placeholder')");
    await db.query(`INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES
      ('closed-placeholder-job','stopped',1,'[{"threadId":"closed-placeholder-thread","agentId":"worker","status":"stopped"}]'::jsonb)`);
    const send = vi.fn(async() => true);
    const jobMessages = { send: vi.fn(async() => false) };
    const routedHandler = new LateDecisionAnswerHandler(decisions, { send }, jobMessages);
    await expect(routedHandler.handle(record, { id: record.id, conversationId: record.conversationId, action: 'answered',
      answers: [{ question: 'Choose?', selected: ['A'] }] })).resolves.toMatchObject({
      settled: true,
    });

    expect(await decisions.findById(record.id)).toMatchObject({ status: 'answered', answerDelivery: 'unavailable', answers: [{ question: 'Choose?', selected: ['A'] }] });
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it('binds transcript JSON text parameters on PostgreSQL and preserves single exact-thread answer delivery across retry', async() => {
    // risk: durable answer delivery; a type-inference failure must not strand the decision or write into another chat.
    const record = question('sql-binding-regression', 'sql-binding-origin-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record);
    await db.query(`INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES
      ('sql-binding-origin-chat','sql-binding-origin-thread','account-manager','chat'),
      ('sql-binding-other-chat','sql-binding-other-thread','unrelated-agent','chat')`);

    const answers = [{ question: 'Choose?', selected: ['B'] }];
    const body = 'I choose option B.';
    let capturedSql = '';
    let capturedParams: unknown[] = [];
    const capturingRepository = new PendingDecisionRepository({
      query: async(sql: string, params: unknown[] = []) => {
        capturedSql = sql;
        capturedParams = params;
        return [];
      },
    } as any);
    await capturingRepository.queueLateAnswer(record, answers, body);
    expect(capturedSql).toContain("jsonb_build_object('id',$16::text,'kind','user','text',$5::text");
    expect(capturedParams).toHaveLength(16);

    // Reconstruct the pre-hotfix SQL without changing any other binding or query semantics. The transcript-id CASE also
    // casts $16 now, which would let Postgres infer its type; point those arms at the text parameter $15 so $16 is
    // only used untyped inside jsonb_build_object, exactly like the old statement.
    const originalSql = capturedSql
      .replaceAll(":' || $16::text", ":' || $15::text")
      .replace("'id',$16::text,'kind','user','text',$5::text", "'id',$16,'kind','user','text',$5");
    expect(originalSql).not.toContain('$16::text');
    expect(originalSql).not.toBe(capturedSql);
    const baselineError = await db.query(originalSql, capturedParams).then(() => undefined, error => error as { code?: string; message?: string });
    expect(baselineError).toMatchObject({ code: '42P18' });
    expect(baselineError?.message).toContain('parameter $16');
    expect(await db.query('SELECT status FROM human_decisions WHERE id=$1', [record.id])).toEqual([{ status: 'pending' }]);

    const first = await decisions.queueLateAnswer(record, answers, body);
    expect(first).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued', answers });
    await db.query(`UPDATE human_decisions SET record = jsonb_set(
      jsonb_set(record,'{answerDelivery}',to_jsonb('interrupted'::text)),
      '{attention}',to_jsonb('active'::text)) WHERE id=$1`, [record.id]);
    const retry = await decisions.queueLateAnswer(record, answers, body);
    expect(retry).toMatchObject({ status: 'answered', attention: 'answered', answerDelivery: 'queued', answers });

    const transcriptId = `${ record.conversationId }:user_decision-answer:${ record.id }`;
    const transcript = await db.query('SELECT id,conversation_id,role,content,payload FROM conversation_messages WHERE id=$1', [transcriptId]);
    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({
      id: transcriptId,
      conversation_id: 'sql-binding-origin-chat',
      role: 'user',
      content: body,
      payload: { id: `user_decision-answer:${ record.id }`, kind: 'user', text: body },
    });
    expect(await db.query("SELECT count(*)::int AS count FROM conversation_messages WHERE id=$1 OR payload->>'id'=$2", [transcriptId, `user_decision-answer:${ record.id }`])).toEqual([{ count: 1 }]);
    expect(await db.query('SELECT message_count FROM conversation_history WHERE id=$1', ['sql-binding-origin-chat'])).toEqual([{ message_count: 1 }]);
    expect(await db.query('SELECT message_count FROM conversation_history WHERE id=$1', ['sql-binding-other-chat'])).toEqual([{ message_count: 0 }]);
    expect(await db.query('SELECT message_id,receiver_thread_id,body FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([
      { message_id: `decision-answer:${ record.id }`, receiver_thread_id: record.conversationId, body },
    ]);
    expect(await db.query('SELECT count(*)::int AS count FROM agent_inbox_messages WHERE message_id=$1 AND receiver_thread_id=$2', [`decision-answer:${ record.id }`, record.conversationId])).toEqual([{ count: 1 }]);
    expect(await db.query('SELECT id FROM conversation_messages WHERE conversation_id=$1', ['sql-binding-other-chat'])).toEqual([]);
  });
  it('delivers a non-holder ancestor answer to the exact asker task and preserves first-answer-wins', async() => {
    // risk: authorization and delivery — any persisted ancestor may answer, but a competing answer cannot replace the winner.
    const jobId = 'sql-binding-asker-job';
    const record = question('sql-binding-authority', 'sql-binding-agent-thread', {
      status: 'pending',
      payload: { answerRoute: 'inbox', askerJobId: jobId, askerTaskIndex: '0' },
      route: {
        authority: 'any',
        chain: [
          { threadId: 'sql-binding-authorized-holder', channel: 'chat', agentId: 'manager', jobId: 'manager-job', taskIndex: 0, kind: 'agent' },
          { threadId: 'sql-binding-root-ancestor', channel: 'chat', agentId: 'product-owner', jobId: 'root-job', taskIndex: 0, kind: 'agent' },
          { threadId: 'sql-binding-root', channel: 'chat', agentId: 'human', kind: 'human' },
        ],
        holderIndex: 0,
        holderSince: 1,
        history: [],
      },
    });
    await insert(record);
    await db.query('INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES($1,\'running\',1,$2::jsonb)',
      [jobId, JSON.stringify([{ threadId: record.conversationId, status: 'parked' }])]);
    await db.query(`INSERT INTO agent_job_tasks(job_id,task_index,task_status,thread_id,agent_id)
      VALUES($1,0,'parked',$2,'worker') ON CONFLICT(job_id,task_index) DO UPDATE
      SET task_status=EXCLUDED.task_status,thread_id=EXCLUDED.thread_id,agent_id=EXCLUDED.agent_id`, [jobId, record.conversationId]);
    const jobMessages = { send: vi.fn(async() => true) };
    const answerer = { kind: 'agent' as const, agentId: 'product-owner', label: 'Product Owner', threadId: 'sql-binding-root-ancestor' };
    const handler = new LateDecisionAnswerHandler(decisions, { send: vi.fn(async() => true) }, jobMessages);
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const,
      answers: [{ question: 'Choose?', selected: ['A'] }] };

    await expect(handler.handle({ ...record, answeredBy: answerer }, response)).resolves.toMatchObject({ settled: true });
    const answered = await decisions.findById(record.id);
    expect(answered).toMatchObject({ status: 'answered', answerDelivery: 'delivered', answeredBy: answerer, answers: response.answers });
    expect(jobMessages.send).toHaveBeenCalledExactlyOnceWith(jobId, 0, expect.any(String));
    await expect(handler.handle({ ...record, answeredBy: { kind: 'agent', threadId: 'sql-binding-authorized-holder' } }, response))
      .resolves.toMatchObject({ settled: false });
    expect(jobMessages.send).toHaveBeenCalledOnce();
    expect(await db.query("SELECT id FROM conversation_history WHERE type='chat' AND (id=$1 OR thread_id=$1)", [record.conversationId])).toEqual([]);
  });
  it('rejects a different thread and an approval at the ordinary question-answer write boundary', async() => {
    // risk: permissions/tenant isolation — a stale card cannot write into another thread or downgrade an approval into a question answer.
    const record = question('answer-boundary-guards', 'answer-boundary-origin', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('answer-boundary-chat','answer-boundary-origin','chat'),('answer-boundary-other','answer-boundary-other-thread','chat')");
    const answers = [{ question: 'Choose?', selected: ['A'] }];

    await expect(decisions.queueLateAnswer({ ...record, conversationId: 'answer-boundary-other-thread' }, answers, 'Wrong thread')).resolves.toBeUndefined();
    const approval = { ...record, id: 'answer-boundary-approval', kind: 'approval' as const, payload: { answerRoute: 'inbox' } };
    await insert(approval);
    await expect(decisions.queueLateAnswer(approval, answers, 'Approval as answer')).resolves.toBeUndefined();
    expect(await db.query("SELECT status,record->>'answerDelivery' AS delivery FROM human_decisions WHERE id=ANY($1::text[]) ORDER BY id", [
      ['answer-boundary-approval', record.id],
    ])).toEqual([
      { status: 'pending', delivery: null }, { status: 'pending', delivery: null },
    ]);
    expect(await db.query("SELECT message_id FROM agent_inbox_messages WHERE message_id=ANY($1::text[])", [
      ['decision-answer:answer-boundary-approval', 'decision-answer:answer-boundary-guards'],
    ])).toEqual([]);
  });
  it('retains an answer for a completed asker without requiring a chat header or pretending it was delivered', async() => {
    // risk: data accuracy and liveness — save the exact decision but never misroute it to an absent chat or claim a terminal task was woken.
    const jobId = 'closed-answer-job';
    const record = question('closed-answer', 'stopped-thread', { payload: { askerJobId: jobId, askerTaskIndex: '0' } });
    await insert(record);
    await db.query('INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES($1,\'completed\',1,$2::jsonb)',
      [jobId, JSON.stringify([{ threadId: record.conversationId, status: 'completed' }])]);
    const chatSender = { send: vi.fn(async() => true) };
    const jobMessages = { send: vi.fn(async() => true) };
    const handler = new LateDecisionAnswerHandler(decisions, chatSender, jobMessages);
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const,
      answers: [{ question: 'Choose?', selected: ['A'] }] };

    await expect(handler.handle({ ...record, answeredBy: { kind: 'human' } }, response))
      .resolves.toMatchObject({ settled: true, reason: expect.stringContaining('finished or stopped') });
    expect(await decisions.findById(record.id)).toMatchObject({ status: 'answered', answerDelivery: 'unavailable', answers: response.answers });
    expect(jobMessages.send).not.toHaveBeenCalled();
    expect(chatSender.send).not.toHaveBeenCalled();
    expect(await decisions.pendingAnswerTargets()).not.toContainEqual({ channel: record.channel, threadId: record.conversationId });
    expect(await db.query('SELECT id FROM conversation_messages WHERE id=$1', [`${ record.conversationId }:user_decision-answer:${ record.id }`])).toEqual([]);
  });
  it('rechecks delegated-task eligibility at the durable claim boundary when Stop races a queued answer', async() => {
    const record = question('stop-race-answer', 'stop-race-thread', { payload: { askerJobId: 'stop-race-job', askerTaskIndex: '0' } });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('stop-race-chat','stop-race-thread','chat')");
    // Migration 0155 projects this tasks payload into agent_job_tasks automatically.
    await db.query("INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES('stop-race-job','running',1,'[{\"threadId\":\"stop-race-thread\",\"status\":\"running\"}]'::jsonb)");
    const saved = await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'Saved before stop');
    await db.query("UPDATE agent_jobs SET status='stopped' WHERE job_id='stop-race-job'");
    await db.query("UPDATE agent_job_tasks SET task_status='stopped' WHERE job_id='stop-race-job' AND task_index=0");

    const input = { id: 'decision-answer:stop-race-answer', attempt: saved!.answerAttempt! };
    expect(await decisions.startAnswers([input], 'stop-race-thread')).toEqual([]);
    expect(await decisions.markQuestionAnswerUnavailable(input.id.slice('decision-answer:'.length), input.attempt, 'stop-race-thread')).toBe(true);
    expect((await decisions.findById(record.id))?.answerDelivery).toBe('unavailable');
  });
  it('restores an abandoned answer without replaying it, and fences an explicit retry', async() => {
    const record = question('interrupted', 'interrupted-root'); await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('interrupted-chat','interrupted-root','chat')");
    const first = (await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'saved'))!;
    const old = [{ id: 'decision-answer:interrupted', attempt: first.answerAttempt! }];
    await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'old-owner');
    await decisions.startAnswers(old, record.conversationId);
    expect(await decisions.recoverInterruptedAnswers()).toEqual([]);
    await db.query("UPDATE agent_inbox_messages SET lease_expires_at=NOW()-interval '1 second' WHERE message_id=$1", [old[0].id]);
    expect(await decisions.recoverInterruptedAnswers([record.conversationId])).toEqual([]);
    expect(await decisions.recoverInterruptedAnswers()).toEqual([expect.objectContaining({ attention: 'active', answerDelivery: 'interrupted', answers: first.answers })]);
    expect((await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'new-owner')).entries).toEqual([]);
    const retry = (await decisions.queueLateAnswer(record, first.answers!, 'explicit retry'))!;
    expect(retry.answerAttempt).not.toBe(first.answerAttempt);
    expect(await db.query("SELECT COUNT(*)::int AS count FROM conversation_messages WHERE id='interrupted-root:user_decision-answer:interrupted'")).toEqual([{ count: 1 }]);
    expect(await db.query("SELECT message_count FROM conversation_history WHERE id='interrupted-chat'")).toEqual([{ message_count: 1 }]);
    await decisions.startAnswers([{ id: old[0].id, attempt: retry.answerAttempt! }], record.conversationId);
    await decisions.finishAnswers(old, record.conversationId, true);
    expect((await decisions.findById(record.id))?.answerDelivery).toBe('processing');
    await decisions.finishAnswers([{ id: old[0].id, attempt: retry.answerAttempt! }], record.conversationId, false);
    expect((await decisions.findById(record.id))?.attention).toBe('active');
  });
  it('keeps ordinary agent messages separate from human answer claims without dropping either', async() => {
    const target = { channel: 'mixed', threadId: 'mixed-thread' };
    for (const kind of ['peer', 'human'] as const) await inbox.enqueue({ target, envelope: { from: 'fixture', kind, body: kind, ids: { messageId: 'mixed-' + kind } } });
    const first = await inbox.claim(target, 'mixed-owner');
    expect(first.entries).toHaveLength(1);
    await inbox.acknowledge(first);
    const second = await inbox.claim(target, 'mixed-owner');
    expect(second.entries).toHaveLength(1);
    expect(new Set([...first.entries, ...second.entries].map(entry => entry.envelope.kind))).toEqual(new Set(['peer', 'human']));
    await inbox.acknowledge(second);
  });
  it('rolls back the decision if its matching inbox row cannot be stored', async() => {
    const record = question('bad-channel', 'failure-root', { channel: null }); await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('failure-chat','failure-root','chat')");
    await expect(decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'Cannot queue')).rejects.toThrow();
    expect((await decisions.findById(record.id))?.attention).toBe('active');
  });
  it('never claims human answers from another thread through a channel-wide mailbox read', async() => {
    for (const threadId of ['mail-a', 'mail-b']) await inbox.enqueue({ target: { channel: 'same', threadId }, envelope: { from: 'you', kind: 'human', body: threadId, ids: { messageId: 'decision-answer:' + threadId } } });
    expect((await inbox.claim({ channel: 'same' }, 'channel-reader')).entries).toHaveLength(0);
    const claim = await inbox.claim({ channel: 'same', threadId: 'mail-a' }, 'exact-a');
    expect(claim.entries.map(entry => entry.envelope.body)).toEqual(['mail-a']);
    const legacyClaim = await inbox.claim({ channel: 'same', threadId: 'mail-b', agentId: 'wrong-flush-agent' }, 'exact-b');
    expect(legacyClaim.entries.map(entry => entry.envelope.body)).toEqual(['mail-b']);
    expect(legacyClaim.entries[0].target.agentId).toBeUndefined();
    expect(await decisions.pendingAnswerTargets()).toEqual(expect.arrayContaining([{ channel: 'same', threadId: 'mail-a' }, { channel: 'same', threadId: 'mail-b' }]));
  });
  it('persists dismissal without granting an approval or changing its execution status', async() => {
    const approval = question('approval', 'approval-root', { kind: 'approval', status: 'pending', expiresAt: Date.now() + 100000 }); await insert(approval);
    expect(await decisions.dismiss('approval', 'wrong')).toBeUndefined();
    expect(await decisions.dismiss('approval', 'approval-root')).toMatchObject({ status: 'pending', attention: 'dismissed' });
    expect((await decisions.listForConversation('approval-root'))[0]).toMatchObject({ status: 'pending', attention: 'dismissed' });
  });
  it('preserves durable questions across expired deadlines and process sessions while approvals still expire', async() => {
    const persistent = question('persistent-pending', 'persistent-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    const legacy = question('legacy-pending', 'legacy-thread', { status: 'pending' });
    const approval = question('expired-approval', 'approval-thread', { kind: 'approval', status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(persistent); await insert(legacy); await insert(approval);
    const repo = new HumanDecisionRepository({ query: (sql, params) => db.query(sql, params) as any });
    await repo.expireForeignOrOverdue('new-process-session', Date.now());
    expect(await decisions.findById(persistent.id)).toMatchObject({ status: 'pending', attention: 'active' });
    expect(await decisions.hasPendingForConversation('persistent-thread')).toBe(true);
    expect(await decisions.findById(legacy.id)).toMatchObject({ status: 'expired' });
    expect(await decisions.findById(approval.id)).toMatchObject({ status: 'expired' });
    const afterRestart = new PendingDecisionRepository({ query: (sql, params) => db.query(sql, params) as any });
    expect((await afterRestart.findOpenQuestion(persistent))?.id).toBe(persistent.id);
  });
  it('finds only the exact original open question, including one whose answer is queued', async() => {
    const record = question('persistent-identity', 'identity-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('identity-chat','identity-thread','chat')");
    expect((await decisions.findOpenQuestion(record))?.id).toBe(record.id);
    expect(await decisions.findOpenQuestion({ ...record, conversationId: 'another-thread' })).toBeUndefined();
    expect(await decisions.findOpenQuestion({ ...record, questions: [{ question: 'Changed context?', options: [{ label: 'A' }] }] })).toBeUndefined();
    await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'Saved A');
    expect((await decisions.findOpenQuestion(record))?.id).toBe(record.id);
    expect(await decisions.hasPendingForConversation('identity-thread')).toBe(false);
  });
  it('queues concurrent answers once and replays the saved receipt after restart without interrupting the active receiver', async() => {
    const record = question('persistent-delivery', 'delivery-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES('persistent-delivery-owner','delivery-thread','account-manager','chat')");
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const saved = await Promise.all(Array.from({ length: 5 }, () => decisions.queueLateAnswer(record, answers, 'Choose?: A')));
    expect(saved.filter(Boolean)).toHaveLength(1);
    expect((await decisions.findById(record.id))?.answers).toEqual(answers);
    expect(await db.query("SELECT COUNT(*)::int AS count FROM conversation_messages WHERE id='delivery-thread:user_decision-answer:persistent-delivery'")).toEqual([{ count: 1 }]);
    expect(await db.query("SELECT message_count FROM conversation_history WHERE id='persistent-delivery-owner'")).toEqual([{ message_count: 1 }]);
    const rows = await db.query("SELECT count(*)::int AS count FROM agent_inbox_messages WHERE message_id='decision-answer:persistent-delivery'");
    expect(rows[0].count).toBe(1);
    let running = true; const seen: string[] = [];
    // A new delivery object reads the pre-existing durable message, as after a restart.
    const afterRestart = new AgentInbox(inbox, {
      isRunning: () => running,
      wake: async(target, _body, entries) => {
        const inputs = entries.map(entry => ({ id: entry.envelope.ids.messageId, attempt: String((entry.envelope.ids as any).answerAttempt) }));
        expect(target.threadId).toBe('delivery-thread'); expect(entries[0].target.agentId).toBe('account-manager');
        expect(await decisions.startAnswers(inputs, target.threadId!)).toHaveLength(1);
        seen.push(entries[0].envelope.body);
        await decisions.finishAnswers(inputs, target.threadId!, true);
        return 'accepted';
      },
    });
    expect(await afterRestart.flush({ channel: record.channel, threadId: record.conversationId })).toBe(0);
    expect(seen).toHaveLength(0); running = false;
    expect(await afterRestart.flush({ channel: record.channel, threadId: record.conversationId })).toBe(1);
    expect(await afterRestart.flush({ channel: record.channel, threadId: record.conversationId })).toBe(0);
    expect(seen).toEqual(['Choose?: A']);
    expect(await decisions.findById(record.id)).toMatchObject({ answers, answerDelivery: 'delivered', attention: 'answered' });
    expect(await decisions.findOpenQuestion(record)).toBeUndefined();
  });
  it('keeps an explicitly dismissed durable question closed without recording an answer', async() => {
    const record = question('persistent-dismissed', 'dismissed-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record); await decisions.dismiss(record.id, record.conversationId);
    expect(await decisions.findOpenQuestion(record)).toBeUndefined();
    expect(await decisions.hasPendingForConversation(record.conversationId)).toBe(false);
    expect(await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'A')).toBeUndefined();
    expect((await decisions.findById(record.id))?.answers).toBeUndefined();
  });

  it('admits a normally completed delegated asker as a fresh ordinary turn at the durable claim boundary', async() => {
    const record = question('completed-answer', 'completed-thread', { payload: { askerJobId: 'completed-job', askerTaskIndex: '0' } });
    await insert(record);
    await db.query("INSERT INTO conversation_history(id,thread_id,type) VALUES('completed-chat','completed-thread','chat')");
    // Migration 0155 projects this tasks payload into agent_job_tasks automatically.
    await db.query("INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES('completed-job','running',1,'[{\"threadId\":\"completed-thread\",\"status\":\"running\"}]'::jsonb)");
    const saved = await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'Saved answer');
    await db.query("UPDATE agent_jobs SET status='completed' WHERE job_id='completed-job'");
    await db.query("UPDATE agent_job_tasks SET task_status='completed' WHERE job_id='completed-job' AND task_index=0");

    const input = { id: 'decision-answer:completed-answer', attempt: saved!.answerAttempt! };
    expect(await decisions.startAnswers([input], 'completed-thread')).toEqual([input.id]);
    await decisions.finishAnswers([input], 'completed-thread', true);
    expect((await decisions.findById(record.id))?.answerDelivery).toBe('delivered');
  });

  it('delivers a queued decision answer behind an older blocked parent-lifecycle notice while another decision remains pending', async() => {
    // risk: primary HOL deadlock — answering card #2 while card #1 is still pending must reach answerDelivery='delivered' instead of stalling behind a blocked parent-lifecycle notice.
    const threadId = 'hol-two-cards-thread';
    const card1 = question('hol-card-1', threadId, { status: 'pending', payload: { answerRoute: 'inbox' } });
    const card2 = question('hol-card-2', threadId, { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(card1);
    await insert(card2);
    await db.query("INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES('hol-two-cards-chat',$1,'coding-manager','chat')", [threadId]);

    const target = { channel: card2.channel!, threadId };
    const lifecycleId = 'parent-lifecycle:hol-two-cards';
    await inbox.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child blocked', ids: { messageId: lifecycleId, threadId, parentLifecycleNotice: true } },
    });
    await db.query("UPDATE agent_inbox_messages SET created_at = NOW() - interval '60 seconds' WHERE message_id = $1", [lifecycleId]);

    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const saved = await decisions.queueLateAnswer(card2, answers, 'Choose?: A');
    expect(saved?.answerDelivery).toBe('queued');
    expect(await decisions.hasPendingForConversation(threadId)).toBe(true);

    const wakePolicy = new AgentParentLifecycleWakePolicy(
      { findByTaskThread: async() => undefined },
      { hasPendingDecision: id => decisions.hasPendingForConversation(id) },
    );
    const wokenIds: string[][] = [];
    const agentInbox = new AgentInbox(inbox, {
      isRunning: () => false,
      canWake: async(entryTarget, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true)
        ? wakePolicy.canWake(entryTarget.threadId!)
        : true,
      wake: async(wakeTarget, _body, entries) => {
        wokenIds.push(entries.map(entry => entry.envelope.ids.messageId));
        if (entries.every(entry => entry.envelope.kind === 'human')) {
          const inputs = entries.map(entry => ({ id: entry.envelope.ids.messageId, attempt: String((entry.envelope.ids as any).answerAttempt) }));
          expect(await decisions.startAnswers(inputs, wakeTarget.threadId!)).toEqual([`decision-answer:${ card2.id }`]);
          await decisions.finishAnswers(inputs, wakeTarget.threadId!, true);
        }
        return 'accepted';
      },
    });

    expect(await agentInbox.flush(target)).toBe(1);
    expect(wokenIds).toEqual([[`decision-answer:${ card2.id }`]]);
    expect(await decisions.findById(card2.id)).toMatchObject({ answerDelivery: 'delivered', attention: 'answered', answers });
    const [lifecycleAfterAnswer] = await db.query<{ delivered_at: unknown; lease_owner: string | null }>(
      'SELECT delivered_at, lease_owner FROM agent_inbox_messages WHERE message_id=$1', [lifecycleId]);
    expect(lifecycleAfterAnswer).toEqual({ delivered_at: null, lease_owner: null });

    await decisions.dismiss(card1.id, threadId);
    expect(await decisions.hasPendingForConversation(threadId)).toBe(false);
    expect(await agentInbox.replayLifecyclePending()).toBe(1);
    expect(wokenIds).toEqual([[`decision-answer:${ card2.id }`], [lifecycleId]]);
    const [lifecycleAfterUnblock] = await db.query<{ delivered_at: unknown }>(
      'SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1', [lifecycleId]);
    expect(lifecycleAfterUnblock.delivered_at).not.toBeNull();
  });

});

describe('Decision answer delivery behind blocked parent-lifecycle notice (PGlite)', () => {
  let pglite: PGlite;
  let decisions: PendingDecisionRepository;
  let inbox: PostgresAgentInboxRepository;

  beforeAll(async() => {
    pglite = new PGlite();
    await pglite.exec(`
      CREATE TABLE conversation_history (
        id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, agent_id TEXT, hidden BOOLEAN DEFAULT FALSE,
        source TEXT, deleted_at TIMESTAMPTZ, last_active_at TIMESTAMPTZ DEFAULT now(),
        message_count INTEGER DEFAULT 0, last_message_preview TEXT, thread_state JSONB, tags TEXT[] NOT NULL DEFAULT '{}'
      );
      CREATE TABLE human_decisions (
        id TEXT PRIMARY KEY, session_id TEXT, status TEXT NOT NULL, record JSONB NOT NULL, updated_at TIMESTAMPTZ DEFAULT now()
      );
      CREATE TABLE conversation_messages (
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
        kind TEXT NOT NULL, position INTEGER NOT NULL, payload JSONB, created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL, tags TEXT[] NOT NULL DEFAULT '{}'
      );
      CREATE TABLE agent_jobs (
        job_id TEXT PRIMARY KEY, status TEXT NOT NULL, task_count INTEGER NOT NULL DEFAULT 0,
        parent_thread_id TEXT, parent_channel TEXT, visibility TEXT, tasks JSONB NOT NULL DEFAULT '[]'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE TABLE agent_job_tasks (
        job_id TEXT NOT NULL, task_index INTEGER NOT NULL, thread_id TEXT, task_status TEXT,
        label TEXT, agent_id TEXT, visibility TEXT, PRIMARY KEY (job_id, task_index)
      );
    `);
    await pglite.exec(createAgentInboxMigration);
    await pglite.exec(addOrgInboxKindMigration);
    await pglite.exec(createConsumedInputsMigration);
    const query = async<T>(sql: string, params?: unknown[]) => (await pglite.query(sql, params)).rows as T[];
    decisions = new PendingDecisionRepository({ query });
    inbox = new PostgresAgentInboxRepository({
      select: (sql: string, params?: unknown[]) => query(sql, params),
      run: (sql: string, params?: unknown[]) => query(sql, params),
    } as any);
  });

  afterAll(async() => {
    await pglite.close();
  });

  it('transitions a queued decision answer to delivered behind an older blocked lifecycle notice, then drains the lifecycle notice after unblock', async() => {
    // risk: end-to-end real SQL repro of decision answer HOL deadlock without external Postgres.
    const threadId = 'pglite-two-cards-thread';
    const card = (id: string): DecisionRecord => ({
      id, conversationId: threadId, kind: 'question', title: `Question ${ id }`, channel: 'shared-channel',
      status: 'pending', attention: 'active', createdAt: 1, expiresAt: Date.now() + 60_000,
      questions: [{ question: 'Choose?', options: [{ label: 'A' }] }],
      payload: { answerRoute: 'inbox' },
    });
    const card1 = card('pglite-card-1');
    const card2 = card('pglite-card-2');
    for (const record of [card1, card2]) {
      await pglite.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)',
        [record.id, 'fixture', record.status, JSON.stringify(record)]);
    }
    await pglite.query("INSERT INTO conversation_history(id,thread_id,agent_id,type) VALUES('pglite-chat',$1,'coding-manager','chat')", [threadId]);

    const target = { channel: 'shared-channel', threadId };
    const lifecycleId = 'parent-lifecycle:pglite-two-cards';
    await inbox.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child blocked', ids: { messageId: lifecycleId, threadId, parentLifecycleNotice: true } },
    });
    await pglite.query("UPDATE agent_inbox_messages SET created_at = NOW() - interval '60 seconds' WHERE message_id = $1", [lifecycleId]);

    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const saved = await decisions.queueLateAnswer(card2, answers, 'Choose?: A');
    expect(saved?.answerDelivery).toBe('queued');
    expect(await decisions.hasPendingForConversation(threadId)).toBe(true);

    const wakePolicy = new AgentParentLifecycleWakePolicy(
      { findByTaskThread: async() => undefined },
      { hasPendingDecision: id => decisions.hasPendingForConversation(id) },
    );
    const woken: string[][] = [];
    const agentInbox = new AgentInbox(inbox, {
      isRunning: () => false,
      canWake: async(entryTarget, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true)
        ? wakePolicy.canWake(entryTarget.threadId!)
        : true,
      wake: async(wakeTarget, _body, entries) => {
        woken.push(entries.map(entry => entry.envelope.ids.messageId));
        if (entries.every(entry => entry.envelope.kind === 'human')) {
          const inputs = entries.map(entry => ({ id: entry.envelope.ids.messageId, attempt: String((entry.envelope.ids as any).answerAttempt) }));
          expect(await decisions.startAnswers(inputs, wakeTarget.threadId!)).toEqual([`decision-answer:${ card2.id }`]);
          await decisions.finishAnswers(inputs, wakeTarget.threadId!, true);
        }
        return 'accepted';
      },
    });

    expect(await agentInbox.flush(target)).toBe(1);
    expect(woken).toEqual([[`decision-answer:${ card2.id }`]]);
    expect(await decisions.findById(card2.id)).toMatchObject({ answerDelivery: 'delivered', attention: 'answered', answers });
    const lifecycleBefore = (await pglite.query<{ delivered_at: unknown; lease_owner: string | null }>(
      'SELECT delivered_at, lease_owner FROM agent_inbox_messages WHERE message_id = $1', [lifecycleId])).rows[0];
    expect(lifecycleBefore).toEqual({ delivered_at: null, lease_owner: null });

    await decisions.dismiss(card1.id, threadId);
    expect(await decisions.hasPendingForConversation(threadId)).toBe(false);
    expect(await agentInbox.replayLifecyclePending()).toBe(1);
    expect(woken).toEqual([[`decision-answer:${ card2.id }`], [lifecycleId]]);
    const lifecycleAfter = (await pglite.query<{ delivered_at: unknown }>(
      'SELECT delivered_at FROM agent_inbox_messages WHERE message_id = $1', [lifecycleId])).rows[0];
    expect(lifecycleAfter.delivered_at).not.toBeNull();
  });
});
