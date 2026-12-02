// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PostgresAgentInboxRepository } from '../../app/Repositories/PostgresAgentInboxRepository';
import { AgentTaskWaitRepository } from '../../app/Repositories/AgentTaskWaitRepository';
import { DecisionParentFyiNotifier } from '../../services/DecisionParentFyiNotifier';
import { HumanDecisionRepository } from '../../app/Repositories/HumanDecisionRepository';
import { DecisionService } from '../../services/DecisionService';
import { LateDecisionAnswerHandler } from '../../services/LateDecisionAnswerHandler';
import { AgentInbox } from '../../services/AgentInbox';
import { PendingDecisionRepository } from '../../repositories/PendingDecisionRepository';
import { TestDatabase } from '../Support/TestDatabase';

import type { DecisionRecord } from '@pkg/shared/decisions';
const dbDescribe = TestDatabase.available() ? describe : describe.skip;
dbDescribe('Human request durable records and exact-target answer delivery', () => {
  const db = new TestDatabase();
  const decisions = new PendingDecisionRepository({ query: (sql, params) => db.query(sql, params) as any, transaction: db.transaction.bind(db) });
  const inbox = new PostgresAgentInboxRepository({ select: (sql: string, params: any[]) => db.query(sql, params), run: (sql: string, params: any[]) => db.query(sql, params) } as any);
  const question = (id: string, conversationId: string, extra: any = {}): DecisionRecord => ({ id, conversationId, kind: 'question', title: 'Keep this request', channel: 'shared-channel', status: 'expired', attention: 'active', createdAt: 1, expiresAt: 2, questions: [{ question: 'Choose?', options: [{ label: 'A' }] }], ...extra });
  async function insert(record: DecisionRecord) { await db.query('INSERT INTO human_decisions(id,session_id,status,record) VALUES($1,$2,$3,$4::jsonb)', [record.id, 'fixture', record.status, JSON.stringify(record)]) }
  async function transcript(record: DecisionRecord, agentId = 'asker-agent') {
    const id = `chat-${ record.conversationId }`;
    const state = { thread: { id, backendThreadId: record.conversationId, messages: [] } };
    await db.query(`INSERT INTO conversation_history(id,thread_id,agent_id,channel_id,type,thread_state)
      VALUES($1,$2,$3,$4,'chat',$5::jsonb)`, [id, record.conversationId, agentId, record.channel, JSON.stringify(state)]);
    return id;
  }
  async function notices(headerId: string, decisionId: string) {
    return db.query("SELECT payload,position FROM conversation_messages WHERE conversation_id=$1 AND payload->>'id'=$2", [headerId, `decision-answer:${ decisionId }`]);
  }
  beforeAll(async() => { await db.initialize() });
  afterAll(async() => { await db.dispose() });
  it.each([true, false])('serializes a decision answer against park (answer first: %s)', async(answerFirst) => {
    // risk: liveness — an already answered decision must not park the same generation.
    const id = `decision-park-order-${ answerFirst }`;
    const custody = { jobId: id, taskIndex: 0, threadId: id, generation: 1 };
    const running = [{ threadId: id, status: 'running', generation: 1 }];
    const parked = [{ ...running[0], status: 'parked' }];
    const record = question(id, id, { status: 'pending', questionOrigin: 'delegated', askerCustody: custody, payload: { answerRoute: 'inbox' } });
    await insert(record);
    await db.query('INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES($1,$2,1,$3::jsonb)', [id, 'running', JSON.stringify(running)]);
    const waits = new AgentTaskWaitRepository({ query: db.query.bind(db) } as any);
    const wait = { jobId: id, taskIndex: 0, wakeAt: new Date(1), reason: 'decision wait', state: 'scheduled' as const,
      decision: { id, token: id, threadId: id, generation: 1 } };
    const park = (repository = waits) => repository.scheduleWithCustody(wait, custody, running, parked, 'parked');
    const settle = (repository = decisions) => repository.recordJobAnswer(record, [{ question: 'Choose?', selected: ['A'] }]);

    if (answerFirst) {
      // Keep the answer uncommitted while park is submitted on another connection.
      let parking!: Promise<boolean>;
      await db.transaction(async tx => {
        const repository = new PendingDecisionRepository({ query: async (sql, args) => (await tx.query(sql, args)).rows, transaction: db.transaction.bind(db) });
        expect(await settle(repository)).toMatchObject({ status: 'answered' });
        parking = park();
      });
      expect(await parking).toBe(false);
      expect(await waits.pending(id, 0)).toBeNull();
    } else {
      let answering!: ReturnType<typeof settle>;
      await db.transaction(async tx => {
        const repository = new AgentTaskWaitRepository({ query: async (sql: string, args: unknown[]) => (await tx.query(sql, args)).rows } as any);
        expect(await park(repository)).toBe(true);
        answering = settle();
      });
      expect(await answering).toMatchObject({ status: 'answered' });
      const claimed = await waits.claim(id, 0, wait.decision);
      expect(claimed).toMatchObject({ state: 'claimed' });
      expect(await waits.isCurrentDecisionWake(claimed!)).toBe(false);
    }
    expect(await db.query('SELECT status FROM agent_jobs WHERE job_id=$1', [id])).toEqual([{ status: answerFirst ? 'running' : 'parked' }]);
  });

  it('does not change the timer or state when the observed asker generation has rolled over', async() => {
    // risk: custody — a delayed park must not suspend a replacement or overwrite its timer.
    const waits = new AgentTaskWaitRepository({ query: db.query.bind(db) } as any);
    const custody = { jobId: 'park-rollover', taskIndex: 0, threadId: 'park-thread', generation: 1 };
    const original = [{ threadId: custody.threadId, status: 'running', generation: 1 }];
    const replacement = [{ ...original[0], generation: 2 }];
    await db.query(`INSERT INTO agent_jobs(job_id,status,task_count,tasks) VALUES($1,'running',1,$2::jsonb)`,
      [custody.jobId, JSON.stringify(original)]);
    expect(await decisions.taskForCustody(custody)).toMatchObject({ threadId: custody.threadId });
    const timer = { jobId: custody.jobId, taskIndex: 0, wakeAt: new Date(200_000), reason: 'replacement timer', state: 'scheduled' as const };
    await db.query('UPDATE agent_jobs SET tasks=$2::jsonb WHERE job_id=$1', [custody.jobId, JSON.stringify(replacement)]);
    await waits.schedule(timer);
    // Supply the fresh row as the state mutation would, but retain the stale verified caller.
    const parked = [{ ...replacement[0], status: 'parked' }];
    const decision = { id: 'park-rollover-decision', threadId: custody.threadId, generation: 1, token: 'old' };
    await insert(question(decision.id, custody.threadId, { status: 'pending', askerCustody: custody }));
    const request = { ...timer, reason: 'stale original', decision };
    expect(await waits.scheduleWithCustody(request, custody, replacement, parked, 'parked')).toBe(false);
    expect(await waits.pending(custody.jobId, 0)).toEqual(timer);
    expect(await db.query('SELECT status,tasks FROM agent_jobs WHERE job_id=$1', [custody.jobId])).toEqual([{ status: 'running', tasks: replacement }]);
    const nextCustody = { ...custody, generation: 2 };
    const nextDecision = { ...decision, id: 'park-rollover-new-decision', token: 'new', generation: 2 };
    await insert(question(nextDecision.id, custody.threadId, { status: 'pending', askerCustody: nextCustody }));
    expect(await waits.scheduleWithCustody({ ...timer, reason: 'verified replacement', decision: nextDecision }, nextCustody, replacement, parked, 'parked')).toBe(true);
    expect(await waits.claim(custody.jobId, 0, decision)).toBeNull();
    expect(await waits.claim(custody.jobId, 0)).toBeNull();
    const claimed = await waits.claim(custody.jobId, 0, nextDecision);
    expect(claimed).toMatchObject({ state: 'claimed', decision: nextDecision });
    expect(await waits.release(custody.jobId, 0, timer.wakeAt, decision)).toBeNull();
    expect(await waits.isCurrentDecisionWake(claimed!)).toBe(true);
    expect(await waits.release(custody.jobId, 0, new Date(Date.now() + 60_000), nextDecision)).not.toBeNull();
    expect(await waits.claim(custody.jobId, 0, nextDecision)).toBeNull();
    const due = await waits.release(custody.jobId, 0, timer.wakeAt, nextDecision);
    expect(due).toBeNull(); // release cannot modify a scheduled timer
    await db.query('UPDATE agent_task_waits SET wake_at=$2 WHERE job_id=$1', [custody.jobId, timer.wakeAt]);
    const inFlight = await waits.claim(custody.jobId, 0, nextDecision);
    await db.query('UPDATE agent_jobs SET tasks=$2::jsonb WHERE job_id=$1', [custody.jobId, JSON.stringify([{ ...parked[0], generation: 3 }])]);
    expect(await waits.isCurrentDecisionWake(inFlight!)).toBe(false);
    expect(await waits.transitionDecisionWake(inFlight!, parked, replacement, 'running', 'parked')).toBe(false);
    expect(await waits.release(custody.jobId, 0, timer.wakeAt, nextDecision)).not.toBeNull();
    expect(await waits.claim(custody.jobId, 0, nextDecision)).toBeNull();

  });
  it('places each human card with its original parent chat without sending an unverified agent FYI', async() => {
    // risk: privacy — two delegated executions and an ordinary turn can share a thread ID.
    const threadId = 'aliased-question-chat';
    for (const [jobId, parent] of [['alias-a', 'parent-a'], ['alias-b', 'parent-b']]) {
      await db.query(`INSERT INTO agent_jobs(job_id,status,task_count,parent_thread_id,parent_channel,tasks)
        VALUES($1,'running',1,$2,$3,$4::jsonb)`, [jobId, parent, `${ parent }-channel`, JSON.stringify([{ threadId, status: 'running', generation: 1 }])]);
    }
    const queueFyi = vi.fn(async(_channel: string, _threadId: string, _entry: unknown) => true);
    const jobSend = vi.fn(async() => true);
    const sender = { send: vi.fn(async() => true) };
    const fyi = new DecisionParentFyiNotifier({
      askerForThread: async() => { throw new Error('A new request must not get its asker by thread') },
      parentMailbox: async(asker) => ({ threadId: asker.parentThreadId!, channel: asker.parentChannel!, seesOtherAgents: true }),
      queueAgentMessage: async() => { throw new Error('unexpected delegated parent mailbox') },
      enqueueChatQuietly: queueFyi,
    });
    const service = new DecisionService(new LateDecisionAnswerHandler(decisions, sender, { send: jobSend }), {
      pendingDecisions: decisions, decisions: new HumanDecisionRepository({ query: db.query.bind(db), transaction: db.transaction.bind(db) } as any),
      parentFyiNotifier: fyi, cardWriter: { deliver: async() => true } as any,
    });
    const input = { conversationId: threadId, channel: 'shared-channel', title: 'Share?', questions: [{ question: 'Continue?', task: true, options: [{ label: 'Yes' }] }] };
    const a = (await service.requestQuestion({ ...input, askerCustody: { jobId: 'alias-a', taskIndex: 0, threadId, generation: 1 } }, undefined, { parkAsker: false })).record;
    const b = (await service.requestQuestion({ ...input, askerCustody: { jobId: 'alias-b', taskIndex: 0, threadId, generation: 1 } }, undefined, { parkAsker: false })).record;
    const ordinary = (await service.requestQuestion(input)).record;
    expect(a).toMatchObject({ questionOrigin: 'delegated', cardConversationId: 'parent-a', cardChannel: 'parent-a-channel', relatedConversationIds: [threadId, 'parent-a'] });
    expect(b).toMatchObject({ questionOrigin: 'delegated', cardConversationId: 'parent-b', cardChannel: 'parent-b-channel', relatedConversationIds: [threadId, 'parent-b'] });
    expect(ordinary).toMatchObject({ questionOrigin: 'ordinary', cardConversationId: threadId, relatedConversationIds: [threadId] });
    expect(queueFyi).not.toHaveBeenCalled();
    await decisions.preserveAncestry('parent-a');
    expect((await decisions.listForConversation('parent-a')).map(row => row.id)).toEqual([a.id]);
    expect((await decisions.listForConversation('parent-b')).map(row => row.id)).toEqual([b.id]);
    const header = await transcript(ordinary);
    const answers = [{ question: 'Continue?', selected: ['Yes'] }];
    await expect(service.resolve({ id: ordinary.id, conversationId: threadId, action: 'answered', answers }, { kind: 'human' }))
      .resolves.toMatchObject({ settled: true, late: true });
    expect((await decisions.findById(ordinary.id))?.answerDelivery).toBe('queued');
    expect(await notices(header, ordinary.id)).toHaveLength(1);
    expect(await db.query('SELECT receiver_thread_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ ordinary.id }`]))
      .toEqual([{ receiver_thread_id: threadId }]);
    expect(jobSend).not.toHaveBeenCalled();
    expect(sender.send).toHaveBeenCalledExactlyOnceWith('shared-channel', { type: 'decision_answer_queued', data: { decisionId: ordinary.id } });
  });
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
    const header = await transcript(record, 'codex-luna-worker');
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    expect(await decisions.queueLateAnswer(record, answers, 'Original answer')).toMatchObject({ attention: 'answered', answerDelivery: 'queued', answers });
    expect(await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['B'] }], 'Changed answer')).toBeUndefined();
    expect(await db.query("SELECT body,receiver_agent_id FROM agent_inbox_messages WHERE message_id='decision-answer:late-a'")).toEqual([{ body: 'Original answer', receiver_agent_id: 'codex-luna-worker' }]);
    expect((await decisions.findById('late-a'))?.answers).toEqual(answers);
    expect(await notices(header, record.id)).toEqual([{ position: 0, payload: {
      id: 'decision-answer:late-a', kind: 'notice', text: 'Answer to "Keep this request": Choose?: A', createdAt: expect.any(Number),
    } }]);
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
  it('atomically stores the full late answer envelope and the server settlement time', async() => {
    // risk: data accuracy — options, multi-select and explicit Other text must survive the durable handoff.
    const options = [{ label: 'B', description: 'Second option' }, { label: 'A', description: 'First option' }];
    const questions = [{ question: 'What should ship?\nConsider both regions.', header: 'Rollout', options, multiSelect: true }];
    const record = question('context', 'context-root', { questions });
    await insert(record); await transcript(record);
    const actor = { kind: 'human' as const };
    const time = 1733000000000;
    let readAfterCommit = false;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => {
      const [mail] = await db.query<{ ids: { answerAttempt?: string } }>('SELECT ids FROM agent_inbox_messages WHERE message_id=$1', ['decision-answer:context']);
      const durable = await decisions.findById(record.id);
      readAfterCommit = !!mail && mail.ids.answerAttempt === durable?.answerAttempt &&
        durable?.answerDelivery === 'queued' && (await notices(`chat-${ record.conversationId }`, record.id)).length === 1;
      return true;
    } }, undefined, () => time);
    const text = 'A\n[untrusted text]';
    const selection = { choices: ['A', 'B'], freeText: text };
    const answers = [{ question: questions[0].question, selected: ['A', 'B', text], selection }];
    await expect(handler.handle({ ...record, answeredBy: actor }, {
      id: record.id, conversationId: record.conversationId, action: 'answered', answers,
    })).resolves.toMatchObject({ settled: true });
    expect(readAfterCommit).toBe(true);
    const [message] = await db.query<{ body: string }>("SELECT body FROM agent_inbox_messages WHERE message_id='decision-answer:context'");
    expect(JSON.parse(message.body.split('\n')[1])).toEqual({
      decisionId: record.id, title: record.title, settledAt: time, answeredBy: actor,
      questions: [{ ...questions[0], selected: answers[0].selected, selection }],
    });
    expect(await decisions.findById(record.id)).toMatchObject({
      settledAt: time, answeredBy: actor, answers: [{ ...answers[0], question: questions[0].question }],
    });
  });
  it('rejects swapped structured answers with identical options but accepts legacy positional answers', async() => {
    // risk: data accuracy — a selection can be valid for the wrong question.
    const options = [{ label: 'A' }, { label: 'B' }];
    const questions = [{ question: 'First?', options }, { question: 'Second?', options }];
    const record = question('answer-binding', 'binding-root', { questions });
    await insert(record); await transcript(record);
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => true });
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const };
    const swapped = [{ question: 'Second?', selected: ['B'], selection: { choices: ['B'] } },
      { question: 'First?', selected: ['A'], selection: { choices: ['A'] } }];
    await expect(handler.handle(record, { ...response, answers: swapped })).rejects.toThrow('Answer could not be recorded.');
    expect(await decisions.findById(record.id)).toMatchObject({ attention: 'active' });
    expect(await db.query("SELECT body FROM agent_inbox_messages WHERE message_id='decision-answer:answer-binding'")).toEqual([]);

    await expect(handler.handle(record, { ...response, answers: swapped.map(({ question, selected }) => ({ question, selected })) }))
      .resolves.toMatchObject({ settled: true });
    expect((await decisions.findById(record.id))?.answers).toEqual([
      { question: 'First?', selected: ['B'] }, { question: 'Second?', selected: ['A'] },
    ]);
  });
  it.each(['pending', 'answered'] as const)('replays a %s routed answer and its provenance after interrupted delivery', async(status) => {
    // risk: data accuracy — a retry must not label a new answer with an earlier settlement's time or actor.
    const actor = { kind: 'agent' as const, threadId: 'retry-holder', agentId: 'retry-agent', label: 'Original holder' };
    const settledAt = 1733000000000;
    const answers = [{ question: 'Choose?', selected: ['A'], selection: { choices: ['A'] } }];
    const route: NonNullable<DecisionRecord['route']> = {
      authority: 'any', holderIndex: 0, holderSince: 100,
      chain: [{ ...actor, channel: 'chat' }],
      history: status === 'answered' ? [{ threadId: actor.threadId, agentId: actor.agentId, action: 'answered', at: settledAt }] : [],
    };
    const record = question(`routed-retry-${ status }`, `routed-retry-root-${ status }`, {
      status, attention: status === 'answered' ? 'answered' : 'active', answeredBy: actor, settledAt, answers, route,
      payload: { answerRoute: 'inbox' },
    });
    await insert(record); await transcript(record);
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => true });
    const service = new DecisionService(handler, { pendingDecisions: decisions });
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const };
    await expect(handler.handle(record, { ...response, answers })).resolves.toMatchObject({ settled: true });
    const messageId = `decision-answer:${ record.id }`;
    const [original] = await db.query('SELECT body,sender,kind FROM agent_inbox_messages WHERE message_id=$1', [messageId]);
    expect(original).toMatchObject({ sender: 'system:decision', kind: 'decision' });
    const first = (await decisions.findById(record.id))!;
    const inputs = [{ id: messageId, attempt: first.answerAttempt! }];
    expect(await decisions.startAnswers(inputs, record.conversationId)).toEqual([messageId]);
    await decisions.finishAnswers(inputs, record.conversationId, false);
    expect(await decisions.findById(record.id)).toMatchObject({ attention: 'active', answerDelivery: 'interrupted' });

    await expect(service.resolveAs({ kind: 'human' }, { ...response,
      answers: [{ question: 'Choose?', selected: ['Changed after settlement'] }],
    })).resolves.toMatchObject({ settled: true });
    expect(await decisions.findById(record.id)).toMatchObject({ attention: 'answered', answerDelivery: 'queued', answeredBy: actor, settledAt, answers, route: first.route });
    expect((await decisions.findById(record.id))?.answerAttempt).not.toBe(first.answerAttempt);
    expect(await db.query('SELECT body,sender,kind FROM agent_inbox_messages WHERE message_id=$1', [messageId])).toEqual([original]);
  });
  it('replays the exact saved route-less answer after interrupted delivery', async() => {
    // risk: data accuracy — the retry must not attach an old settlement time to edited content.
    const record = question('route-less-retry', 'route-less-root');
    await insert(record); const header = await transcript(record);
    const settledAt = 1733000000000;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => true }, undefined, () => settledAt);
    const service = new DecisionService(handler, { pendingDecisions: decisions });
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const };
    const actor = { kind: 'human' as const };
    const answers = [{ question: 'Choose?', selected: ['A'], selection: { choices: ['A'] } }];
    const edited = [{ question: 'Choose?', selected: ['Different answer'] }];
    await expect(service.resolveAs(actor, { ...response, answers })).resolves.toMatchObject({ settled: true });
    const first = (await decisions.findById(record.id))!;
    expect(first).toMatchObject({ answers, answeredBy: actor, settledAt });
    const messageId = `decision-answer:${ record.id }`;
    const [original] = await db.query('SELECT body,sender,kind FROM agent_inbox_messages WHERE message_id=$1', [messageId]);
    const before = await notices(header, record.id);
    expect(before).toHaveLength(1);
    const inputs = [{ id: messageId, attempt: first.answerAttempt! }];
    expect(await decisions.startAnswers(inputs, record.conversationId)).toEqual([messageId]);
    await decisions.finishAnswers(inputs, record.conversationId, false);
    const interrupted = (await decisions.findById(record.id))!;
    expect(interrupted).toMatchObject({ attention: 'active', answerDelivery: 'interrupted' });
    await expect(decisions.queueLateAnswer(interrupted, edited, 'Replacement')).resolves.toBeUndefined();

    await expect(service.resolveAs(actor, { ...response, answers: edited })).resolves.toMatchObject({ settled: true });
    const replay = await decisions.findById(record.id);
    expect(replay).toMatchObject({ attention: 'answered', answerDelivery: 'queued', answers, answeredBy: actor, settledAt });
    expect(replay?.answerAttempt).not.toBe(first.answerAttempt);
    expect(await db.query('SELECT body,sender,kind FROM agent_inbox_messages WHERE message_id=$1', [messageId])).toEqual([original]);
    expect(await notices(header, record.id)).toEqual(before);
  });

  it('records a fresh settlement when an interrupted inbox row has no saved answer', async() => {
    // risk: data accuracy — the first real answer must not inherit incomplete settlement metadata.
    const record = question('interrupted-no-answer', 'interrupted-no-answer-root', { answerDelivery: 'interrupted', settledAt: 3 });
    await insert(record); await transcript(record);
    const settledAt = 1733000000000;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => true }, undefined, () => settledAt);
    const service = new DecisionService(handler, { pendingDecisions: decisions });
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const actor = { kind: 'human' as const };
    await expect(service.resolveAs(actor, { id: record.id, conversationId: record.conversationId, action: 'answered', answers }))
      .resolves.toMatchObject({ settled: true });
    expect(await decisions.findById(record.id)).toMatchObject({ answers, answeredBy: actor, settledAt, answerDelivery: 'queued' });
  });

  it('restores an abandoned answer without replaying it, and fences an explicit retry', async() => {
    const record = question('interrupted', 'interrupted-root'); await insert(record); await transcript(record);
    const first = (await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'saved'))!;
    const old = [{ id: 'decision-answer:interrupted', attempt: first.answerAttempt! }];
    await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'old-owner');
    await decisions.startAnswers(old, record.conversationId);
    expect(await decisions.recoverInterruptedAnswers()).toEqual([]);
    await db.query("UPDATE agent_inbox_messages SET lease_expires_at=NOW()-interval '1 second' WHERE message_id=$1", [old[0].id]);
    expect(await decisions.recoverInterruptedAnswers([record.conversationId])).toEqual([]);
    expect(await decisions.recoverInterruptedAnswers()).toEqual([expect.objectContaining({ attention: 'active', answerDelivery: 'interrupted', answers: first.answers })]);
    expect((await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'new-owner')).entries).toEqual([]);
    const interrupted = (await decisions.findById(record.id))!;
    const retry = (await decisions.queueLateAnswer(interrupted, first.answers!, 'saved'))!;
    expect(retry.answerAttempt).not.toBe(first.answerAttempt);
    await decisions.startAnswers([{ id: old[0].id, attempt: retry.answerAttempt! }], record.conversationId);
    await decisions.finishAnswers(old, record.conversationId, true);
    expect((await decisions.findById(record.id))?.answerDelivery).toBe('processing');
    await decisions.finishAnswers([{ id: old[0].id, attempt: retry.answerAttempt! }], record.conversationId, false);
    expect((await decisions.findById(record.id))?.attention).toBe('active');
  });
  it('requeues the original inbox envelope and notice under a fresh attempt', async() => {
    // risk: data accuracy — retry formatting must not change the event already shown in chat.
    const record = question('immutable-retry', 'immutable-retry-root', { settledAt: 1733000000000 });
    const answers = [{ question: 'Choose?', selected: ['A'], selection: { choices: ['A'] } }];
    const id = `decision-answer:${ record.id }`;
    const originalBody = 'Original answer: A\r\nCafé\n';
    const originalSender = 'legacy:human';
    await insert(record);
    const header = await transcript(record);
    const first = (await decisions.queueLateAnswer(record, answers, originalBody))!;
    // Simulate an original envelope written with legacy sender attribution and extra metadata.
    await db.query(`UPDATE agent_inbox_messages SET sender=$2,
      ids=ids || '{"originalContext":"preserve me"}'::jsonb WHERE message_id=$1`, [id, originalSender]);
    const originalNotice = await notices(header, record.id);
    expect(originalNotice).toEqual([{ position: 0, payload: {
      id, kind: 'notice', text: 'Answer to "Keep this request": Choose?: A', createdAt: record.settledAt,
    } }]);
    const firstInput = [{ id, attempt: first.answerAttempt! }];
    expect(await decisions.startAnswers(firstInput, record.conversationId)).toEqual([id]);
    const [interrupted] = await decisions.finishAnswers(firstInput, record.conversationId, false);
    expect(interrupted).toMatchObject({ answerDelivery: 'interrupted', answerAttempt: first.answerAttempt });

    const retry = await decisions.queueLateAnswer(interrupted, answers, 'Different formatting for the same structured answer');
    expect(retry).toMatchObject({ answers, answeredBy: first.answeredBy, settledAt: first.settledAt,
      answerDelivery: 'queued', answerAttempt: expect.any(String) });
    expect(retry!.answerAttempt).not.toBe(first.answerAttempt);
    expect(await notices(header, record.id)).toEqual(originalNotice);
    const claimed = await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'immutable-retry-owner');
    expect(claimed.entries.map(entry => entry.envelope)).toEqual([{
      from: originalSender, kind: 'human', body: originalBody,
      ids: { messageId: id, threadId: record.conversationId, originalContext: 'preserve me',
        answerAttempt: retry!.answerAttempt, decisionDelivery: 'queued' },
    }]);
  });
  it.each(['numbered', 'legacy'] as const)('rejects a delayed %s retry after a newer attempt has also been interrupted', async(previous) => {
    // risk: duplicate delivery — a delayed request must not reopen the mailbox after a newer attempt fails.
    const record = question(`retry-race-${ previous }`, `retry-race-root-${ previous }`);
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const messageId = `decision-answer:${ record.id }`;
    const response = { id: record.id, conversationId: record.conversationId, action: 'answered' as const, answers };
    let wakes = 0;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => { wakes++; return true } });
    await insert(record); await transcript(record);
    await expect(handler.handle(record, response)).resolves.toMatchObject({ settled: true });
    const first = (await decisions.findById(record.id))!;
    const initialInputs = [{ id: messageId, attempt: first.answerAttempt! }];
    expect(await decisions.startAnswers(initialInputs, record.conversationId)).toEqual([messageId]);
    await decisions.finishAnswers(initialInputs, record.conversationId, false);
    if (previous === 'legacy') {
      await db.query("UPDATE human_decisions SET record=record-'answerAttempt' WHERE id=$1", [record.id]);
    }

    const snapshotA = (await decisions.findById(record.id))!;
    const snapshotB = (await decisions.findById(record.id))!;
    expect(snapshotA).toEqual(snapshotB);
    expect(snapshotB.answerAttempt).toBe(previous === 'legacy' ? undefined : first.answerAttempt);
    await expect(handler.handle(snapshotA, response)).resolves.toMatchObject({ settled: true });
    const winner = (await decisions.findById(record.id))!;
    expect(winner.answerAttempt).toEqual(expect.any(String));
    expect(winner.answerAttempt).not.toBe(snapshotA.answerAttempt);
    const winnerInputs = [{ id: messageId, attempt: winner.answerAttempt! }];
    expect(await decisions.startAnswers(winnerInputs, record.conversationId)).toEqual([messageId]);
    const [interrupted] = await decisions.finishAnswers(winnerInputs, record.conversationId, false);
    expect(interrupted).toMatchObject({ answerDelivery: 'interrupted', attention: 'active', answerAttempt: winner.answerAttempt });

    await expect(handler.handle(snapshotB, response)).resolves.toMatchObject({ settled: false });
    expect(await decisions.findById(record.id)).toEqual(interrupted);
    expect((await inbox.claim({ channel: record.channel, threadId: record.conversationId }, 'delayed-retry')).entries).toEqual([]);
    expect(wakes).toBe(2);
    const current = (await decisions.findById(record.id))!;
    await expect(handler.handle(current, response)).resolves.toMatchObject({ settled: true });
    const retried = (await decisions.findById(record.id))!;
    expect(retried).toMatchObject({ answerDelivery: 'queued', answers, answeredBy: first.answeredBy, settledAt: first.settledAt });
    expect(retried.answerAttempt).not.toBe(winner.answerAttempt);
    expect(wakes).toBe(3);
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
  it('rolls back the decision, inbox and transcript and never wakes when the inbox write fails', async() => {
    // risk: data accuracy — a database failure must not show an answer that never reached its asker.
    const record = question('atomic-bad-mail', 'atomic-failure-root');
    await insert(record);
    const header = await transcript(record);
    let wakes = 0;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => { wakes++; return true } });
    await db.query("ALTER TABLE agent_inbox_messages ADD CONSTRAINT atomic_bad_mail CHECK (message_id <> 'decision-answer:atomic-bad-mail')");
    try {
      await expect(handler.handle(record, { id: record.id, conversationId: record.conversationId,
        action: 'answered', answers: [{ question: 'Choose?', selected: ['A'] }],
      })).rejects.toThrow('atomic_bad_mail');
    } finally {
      await db.query('ALTER TABLE agent_inbox_messages DROP CONSTRAINT atomic_bad_mail');
    }
    expect(await decisions.findById(record.id)).toEqual(record);
    expect(await notices(header, record.id)).toEqual([]);
    expect(await db.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([]);
    expect(wakes).toBe(0);
  });
  it('rolls back all three writes if finalizing the attempt fails after mail and display writes', async() => {
    // risk: replay safety — a partially committed receipt must not allow another turn or leave a visible notice.
    const record = question('atomic-finalize', 'atomic-finalize-root');
    await insert(record);
    const header = await transcript(record);
    await db.query(`ALTER TABLE human_decisions ADD CONSTRAINT atomic_finalize
      CHECK (id <> 'atomic-finalize' OR NOT (record ? 'answerAttempt'))`);
    try {
      await expect(decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'A')).rejects.toThrow('atomic_finalize');
    } finally {
      await db.query('ALTER TABLE human_decisions DROP CONSTRAINT atomic_finalize');
    }
    expect(await decisions.findById(record.id)).toEqual(record);
    expect(await notices(header, record.id)).toEqual([]);
    expect(await db.query("SELECT message_id FROM agent_inbox_messages WHERE message_id='decision-answer:atomic-finalize'")).toEqual([]);
  });
  it.each(['missing', 'bare', 'deleted', 'wrong-agent', 'wrong-channel', 'ambiguous', 'alias'] as const)(
    'records without delivering or waking when the original recipient is %s', async(mode) => {
      // risk: privacy — a closed, replaced or ambiguous chat must never receive the answer.
      const record = question(`atomic-unavailable-${ mode }`, `unavailable-root-${ mode }`,
        { requestedBy: { agentId: 'original-asker' } });
      await insert(record);
      const header = mode === 'missing' ? undefined : await transcript(record, mode === 'wrong-agent' ? 'replacement' : 'original-asker');
      if (mode === 'bare') await db.query('UPDATE conversation_history SET thread_state=NULL WHERE id=$1', [header]);
      if (mode === 'deleted') await db.query('UPDATE conversation_history SET deleted_at=NOW() WHERE id=$1', [header]);
      if (mode === 'wrong-channel') await db.query("UPDATE conversation_history SET channel_id='other-channel' WHERE id=$1", [header]);
      if (mode === 'ambiguous') await db.query(`INSERT INTO conversation_history(id,thread_id,agent_id,type)
        VALUES('other-atomic-header',$1,'replacement','chat')`, [record.conversationId]);
      if (mode === 'alias') await db.query(`UPDATE conversation_history
        SET thread_state=jsonb_set(thread_state,'{thread,backendThreadId}','"replacement-backend"') WHERE id=$1`, [header]);
      let wakes = 0;
      const handler = new LateDecisionAnswerHandler(decisions, { send: async() => { wakes++; return true } });
      const answers = [{ question: 'Choose?', selected: ['A'] }];
      await expect(handler.handle(record, { id: record.id, conversationId: record.conversationId, action: 'answered', answers }))
        .resolves.toMatchObject({ settled: true, closed: true });
      expect(await decisions.findById(record.id)).toMatchObject({ answerDelivery: 'unavailable', attention: 'answered', answers });
      expect(await db.query("SELECT id FROM conversation_messages WHERE payload->>'id'=$1", [`decision-answer:${ record.id }`])).toEqual([]);
      expect(await db.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([]);
      expect(wakes).toBe(0);
    },
  );
  it('does not retarget an interrupted inbox receipt when its chat now belongs to another agent', async() => {
    // risk: privacy — the first attempt's recipient is durable even for legacy decisions without requestedBy.
    const record = question('atomic-original-recipient', 'original-recipient-root');
    await insert(record);
    const header = await transcript(record);
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const first = (await decisions.queueLateAnswer(record, answers, 'Original body'))!;
    const id = `decision-answer:${ record.id }`;
    const inputs = [{ id, attempt: first.answerAttempt! }];
    await decisions.startAnswers(inputs, record.conversationId);
    await decisions.finishAnswers(inputs, record.conversationId, false);
    const before = await notices(header, record.id);
    await db.query("UPDATE conversation_history SET agent_id='replacement' WHERE id=$1", [header]);
    const interrupted = (await decisions.findById(record.id))!;
    await expect(decisions.queueLateAnswer(interrupted, answers, 'Edited body')).resolves.toMatchObject({
      answerDelivery: 'unavailable', answerAttempt: first.answerAttempt,
    });
    expect(await db.query('SELECT body,receiver_agent_id,delivered_at FROM agent_inbox_messages WHERE message_id=$1', [id]))
      .toEqual([{ body: 'Original body', receiver_agent_id: 'asker-agent', delivered_at: expect.any(Date) }]);
    expect(await notices(header, record.id)).toEqual(before);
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
    const afterRestart = new PendingDecisionRepository({ query: (sql, params) => db.query(sql, params) as any, transaction: db.transaction.bind(db) });
    expect((await afterRestart.findOpenQuestion(persistent))?.id).toBe(persistent.id);
  });
  it('finds only the exact original open question, including one whose answer is queued', async() => {
    const record = question('persistent-identity', 'identity-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record); await transcript(record);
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
    const header = await transcript(record, 'account-manager');
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const saved = await Promise.all(Array.from({ length: 5 }, () => decisions.queueLateAnswer(record, answers, 'Choose?: A')));
    expect(saved.filter(Boolean)).toHaveLength(1);
    expect((await decisions.findById(record.id))?.answers).toEqual(answers);
    const rows = await db.query("SELECT count(*)::int AS count FROM agent_inbox_messages WHERE message_id='decision-answer:persistent-delivery'");
    expect(rows[0].count).toBe(1);
    expect(await notices(header, record.id)).toHaveLength(1);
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
  it('settles a live inline question without appending an inbox notice or waking the asker twice', async() => {
    // risk: duplicate effects — the already-live waiter is the only delivery path for this settlement.
    const conversationId = 'atomic-live-inline';
    const input = { conversationId, channel: 'shared-channel', kind: 'question' as const, title: 'Live ask',
      questions: [{ question: 'Choose?', options: [{ label: 'A' }] }],
    };
    const header = await transcript(question('unused-live-id', conversationId));
    const decisionsStore = new HumanDecisionRepository({ query: (sql, params) => db.query(sql, params) as any });
    let wakes = 0;
    const handler = new LateDecisionAnswerHandler(decisions, { send: async() => { wakes++; return true } });
    const service = new DecisionService(handler, { pendingDecisions: decisions, decisions: decisionsStore,
      cardWriter: { deliver: async() => true } as any });
    const { record, result } = await service.request(input);
    const answers = [{ question: 'Choose?', selected: ['A'] }];
    const response = { id: record.id, conversationId, action: 'answered' as const, answers };
    await expect(service.resolveAs({ kind: 'human' }, response)).resolves.toMatchObject({ settled: true });
    await expect(result).resolves.toMatchObject({ status: 'answered', answers });
    await expect(service.resolveAs({ kind: 'human' }, response)).resolves.toMatchObject({ settled: false });
    expect(await decisions.findById(record.id)).toMatchObject({ answerDelivery: 'delivered', answers });
    expect(await notices(header, record.id)).toEqual([]);
    expect(await db.query('SELECT message_id FROM agent_inbox_messages WHERE message_id=$1', [`decision-answer:${ record.id }`])).toEqual([]);
    expect(wakes).toBe(0);
  });
  it('keeps an explicitly dismissed durable question closed without recording an answer', async() => {
    const record = question('persistent-dismissed', 'dismissed-thread', { status: 'pending', payload: { answerRoute: 'inbox' } });
    await insert(record); await decisions.dismiss(record.id, record.conversationId);
    expect(await decisions.findOpenQuestion(record)).toBeUndefined();
    expect(await decisions.hasPendingForConversation(record.conversationId)).toBe(false);
    expect(await decisions.queueLateAnswer(record, [{ question: 'Choose?', selected: ['A'] }], 'A')).toBeUndefined();
    expect((await decisions.findById(record.id))?.answers).toBeUndefined();
  });

});
